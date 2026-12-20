/**
 * 企业资料库 API —— 逐行语义移植旧系统 routes/sources.js，并并入旧 workspace-desk
 * 中的资料详情 / 原始文件下载端点。
 *
 * 文件先本地确定性解析（PDF/DOCX/XLSX/文本）；解析不足或扫描件再按旧逻辑
 * 回落到 sourceContentExtractor。二进制原文以 UUID + 白名单扩展名保存。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import '@fastify/multipart';
import type { MultipartFile } from '@fastify/multipart';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { parseDocument, type ParsedDocument, type SourceContentExtractor, type WebsiteFetchResult } from '@firefly/domain';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';

export type UploadStorage = {
  put(originalName: string, data: Buffer): Promise<string>;
  get(key: string): Promise<Buffer>;
  discard?(key: string): Promise<void>;
};

export type WebsiteSourceFetcherLike = {
  fetch(url: string, signal?: AbortSignal): Promise<WebsiteFetchResult>;
};

/** server.ts 当前 env 尚缺 MAX_UPLOAD_BYTES；父代理接线时补入 env schema。 */
export type SourceRoutesEnv = ServerEnv & {
  MAX_UPLOAD_BYTES?: number;
};

export type SourceRoutesContext = {
  env: SourceRoutesEnv;
  repository: Repository;
  storage: UploadStorage;
  sourceContentExtractor: SourceContentExtractor;
  websiteSourceFetcher: WebsiteSourceFetcherLike;
};

const paramsSchema = z.object({ companyId: z.string().uuid() });
const textSourceSchema = z.object({
  kind: z.enum(['website', 'profile', 'product_catalog', 'price_sheet', 'certificate', 'case_study', 'other']),
  title: z.string().min(1).max(200),
  sourceUrl: z.string().url().optional(),
  text: z.string().min(20).max(300_000),
});
const urlSourceSchema = z.object({
  url: z.string().url(),
  title: z.string().min(1).max(200).optional(),
});

const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);
const errorCode = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : '';

/** 旧 lib/chunk.js 原文逻辑：段落优先，单块默认最多 3000 字符。 */
export function chunkText(text: string, maxChars = 3_000): string[] {
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (!normalized) return [];
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = '';
  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      if (current) chunks.push(current);
      current = '';
      for (let start = 0; start < paragraph.length; start += maxChars) {
        chunks.push(paragraph.slice(start, start + maxChars));
      }
      continue;
    }
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length > maxChars) {
      chunks.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

const storageExtensions = new Set([
  '.txt',
  '.md',
  '.csv',
  '.tsv',
  '.json',
  '.xml',
  '.html',
  '.htm',
  '.pdf',
  '.doc',
  '.docx',
  '.rtf',
  '.odt',
  '.ppt',
  '.pptx',
  '.xls',
  '.xlsx',
  '.zip',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.mp3',
  '.mp4',
  '.mpeg',
  '.mpga',
  '.m4a',
  '.wav',
  '.webm',
]);

/** 本地上传文件存储：UUID 文件名 + 白名单扩展名；get 拒绝路径穿越式 key。 */
export class LocalUploadStorage implements UploadStorage {
  constructor(private readonly rootDir: string) {}

  async put(originalName: string, data: Buffer): Promise<string> {
    const absoluteRoot = resolve(this.rootDir);
    await mkdir(absoluteRoot, { recursive: true });
    const rawExtension = extname(originalName)
      .toLowerCase()
      .replace(/[^a-z0-9.]/g, '')
      .slice(0, 10);
    const safeExtension = storageExtensions.has(rawExtension) ? rawExtension : '';
    const key = `${randomUUID()}${safeExtension}`;
    await writeFile(resolve(absoluteRoot, key), data, { flag: 'wx', mode: 0o600 });
    return key;
  }

  private pathFor(key: string): string {
    if (!/^[a-f0-9-]{36}(\.[a-z0-9]{1,9})?$/.test(key)) throw new Error('Invalid storage key');
    return resolve(this.rootDir, key);
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.pathFor(key));
  }

  async discard(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }
}

