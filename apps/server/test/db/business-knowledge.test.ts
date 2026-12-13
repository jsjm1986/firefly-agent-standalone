import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { FakeModelGateway, providerOutputError, type ProcurementNotice } from '@firefly/domain';
import { buildServer, type BuiltServer } from '../../src/server.js';
import { testEnv } from '../../src/env.js';
import type { LeadCompany, MarketAnalysis, Principal } from '../../src/db/types.js';
import { assertCurrentClaimBasis, loadBusinessClaims } from '../../src/db/profile-facts.js';
import { createServerTools } from '../../src/tools/index.js';
import { auth, registerUser } from '../helpers/app.js';

const databaseUrl = process.env.DATABASE_URL ?? 'postgres://firefly:firefly@127.0.0.1:5433/firefly_test';
const probe = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 1000 });
const reachable = await probe.query('SELECT 1').then(
  () => true,
  () => false,
);
await probe.end();
const productA = '玻璃绝缘子';
const productB = '复合绝缘子';
const initialCertificate = '旧认证文件证明玻璃绝缘子适用于输电场景。';
const updatedCertificate = '新认证明确覆盖玻璃绝缘子在沿海输电项目的应用。';
const factsB = '复合绝缘子适用于配网应用，有单独的工艺和技术资料。';

class ProductGateway extends FakeModelGateway {
  scopes: Array<Record<string, unknown>> = [];
  override async generateEnterpriseProfile(input: Parameters<FakeModelGateway['generateEnterpriseProfile']>[0]) {
    const model = await super.generateEnterpriseProfile(input);
    const hasUpdate = input.sources.some((item) => item.extractedText.includes(updatedCertificate));
    const items = [
      { product: productA, excerpt: hasUpdate ? updatedCertificate : initialCertificate, factKey: '认证覆盖' },
      { product: productB, excerpt: factsB, factKey: '应用范围' },
    ];
    return {
      ...model,
      claims: items.map(({ product, excerpt, factKey }) => ({
        category: 'PRODUCT',
        claimText: excerpt,
        product,
        factKey,
        confidence: 0.99,
        sensitive: true,
        evidenceSourceId: input.sources.find((item) => item.extractedText.includes(excerpt))?.id,
        evidenceExcerpt: excerpt,
        expiresOn: '2099-12-31',
      })),
    };
  }
  override async discoverBuyers(input: Parameters<FakeModelGateway['discoverBuyers']>[0]) {
    const criteria = input.criteria ?? {};
    this.scopes.push(criteria);
    const lead = (name: string, domain: string, buyerType: string, fitScore: number) => ({
      legalName: name,
      dedupeKey: domain,
      domain,
      countryCode: 'BR',
      buyerType,
      fitScore,
      intentScore: 78,
      reachabilityScore: 72,
      profile: { businessSummary: '测试用采购证据', sourceType: 'FIXTURE' },
      evidence: [
        {
          evidenceType: 'COMPANY',
          claim: '测试用采购公告',
          sourceUrl: `https://${domain}/procurement`,
          sourceTitle: '采购公告',
          publishedAt: '2019',
          sourceTier: 'PRIMARY',
          confidence: 0.9,
        },
      ],
      contacts: [
        {
          fullName: 'Alex Buyer',
          jobTitle: 'Buyer',
          email: `buyer@${domain}`,
          linkedinUrl: null,
          facebookUrl: null,
          whatsapp: null,
          sourceUrl: `https://${domain}/team`,
          sourceExcerpt: `Alex Buyer, Buyer, buyer@${domain}`,
          verificationStatus: 'PUBLIC_SOURCE',
        },
      ],
    });
    return {
      provider: 'fixture',
      model: 'fixture',
      mode: 'live',
      leads: [
        lead('Grid Buyer', 'grid-buyer.example', '输电承包商', criteria['product'] === productA ? 94 : 55),
        lead('Utility Buyer', 'utility-buyer.example', '电网运营商', 83),
      ],
    };
  }
}

