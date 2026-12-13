/**
 * 企业长期经营记忆管理路由（GET/POST/DELETE /api/v1/companies/:companyId/memory + Dreaming 手动触发）。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import type { ChatProvider, HarnessStore } from '@firefly/harness';
import type { Repository } from '../db/types.js';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';
import {
  COMPANY_MEMORY_CATEGORIES,
  consolidateCompanyMemoryDream,
  deleteCompanyMemoryItem,
  getCompanyMemory,
  getCompanyMemoryPromptInfo,
  saveCompanyMemoryItem,
  updateCompanyMemoryItem,
} from '../workflows/company-memory.js';

export type CompanyMemoryRouteDeps = {
  repository: Repository;
  harnessStore: HarnessStore;
  compactionProvider?: ChatProvider;
};

export async function registerCompanyMemoryRoutes(app: FastifyInstance, deps: CompanyMemoryRouteDeps): Promise<void> {
  const companyParam = z.object({ companyId: z.string().uuid() });

  app.get('/api/v1/companies/:companyId/memory', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    const company = await deps.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const snapshot = await getCompanyMemory(deps.repository, request.user, companyId);
    return { ...snapshot, promptInfo: getCompanyMemoryPromptInfo(snapshot) };
  });

  app.post('/api/v1/companies/:companyId/memory', { preHandler: requireRole(...writeRoles) }, async (request, reply) => {
    const { companyId } = companyParam.parse(request.params);
    const company = await deps.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const body = z
      .object({
        category: z.enum(COMPANY_MEMORY_CATEGORIES).optional(),
        content: z.string().trim().min(4, '请填写至少 4 个字的明确偏好或规则').max(180),
      })
      .parse(request.body ?? {});
    const saved = await saveCompanyMemoryItem(deps.repository, request.user, companyId, {
      ...(body.category ? { category: body.category } : {}),
      content: body.content,
      source: 'user',
    });
    if (!saved.item) throw new AppError(400, 'INVALID_MEMORY', '记忆内容不符合规范，请换一句简明业务规则');
    return reply.code(201).send({ ...saved, promptInfo: getCompanyMemoryPromptInfo(saved.snapshot) });
  });

  app.put('/api/v1/companies/:companyId/memory/:itemId', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, itemId } = z.object({ companyId: z.string().uuid(), itemId: z.string().min(1) }).parse(request.params);
    const company = await deps.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const body = z
      .object({
        category: z.enum(COMPANY_MEMORY_CATEGORIES).optional(),
        content: z.string().trim().min(4, '请填写至少 4 个字的明确规则').max(180).optional(),
      })
      .parse(request.body ?? {});
    const res = await updateCompanyMemoryItem(deps.repository, request.user, companyId, itemId, body);
    if (!res.item) throw new AppError(404, 'MEMORY_NOT_FOUND', '未找到该条记忆或内容不符合规范');
    return { ...res, promptInfo: getCompanyMemoryPromptInfo(res.snapshot) };
  });

  app.delete('/api/v1/companies/:companyId/memory/:itemId', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId, itemId } = z.object({ companyId: z.string().uuid(), itemId: z.string().min(1) }).parse(request.params);
    const company = await deps.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    return deleteCompanyMemoryItem(deps.repository, request.user, companyId, itemId);
  });

  app.post('/api/v1/companies/:companyId/memory/dream', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    const company = await deps.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const result = await consolidateCompanyMemoryDream(
      deps.repository,
      request.user,
      companyId,
      deps.harnessStore,
      deps.compactionProvider,
    );
    const snapshot = await getCompanyMemory(deps.repository, request.user, companyId);
    return {
      ok: true,
      ...result,
      snapshot,
      promptInfo: getCompanyMemoryPromptInfo(snapshot),
      message:
        result.added > 0
          ? `已完成对话记忆整理：新增 ${result.added} 条长期偏好（共 ${result.total} 条）`
          : `已完成对话记忆整理：当前共 ${result.total} 条有效偏好，无新增项`,
    };
  });
}
