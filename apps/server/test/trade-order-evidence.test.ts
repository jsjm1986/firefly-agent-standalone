/* 履约凭据引用候选端点行为锁——证据指针的真实性纪律：
 * 外部单证编号手填，但沟通记录引用必须能指向系统内真实往来。
 * 端点按客户归拢最近往来、摘要去换行截断，且严格多租户/企业归属隔离。 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { auth, createTestApp, registerUser } from './helpers/app.js';

describe('履约凭据引用候选（evidence-candidates）', () => {
  it('按客户返回最近往来候选，摘要去换行截断，方向渠道日期齐备', async () => {
    const { app, repository } = await createTestApp();
    const registered = await registerUser(app);
    const token = registered.token;
    const p = { tenantId: registered.principal.tenantId, userId: registered.principal.userId, role: 'OWNER' as const };
    const company = await repository.createCompany(p, { legalName: '凭据候选厂', displayName: 'Evidence Co' });
    const [intake] = await repository.createCustomerIntake(
      p,
      company.id,
      [{ legalName: '候选买家', countryCode: 'VN', email: 'buyer@evidence.vn', sourceType: 'OWN' }],
      false,
    );
    const customerId = intake!.customerId;
    const channel = await repository.createCustomerChannel(p, {
      companyId: company.id,
      customerId,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'buyer@evidence.vn',
      displayName: '候选买家',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    const conversation = await repository.ensureConversation(p, company.id, customerId);
    const longText = 'Đã chuyển khoản 30% theo hợp đồng.\n\nXin xác nhận biên lai.\n' + 'x'.repeat(80);
    await repository.createConversationMessage(p, {
      companyId: company.id,
      customerId,
      conversationId: conversation.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      origin: 'MANUAL_IMPORT',
      direction: 'INBOUND',
      originalText: longText,
      chineseText: '已按合同汇款30%。',
      externalReference: null,
      occurredAt: '2026-12-20T09:00:00Z',
    });
    await repository.createConversationMessage(p, {
      companyId: company.id,
      customerId,
      conversationId: conversation.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      origin: 'REPLY_EXECUTION',
      direction: 'OUTBOUND',
      originalText: 'Thank you, we confirm receipt.',
      chineseText: '谢谢，确认已收到。',
      externalReference: null,
      occurredAt: '2026-12-21T09:00:00Z',
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/trade-orders/evidence-candidates?customerId=${customerId}`,
      headers: auth(token),
    });
    expect(res.statusCode).toBe(200);
    const { candidates } = res.json();
    expect(candidates).toHaveLength(2);
    const inbound = candidates.find((c: { direction: string }) => c.direction === 'INBOUND');
    const outbound = candidates.find((c: { direction: string }) => c.direction === 'OUTBOUND');
    expect(inbound).toBeTruthy();
    expect(outbound).toMatchObject({ channelType: 'EMAIL', occurredAt: '2026-12-21T09:00:00Z' });
    // 摘要去换行且截断——下拉行必须单行可呈现
    expect(inbound.excerpt).not.toContain('\n');
    expect(inbound.excerpt.length).toBeLessThanOrEqual(60);
    expect(typeof inbound.messageId).toBe('string');
  });

  it('跨企业客户拒绝访问——候选泄露即证据链泄露', async () => {
    const { app, repository } = await createTestApp();
    const registered = await registerUser(app);
    const token = registered.token;
    const p = { tenantId: registered.principal.tenantId, userId: registered.principal.userId, role: 'OWNER' as const };
    const companyA = await repository.createCompany(p, { legalName: '甲厂', displayName: 'A' });
    const companyB = await repository.createCompany(p, { legalName: '乙厂', displayName: 'B' });
    const [intake] = await repository.createCustomerIntake(
      p,
      companyB.id,
      [{ legalName: '乙厂买家', countryCode: 'VN', email: 'b@b.vn', sourceType: 'OWN' }],
      false,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${companyA.id}/trade-orders/evidence-candidates?customerId=${intake!.customerId}`,
      headers: auth(token),
    });
    expect(res.statusCode).toBe(404);
  });

  it('无会话客户返回空候选——下拉退化为纯手填', async () => {
    const { app, repository } = await createTestApp();
    const registered = await registerUser(app);
    const token = registered.token;
    const p = { tenantId: registered.principal.tenantId, userId: registered.principal.userId, role: 'OWNER' as const };
    const company = await repository.createCompany(p, { legalName: '空候选厂', displayName: 'Empty Co' });
    const [intake] = await repository.createCustomerIntake(
      p,
      company.id,
      [{ legalName: '沉默买家', countryCode: 'DE', email: 's@silent.de', sourceType: 'OWN' }],
      false,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/trade-orders/evidence-candidates?customerId=${intake!.customerId}`,
      headers: auth(token),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().candidates).toEqual([]);
  });

  it('未认证拒绝', async () => {
    const { app } = await createTestApp();
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${randomUUID()}/trade-orders/evidence-candidates?customerId=${randomUUID()}`,
    });
    expect(res.statusCode).toBe(401);
  });
});
