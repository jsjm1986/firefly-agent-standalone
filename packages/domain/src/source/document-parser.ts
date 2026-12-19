/**
 * 本地文档解析器 —— 逐行语义移植自旧系统 `系统文件/apps/api/dist/src/lib/document-parser.js`。
 * 支持纯文本 / PDF（pdfjs，最多 300 页）/ DOCX（mammoth）/ XLSX（fflate+fast-xml-parser）。
 * 提取上限 50 万字符（超出截断并警告）；不足 20 字符报错。中文错误文案原样保留。
 *
 * 事件循环防线（安全终审 Wave 3）：`parseDocument` 为调度入口——纯文本小成本
 * 仍在进程内解析；PDF/DOCX/XLSX 重 CPU 解析默认卸载到 worker_threads
 * （document-parser-worker.ts），worker 基础设施任何异常自动回退进程内，
 * 核心上传流永不被 worker 层故障阻断。错误契约跨边界忠实传递：AppError 的
 * statusCode/code/message 序列化后在主线程原样复活（上游据 code 做 OCR 降级决策）。
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, extname, resolve } from 'node:path';
import { unzipSync } from 'fflate';
import { XMLParser } from 'fast-xml-parser';
import mammoth from 'mammoth';
import { AppError } from '../errors.js';

const MAX_EXTRACTED_CHARS = 500_000;

const textMimeTypes = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'application/xml',
  'text/xml',
]);

export interface ParseDocumentInput {
  filename: string;
  mimeType: string;
  data: Buffer;
  signal?: AbortSignal;
}

export interface ParsedDocument {
  text: string;
  parser: string;
  warnings: string[];
}

export async function parseDocumentInprocess(input: ParseDocumentInput): Promise<ParsedDocument> {
  const extension = extname(input.filename).toLowerCase();
  const mimeType = (input.mimeType.toLowerCase().split(';')[0] ?? '').trim();
  if (textMimeTypes.has(mimeType) || ['.txt', '.md', '.csv', '.tsv', '.json', '.xml'].includes(extension)) {
    if (input.data.includes(0)) throw new AppError(422, 'INVALID_TEXT_FILE', '文件包含二进制内容，不能按文本解析');
    return normalize(input.data.toString('utf8'), 'text', [], extension === '.tsv' || mimeType === 'text/tab-separated-values');
  }
  if (mimeType === 'application/pdf' || extension === '.pdf') {
    if (input.data.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new AppError(422, 'FILE_SIGNATURE_MISMATCH', '文件扩展名是 PDF，但文件内容不是有效 PDF');
    }
    try {
      const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
      const pdfModulePath = createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.mjs');
      const standardFontDataUrl = `${resolve(dirname(pdfModulePath), '../..', 'standard_fonts')}/`;
      input.signal?.throwIfAborted();
      const task = pdfjs.getDocument({
        data: new Uint8Array(input.data),
        useWorkerFetch: false,
        standardFontDataUrl,
      });
      try {
        const document = await task.promise;
        const pages: string[] = [];
        const pageLimit = Math.min(document.numPages, 300);
        for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber += 1) {
          input.signal?.throwIfAborted();
          const page = await document.getPage(pageNumber);
          const content = await page.getTextContent();
          pages.push(
            content.items
              .filter((item) => 'str' in item)
              .map((item) => (item as { str: string }).str)
              .join(' '),
          );
        }
        const warnings = document.numPages > pageLimit ? [`PDF 共 ${document.numPages} 页，本次仅解析前 ${pageLimit} 页`] : [];
        return normalize(pages.join('\n\n'), 'pdf', warnings);
      } finally {
        await task.destroy().catch(() => undefined);
      }
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof AppError) throw error;
      const name = error instanceof Error ? error.name : '';
      const message = error instanceof Error ? error.message : String(error);
      if (/password/i.test(name) || /password/i.test(message)) {
        throw new AppError(422, 'PDF_PASSWORD_PROTECTED', 'PDF 已加密或需要密码，请解除密码保护后再导入');
      }
      throw new AppError(422, 'PDF_PARSE_FAILED', 'PDF 本地解析失败，系统将尝试使用 OpenAI 视觉解析', { cause: message });
    }
  }
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || extension === '.docx') {
    ensureZipSignature(input.data, 'Word');
    const result = await mammoth.extractRawText({ buffer: input.data });
    return normalize(
      result.value,
      'docx',
      result.messages.map((item) => item.message),
    );
  }
  if (mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || extension === '.xlsx') {
    ensureZipSignature(input.data, 'Excel');
    return normalizeXlsx(input.data);
  }
  throw new AppError(415, 'UNSUPPORTED_DOCUMENT_TYPE', '该格式需要进入 AI 多模态资料解析');
}

type XlsxArchive = Record<string, Uint8Array>;

function normalizeXlsx(data: Buffer): ParsedDocument {
  let archive: XlsxArchive;
  try {
    archive = unzipSync(new Uint8Array(data)) as XlsxArchive;
  } catch {
    throw new AppError(422, 'INVALID_XLSX_ARCHIVE', 'Excel 文件压缩结构损坏或无法解析');
  }
  const parser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true });
  const workbookXml = readArchiveText(archive, 'xl/workbook.xml');
  const relationshipsXml = readArchiveText(archive, 'xl/_rels/workbook.xml.rels');
  if (!workbookXml || !relationshipsXml) throw new AppError(422, 'INVALID_XLSX_STRUCTURE', 'Excel 文件缺少工作簿结构');
  const workbook = parser.parse(workbookXml) as never;
  const relationships = parser.parse(relationshipsXml) as never;
  const sheetEntries = asArray((workbook as { workbook?: { sheets?: { sheet?: unknown } } }).workbook?.sheets?.sheet);
  const relationshipEntries = asArray((relationships as { Relationships?: { Relationship?: unknown } }).Relationships?.Relationship);
  const relationshipMap = new Map<string, string>();
  relationshipEntries.forEach((item) =>
    relationshipMap.set(String((item as Record<string, unknown>)['@_Id']), String((item as Record<string, unknown>)['@_Target'])),
  );
  const sharedStrings = parseSharedStrings(archive, parser);
  const lines: string[] = [];
  const sheetLimit = Math.min(sheetEntries.length, 20);
  for (const sheet of sheetEntries.slice(0, sheetLimit) as Array<Record<string, unknown>>) {
    const relationshipId = String(sheet['@_id'] ?? '');
    const target = relationshipMap.get(relationshipId);
    if (!target) continue;
    const normalizedTarget = target.replace(/^\//, '').startsWith('xl/') ? target.replace(/^\//, '') : `xl/${target.replace(/^\.\//, '')}`;
    const sheetXml = readArchiveText(archive, normalizedTarget);
    if (!sheetXml) continue;
    const worksheet = parser.parse(sheetXml) as { worksheet?: { sheetData?: { row?: unknown } } };
    const rows = asArray(worksheet.worksheet?.sheetData?.row).slice(0, 10_000);
    lines.push(`[工作表] ${String(sheet['@_name'] ?? `Sheet ${lines.length + 1}`)}`);
    for (const row of rows) {
      const values = asArray((row as { c?: unknown }).c)
        .slice(0, 100)
        .map((cell) => readXlsxCell(cell as Record<string, unknown>, sharedStrings))
        .filter(Boolean);
      if (values.length) lines.push(values.join(' | '));
    }
  }
  const warnings = sheetEntries.length > sheetLimit ? [`Excel 共 ${sheetEntries.length} 个工作表，本次仅解析前 ${sheetLimit} 个`] : [];
  return normalize(lines.join('\n'), 'xlsx', warnings);
}

function parseSharedStrings(archive: XlsxArchive, parser: XMLParser): string[] {
  const xml = readArchiveText(archive, 'xl/sharedStrings.xml');
  if (!xml) return [];
  const parsed = parser.parse(xml) as { sst?: { si?: unknown } };
  return asArray(parsed.sst?.si).map((item) => {
    const si = item as { t?: unknown; r?: unknown };
    if (typeof si.t === 'string') return si.t;
    if (si.t && typeof (si.t as Record<string, unknown>)['#text'] === 'string') return (si.t as Record<string, unknown>)['#text'] as string;
    return asArray(si.r)
      .map((run) => {
        const r = run as { t?: unknown };
        return typeof r.t === 'string' ? r.t : String((r.t as Record<string, unknown> | undefined)?.['#text'] ?? '');
      })
      .join('');
  });
}

function readXlsxCell(cell: Record<string, unknown>, sharedStrings: string[]): string {
  const type = String(cell['@_t'] ?? '');
  const raw = cell['v'] == null ? '' : String(cell['v']);
  if (type === 's') return sharedStrings[Number(raw)] ?? '';
  if (type === 'inlineStr') {
    const is = cell['is'] as { t?: unknown } | undefined;
    return typeof is?.t === 'string' ? is.t : String((is?.t as Record<string, unknown> | undefined)?.['#text'] ?? '');
  }
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  return raw;
}

function readArchiveText(archive: XlsxArchive, path: string): string {
  const data = archive[path];
  return data ? new TextDecoder('utf-8').decode(data) : '';
}

function asArray(value: unknown): unknown[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function ensureZipSignature(data: Buffer, label: string): void {
  if (data.subarray(0, 2).toString('ascii') !== 'PK') {
    throw new AppError(422, 'FILE_SIGNATURE_MISMATCH', `文件扩展名是 ${label}，但文件内容不是有效的 Office Open XML 文件`);
  }
}

function normalize(text: string, parser: string, warnings: string[], tabs = false): ParsedDocument {
  const normalized = text
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(tabs ? / +/g : /[ \t]+/g, ' ')
    .trim();
  if (normalized.length < 20) {
    throw new AppError(422, 'SOURCE_TEXT_TOO_SHORT', '文件可提取文字不足；扫描版 PDF 需要 OCR 后再进入企业知识库');
  }
  if (normalized.length > MAX_EXTRACTED_CHARS) {
    return {
      text: normalized.slice(0, MAX_EXTRACTED_CHARS),
      parser,
      warnings: [...warnings, `提取文本超过 ${MAX_EXTRACTED_CHARS} 字符，已截断并保留原文件`],
    };
  }
  return { text: normalized, parser, warnings };
}

// ---------------------------------------------------------------------------
// worker_threads 卸载调度（事件循环防线）
// ---------------------------------------------------------------------------

type WorkerResult = { ok: true; result: ParsedDocument } | { ok: false; error: { statusCode: number; code: string; message: string } };

/** worker 不可用时的进程内回退——核心上传流健壮性优先于事件循环优化。 */
async function parseDocumentWithWorker(input: ParseDocumentInput): Promise<ParsedDocument> {
  const { Worker } = await import('node:worker_threads');
  const workerPath = resolve(dirname(fileURLToPath(import.meta.url)), 'document-parser-worker.ts');
  const data = input.data.buffer.slice(input.data.byteOffset, input.data.byteOffset + input.data.byteLength) as ArrayBuffer;
  return await new Promise<ParsedDocument>((resolvePromise, rejectPromise) => {
    let settled = false;
    let worker: InstanceType<typeof Worker>;
    try {
      worker = new Worker(workerPath, {
        workerData: { filename: input.filename, mimeType: input.mimeType, data },
        transferList: [data],
      });
    } catch (error) {
      rejectPromise(error);
      return;
    }
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate().catch(() => undefined);
      rejectPromise(new Error('文档解析 worker 超时'));
    }, 120_000);
    timeout.unref?.();
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      void worker.terminate().catch(() => undefined);
      rejectPromise(new Error('文档解析已中止'));
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (msg: WorkerResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      input.signal?.removeEventListener('abort', onAbort);
      void worker.terminate().catch(() => undefined);
      if (msg.ok) {
        resolvePromise(msg.result);
      } else {
        rejectPromise(new AppError(msg.error.statusCode, msg.error.code, msg.error.message));
      }
    });
    worker.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      input.signal?.removeEventListener('abort', onAbort);
      rejectPromise(error);
    });
  });
}

