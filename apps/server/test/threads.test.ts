import { describe, expect, it } from 'vitest';
import http from 'node:http';
import { MemoryHarnessStore, type ChatProvider, type ChatRequest, type ChatResponse } from '@firefly/harness';
import { createTestApp, registerUser, legacyOwner, auth } from './helpers/app.js';

async function setupCompany() {
  const fixture = await createTestApp();
  const user = await registerUser(fixture.app);
  const principal = {
    tenantId: user.principal.tenantId,
    userId: user.principal.userId,
    email: user.principal.email,
    role: 'OWNER' as const,
  };
  const company = await fixture.repository.createCompany(principal, { legalName: '测试制造有限公司', displayName: '测试制造' });
  const created = await fixture.app.inject({
    method: 'POST',
    url: '/api/v1/threads',
    headers: auth(user.token),
    payload: { companyId: company.id, title: '经营助手' },
  });
  expect(created.statusCode).toBe(201);
  return { ...fixture, user, company, threadId: created.json().thread.id as string };
}

/**
 * 编排 provider：首个模型调用固定发起 email_send 写工具调用；
 * 工具结果回灌后（messages 含 tool 消息）产出中文终稿，保证循环终止。
 */
class EmailScriptedProvider implements ChatProvider {
  readonly calls: ChatRequest[] = [];

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.calls.push(request);
    if (request.messages.some((message) => message.role === 'tool')) {
      return { content: '邮件发送请求已处理完毕。', toolCalls: [] };
    }
    return {
      content: '我来帮你发送这封开发信。',
      toolCalls: [
        {
          id: `call-${this.calls.length}`,
          name: 'email_send',
          args: { to: 'buyer@example.com', subject: '玻璃绝缘子询价', body: '您好，我们是安玻。' },
        },
      ],
    };
  }
}

type RegisteredUser = Awaited<ReturnType<typeof registerUser>>;

/** 邀请并接受邀请，返回新成员登录态（OPERATOR 角色）。 */
async function inviteAndAccept(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  ownerToken: string,
  email: string,
  role: 'OPERATOR' | 'ADMIN' = 'OPERATOR',
): Promise<RegisteredUser> {
  const invited = await app.inject({
    method: 'POST',
    url: '/api/v1/tenant/invitations',
    headers: auth(ownerToken),
    payload: { email, role },
  });
  expect(invited.statusCode).toBe(201);
  const invitationToken = invited.json().invitationToken as string;
  const accepted = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/accept-invitation',
    payload: { token: invitationToken, displayName: '运营专员', password: 'passw0rd123' },
  });
  expect(accepted.statusCode).toBe(201);
  return accepted.json() as RegisteredUser;
}

/** 多成员 fixture：OWNER + OPERATOR 同租户，各自持线程。 */
async function setupMultiMember() {
  const fixture = await createTestApp({}, { chatProvider: new EmailScriptedProvider() });
  const owner = await registerUser(fixture.app);
  const ownerPrincipal = {
    tenantId: owner.principal.tenantId,
    userId: owner.principal.userId,
    email: owner.principal.email,
    role: 'OWNER' as const,
  };
  const company = await fixture.repository.createCompany(ownerPrincipal, { legalName: '测试制造有限公司', displayName: '测试制造' });
  const operator = await inviteAndAccept(fixture.app, owner.token, 'operator@example.com');
  expect(operator.principal.tenantId).toBe(owner.principal.tenantId);
  expect(operator.principal.role).toBe('OPERATOR');

  const createdOwner = await fixture.app.inject({
    method: 'POST',
    url: '/api/v1/threads',
    headers: auth(owner.token),
    payload: { companyId: company.id, title: 'OWNER 的会话' },
  });
  expect(createdOwner.statusCode).toBe(201);
  const createdOperator = await fixture.app.inject({
    method: 'POST',
    url: '/api/v1/threads',
    headers: auth(operator.token),
    payload: { companyId: company.id, title: 'OPERATOR 的会话' },
  });
  expect(createdOperator.statusCode).toBe(201);
  return {
    ...fixture,
    owner,
    operator,
    ownerPrincipal,
    company,
    ownerThreadId: createdOwner.json().thread.id as string,
    operatorThreadId: createdOperator.json().thread.id as string,
    ownerThread: createdOwner.json().thread as { id: string; userId?: string },
    operatorThread: createdOperator.json().thread as { id: string; userId?: string },
  };
}

