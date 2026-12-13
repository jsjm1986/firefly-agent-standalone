import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { ProcurementClue } from '@firefly/shared';
import { buildServer } from '../../src/server.js';
import { testEnv } from '../../src/env.js';
import { registerUser } from '../helpers/app.js';
import { traceSupply } from '../../src/workflows/supply-chain.js';
import { watchDiff } from '../../src/workflows/procurement-watch.js';
import { attachProcurementContacts, procurementBuyers } from '../../src/workflows/procurement-evidence.js';
import { datedSignal } from '../../src/workflows/customer-development.js';

it('同一公告跨日只提示跨过的截止阈值，失效和联系方式变化各自留痕', () => {
  const n: ProcurementClue = {
    title: 'A',
    product: 'Pump',
    country: 'BR',
    url: 'https://example.org/bids',
    buyer: 'Water board',
    reportId: 'a',
    checked: '2026-11-01',
    published: '2026-11-01',
    deadline: '2026-11-10',
    note: '核对',
    excerpt: 'Supply of pumps',
    stage: 'deadline',
  };
  const closed = datedSignal(n, '2026-11-11');
  expect(datedSignal(n, n.deadline).stage).toBe('context');
  expect(watchDiff([], [closed], '2026-11-11')).toEqual([]);
  expect(watchDiff([n], [closed], '2026-11-11').map((c) => c.kind)).toEqual(['CLOSED']);
  expect(watchDiff([n], [{ ...n, checked: '2026-11-03' }], '2026-11-03', n.checked).map((c) => c.kind)).toEqual(['DEADLINE']);
  expect(watchDiff([n], [n], '2026-11-04', '2026-11-03')).toEqual([]);
  const changed: ProcurementClue = {
    ...n,
    deadline: '2026-12-01',
    details: [
      {
        kind: 'PERSON',
        name: 'Ana Silva',
        role: '采购经理',
        sourceUrl: n.url,
        anchorUrl: n.url,
        sourceExcerpt: 'Ana Silva',
        countryCode: n.country,
        checkedAt: n.checked,
      },
    ],
  };
  expect(watchDiff([n], [changed], '2026-11-04').map((c) => c.kind)).toEqual(['UPDATED', 'CONTACT']);
});