/** 重 CPU 类型判定——仅这些类型卸载 worker；纯文本/未知类型走进程内原路。 */
function isHeavyDocument(input: ParseDocumentInput): boolean {
  const extension = extname(input.filename).toLowerCase();
  const mimeType = (input.mimeType.toLowerCase().split(';')[0] ?? '').trim();
  return (
    mimeType === 'application/pdf' ||
    extension === '.pdf' ||
    extension === '.docx' ||
    extension === '.xlsx' ||
    mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
}

/**
 * 文档解析调度入口。重型类型（PDF/DOCX/XLSX）优先卸载 worker 保住事件循环；
 * worker 层任何基础设施故障（构造失败/崩溃/超时）自动回退进程内解析——
 * 上传核心流可用性永远优先。错误契约两种路径完全一致。
 */
export async function parseDocument(input: ParseDocumentInput): Promise<ParsedDocument> {
  if (!isHeavyDocument(input)) return parseDocumentInprocess(input);
  try {
    return await parseDocumentWithWorker(input);
  } catch (error) {
    // 业务错误（AppError）原样上抛——它不是 worker 故障，解析在任何路径都同样失败。
    if (error instanceof AppError) throw error;
    // worker 基础设施故障：回退进程内，错误契约不变。
    input.signal?.throwIfAborted();
    return parseDocumentInprocess(input);
  }
}
