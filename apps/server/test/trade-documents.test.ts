import { unzipSync } from 'fflate';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { tradeCore } from '@firefly/domain';
import { auth, registerUser } from './helpers/app.js';
import { createDeterministicTestApp } from './helpers/deterministic.js';
import type { BuiltServer } from '../src/server.js';
import type { MemoryRepository } from '../src/db/memory-repository.js';
import type { Principal } from '../src/db/types.js';

type RegisteredUser = Awaited<ReturnType<typeof registerUser>>;
const principalOf = (user: RegisteredUser): Principal => ({ ...user.principal, role: user.principal.role as Principal['role'] });

async function createQuoteFixture(app: BuiltServer, repository: MemoryRepository, user: RegisteredUser) {
  const principal = principalOf(user);
  const company = await repository.createCompany(principal, { legalName: '单证测试制造有限公司', displayName: '单证测试' });
  await repository.createCustomerIntake(
    principal,
    company.id,
    [{ legalName: '演练采购商', countryCode: 'US', domain: 'buyer.invalid' }],
    false,
  );
  const customer = (await repository.listCustomers(principal, company.id))[0];
  if (!customer) throw new Error('测试客户创建失败');
  const input = tradeCore.demo();
  input.customerId = customer.id;
  input.simulation = false; // 手工制单也必须由服务端按演练客户标记。
  const created = await app.inject({
    method: 'POST',
    url: `/api/v1/companies/${company.id}/quotations`,
    headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
    payload: input,
  });
  if (created.statusCode !== 201) throw new Error(`报价创建失败：${created.body}`);
  return { principal, company, customer, quote: created.json().version as { id: string; revision: number } };
}