const databaseUrl = process.env.DATABASE_URL;
it.skipIf(!databaseUrl)(
  '真实报告监测受企业、角色、版本约束，暂停恢复可续查，来源掉线时撤下截止提醒',
  async () => {
    let missing = false;
    const now = new Date();
    const deadline = new Date(+now + 15 * 86400000).toISOString().slice(0, 10);
    const inspect = vi.fn(async ({ countryCode }: { countryCode: string }) => ({
      countryCode,
      provider: 'PNCP' as const,
      status: 'EMPTY' as const,
      notices: [],
    }));
    const app = await buildServer({
      env: testEnv({ DATABASE_URL: databaseUrl! }),
      publicProcurement: {
        inspectCustomsMarket: async ({ country, hsCode }) => ({
          country,
          hsCode,
          checkedAt: new Date().toISOString(),
          gaps: [],
          series: [
            {
              source: 'fixture',
              url: 'https://example.org/imports',
              partner: 'WORLD',
              mirror: false,
              months: [{ month: '2025-12', usd: 1000 }],
            },
          ],
        }),
        inspectBuyerTransactions: async ({ company, country }) => ({
          rows:
            company !== 'Water Pump Systems'
              ? []
              : [
                  {
                    kind: 'CONTRACT',
                    country,
                    buyer: company,
                    supplier: 'New Pumps',
                    product: '工业泵',
                    ref: 'BR-1000',
                    url: 'https://example.org/signed',
                    scope: 'PRODUCT',
                    date: now.toISOString().slice(0, 10),
                    origin: 'PUBLIC',
                    amount: 4200,
                    currency: 'BRL',
                  },
                ],
          gaps: [],
        }),
        search: async () => [],
        inspect,
        inspectAwards: async ({ buyer, keyword }) => {
          if (buyer !== 'Water Co' || keyword !== 'Bombas industriais') return { links: [], partial: false };
          return {
            partial: false,
            links: [
              {
                company: 'Water Pump Systems',
                companyId: '123456789',
                companyCountry: 'BR',
                role: 'WINNER',
                buyer,
                title: 'Water pumps',
                noticeId: 'BR123456',
                date: now.toISOString().slice(0, 10),
                url: 'https://example.org/proof',
                excerpt: 'Water Pump Systems · Water Co · 50 water pumps',
                match: 'PRODUCT',
              },
            ],
          };
        },
        inspectProjects: async ({ countryCode }) => {
          if (missing) throw new Error('offline');
          return {
            countryCode,
            provider: 'WORLD_BANK',
            status: 'FOUND',
            notices: [
              {
                countryCode,
                provider: 'WORLD_BANK',
                id: 'OP01234567',
                title: 'Pumps',
                sourceUrl: 'https://projects.worldbank.org/en/projects-operations/procurement-detail/OP01234567',
                buyerName: 'Water Co',
                publishedAt: now.toISOString().slice(0, 10),
                checkedAt: new Date().toISOString(),
                sourceExcerpt: 'Supply of pumps',
                submissionDeadline: deadline,
                stage: 'NOTICE',
                relevance: 'PRODUCT',
              },
            ],
          };
        },
      },
    });
    try {
      const owner = await registerUser(app, randomUUID() + '@example.com');
      const p = { ...owner.principal, role: 'OWNER' as const };
      const repo = app.repository;
      const companyId = owner.company.id;
      const base = { companyId, modelProvider: 'fixture', modelName: 'fixture', modelMode: 'live' };
      const { profile } = await repo.createProfile(p, { ...base, profile: {}, claims: [] });
      const { analysis } = await repo.createMarketAnalysis(p, {
        ...base,
        scope: { product: '工业泵', countries: ['BR'], hsCode: '841370' },
        profileVersionId: profile.id,
        analysis: {
          procurementCoverage: [{ countryCode: 'BR', provider: 'PNCP', keywordSource: 'TRANSLATED', query: 'Bombas industriais' }],
        },
        evidence: [],
      });
      const url = '/api/v1/workspace/procurement-watches';
      const auth = (token: string) => ({ authorization: 'Bearer ' + token });
      const post = (action: string, revision: number, token = owner.token) =>
        app.inject({ method: 'POST', url, headers: auth(token), payload: { companyId, reportId: analysis.id, action, revision, days: 2 } });
      const list = async () =>
        (await app.inject({ method: 'GET', url: url + '?companyId=' + companyId, headers: auth(owner.token) })).json().items[0];
      const other = await registerUser(app, randomUUID() + '@example.com');
      expect((await post('start', 0, other.token)).statusCode).toBe(404);
      expect((await post('start', 0, app.jwt.sign({ ...p, userId: randomUUID(), role: 'VIEWER' }))).statusCode).toBe(403);
      expect(await list()).toMatchObject({ status: 'IDLE', revision: 0 });
      const headers = auth(owner.token);
      const threadId = (await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: { companyId } })).json().thread.id;
      const turn = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/threads/' + threadId + '/messages',
          headers,
          payload: { content: '开启采购监测，持续2天' },
        })
      ).json().run;
      expect((await app.runtime.waitForRun(turn.id, { timeoutMs: 4500, until: ['waiting_approval', 'completed', 'failed'] })).status).toBe(
        'waiting_approval',
      );
      const [pending] = await app.runtime.listPendingApprovals(threadId);
      expect(pending).toMatchObject({ tool: 'procurement_watch_change', args: { companyId, reportId: analysis.id, days: 2, revision: 0 } });
      expect((await list()).status).toBe('IDLE');
      const approve = (edits?: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/approvals/' + pending!.id + '/decision',
          headers,
          payload: { decision: 'approved', ...(edits ? { edits } : {}) },
        });
      expect((await approve({ days: 30 })).statusCode).toBe(409);
      expect((await approve()).statusCode).toBe(200);
      expect((await app.runtime.waitForRun(turn.id, { timeoutMs: 5000 })).status).toBe('completed');
      expect((await post('start', 0)).statusCode).toBe(409);
      await vi.waitFor(
        async () => expect(await list()).toMatchObject({ status: 'ACTIVE', revision: 2, completed: 1, signals: [{ stage: 'deadline' }] }),
        { timeout: 9000 },
      );
      expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ procurementKeyword: 'Bombas industriais' }));
      expect((await list()).customs[0]).toMatchObject({ country: 'BR', hsCode: '841370', series: [{ months: [{ usd: 1000 }] }] });
      expect((await list()).supply[0].candidates[0]).toMatchObject({
        purchases: { rows: [{ kind: 'CONTRACT', amount: 4200 }] },
        review: { demand: 'HISTORY', fit: 'REVIEW' },
      });
      expect((await list()).supply[0]).toMatchObject({
        buyer: 'Water Co',
        candidates: [{ company: 'Water Pump Systems', priority: 'CHECK_FIRST', evidence: [{ path: 'BUYER', origin: 'PUBLIC' }] }],
      });
      expect((await app.inject({ method: 'GET', url: url + '?companyId=' + companyId, headers: auth(other.token) })).statusCode).toBe(404);
      expect((await post('pause', 2)).json().plan.status).toBe('PAUSED');
      missing = true;
      expect((await post('resume', 3)).statusCode).toBe(200);
      await vi.waitFor(
        async () =>
          expect(await list()).toMatchObject({
            status: 'COMPLETED',
            revision: 5,
            completed: 2,
            signals: [{ stage: 'context' }],
            changes: [{ kind: 'NEW' }, { kind: 'SUPPLY' }],
          }),
        { timeout: 9000 },
      );
      expect((await list()).gaps.join('')).toContain('世界银行');
      const today = (
        await app.inject({ method: 'GET', url: '/api/v1/workspace/development?companyId=' + companyId, headers: auth(owner.token) })
      ).json();
      expect(today.supply[0]).toMatchObject({ stale: true, candidates: [{ priority: 'HOLD', findings: [] }] });
      expect(today.signals).toMatchObject([{ stage: 'context' }]);
      expect(today.procurementSummary).toMatchObject({ open: 0, qualified: 0 });
      const add = (token: string, revision: number, link: string) =>
        app.inject({
          method: 'POST',
          headers: auth(token),
          url: url + '/references',
          payload: {
            companyId,
            reportId: analysis.id,
            revision,
            country: 'BR',
            noticeId: 'OP01234567',
            summary: '公开材料中的规格仍需核对。',
            url: link,
          },
        });
      const source = 'https://buyer.example/procurement';
      expect((await add(other.token, 5, source)).statusCode).toBe(404);
      expect((await add(owner.token, 5, 'http://127.0.0.1')).statusCode).toBe(400);
      expect((await add(owner.token, 5, 'https://')).statusCode).toBe(400);
      expect((await add(owner.token, 5, source)).statusCode).toBe(200);
      expect((await add(owner.token, 5, source)).statusCode).toBe(409);
      expect((await list()).signals).toMatchObject([{ stage: 'context', reference: { url: source } }]);
      expect(await repo.listAudit(p, 30)).toContainEqual(expect.objectContaining({ action: 'PROCUREMENT_WATCH_REFERENCE' }));
      expect((await repo.listAudit(p, 30)).filter((e) => e.action === 'PROCUREMENT_WATCH_RESULT')).toHaveLength(2);
      expect(await repo.listWorkspaceRecords(p, companyId, 'TARGET_MARKET')).toHaveLength(0);
      for (const [input, status] of [
        [{ verifyEmails: ['new@company.com'] }, 409],
        [{ trialHsCode: '854610' }, 422],
        [
          {
            purchaseSources: [
              {
                companyId: 'unknown',
                country: 'BR',
                buyer: 'Other',
                supplier: 'trader',
                product: 'pump',
                ref: 'supplied',
                date: '2024-03-01',
                kind: 'SHIPMENT',
                url: 'https://example.org/cargo',
              },
            ],
          },
          422,
        ],
      ] as const) {
        const answer = await app.inject({
          method: 'POST',
          url,
          headers,
          payload: { companyId, reportId: analysis.id, action: 'start', revision: 6, days: 1, ...input },
        });
        expect(answer.statusCode).toBe(status);
      }
    } finally {
      await app.close();
    }
  },
  25000,
);

