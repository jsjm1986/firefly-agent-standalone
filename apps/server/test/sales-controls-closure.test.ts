import { createServerTools, type ServerToolContext } from '../src/tools/index.js';
import { testEnv } from '../src/env.js';
import { batchReviewIds } from '../src/db/fact-conflicts.js';
import { randomUUID, createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { autonomyAllowsAutoSend, priceCatalogItemSchema } from '@firefly/shared';
import { requestsNoContact, classifyInboundIntent, prefillQuoteFromRfq } from '@firefly/domain';
import { auth, createTestApp, registerUser } from './helpers/app.js';
import {
  getAutopilotDashboard,
  saveAutopilotPolicy,
  startPostQuoteFollowUpSequence,
  listSequences,
  followUpPriorities,
} from '../src/workflows/autopilot.js';
import { deliveryFact } from '../src/workflows/profile-readiness.js';
import { paidLookup } from '../src/workflows/enrichment-budget.js';
import { createTradeOrder, tradeOrderInput, updateTradeOrder } from '../src/routes/trade-orders.js';
import { loadLibraryAttachments } from '../src/mail/attachments.js';
import { assertOutboundAllowed } from '../src/mail/outbound-guard.js';
import type { Claim } from '../src/db/types.js';

it('型号不可按前缀授权，错单位、低于起订量、多品及未知型号暂停预填，服务独立报价', () => {
  expect(autonomyAllowsAutoSend({ autonomyLevel: 'L3_FULL_AUTO', whitelistSkus: ['A1'] }, { linkedProducts: ['A10'] })).toBe(false);
  const catalog = ['A1', 'A10', 'Training'].map((productName, i) =>
    priceCatalogItemSchema.parse({
      productName,
      id: productName,
      unit: i === 2 ? 'hour' : 'pcs',
      moq: i === 2 ? 1 : 500,
      exwUnitPrice: '15',
    }),
  );
  function quote(text: string) {
    return prefillQuoteFromRfq(catalog, text, randomUUID(), '2026-01-01', classifyInboundIntent(text).rfq);
  }
  for (const text of ['30 kg of A10', '30 pcs of A1', '600 pcs of Z9', '600 pcs A10 and 800 pcs A1', 'A10', '600 pcs A1 and 700 pcs A1'])
    expect(quote('Please quote ' + text)).toBeNull();
  expect(quote('Please quote 600 pcs of A10')).toMatchObject({ product: 'A10', quantity: '600' });
  expect(quote('Please quote 12 hours of Training')).toMatchObject({
    term: 'SERVICE',
    quantity: '12',
    input: { conditions: { packingIncluded: false } },
  });
});
it('外文询盘按型号整词匹配价目——全名只在同语种时命中，型号是跨语种通用指代', () => {
  const catalog = [
    priceCatalogItemSchema.parse({ productName: '标准型钢化玻璃绝缘子 U120B', id: 'u120b', unit: 'pcs', moq: 500, exwUnitPrice: '42' }),
    priceCatalogItemSchema.parse({ productName: '标准型钢化玻璃绝缘子 U160B', id: 'u160b', unit: 'pcs', moq: 300, exwUnitPrice: '58' }),
    priceCatalogItemSchema.parse({ productName: '玻璃绝缘子批次检测服务', id: 'svc', unit: 'hour', moq: 1, exwUnitPrice: '15' }),
  ];
  function quote(text: string) {
    return prefillQuoteFromRfq(catalog, text, randomUUID(), '2026-01-01', classifyInboundIntent(text).rfq);
  }
  // 纯英语/越南语询盘不含中文全名，但型号整词 U120B 应命中（2026-12-23 实证：
  // 越南买家明写「U120B: 5000 chiếc」被拒——全名匹配在外语场景永远零命中）
  expect(quote('Please quote 5000 pcs of U120B glass insulators CIF Hai Phong')).toMatchObject({ quantity: '5000' });
  expect(quote('Vui lòng báo giá 5000 chiếc U120B')).toMatchObject({ quantity: '5000' });
  // 型号不得前缀误配：U120 不该命中 U120B，U120BLP 询价不该命中 U120B
  expect(quote('Please quote 5000 pcs of U120 insulators')).toBeNull();
  expect(quote('Please quote 5000 pcs of U120BLP insulators')).toBeNull();
  // 型号横跨多价目时歧义拒收（U120B 与 U160B 同询，属多品询价保守拒绝）
  expect(quote('Please quote 5000 pcs U120B and 3000 pcs U160B')).toBeNull();
  // 越南语/葡语/德语区点号千分位（2026-12-23 实证：越南买家「5.000 chiếc」
  // 被旧正则错位捕获 trailing zeros 得数量 0，误判拒收）
  expect(quote('Vui lòng báo giá 5.000 chiếc U120B')).toMatchObject({ quantity: '5000' });
  expect(quote('Cotação para 12.500 peças U120B')).toMatchObject({ quantity: '12500' });
  // 签名区企业缩写不是询价型号（2026-12-23 实证：买家署名「- PTC1」被 SKU
  // 扫描误判为未知型号，阻断预填——真实买家署名几乎都带企业缩写）
  expect(quote('Vui lòng báo giá 5000 chiếc U120B, CIF cảng Hải Phòng.\n\nTrân trọng,\nBộ phận mua sắm - PTC1')).toMatchObject({
    quantity: '5000',
  });
  // 无型号品名不受新逻辑影响：全名命中照旧可配，部分名永远不中
  expect(quote('Please quote 12 hours of 玻璃绝缘子批次检测服务')).toMatchObject({ quantity: '12' });
  expect(quote('Please quote 12 hours of 批次检测服务')).toBeNull();
});
it('跨语种拒收、引用历史、询价及不确定交期分开判定', () => {
  for (const t of [
    'Vui lòng không liên hệ với tôi nữa.',
    'لا تراسلني مرة أخرى',
    'No nos envíen más correos.',
    'Não me envie mais e-mails.',
    'Stop sending',
    'Unsubscribe me from your list',
  ])
    expect(requestsNoContact(t), t).toBe(true);
  expect(requestsNoContact('Thanks for the offer.\n> Please unsubscribe me')).toBe(false);
  for (const t of ['Vui lòng báo giá 500 chiếc U120B.', 'يرجى إرسال عرض سعر لـ 500 وحدة', 'Please quote 500 pieces of U120B'])
    expect(classifyInboundIntent(t).intent).toContain('RFQ');
  const delivery = (s: string) => deliveryFact({ claimText: s, evidenceExcerpt: s, evidenceSourceId: 's' } as Claim);
  expect(delivery('交期尚不明确')).toBe(false);
  expect(delivery('Lead time is not confirmed')).toBe(false);
  expect(delivery('Prazo de entrega de 15 dias')).toBe(true);
});
it('并发查询与空结果共享企业业务日预算，读取急停失败时不得外发', async () => {
  const { app, repository: r } = await createTestApp();
  try {
    const u = await registerUser(app),
      p = { ...u.principal, role: 'OWNER' as const },
      id = u.company.id;
    await saveAutopilotPolicy(r, p, id, { dailyEnrichCap: 1 });
    const client = { enrichDomain: vi.fn(async () => []) };
    await Promise.all(['www.example.org', 'example.org', 'other.example.org'].map((host) => paidLookup(r, p, id, client, host, 'Buyer')));
    await paidLookup(r, p, id, client, 'example.org', 'Buyer');
    expect(client.enrichDomain).toHaveBeenCalledTimes(1);
    expect((await getAutopilotDashboard(r, p, id)).enrichmentUsage).toMatchObject({ companies: 1, results: 0, remaining: 0 });
    vi.spyOn(r, 'getTenantEmergencyStop').mockRejectedValueOnce(new Error('offline'));
    await expect(assertOutboundAllowed(r, p)).rejects.toMatchObject({ statusCode: 503 });
  } finally {
    await app.close();
  }
});
it('资料入库后内容变化或文件缺失时，拒绝整封发送', async () => {
  const { app, repository: r } = await createTestApp();
  try {
    const u = await registerUser(app),
      p = { ...u.principal, role: 'OWNER' as const },
      companyId = u.company.id;
    const file = await r.createSource(
      p,
      {
        companyId,
        kind: 'PDF',
        title: 'catalog.pdf',
        mimeType: 'application/pdf',
        sha256: createHash('sha256').update('catalog').digest('hex'),
        storageKey: 'source',
        extractedText: 'catalog',
      },
      ['catalog'],
    );
    const storage = { put: async () => '', get: async () => Buffer.from('different') };
    await expect(loadLibraryAttachments(r, p, companyId, storage, [file.id])).rejects.toMatchObject({ code: 'ATTACHMENT_CHANGED' });
    await expect(loadLibraryAttachments(r, p, companyId, storage, [randomUUID()])).rejects.toMatchObject({
      code: 'ATTACHMENT_UNAVAILABLE',
    });
  } finally {
    await app.close();
  }
});
it('双项目独立暂停及成交，付款、冲销与改期后重算最早下一步，联动失败可重试', async () => {
  const { app, repository: r } = await createTestApp();
  try {
    const u = await registerUser(app),
      p = { ...u.principal, role: 'OWNER' as const },
      id = u.company.id;
    const [row] = await r.createCustomerIntake(p, id, [{ legalName: 'Beta Ltd', countryCode: 'GB', sourceType: 'OWN' }], false);
    const customerId = row!.customerId!;
    async function project(label: string) {
      const key = randomUUID();
      await r.createQuoteVersion({
        tenantId: p.tenantId,
        actorId: p.userId,
        companyId: id,
        idempotencyKey: key,
        requestHash: key,
        candidate: {
          id: key,
          createdAt: new Date().toISOString(),
          input: { customerId, term: 'SERVICE', currency: 'USD', goods: [{ description: label }] },
          result: { ready: true, computedTotal: '100' },
        },
      });
      return startPostQuoteFollowUpSequence(r, p, id, {
        customerId,
        quoteVersionId: key,
        customerName: 'Beta Ltd',
        channelId: 'mail',
        countryCode: 'GB',
      });
    }
    const a = await project('Training'),
      b = await project('Maintenance');
    expect((await listSequences(r, p, id)).length).toBe(2);
    const pause = (sequenceKey?: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/companies/' + id + '/mail-center/sequences/' + customerId + '/toggle',
        headers: auth(u.token),
        payload: { action: 'PAUSE', sequenceKey },
      });
    expect((await pause()).statusCode).toBe(409);
    expect((await pause(a.sequenceKey)).statusCode).toBe(200);
    const next = async () => (await r.getCustomer(p, customerId))!.nextActionAt?.slice(0, 10);
    let order = await createTradeOrder(
      r,
      p,
      id,
      tradeOrderInput.parse({
        quoteId: a.quoteVersionId,
        confirmation: 'signed',
        orderRef: 'order1',
        paymentDueAt: '2026-01-05',
        shipDueAt: '2026-01-15',
      }),
    );
    const seq = await listSequences(r, p, id);
    expect(seq.find((s) => s.sequenceKey === a.sequenceKey)?.status).toBe('COMPLETED');
    expect(seq.find((s) => s.sequenceKey === b.sequenceKey)?.status).toBe('ACTIVE');
    expect(await next()).toBe('2026-01-05');
    expect((await followUpPriorities(r, p, id, '2026-01-06')).get(customerId)).toContain('收款');
    for (const reference of ['first', 'second']) {
      order = await updateTradeOrder(r, p, id, order.id, {
        action: 'RECORD',
        revision: order.revision,
        entry: { type: 'PAYMENT', amount: '50', reference, occurredOn: '2026-01-05' },
      });
      expect(await next()).toBe(reference === 'first' ? '2026-01-05' : '2026-01-15');
    }
    order = await updateTradeOrder(r, p, id, order.id, {
      action: 'RECORD',
      revision: order.revision,
      entry: { type: 'REVERSAL', reference: 'rev', paymentRef: 'second', occurredOn: '2026-01-06', reason: 'failed' },
    });
    expect(await next()).toBe('2026-01-05');
    vi.spyOn(r, 'updateCustomer').mockRejectedValueOnce(new Error('busy'));
    order = await updateTradeOrder(r, p, id, order.id, {
      action: 'SCHEDULE',
      revision: order.revision,
      paymentDueAt: '2026-01-22',
      note: 'new terms',
    });
    expect((await followUpPriorities(r, p, id, '2026-01-06')).get(customerId)).toContain('联动');
    const { syncOrderActions } = await import('../src/routes/trade-orders.js');
    await syncOrderActions(r, p, id, customerId);
    expect(await next()).toBe('2026-01-15');
  } finally {
    await app.close();
  }
});