describe.skipIf(!reachable)('企业事实与买家证据链 PostgreSQL 回归', () => {
  it('两条产品线的 ZIP 补传、差异复核、批次来源和获客回馈独立生效', async () => {
    const uploadDir = await mkdtemp(join(tmpdir(), 'firefly-business-test-'));
    const gateway = new ProductGateway();
    let app: BuiltServer | undefined;
    try {
      app = await buildServer({ env: testEnv({ DATABASE_URL: databaseUrl, UPLOAD_DIR: uploadDir }), modelGateway: gateway });
      const server = app;
      const repository = server.repository;
      const user = await registerUser(server, `profile-business-${randomUUID()}@example.com`);
      const principal = { ...user.principal, role: 'OWNER' } satisfies Principal;
      const headers = auth(user.token);
      const thread = (await server.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} })).json().thread;
      const base = `/api/v1/threads/${thread.id}/materials`;
      const upload = async (files: Record<string, string>, target: unknown) => {
        const zip = zipSync(Object.fromEntries(Object.entries(files).map(([key, value]) => [key, Buffer.from(value)])));
        const boundary = randomUUID();
        const payload = Buffer.concat([
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="factory.zip"\r\nContent-Type: application/zip\r\n\r\n`,
          ),
          Buffer.from(zip),
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        const response = await server.inject({
          method: 'POST',
          url: base,
          headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
          payload,
        });
        expect(response.statusCode, response.body).toBe(202);
        const url = `${base}/${response.json().runId}`;
        const view = async () => (await server.inject({ url, headers })).json();
        const pending = await vi.waitFor(
          async () => {
            const item = await view();
            expect(item.status).toBe('waiting');
            return item;
          },
          { timeout: 8_000, interval: 100 },
        );
        const confirmed = await server.inject({
          method: 'POST',
          url: `${url}/confirm`,
          headers,
          payload: { target, revision: pending.review.revision },
        });
        expect(confirmed.statusCode, confirmed.body).toBe(202);
        return vi.waitFor(
          async () => {
            const item = await view();
            expect(item.status, item.error).toBe('completed');
            return item;
          },
          { timeout: 8_000, interval: 100 },
        );
      };
      expect(thread.companyId).toBe(user.company.id);
      const initial = await upload({ 'a.txt': initialCertificate, 'b.txt': factsB }, { type: 'existing', companyId: user.company.id });
      expect(initial.companyId).toBe(user.company.id);
      expect(await repository.listCompanies(principal)).toHaveLength(1);
      const companyId = initial.companyId;
      const resolveAction = (action: string, payload: Record<string, unknown>) =>
        server.inject({ method: 'POST', url: '/api/v1/ui-actions', headers, payload: { action, payload, threadId: thread.id } });
      const v1 = (await repository.getLatestProfile(principal, companyId))!;
      const originals = await repository.listClaims(principal, v1.id);
      for (const claim of originals) expect((await resolveAction('approve-claim', { claimId: claim.id })).statusCode).toBe(200);
      const run = async (workflow: string, values: Record<string, unknown>) => {
        const { runId } = await server.workflowRunner.startWorkflow(
          workflow,
          { companyId, userId: principal.userId, ...values },
          { tenantId: principal.tenantId },
        );
        return vi.waitFor(
          async () => {
            const snapshot = await server.workflowRunner.queryRun(runId);
            expect(['completed', 'failed']).toContain(snapshot.status);
            return snapshot;
          },
          { timeout: 10_000, interval: 100 },
        );
      };
      const selectReport = async (product: string) => {
        const snapshot = await run('market_research', {
          scope: {
            product,
            countries: ['BR'],
            buyerSegments: ['输电承包商', '电网运营商'],
            applications: ['线路项目'],
          },
        });
        expect(snapshot.status, snapshot.error ?? '').toBe('completed');
        const { analysis } = snapshot.output as { analysis: MarketAnalysis };
        const selected = await resolveAction('select-markets', {
          reportId: analysis.id,
          reportVersion: analysis.version,
          countryCodes: ['BR'],
        });
        expect(selected.statusCode, selected.body).toBe(200);
        return analysis.id;
      };
      const prepare = async (product?: string, reportId?: string) =>
        run('buyer_development', { product, reportId, countryCode: 'BR', application: '线路项目', targetCount: 2 });
      type BuyerResult = { analysis: MarketAnalysis; job: { id: string }; leads: LeadCompany[]; reusedReport: boolean };
      const output = (snapshot: Awaited<ReturnType<typeof run>>) => {
        expect(snapshot.status, snapshot.error ?? '').toBe('completed');
        return snapshot.output as BuyerResult;
      };
      expect((await prepare()).error).toContain('请先在市场报告中选定');
      await selectReport(productA);
      await selectReport(productB);
      const firstA = output(await prepare(productA));
      const firstB = output(await prepare(productB));
      expect(firstA.leads[0]?.id).toBe(firstB.leads[0]?.id);
      expect(firstA.leads[0]?.fitScore).toBe(94);
      expect(firstB.leads[0]?.fitScore).toBe(55);
      expect((await repository.listDiscoveryLeads(principal, firstA.job.id))[0]?.fitScore).toBe(94);
      expect(firstA.leads[0]?.contacts[0]?.sourceUrl).toContain('/team');

      await upload({ 'new-certificate-a.txt': updatedCertificate }, { type: 'existing', companyId });
      const v2 = (await repository.getLatestProfile(principal, companyId))!;
      const changes = await repository.listClaims(principal, v2.id);
      const pending = changes.filter((claim) => claim.status === 'DRAFT');
      expect(pending).toHaveLength(1);
      const certificate = pending[0]!;
      expect(certificate).toMatchObject({
        product: productA,
        evidenceExcerpt: updatedCertificate,
        evidenceOrdinal: 0,
        expiresOn: '2099-12-31',
      });
      expect(changes.find((claim) => claim.product === productB)?.inheritedFrom).toBeTruthy();
      expect((await loadBusinessClaims(repository, principal, companyId, productA)).map((claim) => claim.claimText)).toEqual([
        initialCertificate,
      ]);
      expect(output(await prepare(productB)).analysis.id).toBe(firstB.analysis.id);
      expect(output(await prepare(productA)).analysis.id).toBe(firstA.analysis.id);
      const passage = await server.inject({
        url: `/api/v1/companies/${companyId}/sources/${certificate.evidenceSourceId}/detail?part=0`,
        headers,
      });
      expect(passage.json().passage).toMatchObject({ content: updatedCertificate, ordinal: 0 });
      const decision = await resolveAction('approve-claim', { claimId: certificate.id });
      expect(decision.statusCode, decision.body).toBe(200);
      expect(decision.json().data.impact.reports).toEqual([{ id: firstA.analysis.id, version: firstA.analysis.version }]);
      const stale = await prepare(productA, firstA.analysis.id);
      expect(stale.status).toBe('failed');
      expect(stale.error).toContain('依据已变化');
      await expect(
        assertCurrentClaimBasis(repository, principal, companyId, [originals.find((claim) => claim.product === productA)!.id]),
      ).rejects.toMatchObject({ code: 'DRAFT_EVIDENCE_CHANGED' });
      await expect(
        assertCurrentClaimBasis(repository, principal, companyId, [originals.find((claim) => claim.product === productB)!.id]),
      ).resolves.toBeUndefined();

      await selectReport(productA);
      const latestA = output(await prepare(productA));
      expect(latestA.analysis.id).not.toBe(firstA.analysis.id);
      const lead = latestA.leads[0]!;
      const imported = await resolveAction('import-leads', { jobId: firstA.job.id, leadIds: [lead.id] });
      expect(imported.statusCode, imported.body).toBe(200);
      expect(imported.json().data.customers[0].profile.researchOrigins).toEqual([
        expect.objectContaining({ jobId: firstA.job.id, product: productA }),
      ]);
      const noMatch = await resolveAction('record-buyer-outcome', {
        jobId: latestA.job.id,
        leadId: lead.id,
        outcome: 'NO_FIT',
        note: '本产品与项目规格不同',
      });
      expect(noMatch.statusCode, noMatch.body).toBe(200);
      expect(output(await prepare(productA)).leads.map((item) => item.id)).not.toContain(lead.id);
      expect(output(await prepare(productB)).leads.map((item) => item.id)).toContain(lead.id);
      expect(gateway.scopes.some((scope) => Array.isArray(scope['verifiedOutcomes']))).toBe(true);

      const review = await repository.createReviewSnapshot(principal, {
        companyId,
        periodStart: '2026-01-01T00:00:00Z',
        periodEnd: '2026-04-01T00:00:00Z',
        metrics: {},
        buyerSegments: [],
        channelPerformance: [],
        stageLosses: [],
        executiveConclusion: '范围优化',
        limitations: [],
        modelProvider: 'fixture',
        modelName: 'fixture',
        modelMode: 'live',
        actions: [{ area: 'ACQUISITION', title: '减少误判', detail: '该产品不再找输电承包商', expectedEffect: '减少误判' }],
      });
      const action = review.actions[0]!;
      await repository.decideReviewAction(principal, action.id, 'APPLIED');
      const tool = createServerTools().find(({ name }) => name === 'apply_buyer_strategy')!;
      await tool.execute(
        { principal, companyId, repository, env: testEnv(), workflowRunner: server.workflowRunner, modelGateway: gateway },
        {
          reviewId: review.review.id,
          actionId: action.id,
          product: productB,
          countryCode: 'BR',
          preferBuyerTypes: [],
          excludeBuyerTypes: ['输电承包商'],
        },
      );
      const improved = output(await prepare(productB));
      expect(improved.leads.map((item) => item.buyerType)).toEqual(['电网运营商']);
      expect(gateway.scopes.at(-1)?.['buyerStrategy']).toMatchObject([{ product: productB, countryCode: 'BR' }]);
    } finally {
      await app?.close();
      await rm(uploadDir, { recursive: true, force: true });
    }
  }, 35_000);

  it('独立公开采购补充同一市场，保留旧买家，模型失败仍可使用公告', async () => {
    const notices: ProcurementNotice[] = [
      {
        id: 'notice-1',
        provider: 'PNCP',
        countryCode: 'BR',
        buyerName: 'Grid Buyer',
        publishedAt: '2026-11-01',
        checkedAt: '2026-12-11T01:00:00Z',
        stage: 'NOTICE',
        relevance: 'PRODUCT',
        title: '采购公告一',
        sourceUrl: 'https://pncp.gov.br/app/editais/11111111000111/2026/1',
        sourceExcerpt: '公开采购原文中列出了复合绝缘子。',
      },
      {
        id: 'notice-2',
        provider: 'PNCP',
        countryCode: 'BR',
        buyerName: 'Independent Buyer',
        publishedAt: '2026-11-01',
        checkedAt: '2026-12-11T01:00:00Z',
        stage: 'RESULT',
        relevance: 'PRODUCT',
        title: '采购结果二',
        sourceUrl: 'https://pncp.gov.br/app/editais/22222222000122/2026/2',
        sourceExcerpt: '历史采购结果列出了复合绝缘子。',
      },
      {
        id: 'notice-3',
        provider: 'PNCP',
        countryCode: 'BR',
        buyerName: 'Category Only',
        publishedAt: '2026-11-01',
        checkedAt: '2026-12-11T01:00:00Z',
        stage: 'NOTICE',
        relevance: 'CATEGORY',
        title: '同类公告三',
        sourceUrl: 'https://pncp.gov.br/app/editais/33333333000133/2026/3',
        sourceExcerpt: '公开采购线路配套器材。',
      },
    ];
    class CombinedGateway extends ProductGateway {
      fail = false;
      publicEvidence: unknown;
      terms: unknown;
      supplementalCalls = 0;
      override async generateMarketAnalysis(input: Parameters<FakeModelGateway['generateMarketAnalysis']>[0]) {
        const base = await super.generateMarketAnalysis(input);
        return {
          ...base,
          mode: 'live',
          analysis: { ...base.analysis, sourceStatus: 'TO_CONFIRM', priorityCountries: [] },
          evidence: ['2019', '2024-02-29', '2026-02-30', '2026-01'].map((date) => ({
            evidenceType: 'MARKET_CONTEXT',
            countryCode: 'BR',
            sourceTier: 'PRIMARY' as const,
            claim: '时间仅供参考 ' + date,
            sourceUrl: 'https://market.example/' + date,
            sourceTitle: date,
            publishedAt: date,
            confidence: 0.4,
          })),
        };
      }
      override async discoverBuyers(input: Parameters<FakeModelGateway['discoverBuyers']>[0]) {
        this.publicEvidence = input.publicEvidence;
        this.terms = input.publicTerms;
        if (this.fail) throw providerOutputError('OpenAI', '获客', '来源暂不可核验');
        const result = await super.discoverBuyers(input);
        if (input.supplement) {
          this.supplementalCalls += 1;
          return {
            ...result,
            provider: 'openai',
            leads: [
              {
                ...result.leads[0]!,
                legalName: 'Supplemental Buyer',
                domain: 'supplement-buyer.example',
                dedupeKey: 'supplement-buyer.example',
                buyerType: '公开采购机构',
              },
            ],
          };
        }
        return { ...result, provider: 'openai' };
      }
    }
    const gateway = new CombinedGateway();
    let readerAvailable = true;
    const app = await buildServer({
      env: testEnv({ DATABASE_URL: databaseUrl }),
      modelGateway: gateway,
      publicProcurement: { search: async (scope) => (readerAvailable && scope.countryCode === 'BR' ? notices : []) },
    });
    try {
      const { principal: user, token } = await registerUser(app, 'procurement-' + randomUUID() + '@example.com');
      const principal = { ...user, role: 'OWNER' } satisfies Principal;
      const headers = auth(token);
      const company = await app.repository.createCompany(principal, { displayName: '公开采购测试工厂', legalName: '公开采购测试工厂' });
      const description = '产品目录说明本企业供应复合绝缘子。';
      const application = '用途说明复合绝缘子适用于架空配电。';
      const document = await app.repository.createSource(
        principal,
        {
          companyId: company.id,
          kind: 'other',
          title: '技术资料',
          sha256: randomUUID().replaceAll('-', '').repeat(2),
          extractedText: description + '\n' + application,
          mimeType: 'text/plain',
        },
        [description, application],
      );
      const { claims } = await app.repository.createProfile(principal, {
        companyId: company.id,
        profile: { privateNote: '保密价格与产能' },
        modelProvider: 'fixture',
        modelName: 'fixture',
        modelMode: 'simulated',
        claims: [
          {
            category: 'CORE_PRODUCT',
            product: productB,
            claimText: '复合绝缘子',
            sensitive: false,
            confidence: 1,
            evidenceSourceId: document.id,
            evidenceExcerpt: description,
          },
          {
            category: 'APPLICATION',
            product: productB,
            claimText: '架空配电',
            sensitive: false,
            confidence: 1,
            evidenceSourceId: document.id,
            evidenceExcerpt: application,
          },
        ],
      });
      for (const claim of claims) await app.repository.decideClaim(principal, claim.id, 'APPROVED');
      const thread = await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: { companyId: company.id } });
      const threadId = thread.json().thread.id as string;
      const authorization = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers,
        payload: {
          action: 'set-public-search-term',
          threadId,
          payload: { claimId: claims.find((claim) => claim.category === 'APPLICATION')!.id, text: '架空配电设备' },
        },
      });
      expect(authorization.statusCode, authorization.body).toBe(200);
      const finish = (runId: string) =>
        vi.waitFor(
          async () => {
            const run = await app.workflowRunner.queryRun(runId);
            expect(['completed', 'failed']).toContain(run.status);
            expect(run.status, run.error ?? '').toBe('completed');
            return run.output as {
              analysis?: MarketAnalysis;
              job?: { id: string; targetCount: number; criteria: Record<string, unknown>; modelMode: string };
              leads?: LeadCompany[];
            };
          },
          { timeout: 10_000, interval: 100 },
        );
      const market = await app.workflowRunner.startWorkflow(
        'market_research',
        {
          companyId: company.id,
          userId: principal.userId,
          scope: { product: productB, countries: ['BR'], sourceMode: 'live', requiredSignals: ['官方招标'] },
        },
        { tenantId: principal.tenantId },
      );
      const report = (await finish(market.runId)).analysis!;
      expect(report.analysis['publicProcurementMarkets']).toEqual(['BR']);
      expect(await app.repository.listMarketEvidence(principal, report.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sourceTitle: '2019', publishedAt: null }),
          expect.objectContaining({ sourceTitle: '2026-01', publishedAt: null }),
          expect.objectContaining({ sourceTitle: '2026-02-30', publishedAt: null }),
          expect.objectContaining({ sourceTitle: '2024-02-29', publishedAt: '2024-02-29T00:00:00.000Z' }),
          expect.objectContaining({
            evidenceType: 'PUBLIC_PROCUREMENT_CATEGORY',
            countryCode: 'BR',
            sourceExcerpt: notices[2]!.sourceExcerpt,
          }),
        ]),
      );
      const select = async (
        count: number,
        sourceMode: 'live' | 'procurement',
        requiredSignals?: string[],
        buyerSegments?: string[],
        reportId = report.id,
        newResearch = false,
      ) => {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/ui-actions',
          headers,
          payload: {
            action: 'select-markets',
            threadId,
            blockId: 'matching-options',
            payload: {
              reportId,
              ...(reportId === report.id ? { reportVersion: report.version } : {}),
              countryCodes: ['BR'],
              startMatching: true,
              targetCount: count,
              sourceMode,
              newResearch,
              ...(requiredSignals ? { requiredSignals } : {}),
              ...(buyerSegments ? { buyerSegments } : {}),
            },
          },
        });
        expect(response.statusCode, response.body).toBe(200);
        const [runId] = response.json().data.runIds as string[];
        expect(runId).toBeTruthy();
        return finish(runId!);
      };
      const combined = await select(75, 'live', ['供应商准入']);
      expect(combined.job).toMatchObject({ targetCount: 75, criteria: { requiredSignals: ['官方招标', '供应商准入'] } });
      expect(combined.leads?.map((lead) => lead.legalName).sort()).toEqual([
        'Grid Buyer',
        'Independent Buyer',
        'Supplemental Buyer',
        'Utility Buyer',
      ]);
      const existing = combined.leads!.find((lead) => lead.legalName === 'Grid Buyer')!;
      expect(existing.evidence).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sourceUrl: 'https://grid-buyer.example/procurement' }),
          expect.objectContaining({ sourceUrl: notices[0]!.sourceUrl, sourceExcerpt: notices[0]!.sourceExcerpt }),
        ]),
      );
      expect(existing.contacts).toHaveLength(1);
      expect(JSON.stringify(gateway.publicEvidence)).not.toContain('保密价格与产能');
      expect(gateway.supplementalCalls).toBe(1);
      expect(combined.job?.criteria['researchPasses']).toBe(2);
      expect(gateway.terms).toEqual([{ field: 'APPLICATION', text: '架空配电设备' }]);
      expect(JSON.stringify(gateway.terms)).not.toContain(application);
      expect(gateway.publicEvidence).toEqual(expect.arrayContaining([expect.objectContaining({ url: notices[1]!.sourceUrl })]));

      gateway.fail = true;
      readerAvailable = false;
      const reused = (await select(2, 'live')) as Awaited<ReturnType<typeof select>> & {
        reusedBatches?: Array<{ job: { id: string }; leads: LeadCompany[] }>;
      };
      expect(reused.reusedBatches?.flatMap(({ job, leads }) => leads.map(({ legalName }) => [job.id, legalName]))).toEqual([
        [combined.job?.id, 'Grid Buyer'],
        [combined.job?.id, 'Utility Buyer'],
      ]);
      expect(reused.leads).toEqual([]);
      const fallback = await select(50, 'live', undefined, undefined, report.id, true);
      expect(fallback.job).toMatchObject({
        modelMode: 'public-procurement',
        criteria: { publicProcurement: notices, requiredSignals: ['官方招标', '供应商准入'] },
      });
      expect(fallback.leads?.map((lead) => lead.legalName).sort()).toEqual(['Grid Buyer', 'Independent Buyer']);
      expect(fallback.leads?.every((lead) => lead.contacts.length === 0)).toBe(true);
      const direct = await select(25, 'procurement');
      expect(direct.job).toMatchObject({ targetCount: 25, modelMode: 'public-procurement' });
      expect(direct.leads?.map((lead) => lead.legalName).sort()).toEqual(['Grid Buyer', 'Independent Buyer']);
      const filtered = await select(25, 'procurement', ['技术规格书'], ['渠道经销']);
      expect(filtered.leads).toEqual([]);
      expect(filtered.job?.criteria).toMatchObject({
        publicProcurement: notices,
        requiredSignals: ['官方招标', '供应商准入', '技术规格书'],
        buyerSegments: ['渠道经销'],
      });
      gateway.fail = false;
      const selectedType = await select(75, 'live', undefined, ['电网运营商']);
      expect(selectedType.leads?.map((lead) => lead.legalName)).toEqual(['Utility Buyer']);
      expect(selectedType.job?.criteria['buyerScopeReview']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reason: 'OUTSIDE_SEGMENT', lead: expect.objectContaining({ legalName: 'Grid Buyer' }) }),
        ]),
      );

      const beforeRetry = await app.repository.listCompanyDiscoveryJobs(principal, company.id);
      const originalAudit = app.repository.appendAudit.bind(app.repository);
      let failedOnce = false;
      const audit = vi.spyOn(app.repository, 'appendAudit').mockImplementation(async (p, entry) => {
        if (entry.action === 'WORKFLOW_BUYER_DISCOVERY' && !failedOnce) {
          failedOnce = true;
          throw new Error('测试用审计服务暂时不可用');
        }
        return originalAudit(p, entry);
      });
      try {
        const retried = await select(26, 'procurement', undefined, ['公开采购机构']);
        expect(failedOnce).toBe(true);
        expect(await app.repository.listCompanyDiscoveryJobs(principal, company.id)).toHaveLength(beforeRetry.length + 1);
        expect(retried.leads?.map((lead) => lead.legalName).sort()).toEqual(['Grid Buyer', 'Independent Buyer']);
      } finally {
        audit.mockRestore();
      }
    } finally {
      await app.close();
    }
  }, 35_000);
});