it('世行指定项目联络人和邮箱可追溯，不进入通用外联名单', () => {
  const sourceUrl = 'https://projects.worldbank.org/en/projects-operations/procurement-detail/OP01234567';
  const checkedAt = '2026-12-01T00:00:00Z';
  const [lead] = procurementBuyers(
    [
      {
        provider: 'WORLD_BANK',
        id: 'OP01234567',
        countryCode: 'BR',
        title: 'Supply of pumps',
        sourceUrl,
        buyerName: 'Water Co',
        publishedAt: '2026-12-01',
        checkedAt,
        sourceExcerpt: 'Supply of pumps',
        stage: 'NOTICE',
        relevance: 'PRODUCT',
        projectContacts: [
          {
            kind: 'PERSON_EMAIL',
            name: 'Ana Silva',
            role: '项目指定联络人',
            email: 'ana.silva@utility.org',
            mx: 'FOUND',
            countryCode: 'BR',
            sourceUrl,
            anchorUrl: sourceUrl,
            checkedAt,
            sourceExcerpt: 'Ana Silva · ana.silva@utility.org',
          },
        ],
      },
    ],
    'pumps',
  );
  expect(attachProcurementContacts(lead!)).toMatchObject({ contacts: [], profile: { procurementResearch: [{ purpose: 'PROJECT_ONLY' }] } });
});
it.skipIf(!databaseUrl)('客户上传的开标原文自动补齐历史企业，来源标记为资料库且不串租户', async () => {
  const app = await buildServer({ env: testEnv({ DATABASE_URL: databaseUrl! }) });
  try {
    const owner = await registerUser(app, randomUUID() + '@example.com');
    const other = await registerUser(app, randomUUID() + '@example.com');
    const repo = app.repository,
      p = owner.principal,
      companyId = owner.company.id;
    const id = 'IB2600000142-02',
      url = 'https://dauthau.anovatech.vn/goi-thau/' + id;
    const buyer = 'Công ty Điện lực Thành phố - Chi nhánh A';
    const d = new Date(Date.now() - 86400000).toISOString().slice(0, 10).split('-').reverse().join('/');
    const text = [
      url,
      'Gói thầu số 9: Mua sắm chuỗi cách điện và phụ kiện',
      'Số thông báo',
      id,
      'Chủ đầu tư',
      buyer,
      'Trạng thái',
      'Đang xét thầu',
      'Mở thầu',
      '21:00 ' + d,
      'Biên bản mở thầu',
      'Mã định danh: vn0101111111 · Tên nhà thầu: CÔNG TY TNHH NHÀ MÁY AB · Giá dự thầu (VND): 12000000',
      'Hồ sơ mời thầu',
    ].join('\n');
    await repo.createSource(
      p,
      {
        companyId,
        kind: 'other',
        title: '公开开标',
        mimeType: 'text/plain',
        extractedText: text,
        sha256: randomUUID().replaceAll('-', '').repeat(2),
      },
      [text],
    );
    expect(await repo.listAwardDocuments(p, companyId)).toEqual([{ url, text }]);
    expect(await repo.listAwardDocuments(other.principal, companyId)).toEqual([]);
    const clue = {
      country: 'VN',
      product: '钢化玻璃绝缘子',
      buyer,
      noticeId: 'IB2600000239',
      stage: 'deadline',
      deadline: new Date(Date.now() + 864000000).toISOString().slice(0, 10),
      url: 'https://buyer.vn/',
      reportId: randomUUID(),
    };
    const { supply } = await traceSupply(repo, p, companyId, {} as never, [clue as ProcurementClue], [], {});
    expect(supply[0]?.candidates).toMatchObject([{ priority: 'CHECK', findings: [], evidence: [{ origin: 'DOCUMENT', role: 'BIDDER' }] }]);
  } finally {
    await app.close();
  }
});

