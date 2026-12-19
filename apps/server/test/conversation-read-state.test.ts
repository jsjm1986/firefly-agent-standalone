/* B1 未读状态链：写路径打点 + mark-read 幂等 + OUTBOUND 不参与未读语义。 */
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth, type TestApp } from './helpers/app.js';

async function seedConversation(t: TestApp) {
  const { token, principal } = await registerUser(t.app, 'reader@example.com');
  const p = principal as never;
  const companyId = (await t.repository.listCompanies(p as never))[0]!.id;
  const customerId = (
    await t.repository.createCustomerIntake(
      p as never,
      companyId,
      [{ legalName: '未读测试客户', countryCode: 'BR', buyerType: 'DISTRIBUTOR', domain: 'read-test.example.com' }],
      false,
    )
  )[0]!.customerId;
  const channel = await t.repository.createCustomerChannel(p as never, {
    companyId,
    customerId,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'buyer@read-test.example.com',
    displayName: '采购',
    contactId: null,
    verificationStatus: 'UNVERIFIED',
    sourceUrl: null,
  });
  const conversationId = (await t.repository.ensureConversation(p as never, companyId, customerId)).id;
  const write = (direction: 'INBOUND' | 'OUTBOUND', text: string) =>
    t.repository.createConversationMessage(p as never, {
      companyId,
      customerId,
      conversationId,
      channelId: channel.id,
      channelType: 'EMAIL',
      origin: 'MANUAL_IMPORT',
      direction,
      originalText: text,
      chineseText: null,
      externalReference: null,
      occurredAt: '2025-09-01T00:00:00Z',
    });
  return { token, customerId, conversationId, write, principal: p };
}

describe('conversation read state', () => {
  it('INBOUND 写入默认未读、OUTBOUND 落笔即读', async () => {
    const t = await createTestApp();
    try {
      const { write } = await seedConversation(t);
      const inbound = await write('INBOUND', '请报价 230kV 变压器');
      const outbound = await write('OUTBOUND', '收到，今天核实后回复');
      expect(inbound.readAt ?? null).toBeNull();
      expect(outbound.readAt).toBeTruthy();
    } finally {
      await t.app.close();
    }
  });

  it('mark-read 幂等：首次计数、二次清零，OUTBOUND 不受污染', async () => {
    const t = await createTestApp();
    try {
      const { token, customerId, conversationId, write, principal } = await seedConversation(t);
      await write('INBOUND', '来信一');
      await write('INBOUND', '来信二');
      await write('OUTBOUND', '我方回复');
      const headers = { ...auth(token), 'content-type': 'application/json' };
      const first = await t.app.inject({ method: 'POST', url: `/api/v1/customers/${customerId}/messages/mark-read`, headers, payload: {} });
      expect(first.statusCode).toBe(200);
      expect(first.json().marked).toBe(2);
      const second = await t.app.inject({
        method: 'POST',
        url: `/api/v1/customers/${customerId}/messages/mark-read`,
        headers,
        payload: {},
      });
      expect(second.json().marked).toBe(0);
      const window = await t.repository.listRecentConversationMessages(principal as never, [conversationId], 20);
      const messages = window.get(conversationId)?.messages ?? [];
      const inbound = messages.filter((m) => m.direction === 'INBOUND');
      expect(inbound.length).toBe(2);
      expect(inbound.every((m) => m.readAt)).toBe(true);
      // 新进 INBOUND 再次未读——打开语义持续生效而非一次性
      await write('INBOUND', '来信三');
      const third = await t.app.inject({ method: 'POST', url: `/api/v1/customers/${customerId}/messages/mark-read`, headers, payload: {} });
      expect(third.json().marked).toBe(1);
    } finally {
      await t.app.close();
    }
  });
});