it('急停覆盖列表翻页以外的在途任务，其他租户不受影响', async () => {
  const { app, workflowRunner: w } = await createTestApp();
  try {
    const { principal: p, token } = await registerUser(app);
    w.register({ name: 'hold', inputSchema: { parse: () => ({}) }, run: async (ctx) => ctx.waitSignal('resume') });
    const other = randomUUID();
    const unrelated = await w.startWorkflow('hold', {}, { tenantId: other });
    for (let i = 0; i < 215; i++) await w.startWorkflow('hold', {}, { tenantId: p.tenantId });
    const r = await app.inject({ method: 'POST', url: '/api/v1/emergency-stop', headers: auth(token) });
    expect(r.json().receipt.cancelledRuns).toHaveLength(215);
    expect(await w.listRuns(p.tenantId, { activeOnly: true })).toHaveLength(0);
    expect(await w.listRuns(other, { activeOnly: true })).toHaveLength(1);
    await w.cancelRun(unrelated.runId);
  } finally {
    await app.close();
  }
});

it('批量确认仅预选有效有据的非敏感事实，重复文本不能绕过同一产品的冲突', () => {
  const fact = {
    status: 'PENDING',
    product: 'Service',
    evidenceSourceId: 's',
    evidenceExcerpt: 'test',
    claimText: '15 days',
    sensitive: false,
    factKey: 'delivery',
  };
  const claims = [
    { ...fact, id: 'a' },
    { ...fact, id: 'a2' },
    { ...fact, id: 'b', claimText: '45 days' },
    { ...fact, id: 'c', product: 'Other' },
    { ...fact, id: 'd', factKey: 'private', sensitive: true },
    { ...fact, id: 'e', factKey: 'expired', expiresOn: '2026-01-01' },
    { ...fact, id: 'f', factKey: 'no-proof', evidenceExcerpt: '' },
  ];
  expect(batchReviewIds(claims as Claim[], '2026-01-02')).toEqual(['c']);
});

it('对话申请全自动未通过时不启用旧策略，不改变产品授权', async () => {
  const { app, repository: r } = await createTestApp();
  try {
    const u = await registerUser(app),
      principal = { ...u.principal, role: 'OWNER' as const },
      companyId = u.company.id;
    await saveAutopilotPolicy(r, principal, companyId, { enabled: false, autonomyLevel: 'L2_WHITELIST_AUTO', whitelistSkus: ['A1'] });
    const tool = createServerTools().find((t) => t.name === 'autopilot_configure')!;
    const result = await tool.execute(
      { repository: r, principal, companyId, env: testEnv() } as ServerToolContext,
      tool.inputSchema.parse({ companyId, enabled: true, authorizeFullAuto: true, autonomyLevel: 'L3_FULL_AUTO', whitelistSkus: [] }),
    );
    expect(result.output).toMatchObject({ blockedFullAuto: true, policy: { enabled: false, whitelistSkus: ['A1'] } });
    expect((await getAutopilotDashboard(r, principal, companyId)).policy.enabled).toBe(false);
  } finally {
    await app.close();
  }
});
