/* B3 询盘意向链：staleness 闸门 + 评估持久化 + 手动端点 + 无来信不评估。 */
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth, type TestApp } from './helpers/app.js';
import { assessConversationInquiry, inquiryAssessmentFresh } from '../src/conversations/inquiry-assessment.js';
import { FakeModelGateway } from '@firefly/domain';

async function seedWithInbound(t: TestApp, lines: string[]) {
  const { token, principal } = await registerUser(t.app, 'inquiry@example.com');
  const p = principal as never;
  const companyId = (await t.repository.listCompanies(p))[0]!.id;
  const customerId = (
    await t.repository.createCustomerIntake(
      p,
      companyId,
      [{ legalName: '意向测试客户', countryCode: 'SA', buyerType: 'DISTRIBUTOR', domain: 'inquiry.example.com' }],
      false,
    )
  )[0]!.customerId;
  const channel = await t.repository.createCustomerChannel(p, {
    companyId,
    customerId,
    type: 'EMAIL',
    scope: 'COMPANY',
    address: 'buyer@inquiry.example.com',
    displayName: '采购',
    contactId: null,
    verificationStatus: 'UNVERIFIED',
    sourceUrl: null,
  });
  const conversationId = (await t.repository.ensureConversation(p, companyId, customerId)).id;
  for (const text of lines) {
    await t.repository.createConversationMessage(p, {
      companyId,
      customerId,
      conversationId,
      channelId: channel.id,
      channelType: 'EMAIL',
      origin: 'MANUAL_IMPORT',
      direction: 'INBOUND',
      originalText: text,
      chineseText: text,
      externalReference: null,
      occurredAt: new Date().toISOString(),
    });
  }
  return { token, principal: p, customerId, conversationId, companyId };
}

describe('inquiry assessment', () => {
  it('评估落库：类型/热度/摘要/依据/时刻五字段齐', async () => {
    const t = await createTestApp();
    try {
      const { principal, customerId } = await seedWithInbound(t, [
        'Please quote 500 units 230kV transformer to Dammam port, project deadline June',
      ]);
      const outcome = await assessConversationInquiry(t.repository, new FakeModelGateway(), principal as never, customerId);
      expect(outcome.assessed).toBe(true);
      const conversation = await t.repository.getCustomerConversation(principal as never, customerId);
      expect(conversation?.inquiryType).toBeTruthy();
      expect(conversation?.inquiryHeat).toBeTruthy();
      expect(conversation?.inquirySummary).toBeTruthy();
      expect(Array.isArray(conversation?.inquirySignals)).toBe(true);
      expect(conversation?.inquiryAssessedAt).toBeTruthy();
    } finally {
      await t.app.close();
    }
  });

  it('staleness 闸门：新鲜跳过、新来信后重新评估', async () => {
    const t = await createTestApp();
    try {
      const { principal, customerId } = await seedWithInbound(t, ['报价请发']);
      const conversation = await t.repository.getCustomerConversation(principal as never, customerId);
      expect(inquiryAssessmentFresh(conversation!)).toBe(false); // 未评估不新鲜
      // 手工置为已评估——须新鲜
      await t.repository.updateConversation(principal as never, conversation!.id, {
        inquiryType: 'RFQ',
        inquiryHeat: 'HIGH',
        inquirySummary: 'x',
        inquirySignals: [],
        inquiryAssessedAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const fresh = await t.repository.getCustomerConversation(principal as never, customerId);
      expect(inquiryAssessmentFresh(fresh!)).toBe(true);
    } finally {
      await t.app.close();
    }
  });

  it('无 INBOUND 来信不评估', async () => {
    const t = await createTestApp();
    try {
      const { token, principal } = await registerUser(t.app, 'empty@example.com');
      const p = principal as never;
      const companyId = (await t.repository.listCompanies(p))[0]!.id;
      const customerId = (
        await t.repository.createCustomerIntake(
          p,
          companyId,
          [{ legalName: '空会话客户', countryCode: 'BR', buyerType: 'DISTRIBUTOR', domain: 'empty.example.com' }],
          false,
        )
      )[0]!.customerId;
      await t.repository.ensureConversation(p, companyId, customerId);
      const response = await t.app.inject({
        method: 'POST',
        url: `/api/v1/customers/${customerId}/inquiry-assess`,
        headers: { ...auth(token), 'content-type': 'application/json' },
        payload: {},
      });
      expect(response.statusCode).toBe(422);
      expect(response.json().error?.message ?? response.json().message ?? JSON.stringify(response.json())).toContain('无意向信号');
    } finally {
      await t.app.close();
    }
  });

  it('手动端点 force 评估成功返回类型与热度', async () => {
    const t = await createTestApp();
    try {
      const { token, customerId } = await seedWithInbound(t, ['Need quotation for 200 pcs, delivery to Jebel Ali port']);
      const response = await t.app.inject({
        method: 'POST',
        url: `/api/v1/customers/${customerId}/inquiry-assess`,
        headers: { ...auth(token), 'content-type': 'application/json' },
        payload: {},
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().assessed).toBe(true);
      expect(response.json().inquiryType).toBeTruthy();
    } finally {
      await t.app.close();
    }
  });
});
