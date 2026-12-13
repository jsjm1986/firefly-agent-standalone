/**
 * 企业外贸能力诊断评估 REST API（四川贸产融合政企定制版 · 六力模型）。
 *
 * - GET  /api/v1/companies/:companyId/trade-assessment                     读取最新评估、历史版本、8 题补充快答与行业配置
 * - POST /api/v1/companies/:companyId/trade-assessment/run                 立即执行一轮外贸能力评估并生成新版本快照
 * - PUT  /api/v1/companies/:companyId/trade-assessment/supplement          保存 8 题补充快答（可选 rerun=true 立即重算升级）
 * - GET  /api/v1/companies/:companyId/trade-assessment/:assessmentId/export 导出 A4 可打印《一企一档》正式中文 HTML/PDF 报告
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, SICHUAN_INDUSTRY_CODES, tradeAssessmentSupplementSchema } from '@firefly/shared';
import type { ChatProvider } from '@firefly/harness';
import { authenticate, requireRole } from '../auth/index.js';
import type { ServerEnv } from '../env.js';
import type { Repository } from '../db/types.js';
import {
  getTradeAssessmentState,
  listTradeAssessments,
  runTradeCapabilityAssessment,
  saveTradeAssessmentSupplement,
} from '../workflows/trade-assessment.js';
import { buildTradeAssessmentReportHtml } from './trade-assessment-report.js';

const companyParams = z.object({ companyId: z.string().uuid() });
const reportParams = companyParams.extend({ assessmentId: z.string().uuid() });

const runBodySchema = z.object({
  industry: z.enum(SICHUAN_INDUSTRY_CODES).optional(),
  supplement: tradeAssessmentSupplementSchema.optional(),
});

const supplementBodySchema = tradeAssessmentSupplementSchema.extend({
  rerun: z.boolean().optional().default(false),
});

export type TradeAssessmentRoutesContext = {
  env: ServerEnv;
  repository: Repository;
  chatProvider?: ChatProvider;
};

export async function registerTradeAssessmentRoutes(app: FastifyInstance, context: TradeAssessmentRoutesContext): Promise<void> {
  const { repository: repo, env, chatProvider } = context;
  const write = requireRole('OWNER', 'ADMIN', 'OPERATOR');

  const requireCompany = async (p: Parameters<typeof repo.getCompany>[0], companyId: string) => {
    const company = await repo.getCompany(p, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '未找到可访问的企业');
    return company;
  };

  app.get('/api/v1/companies/:companyId/trade-assessment', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    return getTradeAssessmentState(repo, request.user, companyId);
  });

  app.post('/api/v1/companies/:companyId/trade-assessment/run', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = runBodySchema.parse(request.body ?? {});
    const res = await runTradeCapabilityAssessment(
      { env, repository: repo, ...(chatProvider ? { chatProvider } : {}) },
      request.user,
      companyId,
      {
        ...(body.industry ? { industry: body.industry } : {}),
        ...(body.supplement ? { supplement: body.supplement } : {}),
      },
    );
    return res;
  });

  app.put('/api/v1/companies/:companyId/trade-assessment/supplement', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const { rerun, ...patch } = supplementBodySchema.parse(request.body ?? {});
    const supplement = await saveTradeAssessmentSupplement(repo, request.user, companyId, patch);
    if (rerun) {
      return runTradeCapabilityAssessment({ env, repository: repo, ...(chatProvider ? { chatProvider } : {}) }, request.user, companyId);
    }
    const state = await getTradeAssessmentState(repo, request.user, companyId);
    return { ...state, supplement };
  });

  app.get('/api/v1/companies/:companyId/trade-assessment/:assessmentId/export', { preHandler: authenticate }, async (request, reply) => {
    const { companyId, assessmentId } = reportParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const versions = await listTradeAssessments(repo, request.user, companyId);
    const target = versions.find((v) => v.id === assessmentId);
    if (!target) throw new AppError(404, 'ASSESSMENT_NOT_FOUND', '未找到指定版本的外贸能力评估报告');
    const html = buildTradeAssessmentReportHtml(target);
    const filename = encodeURIComponent(`${target.companyName}-外贸能力诊断报告-V${target.version}.html`);
    return reply.type('text/html; charset=utf-8').header('content-disposition', `inline; filename*=UTF-8''${filename}`).send(html);
  });
}
