import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { buildServer } from '../../src/server.js';
import { testEnv } from '../../src/env.js';
import { registerUser } from '../helpers/app.js';
import { reviewRelationships } from '../../src/workflows/relationship-care.js';

const databaseUrl = process.env.DATABASE_URL;
it.skipIf(!databaseUrl)(
  '复查预览不写入，后台持久化去重，保留人工跟进，校验租户及暂停恢复版本',
  async () => {
    const app = await buildServer({ env: testEnv({ DATABASE_URL: databaseUrl! }) });
    try {
      const owner = await registerUser(app, randomUUID() + '@example.com');
      const other = await registerUser(app, randomUUID() + '@example.com');
      const p = { ...owner.principal, role: 'OWNER' as const },
        companyId = owner.company.id,
        repo = app.repository;
      const customerId = (
        await repo.createCustomerIntake(
          p,
          companyId,
          [{ legalName: 'Harbour Consulting Ltd', countryCode: 'GB', buyerType: '总包', domain: 'northharbour.co.uk' }],
          false,
        )
      )[0]!.customerId;
      await repo.updateCustomer(p, customerId, { status: 'ACTIVE' });
      const { id: channelId } = await repo.createCustomerChannel(p, {
        companyId,
        customerId,
        scope: 'COMPANY',
        type: 'EMAIL',
        address: 'buyer@northharbour.co.uk',
        contactId: null,
        displayName: '采购',
        verificationStatus: 'VERIFIED',
        sourceUrl: null,
      });
      const { id: conversationId } = await repo.ensureConversation(p, companyId, customerId);
      const last = await repo.createConversationMessage(p, {
        companyId,
        customerId,
        conversationId,
        channelId,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: 'Please quote for translation services',
        chineseText: '',
        externalReference: null,
        occurredAt: new Date(Date.now() - 86400000).toISOString(),
      });
      const url = '/api/v1/workspace/relationship-care',
        headers = { authorization: 'Bearer ' + owner.token };
      const read = async () => (await app.inject({ method: 'GET', url: url + '?companyId=' + companyId + '&preview=1', headers })).json();
      const post = (action: string, revision: number) =>
        app.inject({ method: 'POST', url, headers, payload: { companyId, action, revision, days: 30 } });
      expect(
        (await app.inject({ method: 'GET', url: url + '?companyId=' + companyId, headers: { authorization: 'Bearer ' + other.token } }))
          .statusCode,
      ).toBe(404);
      expect(await read()).toMatchObject({
        enabled: true,
        plan: { status: 'IDLE' },
        preview: { created: 0, items: [{ customerId, kind: 'REPLY' }] },
      });
      expect(await repo.listFollowUpPlans(p, companyId)).toHaveLength(0);
      const threadId = (await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: { companyId } })).json().thread.id;
      const turn = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/threads/' + threadId + '/messages',
          headers,
          payload: { content: '开启客户长期跟进，每天复查，共30天' },
        })
      ).json().run;
      expect((await app.runtime.waitForRun(turn.id, { timeoutMs: 4500, until: ['waiting_approval', 'completed', 'failed'] })).status).toBe(
        'waiting_approval',
      );
      const [pending] = await app.runtime.listPendingApprovals(threadId);
      expect(pending).toMatchObject({ tool: 'relationship_care_change', args: { companyId, days: 30, revision: 0 } });
      expect((await read()).plan.status).toBe('IDLE');
      const approve = (edits?: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/approvals/' + pending!.id + '/decision',
          headers,
          payload: { decision: 'approved', ...(edits ? { edits } : {}) },
        });
      expect((await approve({ days: 365 })).statusCode).toBe(409);
      expect((await approve()).statusCode).toBe(200);
      expect((await app.runtime.waitForRun(turn.id, { timeoutMs: 5000 })).status).toBe('completed');
      await vi.waitFor(async () => expect((await read()).plan).toMatchObject({ status: 'ACTIVE', revision: 2, created: 1, completed: 1 }), {
        timeout: 10000,
      });
      expect((await post('pause', 1)).statusCode).toBe(409);
      expect((await post('pause', 2)).json().plan.status).toBe('PAUSED');
      expect((await post('resume', 3)).json().plan.status).toBe('ACTIVE');
      expect((await post('cancel', 4)).json().plan.status).toBe('CANCELLED');
      expect((await reviewRelationships(repo, p, companyId, { apply: true })).created).toBe(0);
      const [existing] = await repo.listFollowUpPlans(p, companyId);
      expect(existing?.suggestedChannelId).toBeNull();
      const result = await repo.replaceOpenFollowUpPlan(p, {
        ...existing!,
        id: randomUUID(),
        skipIfOpen: true,
        reason: 'SIGNAL_REVIEW',
        expectedMessageId: last.id,
      });
      expect(result.id).toBe(existing!.id);
      expect(await repo.listFollowUpPlans(p, companyId)).toHaveLength(1);
    } finally {
      await app.close();
    }
  },
  25000,
);