it.skipIf(!databaseUrl)(
  '无在招公告也能反查买方，资料库按企业隔离，补充记录不会自动提交到外部查询或进入获客提示',
  async () => {
    const date = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const inspectBuyerTransactions = vi.fn(async () => ({ rows: [], gaps: [] }));
    const app = await buildServer({
      env: testEnv({ DATABASE_URL: databaseUrl! }),
      publicProcurement: {
        search: async () => [],
        inspectBuyerTransactions,
        inspectHistoricalBuyers: async ({ country, product }) => ({
          gaps: [],
          rows: [
            {
              country,
              product,
              buyer: 'New Official Buyer',
              buyerId: '01234567891234',
              supplier: 'Old Vendor',
              ref: 'BR-new-01',
              kind: 'AWARD',
              origin: 'PUBLIC',
              scope: 'PRODUCT',
              date,
              url: 'https://example.org/awards',
            },
          ],
        }),
      },
    });
    try {
      const owner = await registerUser(app, randomUUID() + '@example.com'),
        other = await registerUser(app, randomUUID() + '@example.com');
      const repo = app.repository,
        p = owner.principal,
        companyId = owner.company.id;
      const base = { companyId, modelProvider: 'fixture', modelName: 'fixture', modelMode: 'live' };
      const { profile } = await repo.createProfile(p, { ...base, profile: {}, claims: [] });
      const { analysis } = await repo.createMarketAnalysis(p, {
        ...base,
        scope: { product: 'industrial pumps', countries: ['BR'] },
        profileVersionId: profile.id,
        analysis: {},
        evidence: [],
      });
      const text = [
        '记录类型,采购方国家,日期,买方,卖方,产品名称,单据编号,来源链接',
        [
          '合同',
          'BR',
          date,
          'Private Works Ltd',
          'Private Supplier',
          'industrial pumps',
          'CX99',
          'https://compras.gov.br/contracts/99',
        ].join(','),
      ].join('\n');
      await repo.createSource(
        p,
        {
          companyId,
          kind: 'other',
          title: '采购历史.csv',
          mimeType: 'text/csv',
          extractedText: text,
          sha256: randomUUID().replaceAll('-', '').repeat(2),
        },
        [text],
      );
      expect(await repo.listPurchaseDocuments(other.principal, companyId)).toEqual([]);
      expect(await repo.listPurchaseDocuments(p, companyId)).toHaveLength(1);
      const url = '/api/v1/workspace/procurement-watches',
        headers = { authorization: 'Bearer ' + owner.token };
      const payload = { companyId, reportId: analysis.id, action: 'start', revision: 0, days: 1 };
      expect(
        (await app.inject({ method: 'POST', url, headers, payload: { ...payload, directoryDomains: ['other.org'] } })).statusCode,
      ).toBe(409);
      expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(200);
      const list = async () => (await app.inject({ method: 'GET', url: url + '?companyId=' + companyId, headers })).json().items[0];
      await vi.waitFor(async () => expect((await list()).status).toBe('COMPLETED'), { timeout: 7500 });
      const result = await list();
      expect(result.signals).toHaveLength(0);
      expect(result.history[0]).toMatchObject({
        stale: false,
        candidates: [
          { company: 'New Official Buyer', historyStatus: 'AWARD', review: { demand: 'UNKNOWN' } },
          { company: 'Private Works Ltd', historyStatus: 'SUPPLEMENT', review: { fit: 'REVIEW' } },
        ],
      });
      expect(inspectBuyerTransactions).toHaveBeenCalledTimes(1);
      expect(inspectBuyerTransactions).toHaveBeenCalledWith(expect.objectContaining({ company: 'New Official Buyer' }));
      const { supplyDiscoveryEvidence } = await import('../../src/workflows/supply-chain.js');
      const evidence = await supplyDiscoveryEvidence(repo, p, companyId, analysis.id, 'BR', 'industrial pumps');
      expect(evidence).toMatchObject([{ type: 'BUYER_HISTORY', url: 'https://example.org/awards' }]);
      expect(JSON.stringify(evidence)).not.toContain('Private');
    } finally {
      await app.close();
    }
  },
  15000,
);

