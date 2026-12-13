/**
 * 私有案例影像 —— 逐行对齐旧系统 `company-media.js` 三端点：
 * - `GET …/company-media` 清单（仅私有案例空间可见，其他人空数组）；
 * - `GET …/company-media/:hash/open` 签发 20 分钟有效的 HMAC 短时链接；
 * - `GET …/company-media/:hash/file` 凭签名直开（无会话要求），支持 Range 分段流式播放。
 *
 * 影像元数据来自 domain `companyMedia`（anbo-case.json media 记录，可用 FIREFLY_CASE_DATA_FILE 覆盖）；
 * 原始文件目录取 FIREFLY_CASE_ORIGINALS，缺省为模块旁 case-originals/（与旧系统一致，
 * 公开仓库不含原始影像，仅私有部署挂载）。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { companyMedia, isAnboSpace, privateCase } from '@firefly/domain';
import type { Repository } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { authenticate } from '../auth/index.js';

const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);

interface CompanyMediaItem {
  category: string;
  title: string;
  url: string;
  source_page: string;
  hash: string;
  preview: string;
  file: string;
  size: number;
}

const items = companyMedia as unknown as CompanyMediaItem[];
const byHash = new Map(items.map((item) => [item.hash, item] as const));
const localFolder = (): string =>
  process.env['FIREFLY_CASE_ORIGINALS'] || resolve(process.cwd(), 'packages/domain/src/demo/case-originals');

function byteRange(header: string, size: number): { start: number; end: number } | null | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && start < size ? { start, end } : null;
}

export type CompanyMediaContext = {
  env: ServerEnv;
  repository: Repository;
};

export async function registerCompanyMediaRoutes(app: FastifyInstance, context: CompanyMediaContext): Promise<void> {
  const repository = context.repository;
  const sign = (company: string, hash: string, expires: number): string =>
    createHmac('sha256', context.env.JWT_SECRET)
      .update(['company-media-v1', company, hash, String(expires)].join('\n'))
      .digest('hex');

  async function allowed(request: FastifyRequest): Promise<boolean> {
    if (!privateCase(request.user)) return false;
    const { companyId } = z.object({ companyId: z.string().uuid() }).parse(request.params);
    return isAnboSpace(request.user, await repository.getCompany(request.user, companyId));
  }

  app.get('/api/v1/companies/:companyId/company-media', { preHandler: authenticate }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return {
      items: (await allowed(request))
        ? items.map(({ category, title, url, source_page, hash, preview }) => ({ category, title, url, source_page, hash, preview }))
        : [],
    };
  });

  app.get('/api/v1/companies/:companyId/company-media/:hash/open', { preHandler: authenticate }, async (request, reply) => {
    const { companyId, hash } = z.object({ companyId: z.string().uuid(), hash: z.string().min(1).max(128) }).parse(request.params);
    if (!(await allowed(request)) || !byHash.has(hash)) throw notFound('影像');
    const expires = Math.floor(Date.now() / 1000) + 1200;
    const href =
      '/api/v1/companies/' +
      companyId +
      '/company-media/' +
      hash +
      '/file?expires=' +
      expires +
      '&signature=' +
      sign(companyId, hash, expires);
    return reply.header('Cache-Control', 'private, no-store').send({ href });
  });

  // 播放器直接按字节范围请求；短时签名链接本身即授权（无 authenticate，对齐旧系统）。
  app.get('/api/v1/companies/:companyId/company-media/:hash/file', async (request, reply) => {
    const { companyId, hash } = z.object({ companyId: z.string().uuid(), hash: z.string().min(1).max(128) }).parse(request.params);
    // 宽松解析后由下方手工校验统一判 404（旧系统语义：签名错漏即「不存在」，绝不泄漏 400 校验细节）。
    const { expires, signature } = z
      .object({ expires: z.unknown().optional(), signature: z.unknown().optional() })
      .parse(request.query ?? {});
    const now = Math.floor(Date.now() / 1000);
    const item = byHash.get(hash);
    const expected = typeof expires === 'string' && /^\d{10}$/.test(expires) ? sign(companyId, hash, Number(expires)) : '';
    if (
      !item ||
      typeof expires !== 'string' ||
      !/^\d{10}$/.test(expires) ||
      Number(expires) <= now ||
      Number(expires) > now + 1200 ||
      typeof signature !== 'string' ||
      !/^[0-9a-f]{64}$/.test(signature) ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    ) {
      throw notFound('影像');
    }
    reply
      .header('Cache-Control', 'private, no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('Accept-Ranges', 'bytes')
      .type(item.category === 'Video' ? 'video/mp4' : 'image/jpeg');
    const range = typeof request.headers.range === 'string' ? byteRange(request.headers.range, item.size) : undefined;
    if (range === null)
      return reply
        .code(416)
        .header('Content-Range', 'bytes */' + item.size)
        .send();
    if (range) reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${item.size}`);
    reply.header('Content-Length', range ? range.end - range.start + 1 : item.size);
    return reply.send(createReadStream(resolve(localFolder(), item.file), range ? { start: range.start, end: range.end } : undefined));
  });
}
