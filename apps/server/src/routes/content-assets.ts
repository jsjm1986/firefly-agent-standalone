/**
 * 内容素材确定性 API（multipart 上传 / 列表 / 原文下载）。
 * 语义逐行对齐旧系统 routes/content.js：双确认头、MIME 白名单、UUID 存储与中文错误。
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import '@fastify/multipart';
import type { MultipartFile } from '@fastify/multipart';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';
import type { UploadStorage } from './sources.js';

export type ContentAssetRoutesContext = {
  env: ServerEnv;
  repository: Repository;
  storage: UploadStorage;
};

const companyParams = z.object({ companyId: z.string().uuid() });
const assetParams = z.object({ assetId: z.string().uuid() });
const allowedTypes: Map<string, string> = new Map([
  ['image/jpeg', 'IMAGE'],
  ['image/png', 'IMAGE'],
  ['image/webp', 'IMAGE'],
  ['video/mp4', 'VIDEO'],
  ['video/webm', 'VIDEO'],
  ['application/pdf', 'DOCUMENT'],
  ['text/plain', 'DOCUMENT'],
]);
const multipartErrorCode = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : '';
const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);

/**
 * HTTP 头值按 latin1 解码进入 Node，客户端若以 UTF-8 字节发送中文描述会变成乱码。
 * 判别：线上 latin1 解码产物字符必在 U+0000–U+00FF；含更高字符说明是进程内直传
 * （测试注入等），原样保留。其余情况仅当字节序列构成合法 UTF-8（可无损回编）才恢复，
 * 避免误伤真 latin1 文本（如 café 的字节不是合法 UTF-8，自然直通）。
 */
function recoverHeaderText(value: string): string {
  if (!value || !/[^\x00-\x7F]/.test(value)) return value;
  if (/[^\x00-\xFF]/.test(value)) return value;
  const bytes = Buffer.from(value, 'latin1');
  const recovered = bytes.toString('utf8');
  return Buffer.from(recovered, 'utf8').equals(bytes) ? recovered : value;
}

async function requireCompany(
  repository: Repository,
  principal: Parameters<Repository['getCompany']>[0],
  companyId: string,
): Promise<void> {
  if (!(await repository.getCompany(principal, companyId))) throw notFound('企业');
}

export async function registerContentAssetRoutes(app: FastifyInstance, context: ContentAssetRoutesContext): Promise<void> {
  const repository = context.repository;

  app.get('/api/v1/companies/:companyId/content-assets', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(repository, request.user, companyId);
    return { items: await repository.listContentAssets(request.user, companyId) };
  });

  app.post('/api/v1/companies/:companyId/content-assets/file', { preHandler: requireRole(...writeRoles) }, async (request, reply) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(repository, request.user, companyId);
    if (request.headers['x-content-rights-confirmed'] !== 'true' || request.headers['x-content-public-approved'] !== 'true') {
      throw new AppError(409, 'CONTENT_RIGHTS_REQUIRED', '上传前必须确认素材版权和可公开范围');
    }
    let part: MultipartFile | undefined;
    try {
      part = await request.file({ limits: { fileSize: context.env.MAX_UPLOAD_BYTES, files: 1 } });
    } catch (error) {
      if (multipartErrorCode(error) === 'FST_REQ_FILE_TOO_LARGE')
        throw new AppError(413, 'CONTENT_FILE_TOO_LARGE', '素材文件超过大小限制，请压缩后再上传');
      throw new AppError(400, 'CONTENT_MULTIPART_INVALID', '素材上传请求无法读取，请重新选择文件');
    }
    if (!part) throw new AppError(400, 'FILE_REQUIRED', '请选择素材文件');
    const mimeType = part.mimetype.toLowerCase();
    const type = allowedTypes.get(mimeType);
    if (!type) throw new AppError(415, 'CONTENT_TYPE_UNSUPPORTED', '仅支持 JPG、PNG、WebP、MP4、WebM、PDF 或 TXT 素材');
    let data: Buffer;
    try {
      data = await part.toBuffer();
    } catch (error) {
      if (multipartErrorCode(error) === 'FST_REQ_FILE_TOO_LARGE')
        throw new AppError(413, 'CONTENT_FILE_TOO_LARGE', '素材文件超过大小限制，请压缩后再上传');
      throw new AppError(422, 'CONTENT_FILE_READ_FAILED', '素材文件读取失败，请重新选择文件');
    }
    const sha256 = createHash('sha256').update(data).digest('hex');
    let storageKey: string;
    try {
      storageKey = await context.storage.put(part.filename, data);
    } catch {
      throw new AppError(503, 'CONTENT_STORAGE_FAILED', '素材文件保存失败，请稍后重试');
    }
    const asset = await repository.createContentAsset(request.user, {
      companyId,
      type,
      originalName: part.filename,
      mimeType,
      storageKey,
      sha256,
      sizeBytes: data.length,
      description: recoverHeaderText(String(request.headers['x-content-description'] ?? '')).slice(0, 500),
      rightsConfirmed: true,
      publicApproved: true,
    });
    await repository.appendAudit(request.user, {
      action: 'content_asset.ingested',
      entityType: 'content_asset',
      entityId: asset.id,
      requestId: request.id,
      after: { companyId, type, mimeType, sizeBytes: data.length, rightsConfirmed: true, publicApproved: true },
    });
    return reply.code(201).send({ asset });
  });

  app.get('/api/v1/content-assets/:assetId/file', { preHandler: authenticate }, async (request, reply) => {
    const { assetId } = assetParams.parse(request.params);
    const asset = await repository.getContentAsset(request.user, assetId);
    if (!asset) throw notFound('内容素材');
    let data: Buffer;
    try {
      data = await context.storage.get(asset.storageKey);
    } catch {
      throw notFound('素材文件');
    }
    const fallback = asset.originalName.replace(/[^\x20-\x7e]|["\\]/g, '_');
    const encoded = encodeURIComponent(asset.originalName).replace(
      /['()*]/g,
      (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase(),
    );
    return reply
      .type(asset.mimeType || 'application/octet-stream')
      .header('content-disposition', `inline; filename="${fallback}"; filename*=UTF-8''${encoded}`)
      .send(data);
  });
}
