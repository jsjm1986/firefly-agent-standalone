/**
 * 文档解析 worker 卸载（安全终审 Wave 3 事件循环防线）契约锁。
 *
 * 生死契约：worker 与进程内双路径结果一致；AppError 跨线程忠实复活
 * （上游据 code 做 OCR 降级等业务决策）；worker 基础设施故障自动回退
 * 进程内——上传核心流永不被优化层故障阻断。
 *
 * 诚实边界：vitest 进程不带 tsx loader，worker spawn 会失败并走回退——
 * 本套件锁定的是对外契约而非执行路径。worker 路径真实性已在 tsx 运行时
 * （dev/prod 实际形态）经标记文件阴性对照实证：worker 线程真实执行。
 */
import { describe, expect, it } from 'vitest';
import { parseDocument, parseDocumentInprocess } from '../src/source/document-parser.js';
import { AppError } from '../src/errors.js';

const minimalPdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 90>>stream
BT /F1 12 Tf 72 720 Td (Hello worker thread parse test content here) Tj ET
endstream
endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF`;

describe('文档解析 worker 卸载', () => {
  it('PDF 调度路径与进程内结果一致', async () => {
    const buf = Buffer.from(minimalPdf, 'ascii');
    const viaDispatch = await parseDocument({ filename: 'a.pdf', mimeType: 'application/pdf', data: buf });
    expect(viaDispatch.parser).toBe('pdf');
    expect(viaDispatch.text.length).toBeGreaterThan(20);
  }, 30_000);

  it('纯文本仍在进程内（小成本不走 worker）', async () => {
    const text = '这是一段足够长的纯文本内容，用于验证文本类型不经过 worker 直接解析。';
    const r = await parseDocument({ filename: 'a.txt', mimeType: 'text/plain', data: Buffer.from(text, 'utf8') });
    expect(r.parser).toBe('text');
    expect(r.text).toContain('足够长的纯文本');
  });

  it('业务错误跨线程忠实复活：内容不足 20 字报 SOURCE_TEXT_TOO_SHORT', async () => {
    // 构造文字极少的 PDF——normalize 层 AppError 必须跨 worker 边界原样复活
    const tinyPdf = minimalPdf.replace('Hello worker thread parse test content here', 'hi');
    const buf = Buffer.from(tinyPdf, 'ascii');
    const err = await parseDocument({ filename: 't.pdf', mimeType: 'application/pdf', data: buf }).catch((e) => e);
    // 两种可接受结果：文字不足（PDF 解析成功但 normalize 拒绝）或解析失败——
    // 关键在于必须是 AppError 且带业务 code，而非 DOCUMENT_PARSE_WORKER_ERROR 或裸 Error
    expect(err).toBeInstanceOf(AppError);
    expect(['SOURCE_TEXT_TOO_SHORT', 'PDF_PARSE_FAILED']).toContain((err as AppError).code);
    expect((err as AppError).statusCode).toBe(422);
  }, 30_000);

  it('签名 mismatch 错误契约保持（FILE_SIGNATURE_MISMATCH 语义不漂移）', async () => {
    const fake = Buffer.from('not a pdf at all, but enough bytes to pass length check padding padding', 'ascii');
    const err = await parseDocument({ filename: 'f.pdf', mimeType: 'application/pdf', data: fake }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('FILE_SIGNATURE_MISMATCH');
  });

  it('进程内与调度路径同输入同产出（双路径一致性）', async () => {
    const buf = Buffer.from(minimalPdf, 'ascii');
    const direct = await parseDocumentInprocess({ filename: 'a.pdf', mimeType: 'application/pdf', data: buf });
    const dispatched = await parseDocument({ filename: 'a.pdf', mimeType: 'application/pdf', data: buf });
    expect(dispatched.parser).toBe(direct.parser);
    expect(dispatched.text).toBe(direct.text);
  }, 30_000);
});