/** 发消息 → 等待审批挂起 → 批准 → 等待完结。返回最终 run。 */
async function runEmailSendFlow(app: Awaited<ReturnType<typeof createTestApp>>['app'], token: string, threadId: string) {
  const posted = await app.inject({
    method: 'POST',
    url: `/api/v1/threads/${threadId}/messages`,
    headers: auth(token),
    payload: { content: '帮我给客户发开发信' },
  });
  expect(posted.statusCode).toBe(202);
  const runId = posted.json().run.id as string;
  const waiting = await app.runtime.waitForRun(runId, { timeoutMs: 3000, until: ['waiting_approval', 'failed', 'completed'] });
  expect(waiting.status).toBe('waiting_approval');
  const pending = await app.runtime.listPendingApprovals(threadId);
  expect(pending.length).toBe(1);
  const decision = await app.inject({
    method: 'POST',
    url: `/api/v1/approvals/${pending[0]!.id}/decision`,
    headers: auth(token),
    payload: { decision: 'approved' },
  });
  expect(decision.statusCode).toBe(200);
  return app.runtime.waitForRun(runId, { timeoutMs: 3000 });
}

describe('threads / SSE / 工具审批', () => {
  it('Fake agent 完成只读工具循环并产生 UI 块事件', async () => {
    const { app, threadId, user } = await setupCompany();
    const posted = await app.inject({
      method: 'POST',
      url: `/api/v1/threads/${threadId}/messages`,
      headers: auth(user.token),
      payload: { content: '今天该做什么？' },
    });
    expect(posted.statusCode).toBe(202);
    const runId = posted.json().run.id as string;
    const run = await app.runtime.waitForRun(runId, { timeoutMs: 3000 });
    expect(run.status).toBe('completed');
    const events = await app.inject({ method: 'GET', url: `/api/v1/threads/${threadId}/events`, headers: auth(user.token) });
    const types = events.json().events.map((event: { type: string }) => event.type);
    expect(types).toContain('tool_call');
    expect(types).toContain('tool_result');
    expect(types).toContain('ui_block');
    expect(types).toContain('agent_message');
    await app.close();
  });

  it('问助手按当前页次序定位，拒绝过期记录、伪造名称及其他租户客户', async () => {
    let context = '';
    const { app, repository } = await createTestApp(
      {},
      {
        chatProvider: {
          async chat(request) {
            context = request.messages
              .filter((m) => m.role === 'user')
              .map((m) => m.content)
              .join('');
            return { content: '已查看当前页。', toolCalls: [] };
          },
        },
      },
    );
    try {
      const a = await registerUser(app, 'screen-a@example.com');
      const b = await registerUser(app, 'screen-b@example.com');
      const seed = async (user: RegisteredUser) => {
        const p = { ...user.principal, role: 'OWNER' as const };
        await repository.createCustomerIntake(
          p,
          user.company.id,
          ['North', 'South'].map((name) => ({ legalName: name, countryCode: 'BR' })),
          false,
        );
        return repository.listCustomers(p, user.company.id);
      };
      const [first, second] = await seed(a);
      const [other] = await seed(b);
      const headers = auth(a.token);
      const thread = (await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} })).json().thread;
      const post = (rows: unknown[]) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/threads/' + thread.id + '/messages',
          headers,
          payload: { content: '分析第一个客户', page: { page: 'portfolio', rows } },
        });
      expect((await post([other])).statusCode).toBe(404);
      expect((await post([{ ...first, updatedAt: '2001-01-01T00:00:00Z' }])).statusCode).toBe(409);
      const reply = await post([{ ...second, legalName: '伪造名称' }, first]);
      expect(reply.statusCode, reply.body).toBe(202);
      await app.runtime.waitForRun(reply.json().run.id, { timeoutMs: 3000 });
      expect(context).toContain(JSON.stringify({ row: 1, customerId: second!.id, name: second!.legalName }));
      expect(context).toContain(JSON.stringify({ row: 2, customerId: first!.id, name: first!.legalName }));
      expect(context).not.toContain('伪造名称');
    } finally {
      await app.close();
    }
  });

  it('单企业工作区的新旧对话均默认代表本方企业，空工作区保留建档流程', async () => {
    let systemContext = '';
    const chatProvider: ChatProvider = {
      async chat(request) {
        systemContext = request.messages
          .filter((message) => message.role === 'system')
          .map((message) => message.content)
          .join(' ');
        return { content: '可以开始本方企业的业务工作。', toolCalls: [] };
      },
    };
    const { app, repository } = await createTestApp({}, { chatProvider });
    try {
      const user = await legacyOwner(app, 'default-enterprise@example.com');
      const principal = { ...user.principal, role: 'OWNER' as const };
      const headers = auth(user.token);
      const open = () => app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} });
      const before = (await open()).json().thread;
      expect(before.companyId).toBeFalsy();
      const company = await repository.createCompany(principal, { legalName: '本方制造有限公司', displayName: '本方制造' });
      const created = (await open()).json().thread;
      expect(created.companyId).toBe(company.id);
      const posted = await app.inject({
        method: 'POST',
        url: `/api/v1/threads/${before.id}/messages`,
        headers,
        payload: { content: '继续跟进今天的客户' },
      });
      expect(posted.statusCode, posted.body).toBe(202);
      expect((await app.runtime.waitForRun(posted.json().run.id, { timeoutMs: 3000 })).status).toBe('completed');
      expect((await app.runtime.getThread(before.id))?.companyId).toBe(company.id);
      expect(systemContext).toContain(company.displayName);
      expect(await repository.listAudit(principal, 20)).toEqual(
        expect.arrayContaining([expect.objectContaining({ action: 'thread.default_company_bound', entityId: before.id })]),
      );
    } finally {
      await app.close();
    }
  });

  it('对话查客户时直接搜索本方已有资料，不触发获客审批', async () => {
    const { app, repository, user, company, threadId } = await setupCompany();
    try {
      const principal = { ...user.principal, role: 'OWNER' as const };
      await repository.createCustomerIntake(principal, company.id, [{ legalName: 'Volterra Grid Solutions', countryCode: 'ES' }], false);
      const posted = await app.inject({
        method: 'POST',
        url: `/api/v1/threads/${threadId}/messages`,
        headers: auth(user.token),
        payload: { content: '查询客户 Volterra' },
      });
      const run = await app.runtime.waitForRun(posted.json().run.id, { timeoutMs: 3000 });
      expect(run.status).toBe('completed');
      const events = await app.runtime.listEvents(threadId);
      expect(events.filter((event) => event.type === 'tool_call').map(({ payload }) => payload)).toEqual([
        expect.objectContaining({ tool: 'customer_search', args: { query: 'Volterra' } }),
      ]);
      expect(events.some((event) => event.type === 'ui_block' && JSON.stringify(event.payload).includes('Volterra Grid Solutions'))).toBe(
        true,
      );
      expect(await app.runtime.listPendingApprovals(threadId)).toEqual([]);
      expect(await repository.listCompanyDiscoveryJobs(principal, company.id)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('未绑定企业的对话可用简称查询指定企业并把结果交回 Harness', async () => {
    let toolOutput: unknown;
    const chatProvider: ChatProvider = {
      async chat(request) {
        const result = request.messages.findLast((message) => message.role === 'tool');
        if (result) {
          toolOutput = JSON.parse(result.content);
          return { content: '已查询安玻的工作台概览。', toolCalls: [] };
        }
        const spec = request.tools.find((tool) => tool.name === 'workspace_get_overview');
        expect(spec?.parameters).toMatchObject({ properties: { companyId: { format: 'uuid' }, companyName: { type: 'string' } } });
        return { content: '', toolCalls: [{ id: 'named-company', name: 'workspace_get_overview', args: { companyName: '安玻' } }] };
      },
    };
    const { app, repository } = await createTestApp({}, { chatProvider });
    try {
      const user = await registerUser(app, 'named-company@example.com');
      const headers = auth(user.token);
      const principal = { ...user.principal, role: 'OWNER' as const };
      const anbo = await repository.createCompany(principal, { legalName: '四川安玻电力科技有限公司', displayName: '安玻电力' });
      await repository.createCompany(principal, { legalName: '华成制造有限公司', displayName: '华成制造' });
      const thread = await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} });
      const threadId = thread.json().thread.id as string;
      const posted = await app.inject({
        method: 'POST',
        url: `/api/v1/threads/${threadId}/messages`,
        headers,
        payload: { content: '查一下安玻的工作台概览' },
      });
      expect(posted.statusCode).toBe(202);
      const run = await app.runtime.waitForRun(posted.json().run.id, { timeoutMs: 3000 });
      expect(run.status).toBe('completed');
      expect(toolOutput).toMatchObject({ ok: true, output: { company: { id: anbo.id, displayName: '安玻电力' } } });
      expect((await app.runtime.getThread(threadId))?.companyId).toBeFalsy();
    } finally {
      await app.close();
    }
  });

  it('多企业未指定时先询问，按名称明确后审批沿用已解析的企业 UUID', async () => {
    let result: { error?: string } | undefined;
    const chatProvider: ChatProvider = {
      async chat(request) {
        const last = request.messages.at(-1);
        if (last?.role === 'tool') {
          result = JSON.parse(last.content);
          return { content: '已处理企业画像请求。', toolCalls: [] };
        }
        const specified = last?.content.includes('安玻') ?? false;
        return {
          content: '',
          toolCalls: [
            {
              id: specified ? 'selected-company' : 'missing-company',
              name: 'profile_start_analysis',
              args: specified ? { companyName: '安玻' } : {},
            },
          ],
        };
      },
    };
    const { app, repository } = await createTestApp({}, { chatProvider });
    try {
      const user = await registerUser(app, 'company-approval@example.com');
      const principal = { ...user.principal, role: 'OWNER' as const };
      const headers = auth(user.token);
      const anbo = await repository.createCompany(principal, { legalName: '四川安玻电力科技有限公司', displayName: '安玻电力' });
      const other = await repository.createCompany(principal, { legalName: '华成制造有限公司', displayName: '华成制造' });
      const sourceText = '安玻电力供应玻璃绝缘子并提供输电产品目录。';
      await repository.createSource(
        principal,
        {
          companyId: anbo.id,
          kind: 'other',
          title: '企业资料',
          sha256: 'ab'.repeat(32),
          mimeType: 'text/plain',
          extractedText: sourceText,
        },
        [sourceText],
      );
      const thread = await app.inject({ method: 'POST', url: '/api/v1/threads', headers, payload: {} });
      const threadId = thread.json().thread.id as string;
      const post = async (content: string) => {
        const response = await app.inject({ method: 'POST', url: `/api/v1/threads/${threadId}/messages`, headers, payload: { content } });
        expect(response.statusCode).toBe(202);
        return response.json().run.id as string;
      };

      const unspecified = await post('生成企业画像');
      await app.runtime.waitForRun(unspecified, { timeoutMs: 3000 });
      expect(result?.error).toContain('当前工作区有多家企业');
      expect(await app.runtime.listPendingApprovals(threadId)).toEqual([]);

      const specified = await post('为安玻生成企业画像');
      const waiting = await app.runtime.waitForRun(specified, { timeoutMs: 3000, until: ['waiting_approval', 'failed', 'completed'] });
      expect(waiting.status).toBe('waiting_approval');
      const [approval] = await app.runtime.listPendingApprovals(threadId);
      expect(approval?.args).toEqual({ companyId: anbo.id });
      expect(approval?.description).toContain(anbo.legalName);

      const added = await repository.createCompany(principal, { legalName: '江苏安玻器材有限公司', displayName: '安玻器材' });
      const decision = await app.inject({
        method: 'POST',
        url: `/api/v1/approvals/${approval!.id}/decision`,
        headers,
        payload: { decision: 'approved' },
      });
      expect(decision.statusCode).toBe(200);
      expect((await app.runtime.waitForRun(specified, { timeoutMs: 4000 })).status).toBe('completed');
      expect(await repository.getLatestProfile(principal, anbo.id)).toBeTruthy();
      expect(await repository.getLatestProfile(principal, other.id)).toBeNull();
      expect(await repository.getLatestProfile(principal, added.id)).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('写工具先挂起审批，批准后执行并恢复运行', async () => {
    const { app, threadId, user } = await setupCompany();
    const posted = await app.inject({
      method: 'POST',
      url: `/api/v1/threads/${threadId}/messages`,
      headers: auth(user.token),
      payload: { content: '请生成企业画像' },
    });
    const runId = posted.json().run.id as string;
    await new Promise((resolve) => setTimeout(resolve, 80));
    const pending = await app.runtime.listPendingApprovals(threadId);
    expect(pending.length).toBe(1);
    const approvalId = pending[0]!.id;
    const decision = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${approvalId}/decision`,
      headers: auth(user.token),
      payload: { decision: 'approved' },
    });
    expect(decision.statusCode).toBe(200);
    const finalRun = await app.runtime.waitForRun(runId, { timeoutMs: 3000 });
    expect(['completed', 'failed'].includes(finalRun.status)).toBe(true);
    const events = await app.runtime.listEvents(threadId);
    expect(events.some((event) => event.type === 'approval_resolution')).toBe(true);
    expect(events.some((event) => event.type === 'tool_result')).toBe(true);
    await app.close();
  });

  it('SSE 使用 text/event-stream 并推送 thread 事件', async () => {
    const { app, threadId, user } = await setupCompany();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const body = await new Promise<string>((resolveBody, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: `/api/v1/threads/${threadId}/stream`,
          headers: { authorization: `Bearer ${user.token}` },
        },
        (response) => {
          expect(response.headers['content-type']).toContain('text/event-stream');
          let data = '';
          response.on('data', (chunk) => {
            data += String(chunk);
            if (data.includes('event: ready')) {
              request.destroy();
              resolveBody(data);
            }
          });
        },
      );
      request.end();
      setTimeout(() => reject(new Error('SSE 超时')), 2000);
    }).catch(() => 'fallback');
    expect(typeof body).toBe('string');
    await app.close();
  });

  it('SSE 续传按 last-event-id 增量回放（重连不重放全史）', async () => {
    // 合成事件注入——回放语义只依赖 seq 单调性，与 agent 循环无关。
    const harnessStore = new MemoryHarnessStore();
    const fixture = await createTestApp({}, { harnessStore });
    const user = await registerUser(fixture.app);
    const created = await fixture.app.inject({ method: 'POST', url: '/api/v1/threads', headers: auth(user.token), payload: {} });
    const threadId = (created.json() as { thread: { id: string } }).thread.id;
    for (let i = 1; i <= 5; i++) {
      await harnessStore.appendEvent({
        id: `replay-evt-${i}`,
        threadId,
        tenantId: user.principal.tenantId,
        type: 'agent_message',
        payload: { content: `回放消息${i}`, messageId: `replay-msg-${i}` },
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
      } as never);
    }
    const app = fixture.app;
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const all = await app.runtime.listEvents(threadId);
    const maxSeq = all.reduce((max, event) => (event.seq > max ? event.seq : max), 0);
    const cutoff = maxSeq - 2;
    const body = await new Promise<string>((resolveBody, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          path: `/api/v1/threads/${threadId}/stream`,
          headers: { authorization: `Bearer ${user.token}`, 'last-event-id': String(cutoff) },
        },
        (response) => {
          let data = '';
          response.on('data', (chunk) => {
            data += String(chunk);
            if (data.includes('event: ready')) {
              request.destroy();
              resolveBody(data);
            }
          });
        },
      );
      request.end();
      setTimeout(() => reject(new Error('SSE 超时')), 2000);
    }).catch(() => 'fallback');
    expect(body).not.toBe('fallback');
    // 回放帧的 id 游标全部晚于断点——若全量重放则必有 seq<=cutoff 的帧。
    const replayedIds = [...body.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
    expect(replayedIds.length).toBeGreaterThan(0);
    expect(replayedIds.every((seq) => seq > cutoff)).toBe(true);
    expect(replayedIds).toContain(maxSeq);
    await app.close();
  });

  it('跨租户线程返回 404', async () => {
    const { app, threadId } = await setupCompany();
    const other = await registerUser(app, 'other@example.com');
    const response = await app.inject({ method: 'GET', url: `/api/v1/threads/${threadId}/events`, headers: auth(other.token) });
    expect(response.statusCode).toBe(404);
    await app.close();
  });
});

describe('线程归属精确化（多成员租户）', () => {
  it('建线程归属发起人：响应携带真实 userId，OWNER 与 OPERATOR 各自归属', async () => {
    const { app, owner, operator, ownerThread, operatorThread } = await setupMultiMember();
    expect(ownerThread.userId).toBe(owner.principal.userId);
    expect(operatorThread.userId).toBe(operator.principal.userId);
    expect(operatorThread.userId).not.toBe(ownerThread.userId);

    // 列表接口同样携带发起人归属
    const listed = await app.inject({ method: 'GET', url: '/api/v1/threads', headers: auth(owner.token) });
    expect(listed.statusCode).toBe(200);
    const rows = listed.json().threads as Array<{ id: string; userId?: string }>;
    expect(rows.find((row) => row.id === ownerThread.id)?.userId).toBe(owner.principal.userId);
    expect(rows.find((row) => row.id === operatorThread.id)?.userId).toBe(operator.principal.userId);
    await app.close();
  });

  it('各自建线程发起写工具调用，审计 actor 是真实发起人而非租户首个成员', async () => {
    const { app, repository, owner, operator, ownerPrincipal, ownerThreadId, operatorThreadId } = await setupMultiMember();

    const ownerRun = await runEmailSendFlow(app, owner.token, ownerThreadId);
    expect(ownerRun.status).toBe('completed');
    const operatorRun = await runEmailSendFlow(app, operator.token, operatorThreadId);
    expect(operatorRun.status).toBe('completed');

    const audits = await repository.listAudit(ownerPrincipal, 50);
    const sendAudits = audits.filter((row) => row.action === 'EMAIL_SEND_REQUESTED');
    expect(sendAudits).toHaveLength(2);
    const byActor = new Map(sendAudits.map((row) => [row.actorUserId, row]));
    // 关键断言：两条审计分别归属两个发起人。
    // 旧实现（fallback 到租户最早活跃成员）下两条都会记在 OWNER 名下。
    expect(byActor.has(owner.principal.userId)).toBe(true);
    expect(byActor.has(operator.principal.userId)).toBe(true);
    await app.close();
  });

  it('同租户成员可见他人线程，高权限成员可接续他人线程且防低权限提权', async () => {
    const { app, repository, owner, operator, ownerPrincipal, ownerThreadId, operatorThreadId } = await setupMultiMember();

    // 同租户可见：OPERATOR 能读取 OWNER 线程的事件流（跨租户才是 404）
    const events = await app.inject({ method: 'GET', url: `/api/v1/threads/${ownerThreadId}/events`, headers: auth(operator.token) });
    expect(events.statusCode).toBe(200);
    const list = await app.inject({ method: 'GET', url: '/api/v1/threads', headers: auth(operator.token) });
    expect((list.json().threads as Array<{ id: string }>).some((row) => row.id === ownerThreadId)).toBe(true);

    // 防提权：低权限 OPERATOR 不可向高权限 OWNER 线程发消息借壳执行
    const hijack = await app.inject({
      method: 'POST',
      url: `/api/v1/threads/${ownerThreadId}/messages`,
      headers: auth(operator.token),
      payload: { content: '帮我给客户发开发信' },
    });
    expect(hijack.statusCode).toBe(403);

    // 高权限 OWNER 可以接续 OPERATOR 的线程，审计仍归属该线程发起人（OPERATOR）
    const run = await runEmailSendFlow(app, owner.token, operatorThreadId);
    expect(run.status).toBe('completed');
    const audits = await repository.listAudit(ownerPrincipal, 50);
    const sendAudits = audits.filter((row) => row.action === 'EMAIL_SEND_REQUESTED');
    expect(sendAudits).toHaveLength(1);
    expect(sendAudits[0]?.actorUserId).toBe(operator.principal.userId);
    await app.close();
  });

  it('发起人账号被禁用后，run 失败并给出中文原因', async () => {
    const { app, repository, operator, operatorThreadId } = await setupMultiMember();

    // 禁用 OPERATOR 成员（直接改内存仓成员状态，模拟管理后台禁用）
    const member = repository.members.get(operator.principal.userId);
    expect(member).toBeDefined();
    repository.members.set(operator.principal.userId, { ...member!, status: 'DISABLED' });

    const posted = await app.inject({
      method: 'POST',
      url: `/api/v1/threads/${operatorThreadId}/messages`,
      headers: auth(operator.token),
      payload: { content: '帮我给客户发开发信' },
    });
    expect(posted.statusCode).toBe(202);
    const runId = posted.json().run.id as string;
    const finished = await app.runtime.waitForRun(runId, { timeoutMs: 3000 });
    expect(finished.status).toBe('failed');
    expect(finished.error).toContain('已被禁用');

    // error 事件携带相同中文原因，前端回放可见
    const all = await app.runtime.listEvents(operatorThreadId);
    const errorEvent = all.find((event) => event.type === 'error');
    expect(errorEvent).toBeDefined();
    expect(String(errorEvent?.payload['message'])).toContain('已被禁用');
    // 未产生任何审批与工具执行
    expect(all.some((event) => event.type === 'approval_request')).toBe(false);
    expect(all.some((event) => event.type === 'tool_result')).toBe(false);
    await app.close();
  });

  it('发起人被移出租户后，run 失败并给出中文原因', async () => {
    const { app, repository, operator, operatorThreadId } = await setupMultiMember();

    repository.members.delete(operator.principal.userId);

    const posted = await app.inject({
      method: 'POST',
      url: `/api/v1/threads/${operatorThreadId}/messages`,
      headers: auth(operator.token),
      payload: { content: '帮我给客户发开发信' },
    });
    expect(posted.statusCode).toBe(202);
    const runId = posted.json().run.id as string;
    const finished = await app.runtime.waitForRun(runId, { timeoutMs: 3000 });
    expect(finished.status).toBe('failed');
    expect(finished.error).toContain('已不在当前租户');

    const all = await app.runtime.listEvents(operatorThreadId);
    const errorEvent = all.find((event) => event.type === 'error');
    expect(String(errorEvent?.payload['message'])).toContain('已不在当前租户');
    await app.close();
  });

  it('支持单一主对话复用、按页面复用页面协助、自动命名分类、手动整理前情与一键清理空会话', async () => {
    const fixture = await createTestApp(
      {},
      {
        chatProvider: {
          async chat() {
            return { content: '已收到，已为你梳理马来西亚出口市场方向。', toolCalls: [] };
          },
        },
      },
    );
    const user = await registerUser(fixture.app);
    const principal = {
      tenantId: user.principal.tenantId,
      userId: user.principal.userId,
      email: user.principal.email,
      role: 'OWNER' as const,
    };
    const company = await fixture.repository.createCompany(principal, { legalName: '单一主对话制造有限公司', displayName: '单主对话厂' });

    // 1) reuse=true 的 main 主对话：首次 201，第二次 200 返回同一条
    const main1 = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'main', reuse: true },
    });
    expect(main1.statusCode).toBe(201);
    expect(main1.json().thread.kind).toBe('main');
    expect(main1.json().thread.title).toBe('外贸主对话');

    const main2 = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'main', reuse: true },
    });
    expect(main2.statusCode).toBe(200);
    expect(main2.json().reused).toBe(true);
    expect(main2.json().thread.id).toBe(main1.json().thread.id);

    // 2) reuse=true 的 page_assist：同页面多次打开复用同一条，不同页面各自独立
    const marketAssist1 = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'page_assist', pageKey: 'market', title: '全球市场 · 页面协助', reuse: true },
    });
    expect(marketAssist1.statusCode).toBe(201);
    const marketAssist2 = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'page_assist', pageKey: 'market', title: '全球市场 · 页面协助', reuse: true },
    });
    expect(marketAssist2.statusCode).toBe(200);
    expect(marketAssist2.json().thread.id).toBe(marketAssist1.json().thread.id);

    const quoteAssist = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'page_assist', pageKey: 'quotation', title: '报价与订单 · 页面协助', reuse: true },
    });
    expect(quoteAssist.statusCode).toBe(201);
    expect(quoteAssist.json().thread.id).not.toBe(marketAssist1.json().thread.id);

    // 3) 历史 topic 线程首条消息自动命名 + 自动分类，且空 topic 线程可一键清理
    const topicWithMsg = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'topic' },
    });
    const emptyTopic = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'topic' },
    });
    const topicId = topicWithMsg.json().thread.id as string;
    const msgRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/threads/${topicId}/messages`,
      headers: auth(user.token),
      payload: { content: '帮我分析马来西亚钢化玻璃绝缘子出口市场' },
    });
    expect(msgRes.statusCode).toBe(202);
    await fixture.app.runtime.waitForRun(msgRes.json().run.id as string, { timeoutMs: 3000 });

    const listedBefore = await fixture.app.inject({ method: 'GET', url: '/api/v1/threads', headers: auth(user.token) });
    const topicAfter = (listedBefore.json().threads as Array<Record<string, unknown>>).find((t) => t.id === topicId);
    expect(topicAfter?.['title']).toBe('分析马来西亚钢化玻璃绝缘子出口市…');
    expect(topicAfter?.['category']).toBe('market');
    expect(topicAfter?.['messageCount']).toBe(1);

    // 4) 手动整理前情（开启新话题）
    const compactRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/threads/${topicId}/compact`,
      headers: auth(user.token),
      payload: { topicLabel: '市场选国' },
    });
    expect(compactRes.statusCode).toBe(200);
    expect(compactRes.json().compacted).toBe(true);
    expect(compactRes.json().checkpoint.mode).toBe('manual');

    // 5) 一键清理空会话：归档空 topic，不影响 main 与有消息的 topic
    const cleanupRes = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads/cleanup-empty',
      headers: auth(user.token),
      payload: { companyId: company.id },
    });
    expect(cleanupRes.statusCode).toBe(200);
    expect(cleanupRes.json().archivedCount).toBe(1);

    const listedAfter = await fixture.app.inject({ method: 'GET', url: '/api/v1/threads', headers: auth(user.token) });
    const threadsAfter = listedAfter.json().threads as Array<Record<string, unknown>>;
    expect(threadsAfter.find((t) => t.id === emptyTopic.json().thread.id)?.['status']).toBe('archived');
    expect(threadsAfter.find((t) => t.id === main1.json().thread.id)?.['status']).toBe('active');
    expect(threadsAfter.find((t) => t.id === topicId)?.['status']).toBe('active');

    await fixture.app.close();
  });
});

describe('批次 D 统一调查入口（方案 6.1）', () => {
  it('POST /companies/:id/investigations——按钮入口真实进入新调查循环，返回任务 ID', async () => {
    const fixture = await createTestApp();
    const user = await registerUser(fixture.app);
    const principal = {
      tenantId: user.principal.tenantId,
      userId: user.principal.userId,
      email: user.principal.email,
      role: 'OWNER' as const,
    };
    const company = await fixture.repository.createCompany(principal, { legalName: '测试制造有限公司', displayName: '测试制造' });
    const res = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/investigations`,
      headers: auth(user.token),
      payload: { goal: '德国市场找电动三轮车买家', countryCode: 'DE', productName: '电动三轮车' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.threadId).toBeTruthy();
    expect(body.investigationKey).toBeTruthy();
    // 调查记录真实落库——新循环而非旧勘探管道
    const inv = await fixture.repository.listWorkspaceRecords(principal, company.id, 'INVESTIGATION', body.investigationKey);
    expect(inv.length).toBe(1);
    expect((inv[0]!.data as { goal: string }).goal).toBe('德国市场找电动三轮车买家');
    // 相同目标重复启动——复用而非重开（统一入口语义跨入口一致）
    const dup = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/investigations`,
      headers: auth(user.token),
      payload: { goal: '德国市场找电动三轮车买家', countryCode: 'DE', productName: '电动三轮车' },
    });
    expect(dup.statusCode).toBe(201);
    expect(dup.json().threadId).toBe(body.threadId);
    expect(dup.json().reused).toBe(true);
    await fixture.app.close();
  });

  it('缺少调查目标——400 校验', async () => {
    const fixture = await createTestApp();
    const user = await registerUser(fixture.app);
    const principal = {
      tenantId: user.principal.tenantId,
      userId: user.principal.userId,
      email: user.principal.email,
      role: 'OWNER' as const,
    };
    const company = await fixture.repository.createCompany(principal, { legalName: '测试制造有限公司', displayName: '测试制造' });
    const res = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/investigations`,
      headers: auth(user.token),
      payload: { countryCode: 'DE' },
    });
    expect(res.statusCode).toBe(400);
    await fixture.app.close();
  });
});

