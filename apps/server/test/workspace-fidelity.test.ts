import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import type { Principal } from '../src/db/types.js';

const principalOf = (user: Awaited<ReturnType<typeof registerUser>>): Principal => ({
  ...user.principal,
  role: user.principal.role as Principal['role'],
});

describe('workspace 保真收尾', () => {
  it('POST /companies 对齐旧语义：任何已登录角色（含 VIEWER/REVIEWER）均可创建企业', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    for (const role of ['OPERATOR', 'REVIEWER', 'VIEWER'] as const) {
      const token = app.jwt.sign({ tenantId: principal.tenantId, userId: randomUUID(), email: `${role.toLowerCase()}@example.com`, role });
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/companies',
        headers: auth(token),
        payload: { legalName: `${role}角色测试制造有限公司`, displayName: `${role}企业` },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().company.displayName).toBe(`${role}企业`);
    }
    const audits = await repository.listAudit(principal, 20);
    expect(audits.filter((row) => row.action === 'company.created').length).toBe(3);
    // 未认证仍然 401
    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/v1/companies',
      payload: { legalName: '匿名测试有限公司', displayName: '匿名' },
    });
    expect(anonymous.statusCode).toBe(401);
    await app.close();
  });

  it('PATCH companies/:id/registry 外文注册名更正：OWNER 可写、审计落库、越权跨租户拒绝', async () => {
    /* foreignTradeName 是单证与拟稿署名的确定性事实源（绝不音译的护栏）——
     * 更正通道 itself 必须同等级设防：法人级事实只有 OWNER/ADMIN 可改。 */
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '注册更正测试制造有限公司', displayName: '注册更正' });
    const url = `/api/v1/companies/${company.id}/registry`;

    const updated = await app.inject({
      method: 'PATCH',
      url,
      headers: auth(user.token),
      payload: { foreignTradeName: 'Registry Correction Manufacturing Co., Ltd.' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().company.foreignTradeName).toBe('Registry Correction Manufacturing Co., Ltd.');
    const persisted = await repository.getCompany(principal, company.id);
    expect(persisted?.foreignTradeName).toBe('Registry Correction Manufacturing Co., Ltd.');
    const audits = await repository.listAudit(principal, 10);
    expect(audits.some((row) => row.action === 'company.registry_updated')).toBe(true);

    const cleared = await app.inject({ method: 'PATCH', url, headers: auth(user.token), payload: { foreignTradeName: null } });
    expect(cleared.statusCode).toBe(200);
    expect((await repository.getCompany(principal, company.id))?.foreignTradeName ?? null).toBeNull();

    for (const role of ['OPERATOR', 'REVIEWER', 'VIEWER'] as const) {
      const token = app.jwt.sign({ tenantId: principal.tenantId, userId: randomUUID(), email: `${role.toLowerCase()}@example.com`, role });
      const denied = await app.inject({ method: 'PATCH', url, headers: auth(token), payload: { foreignTradeName: 'X Co.' } });
      expect(denied.statusCode).toBe(403);
    }
    const other = await registerUser(app, 'other-registry@example.com');
    const cross = await app.inject({ method: 'PATCH', url, headers: auth(other.token), payload: { foreignTradeName: 'X Co.' } });
    expect(cross.statusCode).toBe(404);
    const empty = await app.inject({ method: 'PATCH', url, headers: auth(user.token), payload: { foreignTradeName: '   ' } });
    expect(empty.statusCode).toBe(400);
    const anonymous = await app.inject({ method: 'PATCH', url, payload: { foreignTradeName: 'X Co.' } });
    expect(anonymous.statusCode).toBe(401);
    await app.close();
  });

  it('workspace/open 会话内嵌消息封顶 50 条并携带 messageCount/hasMore', async () => {
    const { app, repository } = await createTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '消息封顶测试制造有限公司', displayName: '消息封顶' });
    await repository.createCustomerIntake(
      principal,
      company.id,
      [
        { legalName: '繁忙客户', countryCode: 'BR', email: 'busy@example.com' },
        { legalName: '安静客户', countryCode: 'ES', email: 'quiet@example.com' },
      ],
      false,
    );
    const [busy, quiet] = await repository.listCustomers(principal, company.id);
    const busyChannel = await repository.createCustomerChannel(principal, {
      companyId: company.id,
      customerId: busy!.id,
      contactId: null,
      type: 'EMAIL',
      scope: 'COMPANY',
      address: 'busy@example.com',
      displayName: '繁忙客户 · EMAIL',
      verificationStatus: 'OPERATOR_CONFIRMED',
      sourceUrl: null,
    });
    const conversation = await repository.ensureConversation(principal, company.id, busy!.id);
    for (let index = 0; index < 60; index += 1) {
      await repository.createConversationMessage(principal, {
        companyId: company.id,
        conversationId: conversation.id,
        customerId: busy!.id,
        channelId: busyChannel.id,
        channelType: 'EMAIL',
        direction: index % 2 ? 'OUTBOUND' : 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: `message-${index}`,
        chineseText: `消息 ${index}`,
        externalReference: null,
        occurredAt: new Date(Date.UTC(2024, 0, 1, 0, 0, index)).toISOString(),
      });
    }
    await repository.ensureConversation(principal, company.id, quiet!.id);

    const open = await app.inject({
      method: 'POST',
      url: '/api/v1/workspace/open',
      headers: auth(user.token),
      payload: { companyId: company.id },
    });
    expect(open.statusCode).toBe(200);
    const conversations = open.json().conversations as Array<{
      customerId: string;
      messages: Array<{ originalText: string }>;
      messageCount: number;
      hasMore: boolean;
    }>;
    const busyRow = conversations.find((row) => row.customerId === busy!.id)!;
    expect(busyRow.messages).toHaveLength(50);
    expect(busyRow.messageCount).toBe(60);
    expect(busyRow.hasMore).toBe(true);
    // 保留的是「最近」50 条：首条应为第 10 条（0 起），末条为第 59 条
    expect(busyRow.messages[0]!.originalText).toBe('message-10');
    expect(busyRow.messages.at(-1)!.originalText).toBe('message-59');
    const quietRow = conversations.find((row) => row.customerId === quiet!.id)!;
    expect(quietRow.messages).toHaveLength(0);
    expect(quietRow.messageCount).toBe(0);
    expect(quietRow.hasMore).toBe(false);
    await app.close();
  });
});
