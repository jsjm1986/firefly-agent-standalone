/**
 * 企业专属「给 AI 用的产品作业说明书」管理路由：
 * - GET  /api/v1/companies/:companyId/product-specs              获取全部主营产品的 AI 作业说明书（自动生成即时基线）
 * - POST /api/v1/companies/:companyId/product-specs/compile      AI 深度编译单个或全部产品说明书（保留用户锁定字段）
 * - PUT  /api/v1/companies/:companyId/product-specs              手工修订并锁定字段（排除词/红线/动态规格等）
 * - GET  /api/v1/companies/:companyId/product-specs/prompt-preview 预览喂给大模型的精确结构化文本
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, productAiSpecPatchSchema } from '@firefly/shared';
import type { ChatProvider } from '@firefly/harness';
import type { Repository } from '../db/types.js';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';
import {
  compileAllProductAiSpecs,
  compileProductAiSpec,
  formatProductSpecsForAiPrompt,
  formatSingleProductSpecForAi,
  listProductAiSpecs,
  updateProductAiSpec,
} from '../workflows/product-ai-spec.js';
import { normalizedFactText } from '../db/profile-facts.js';

export type ProductSpecRouteDeps = {
  repository: Repository;
  chatProvider?: ChatProvider;
};

export async function registerProductSpecRoutes(app: FastifyInstance, deps: ProductSpecRouteDeps): Promise<void> {
  const companyParam = z.object({ companyId: z.string().uuid() });

  app.get('/api/v1/companies/:companyId/product-specs', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    const company = await deps.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    return listProductAiSpecs(deps.repository, request.user, companyId);
  });

  app.post('/api/v1/companies/:companyId/product-specs/compile', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    const company = await deps.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const body = z
      .object({
        productName: z.string().trim().min(1).max(160).optional(),
        all: z.boolean().optional(),
      })
      .parse(request.body ?? {});

    if (body.productName && !body.all) {
      const spec = await compileProductAiSpec(deps, request.user, companyId, body.productName);
      const list = await listProductAiSpecs(deps.repository, request.user, companyId);
      return {
        ok: true,
        spec,
        specs: list.specs,
        message: `已完成「${spec.productName}」AI 说明书编译（就绪度 ${spec.readiness.score} 分）`,
      };
    }

    const compiled = await compileAllProductAiSpecs(deps, request.user, companyId);
    const list = await listProductAiSpecs(deps.repository, request.user, companyId);
    return {
      ok: true,
      compiledCount: compiled.length,
      specs: list.specs,
      message: `已完成 ${compiled.length} 条产品线的 AI 说明书编译`,
    };
  });

  app.put('/api/v1/companies/:companyId/product-specs', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    const company = await deps.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const patch = productAiSpecPatchSchema.parse(request.body ?? {});
    const spec = await updateProductAiSpec(deps.repository, request.user, companyId, patch);
    const list = await listProductAiSpecs(deps.repository, request.user, companyId);
    return { ok: true, spec, specs: list.specs, message: `已保存「${spec.productName}」AI 说明书修订` };
  });

  app.get('/api/v1/companies/:companyId/product-specs/prompt-preview', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParam.parse(request.params);
    const company = await deps.repository.getCompany(request.user, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');
    const query = z.object({ product: z.string().trim().optional() }).parse(request.query ?? {});
    const { specs } = await listProductAiSpecs(deps.repository, request.user, companyId);
    if (query.product) {
      const target = specs.find((s) => s.productKey === normalizedFactText(query.product!));
      if (!target) throw new AppError(404, 'PRODUCT_SPEC_NOT_FOUND', '未找到指定产品的 AI 说明书');
      return { productName: target.productName, aiPromptText: formatSingleProductSpecForAi(target) };
    }
    return { aiPromptText: formatProductSpecsForAiPrompt(specs) };
  });
}
