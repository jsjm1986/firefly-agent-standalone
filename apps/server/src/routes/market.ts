/**
 * 市场分析确定性端点 —— 逐行对齐旧系统 `market.js` 的只读维度：
 * - `GET /api/v1/companies/:companyId/market-analyses` 版本列表（id/version/scope/createdAt/modelMode/profileVersionId）；
 * - `GET /api/v1/companies/:companyId/market-analyses/:id` 详情（analysis + evidence + profileBasis + approvedAtRead）；
 * - `GET /api/v1/companies/:companyId/market-analyses/:id/export` 可打印 HTML 报告
 *   （渲染逻辑简化移植自旧前端 reports/marketReports.ts，见 market-report-html.ts）。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { authenticate } from '../auth/index.js';
import { buildMarketReportHtml, marketReportTypes, type MarketReportType } from './market-report-html.js';

const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);
const companyParams = z.object({ companyId: z.string().uuid() });
const versionParams = companyParams.extend({ id: z.string().uuid() });

const rec = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const records = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? (value as Array<Record<string, unknown>>) : []);

export type MarketRoutesContext = {
  repository: Repository;
};

export async function registerMarketRoutes(app: FastifyInstance, context: MarketRoutesContext): Promise<void> {
  const repository = context.repository;

  app.get('/api/v1/companies/:companyId/market-analyses', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    if (!(await repository.getCompany(request.user, companyId))) throw notFound('企业');
    const versions = await repository.listMarketAnalyses(request.user, companyId);
    return {
      items: versions.map(({ id, version, scope, createdAt, modelMode, profileVersionId }) => ({
        id,
        version,
        scope,
        createdAt,
        modelMode,
        profileVersionId,
      })),
    };
  });

  app.get('/api/v1/companies/:companyId/market-analyses/:id', { preHandler: authenticate }, async (request) => {
    const { companyId, id } = versionParams.parse(request.params);
    const analysis = await repository.getMarketAnalysis(request.user, companyId, id);
    if (!analysis) throw notFound('研究版本');
    const basis = await repository.getProfileVersion(request.user, companyId, analysis.profileVersionId);
    return {
      analysis,
      evidence: await repository.listMarketEvidence(request.user, id),
      profileBasis: basis,
      approvedAtRead: basis
        ? (await repository.listClaims(request.user, basis.id)).filter((claim) => claim.status === 'APPROVED').length
        : 0,
    };
  });

  // 可打印 HTML 导出：中文排版，含证据/国别数据/结论；type 查询参数对应旧前端五种报告。
  app.get('/api/v1/companies/:companyId/market-analyses/:id/export', { preHandler: authenticate }, async (request, reply) => {
    const { companyId, id } = versionParams.parse(request.params);
    const query = z
      .object({ type: z.enum(marketReportTypes as [MarketReportType, ...MarketReportType[]]).default('EXECUTIVE') })
      .parse(request.query ?? {});
    const company = await repository.getCompany(request.user, companyId);
    if (!company) throw notFound('企业');
    const analysis = await repository.getMarketAnalysis(request.user, companyId, id);
    if (!analysis) throw notFound('研究版本');
    const [evidence, basis] = await Promise.all([
      repository.listMarketEvidence(request.user, id),
      repository.getProfileVersion(request.user, companyId, analysis.profileVersionId),
    ]);
    const approvedAtRead = basis
      ? (await repository.listClaims(request.user, basis.id)).filter((claim) => claim.status === 'APPROVED').length
      : 0;
    const profile = rec(basis?.profile);
    const report = buildMarketReportHtml({
      type: query.type,
      companyName: company.displayName,
      companyLegalName: company.legalName,
      companyPositioning:
        typeof rec(profile['companyIdentity'])['businessNature'] === 'string'
          ? (rec(profile['companyIdentity'])['businessNature'] as string)
          : '',
      companySummary: typeof rec(profile['companySummary'])['zh'] === 'string' ? (rec(profile['companySummary'])['zh'] as string) : '',
      coreProducts: records(profile['coreProducts'])
        .map((item) => (typeof item['nameZh'] === 'string' ? item['nameZh'] : ''))
        .filter(Boolean),
      profileVersion: basis?.version ?? null,
      approvedClaimCount: approvedAtRead,
      reportVersion: analysis.version,
      modelMode: analysis.modelMode,
      scope: rec(analysis.scope),
      analysis: rec(analysis.analysis),
      evidence: evidence.map((item) => ({ ...item }) as Record<string, unknown>),
    });
    return (
      reply
        .header('Cache-Control', 'private, no-store')
        // 文件名含中文，按 RFC 5987 用 filename* 百分号编码（ASCII fallback 保兼容）。
        .header(
          'Content-Disposition',
          `inline; filename="market-report-V${analysis.version}.html"; filename*=UTF-8''${encodeURIComponent(report.filename)}`,
        )
        .type('text/html; charset=utf-8')
        .send(report.html)
    );
  });
}