async function requireCompany(
  repository: Repository,
  principal: Parameters<Repository['getCompany']>[0],
  companyId: string,
): Promise<void> {
  if (!(await repository.getCompany(principal, companyId))) throw notFound('企业');
}

export async function registerSourceRoutes(app: FastifyInstance, context: SourceRoutesContext): Promise<void> {
  const repository = context.repository;
  const base = '/api/v1/companies/:companyId/sources';

  app.get(base, { preHandler: authenticate }, async (request) => {
    const { companyId } = paramsSchema.parse(request.params);
    await requireCompany(repository, request.user, companyId);
    const items = await repository.listSources(request.user, companyId);
    const compact =
      typeof request.query === 'object' && request.query !== null && (request.query as Record<string, unknown>)['compact'] === '1';
    return {
      items: compact ? items.map(({ extractedText, ...source }) => ({ ...source, characters: extractedText?.length || 0 })) : items,
    };
  });

  app.post(`${base}/text`, { preHandler: requireRole(...writeRoles) }, async (request, reply) => {
    const { companyId } = paramsSchema.parse(request.params);
    await requireCompany(repository, request.user, companyId);
    const body = textSourceSchema.parse(request.body);
    const sha256 = createHash('sha256').update(body.text).digest('hex');
    const source = await repository.createSource(
      request.user,
      {
        companyId,
        kind: body.kind,
        title: body.title,
        mimeType: 'text/plain',
        sha256,
        extractedText: body.text,
        ...(body.sourceUrl ? { sourceUrl: body.sourceUrl } : {}),
      },
      chunkText(body.text),
    );
    await repository.appendAudit(request.user, {
      action: 'source.ingested',
      entityType: 'source_document',
      entityId: source.id,
      requestId: request.id,
      after: { companyId, title: source.title, sha256: source.sha256 },
    });
    return reply.code(201).send({ source });
  });

  app.post(`${base}/url`, { preHandler: requireRole(...writeRoles) }, async (request, reply) => {
    const { companyId } = paramsSchema.parse(request.params);
    await requireCompany(repository, request.user, companyId);
    const body = urlSourceSchema.parse(request.body);
    const fetched = await context.websiteSourceFetcher.fetch(body.url);
    const sha256 = createHash('sha256').update(`${fetched.canonicalUrl}\n${fetched.text}`).digest('hex');
    const source = await repository.createSource(
      request.user,
      {
        companyId,
        kind: 'website',
        title: body.title ?? fetched.title,
        sourceUrl: fetched.canonicalUrl,
        mimeType: 'text/html',
        sha256,
        extractedText: fetched.text,
        ...(fetched.warnings.length ? { parseWarnings: fetched.warnings } : {}),
      },
      chunkText(fetched.text),
    );
    await repository.appendAudit(request.user, {
      action: 'source.website_ingested',
      entityType: 'source_document',
      entityId: source.id,
      requestId: request.id,
      after: { companyId, title: source.title, sourceUrl: source.sourceUrl, sha256: source.sha256, warnings: fetched.warnings },
    });
    return reply.code(201).send({ source, parser: 'website', warnings: fetched.warnings });
  });

  app.post(`${base}/file`, { preHandler: requireRole(...writeRoles) }, async (request, reply) => {
    const { companyId } = paramsSchema.parse(request.params);
    await requireCompany(repository, request.user, companyId);
    let part: MultipartFile | undefined;
    try {
      part = await request.file({ limits: { fileSize: context.env.MAX_UPLOAD_BYTES ?? 25 * 1024 * 1024, files: 1 } });
    } catch (error) {
      const code = errorCode(error);
      if (code === 'FST_REQ_FILE_TOO_LARGE') throw new AppError(413, 'SOURCE_FILE_TOO_LARGE', '文件超过 25MB，请压缩或拆分后再导入');
      throw new AppError(400, 'SOURCE_MULTIPART_INVALID', '文件上传请求无法读取，请重新选择原文件后再试');
    }
    if (!part) throw new AppError(400, 'FILE_REQUIRED', '请选择一个文件');
    let data: Buffer;
    try {
      data = await part.toBuffer();
    } catch (error) {
      const code = errorCode(error);
      if (code === 'FST_REQ_FILE_TOO_LARGE') throw new AppError(413, 'SOURCE_FILE_TOO_LARGE', '文件超过 25MB，请压缩或拆分后再导入');
      throw new AppError(422, 'SOURCE_FILE_READ_FAILED', '文件读取失败，请确认文件没有被其他程序锁定且内容未损坏');
    }
    if (!data.length) throw new AppError(422, 'SOURCE_FILE_EMPTY', '文件内容为空，无法导入');
    const mimeType = part.mimetype.toLowerCase();
    let parsed: ParsedDocument;
    try {
      parsed = await parseDocument({ filename: part.filename, mimeType, data });
    } catch (error) {
      const code = errorCode(error);
      if (code === 'PDF_PASSWORD_PROTECTED') throw error;
      if (!['SOURCE_TEXT_TOO_SHORT', 'PDF_PARSE_FAILED', 'UNSUPPORTED_DOCUMENT_TYPE'].includes(code)) throw error;
      parsed = await context.sourceContentExtractor.extract({ filename: part.filename, mimeType, data });
    }
    const extractedText = parsed.text;
    const sha256 = createHash('sha256').update(data).digest('hex');
    let storageKey: string;
    try {
      storageKey = await context.storage.put(part.filename, data);
    } catch {
      throw new AppError(503, 'SOURCE_STORAGE_FAILED', '文件内容已解析，但保存原文件失败；请检查系统文件夹是否可写');
    }
    const source = await repository.createSource(
      request.user,
      {
        companyId,
        kind: 'other',
        title: part.filename,
        storageKey,
        mimeType,
        sha256,
        extractedText,
        ...(parsed.warnings.length ? { parseWarnings: parsed.warnings } : {}),
      },
      chunkText(extractedText),
    );
    await repository.appendAudit(request.user, {
      action: 'source.file_ingested',
      entityType: 'source_document',
      entityId: source.id,
      requestId: request.id,
      after: { companyId, title: source.title, sha256: source.sha256, storageKey, parser: parsed.parser, warnings: parsed.warnings },
    });
    return reply.code(201).send({ source, parser: parsed.parser, warnings: parsed.warnings });
  });

  app.get(`${base}/:sourceId/detail`, { preHandler: authenticate }, async (request) => {
    const { companyId } = paramsSchema.parse(request.params);
    await requireCompany(repository, request.user, companyId);
    const sourceId = String((request.params as Record<string, unknown>)['sourceId'] ?? '');
    const source = (await repository.listSources(request.user, companyId)).find((item) => item.id === sourceId);
    if (!source) throw notFound('资料');
    const { part } = z.object({ part: z.coerce.number().int().nonnegative().optional() }).parse(request.query);
    const passage =
      part === undefined
        ? undefined
        : (await repository.listSourceChunks(request.user, companyId)).find(
            (chunk) => chunk.sourceId === source.id && chunk.ordinal === part,
          );
    return { source, ...(passage ? { passage: { ordinal: passage.ordinal, content: passage.content } } : {}) };
  });

  app.get(`${base}/:sourceId/original`, { preHandler: authenticate }, async (request, reply) => {
    const { companyId } = paramsSchema.parse(request.params);
    await requireCompany(repository, request.user, companyId);
    const sourceId = String((request.params as Record<string, unknown>)['sourceId'] ?? '');
    const source = (await repository.listSources(request.user, companyId)).find((item) => item.id === sourceId);
    if (!source?.storageKey) throw notFound('原始文件');
    const bytes = await context.storage.get(source.storageKey);
    return reply
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(source.title))
      .type(source.mimeType || 'application/octet-stream')
      .send(bytes);
  });
}