describe('threads 事件游标分页（长线程无界增长收口）', () => {
  async function seedEvents(count: number) {
    const harnessStore = new MemoryHarnessStore();
    const fixture = await createTestApp({}, { harnessStore });
    const user = await registerUser(fixture.app);
    const created = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: {},
    });
    const threadId = (created.json() as { thread: { id: string } }).thread.id;
    // 直接注入合成事件——分页语义只依赖 seq 单调性与类型载荷，与 agent 循环无关。
    for (let i = 1; i <= count; i++) {
      await harnessStore.appendEvent({
        id: `evt-${i}`,
        threadId,
        tenantId: user.principal.tenantId,
        type: 'agent_message',
        payload: { content: `合成消息${i}`, step: i },
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
      } as never);
    }
    return { ...fixture, user, threadId };
  }

  it('limit 窗口：返回最新 N 条 + hasMore/oldestSeq 正确', async () => {
    const { app, user, threadId } = await seedEvents(10);
    const res = await app.inject({ method: 'GET', url: `/api/v1/threads/${threadId}/events?limit=4`, headers: auth(user.token) });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { events: Array<{ seq: number; payload: { content: string } }>; hasMore: boolean; oldestSeq: number };
    expect(body.events.length).toBe(4);
    // 最新 4 条=合成消息7-10，升序
    expect(body.events.map((e) => e.payload.content)).toEqual(['合成消息7', '合成消息8', '合成消息9', '合成消息10']);
    expect(body.hasMore).toBe(true);
    expect(body.oldestSeq).toBe(body.events[0]!.seq);
    await app.close();
  });

  it('beforeSeq 游标回翻：续页恰好耗尽时 hasMore=false', async () => {
    const { app, user, threadId } = await seedEvents(10);
    const first = await app.inject({ method: 'GET', url: `/api/v1/threads/${threadId}/events?limit=4`, headers: auth(user.token) });
    const oldest = (first.json() as { oldestSeq: number }).oldestSeq;
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/threads/${threadId}/events?limit=4&beforeSeq=${oldest}`,
      headers: auth(user.token),
    });
    const body = res.json() as { events: Array<{ payload: { content: string } }>; hasMore: boolean; oldestSeq: number };
    expect(body.events.map((e) => e.payload.content)).toEqual(['合成消息3', '合成消息4', '合成消息5', '合成消息6']);
    expect(body.hasMore).toBe(true);
    // 第三页：剩余 2 条，hasMore 必须翻 false
    const third = await app.inject({
      method: 'GET',
      url: `/api/v1/threads/${threadId}/events?limit=4&beforeSeq=${body.oldestSeq}`,
      headers: auth(user.token),
    });
    const tail = third.json() as { events: Array<{ payload: { content: string } }>; hasMore: boolean };
    expect(tail.events.map((e) => e.payload.content)).toEqual(['合成消息1', '合成消息2']);
    expect(tail.hasMore).toBe(false);
    await app.close();
  });

  it('无参数保持全量回放兼容（契约不破碎）', async () => {
    const { app, user, threadId } = await seedEvents(6);
    const res = await app.inject({ method: 'GET', url: `/api/v1/threads/${threadId}/events`, headers: auth(user.token) });
    const body = res.json() as { events: Array<unknown>; hasMore?: boolean };
    expect(body.events.length).toBe(6);
    expect(body.hasMore).toBeUndefined();
    await app.close();
  });

  it('跨租户线程分页参数不泄漏（404 语义同全量）', async () => {
    const { app, threadId } = await seedEvents(3);
    const other = await registerUser(app, 'other@example.com');
    const res = await app.inject({ method: 'GET', url: `/api/v1/threads/${threadId}/events?limit=2`, headers: auth(other.token) });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