it.skipIf(!databaseUrl)(
  '商业货运仅按所选范围单次执行，下一轮不重复扣费，授权数据不进入公开研究证据',
  async () => {
    const inspectLicensed = vi.fn(async ({ country, product }: { country: string; product: string }) => ({
      gaps: [],
      rows: [
        {
          country,
          product,
          ref: 'ID-111',
          buyer: 'Port Group',
          supplier: 'Ocean Supplier',
          kind: 'SHIPMENT' as const,
          origin: 'LICENSED' as const,
          date: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
          scope: 'PRODUCT' as const,
          url: 'https://panjiva.com/company/Port-Group/111',
        },
      ],
    }));
    const app = await buildServer({
      env: testEnv({
        DATABASE_URL: databaseUrl!,
        MODEL_PROVIDER: 'openai',
        OPENAI_API_KEY: 'local-fixture',
        PANJIVA_API_KEY: 'local-fixture',
      }),
      publicProcurement: {
        search: async () => [],
        inspectLicensed,
        licensedFor: () => true,
        inspectHistoricalBuyers: async () => ({ gaps: [], rows: [] }),
      },
    });
    try {
      const owner = await registerUser(app, randomUUID() + '@example.com');
      const repo = app.repository,
        p = owner.principal,
        companyId = owner.company.id;
      const base = { companyId, modelProvider: 'fixture', modelName: 'fixture', modelMode: 'live' };
      const { profile } = await repo.createProfile(p, { ...base, profile: {}, claims: [] });
      const { analysis } = await repo.createMarketAnalysis(p, {
        ...base,
        scope: { product: 'valve', countries: ['GB', 'BR'] },
        profileVersionId: profile.id,
        analysis: {},
        evidence: [],
      });
      const url = '/api/v1/workspace/procurement-watches',
        headers = { authorization: 'Bearer ' + owner.token };
      const start = (args: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url,
          headers,
          payload: { companyId, reportId: analysis.id, action: 'start', revision: 0, days: 1, ...args },
        });
      const list = async () => (await app.inject({ method: 'GET', url: url + '?companyId=' + companyId, headers })).json().items[0];
      expect((await start({ licensedMarkets: ['IT'] })).statusCode).toBe(422);
      expect((await start({ licensedMarkets: ['GB'], days: 2 })).statusCode).toBe(422);
      expect(inspectLicensed).not.toHaveBeenCalled();
      expect((await start({ licensedMarkets: ['GB', 'GB'] })).statusCode).toBe(200);
      await vi.waitFor(async () => expect((await list()).status).toBe('COMPLETED'), { timeout: 6000 });
      expect(inspectLicensed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ country: 'GB', product: 'valve' }));
      const first = await list();
      expect(first.history.find((t: { country: string }) => t.country === 'GB').candidates[0]).toMatchObject({
        historyStatus: 'TRADE',
        review: { demand: 'HISTORY', fit: 'REVIEW' },
        opportunity: { stage: 'ALTERNATE', suppliers: ['Ocean Supplier'] },
      });
      const { supplyDiscoveryEvidence } = await import('../../src/workflows/supply-chain.js');
      expect(await supplyDiscoveryEvidence(repo, p, companyId, analysis.id, 'GB', 'valve')).toEqual([]);
      expect((await start({ revision: first.revision })).statusCode).toBe(200);
      await vi.waitFor(async () => expect((await list()).status).toBe('COMPLETED'), { timeout: 6000 });
      expect(inspectLicensed).toHaveBeenCalledTimes(1);
      expect((await list()).changes).toHaveLength(1);
      expect(
        (await repo.listAudit(p, 30)).some((a) => a.action === 'PROCUREMENT_WATCH_RESULT' && JSON.stringify(a.after).includes('GB')),
      ).toBe(true);
    } finally {
      await app.close();
    }
  },
  18000,
);