describe('贸易单证确定性 API', () => {
  it('生成报价配套单证快照，sha256 key 幂等且不可变', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const { company, quote } = await createQuoteFixture(app, repository, user);
    const url = `/api/v1/companies/${company.id}/quotations/${quote.id}/documents`;

    const created = await app.inject({ method: 'POST', url, headers: auth(user.token), payload: { type: 'QUOTATION' } });
    expect(created.statusCode).toBe(200);
    expect(created.json().document.type).toBe('QUOTATION');
    expect(created.json().document.versionId).toBe(quote.id);
    expect(created.json().document.revision).toBe(quote.revision);
    expect(created.json().document.status).toBe('DRAFT');
    expect(created.json().document.simulation).toBe(true);
    expect(created.json().document.key).toMatch(/^[a-f0-9]{64}$/);

    const replay = await app.inject({ method: 'POST', url, headers: auth(user.token), payload: { type: 'QUOTATION' } });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().document.id).toBe(created.json().document.id);
    const list = await app.inject({ method: 'GET', url, headers: auth(user.token) });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);
    expect(list.json().items[0].id).toBe(created.json().document.id);
    const pi = await app.inject({ method: 'POST', url, headers: auth(user.token), payload: { type: 'PI' } });
    const bundle = (ids: string[]) => app.inject({ method: 'POST', url: url + '/bundle', headers: auth(user.token), payload: { ids } });
    expect((await bundle([created.json().document.id, randomUUID()])).statusCode).toBe(404);
    const zipped = await bundle([created.json().document.id, pi.json().document.id]);
    expect(zipped.statusCode).toBe(200);
    const files = Object.values(unzipSync(zipped.rawPayload));
    expect(files.length).toBe(2);
    for (const file of files) expect(Buffer.from(file).subarray(0, 5).toString()).toBe('%PDF-');
    await app.close();
  });

  it('附件预览不落单证记录，签发后渲染既有真身', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const { company, quote } = await createQuoteFixture(app, repository, user);
    const base = `/api/v1/companies/${company.id}/quotations/${quote.id}/documents`;

    // 预览是只读动作：渲染 PDF 真身但不产生任何单证记录——正式单证只在用户明确签发或实际发送时落库。
    const preview = await app.inject({ method: 'GET', url: `${base}/preview?type=QUOTATION`, headers: auth(user.token) });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toBe('application/pdf');
    expect(preview.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    const afterPreview = await app.inject({ method: 'GET', url: base, headers: auth(user.token) });
    expect(afterPreview.json().items).toHaveLength(0);

    // 非法单证类型拒绝——预览范围与可附挂类型一致（QUOTATION/PI）。
    const badType = await app.inject({ method: 'GET', url: `${base}/preview?type=INVOICE`, headers: auth(user.token) });
    expect(badType.statusCode).toBe(400);

    // 签发正式单证后预览同类型——渲染既有单证真身（与发送件同一份内容），仍不产生新记录。
    const created = await app.inject({ method: 'POST', url: base, headers: auth(user.token), payload: { type: 'QUOTATION' } });
    expect(created.statusCode).toBe(200);
    const previewAfter = await app.inject({ method: 'GET', url: `${base}/preview?type=QUOTATION`, headers: auth(user.token) });
    expect(previewAfter.statusCode).toBe(200);
    expect(previewAfter.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    const finalList = await app.inject({ method: 'GET', url: base, headers: auth(user.token) });
    expect(finalList.json().items).toHaveLength(1);

    // PI 类型独立预览——与 QUOTATION 互不干扰。
    const piPreview = await app.inject({ method: 'GET', url: `${base}/preview?type=PI`, headers: auth(user.token) });
    expect(piPreview.statusCode).toBe(200);
    expect(piPreview.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    await app.close();
  });

  it('按单证类型执行中文必填校验，完整装箱单可保存', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const { company, quote } = await createQuoteFixture(app, repository, user);
    const url = `/api/v1/companies/${company.id}/quotations/${quote.id}/documents`;

    const invoice = await app.inject({ method: 'POST', url, headers: auth(user.token), payload: { type: 'INVOICE' } });
    expect(invoice.statusCode).toBe(422);
    expect(invoice.json().error.code).toBe('ORDER_REQUIRED');
    expect(invoice.json().error.message).toBe('请先填写真实订单或双方确认记录');

    const packingInvalid = await app.inject({
      method: 'POST',
      url,
      headers: auth(user.token),
      payload: { type: 'PACKING', orderRef: 'PO-1', shipmentRef: 'SH-1' },
    });
    expect(packingInvalid.statusCode).toBe(422);
    expect(packingInvalid.json().error.code).toBe('PACKING_REQUIRED');

    const packing = await app.inject({
      method: 'POST',
      url,
      headers: auth(user.token),
      payload: {
        type: 'PACKING',
        orderRef: 'PO-1',
        shipmentRef: 'SH-1',
        packages: '12',
        marks: 'ANBO / CTN 1-12',
        netKg: '100',
        grossKg: '120',
      },
    });
    expect(packing.statusCode).toBe(200);
    expect(packing.json().document.type).toBe('PACKING');

    const contract = await app.inject({ method: 'POST', url, headers: auth(user.token), payload: { type: 'CONTRACT', orderRef: 'PO-1' } });
    expect(contract.statusCode).toBe(422);
    expect(contract.json().error.code).toBe('TERMS_REQUIRED');
    await app.close();
  });

  it('跨租户单证为 404，VIEWER 不能写单证', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const other = await registerUser(app, 'other@example.com');
    const { company, quote } = await createQuoteFixture(app, repository, user);
    const url = `/api/v1/companies/${company.id}/quotations/${quote.id}/documents`;
    const cross = await app.inject({ method: 'GET', url, headers: auth(other.token) });
    expect(cross.statusCode).toBe(404);
    const viewerToken = app.jwt.sign({
      tenantId: user.principal.tenantId,
      userId: randomUUID(),
      email: 'viewer@example.com',
      role: 'VIEWER',
    });
    const write = await app.inject({ method: 'POST', url, headers: auth(viewerToken), payload: { type: 'QUOTATION' } });
    expect(write.statusCode).toBe(403);
    const badQuote = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/quotations/${randomUUID()}/documents`,
      headers: auth(user.token),
    });
    expect(badQuote.statusCode).toBe(404);
    expect(badQuote.json().error.code).toBe('QUOTE_NOT_FOUND');
    await app.close();
  });

  it('批次引用不匹配时错误列出已登记批次，零批次保持登记引导', async () => {
    /* 出运凭据是单证真实性的锚点。引用编号笔误时，仅说「请先登记」会误导用户重复登记；
     * 列出已登记批次让错误可行动化——用户一眼看出是笔误还是真缺登记。 */
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '批次锁定制造有限公司', displayName: '批次锁定' });
    await repository.createCustomerIntake(
      principal,
      company.id,
      [{ legalName: '真实采购商', countryCode: 'VN', domain: 'real-buyer.vn' }],
      false,
    );
    const customer = (await repository.listCustomers(principal, company.id))[0];
    if (!customer) throw new Error('测试客户创建失败');
    const input = tradeCore.demo();
    input.customerId = customer.id;
    input.simulation = false;
    const quoteCreated = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
      payload: input,
    });
    if (quoteCreated.statusCode !== 201) throw new Error(`报价创建失败：${quoteCreated.body}`);
    const quote = quoteCreated.json().version as { id: string };
    const ordersUrl = `/api/v1/companies/${company.id}/trade-orders`;
    const created = await app.inject({
      method: 'POST',
      url: ordersUrl,
      headers: auth(user.token),
      payload: {
        quoteId: quote.id,
        orderRef: 'PO-LOCK-1',
        confirmation: '买家邮件确认',
        shipDueAt: '2027-02-10',
        paymentDueAt: '2027-02-05',
        repurchaseAt: null,
      },
    });
    expect(created.statusCode).toBe(200);
    const order = created.json().order as { id: string; revision: number };
    const recorded = await app.inject({
      method: 'PATCH',
      url: `${ordersUrl}/${order.id}`,
      headers: auth(user.token),
      payload: {
        revision: order.revision,
        action: 'RECORD',
        entry: { type: 'SHIPMENT', reference: 'EXW-PICKUP-01', occurredOn: '2026-12-23', final: true },
      },
    });
    expect(recorded.statusCode).toBe(200);

    const url = `/api/v1/companies/${company.id}/quotations/${quote.id}/documents`;
    const packing = {
      type: 'PACKING',
      orderRef: 'PO-LOCK-1',
      packages: '12',
      marks: 'ANBO / CTN 1-12',
      netKg: '100',
      grossKg: '120',
    };
    const typo = await app.inject({
      method: 'POST',
      url,
      headers: auth(user.token),
      payload: { ...packing, orderId: order.id, shipmentRef: 'EXW-PICKUP-O1' },
    });
    expect(typo.statusCode).toBe(422);
    expect(typo.json().error.code).toBe('SHIPMENT_NOT_RECORDED');
    expect(typo.json().error.message).toContain('EXW-PICKUP-01');
    expect(typo.json().error.message).toContain('已登记批次');

    const bare = await app.inject({
      method: 'POST',
      url: ordersUrl,
      headers: auth(user.token),
      payload: {
        quoteId: quote.id,
        orderRef: 'PO-LOCK-2',
        confirmation: '买家邮件确认',
        shipDueAt: null,
        paymentDueAt: null,
        repurchaseAt: null,
      },
    });
    const bareOrder = bare.json().order as { id: string };
    const missing = await app.inject({
      method: 'POST',
      url,
      headers: auth(user.token),
      payload: { ...packing, orderRef: 'PO-LOCK-2', orderId: bareOrder.id, shipmentRef: 'WHATEVER-1' },
    });
    expect(missing.statusCode).toBe(422);
    expect(missing.json().error.message).toBe('请先为这笔订单登记对应的出运凭据');

    const matched = await app.inject({
      method: 'POST',
      url,
      headers: auth(user.token),
      payload: { ...packing, orderId: order.id, shipmentRef: 'EXW-PICKUP-01' },
    });
    expect(matched.statusCode).toBe(200);
    expect(matched.json().document.shipmentRef).toBe('EXW-PICKUP-01');
    await app.close();
  });
});
