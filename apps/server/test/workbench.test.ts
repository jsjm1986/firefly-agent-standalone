import { createServerTools, type ServerToolContext } from '../src/tools/index.js';
import { expect, it } from 'vitest';
import { createTestApp, auth, registerUser } from './helpers/app.js';
import { responseStrategy } from '../src/workflows/response-strategy.js';
import type { ConversationMessage } from '../src/db/types.js';
it('新工作台按企业隔离，导入先预览再确认，重复导入合并，WhatsApp 多号登记不代表可发送', async () => {
  const { app } = await createTestApp();
  try {
    const owner = await registerUser(app);
    const other = await registerUser(app, 'other@test.test');
    const base = '/api/v1/companies/' + owner.company.id;
    const headers = auth(owner.token);
    const get = async (path = '/workbench') => app.inject({ method: 'GET', url: base + path, headers });
    const initial = await get();
    expect(initial.statusCode).toBe(200);
    expect(initial.json().customers).toHaveLength(0);
    for (const end of ['/workbench', '/workbench/leads?offset=100', '/whatsapp-accounts']) {
      expect((await app.inject({ method: 'GET', url: base + end, headers: auth(other.token) })).statusCode).toBe(404);
    }
    expect((await get('/workbench/leads?offset=500')).json()).toMatchObject({ leadTotal: 0, leads: [] });
    expect((await get('/workbench/leads?offset=-1')).statusCode).toBeGreaterThanOrEqual(400);
    const rows = [{ legalName: 'Acme Company', countryCode: '德国', email: 'buyer@acme.test' }];
    const submit = (preview?: boolean) =>
      app.inject({ method: 'POST', url: base + '/customers/import', headers, payload: { rows, preview } });
    expect((await submit()).json().preview).toBe(true);
    expect((await get()).json().customers).toHaveLength(0);
    expect((await submit(false)).json().items[0].action).toBe('CREATE');
    expect((await submit(false)).json().items[0].action).toBe('EXISTING');
    const snap = (await get()).json();
    expect(snap.customers).toHaveLength(1);
    expect(snap.customers[0]).toMatchObject({ countryCode: 'DE', status: 'VERIFYING' });
    expect(snap.channels).toHaveLength(0);
    for (const phone of ['+491234567890', '+491234567891', '491234567891']) {
      const res = await app.inject({ method: 'PUT', url: base + '/whatsapp-accounts', headers, payload: { name: '采购联络', phone } });
      expect(res.statusCode).toBe(200);
    }
    expect((await get('/whatsapp-accounts')).json().items).toHaveLength(2);
    expect((await get()).json().channels).toHaveLength(0);
  } finally {
    await app.close();
  }
});
it('IMAP 回复与其他渠道的延期、退信使用相同跟进策略', () => {
  const inbound = (originalText: string) =>
    responseStrategy({ direction: 'INBOUND', origin: 'IMAP_SYNC', originalText } as ConversationMessage);
  expect(inbound('Contact us next quarter')?.action).toBe('wait');
  expect(inbound('Out of office')?.action).toBe('check');
  expect(inbound('Please quote 500 units')?.action).toBe('reply');
});
it('老客户阶段可修正，历史停联同步所有渠道，预览不写入，重复导入不解除限制', async () => {
  const { app } = await createTestApp();
  try {
    const { token, company } = await registerUser(app);
    const url = '/api/v1/companies/' + company.id;
    const headers = auth(token);
    const rows = [{ legalName: 'Service Buyer', countryCode: 'SG', note: '已报价，请勿再联系' }];
    const submit = (preview: boolean, stage?: string, note?: string) =>
      app.inject({
        method: 'POST',
        url: url + '/customers/import',
        headers,
        payload: { preview, rows: rows.map((r) => ({ ...r, stage, note: note ?? r.note })) },
      });
    const snapshot = async () => (await app.inject({ method: 'GET', url: url + '/workbench', headers })).json();
    expect((await submit(true)).json().items[0]).toMatchObject({ stop: true, stage: '高意向报价' });
    expect((await snapshot()).customers).toHaveLength(0);
    expect((await submit(false, '多渠道跟进中')).statusCode).toBe(200);
    expect((await submit(false, '已成交复购', '已成交')).statusCode).toBe(200);
    const after = await snapshot();
    expect(after.customers[0]).toMatchObject({
      importStage: '多渠道跟进中',
      status: 'VERIFYING',
      restriction: expect.stringContaining('停止联系'),
    });
    expect(after.orders).toHaveLength(0);
  } finally {
    await app.close();
  }
});

it('501 条线索的总数和末页在检索上限之外仍可见', async () => {
  const { app, repository: repo } = await createTestApp();
  try {
    const { principal, token, company } = await registerUser(app);
    const p = { ...principal, role: 'OWNER' as const };
    const base = { companyId: company.id, modelMode: 'live', modelProvider: 'fixture', modelName: 'fixture' };
    const { profile } = await repo.createProfile(p, { ...base, profile: {}, claims: [] });
    const { analysis } = await repo.createMarketAnalysis(p, {
      ...base,
      profileVersionId: profile.id,
      scope: { product: '咨询' },
      analysis: {},
      evidence: [],
    });
    const leads = Array.from({ length: 501 }, (_, i) => ({
      legalName: 'Buyer ' + i,
      dedupeKey: 'SG:' + i,
      domain: null,
      countryCode: 'SG',
      buyerType: '企业',
      fitScore: 80,
      intentScore: 0,
      reachabilityScore: 0,
      profile: { sourceQuality: { identity: 'TO_CONFIRM' } },
      contacts: [],
      evidence: [],
    }));
    await repo.createDiscoveryJob(p, {
      ...base,
      marketAnalysisId: analysis.id,
      mode: 'FOCUS',
      criteria: { product: '咨询' },
      targetCount: 501,
      leads,
    });
    const url = '/api/v1/companies/' + company.id + '/workbench';
    const first = (await app.inject({ url, headers: auth(token) })).json();
    const last = (await app.inject({ url: url + '/leads?offset=500', headers: auth(token) })).json();
    expect(first.leadTotal).toBe(501);
    expect(first.leads.length).toBe(100);
    expect(last.leadTotal).toBe(501);
    expect(last.leads.length).toBe(1);
    expect(first.leads[0].identityPending).toBe(true);
    expect(last.leads[0].identityPending).toBe(true);
    expect(first.leads.some((l: { id: string }) => l.id === last.leads[0].id)).toBe(false);
  } finally {
    await app.close();
  }
});

it('海外数字资产仅作档案，跨租户隔离、并发去重、乐观更新，不混入官方通道', async () => {
  const { app } = await createTestApp();
  try {
    const u = await registerUser(app),
      other = await registerUser(app, 'elsewhere@test.test');
    const base = '/api/v1/companies/' + u.company.id;
    const url = base + '/digital-assets';
    const headers = auth(u.token);
    const save = (payload: Record<string, unknown>) => app.inject({ method: 'PUT', url, headers, payload });
    const asset = { type: '品牌独立站', name: '企业官网', address: 'https://example.com' };
    expect((await app.inject({ method: 'PUT', url, headers: auth(other.token), payload: asset })).statusCode).toBe(404);
    for (const address of ['javascript:alert(1)', 'https://user:pass@example.org', 'https://example.com/?token=value'])
      expect((await save({ ...asset, address })).statusCode).toBe(422);
    const answers = await Promise.all([save(asset), save({ ...asset, address: 'https://example.com/' })]);
    expect(answers.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const row = answers.find((r) => r.statusCode === 200)!.json().item;
    expect((await save({ ...row, inactive: true })).json().item).toMatchObject({ revision: 2, inactive: true });
    expect((await save({ ...row, name: '旧版本' })).statusCode).toBe(409);
    expect((await save({ ...asset, type: 'WhatsApp 官号', address: '+65 8123 4567' })).statusCode).toBe(200);
    expect((await app.inject({ url, headers })).json().items.length).toBe(2);
    expect((await app.inject({ url: base + '/whatsapp-accounts', headers })).json().items.length).toBe(0);
  } finally {
    await app.close();
  }
});

it('对话归档绑定默认企业并走审批，与工作台读取同一份记录', async () => {
  const { app, repository } = await createTestApp();
  try {
    const u = await registerUser(app);
    const ctx = { repository, principal: u.principal } as ServerToolContext;
    const tools = createServerTools();
    const save = tools.find((t) => t.name === 'digital_asset_save')!;
    const list = tools.find((t) => t.name === 'digital_asset_list')!;
    expect(save.approval).toBe('always');
    const target = { type: '海外社媒主页', name: '公司主页', address: '@team' };
    const proposal = await save.prepareApproval!(ctx, target);
    expect(proposal.args).toMatchObject({ companyId: u.company.id });
    await save.execute(ctx, proposal.args);
    const result = await list.execute(ctx, {});
    expect(result.output).toMatchObject({ items: [target] });
    const ui = await app.inject({ url: '/api/v1/companies/' + u.company.id + '/digital-assets', headers: auth(u.token) });
    expect(ui.json()).toMatchObject({ items: [target] });
  } finally {
    await app.close();
  }
});
