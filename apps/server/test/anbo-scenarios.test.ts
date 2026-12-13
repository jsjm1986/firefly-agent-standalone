/**
 * 安玻（ANBO）演练全链路 HTTP/工具级场景 —— 对照旧系统 `test/anbo-demo.test.js` 的 HTTP 场景，
 * 适配新系统通路：旧 REST（profile:analyze / outreach-drafts / reply-drafts）在新系统不存在，
 * 等价通路为「chat 闭环 → 审批 → 写工具 → 工作流」与「直接调用 tools 层写工具」。
 *
 * 覆盖：
 * 1. 画像分析版本递增 + 待复核语义（经完整 HTTP chat 闭环驱动 profile_analysis 工作流）；
 * 2. 触达草稿生成（经 outreach_generate_draft 工具/工作流，渠道类型与语言参数）；
 * 3. 回复草稿 communicationSummary 结构（经 reply_generate_draft 工具/工作流）。
 *
 * 契约现状：全部工作流已按 ModelGateway 契约传参（含 profile_analysis 的 sourceText），
 * 本装配直接以裸 FakeModelGateway 注入 buildServer——契约桥接已拆除删除；
 * buildServer 内部创建 MemoryWorkflowRunner 时会用同一网关构建真实工作流定义，HTTP 闭环为真实通路。
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { FakeChatProvider, MemoryHarnessStore } from '@firefly/harness';
import { FakeModelGateway, inferLanguage } from '@firefly/domain';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { buildServer, type BuiltServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { createServerTools, type ServerToolContext } from '../src/tools/index.js';
import { waitForWorkflow } from './helpers/workflows.js';
import { auth } from './helpers/app.js';
import type { Principal } from '../src/db/types.js';

type Setup = {
  app: BuiltServer;
  repository: MemoryRepository;
  principal: Principal;
  token: string;
  companyId: string;
  ctx: ServerToolContext;
  tool: (name: string) => ReturnType<typeof createServerTools>[number];
};

async function waitForWorkflowRun(app: BuiltServer, runId: string) {
  return waitForWorkflow(app.workflowRunner as never, runId);
}

/**
 * 找一个满足首触门槛的客户（对齐旧 outreach.js 守卫）：
 * 状态 READY_FOR_OUTREACH/ACTIVE、无既有往来会话。安玻种子中 index 7 客户
 * （READY_FOR_OUTREACH，无会话）是唯一稳定命中；ACTIVE 客户均有进行中的会话，
 * 按 EXISTING_CONVERSATION 守卫必须回到统一会话续接，不能用于首触测试。
 */
async function findFirstTouchCustomer(
  repository: MemoryRepository,
  principal: Principal,
  companyId: string,
  predicate?: (customer: { countryCode: string }) => boolean,
) {
  const customers = await repository.listCustomers(principal, companyId);
  for (const customer of customers) {
    if (!['READY_FOR_OUTREACH', 'ACTIVE'].includes(customer.status)) continue;
    const conversation = await repository.getCustomerConversation(principal, customer.id);
    if (conversation?.lastMessageAt) continue;
    if (predicate && !predicate(customer)) continue;
    return customer;
  }
  return null;
}

describe('安玻演练 · HTTP/工具级场景（对照旧 anbo-demo.test.js）', () => {
  const setup: Setup = {} as Setup;

  beforeAll(async () => {
    const repository = new MemoryRepository();
    const modelGateway = new FakeModelGateway();
    const app = await buildServer({
      env: testEnv(),
      repository,
      harnessStore: new MemoryHarnessStore(),
      chatProvider: new FakeChatProvider(),
      modelGateway,
      runMigrations: false,
    });
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: 'egoint', password: 'demo-pass-123' } });
    expect(login.statusCode).toBe(200);
    const token = login.json().token as string;
    const principal = login.json().principal as Principal;
    const companies = await repository.listCompanies(principal);
    expect(companies.length).toBe(1);
    const companyId = companies[0]!.id;
    const ctx: ServerToolContext = {
      principal,
      companyId,
      env: testEnv(),
      repository,
      workflowRunner: app.workflowRunner,
      modelGateway,
    };
    const tools = new Map(createServerTools().map((tool) => [tool.name, tool] as const));
    Object.assign(setup, {
      app,
      repository,
      principal,
      token,
      companyId,
      ctx,
      tool: (name: string) => {
        const found = tools.get(name);
        if (!found) throw new Error(`工具 ${name} 未注册`);
        return found;
      },
    });
  }, 60_000);

  it('种子就绪：画像已批准、客户/会话/渠道齐全（前置校验）', async () => {
    const { repository, principal, companyId } = setup;
    const profile = await repository.getLatestProfile(principal, companyId);
    expect(profile).toBeTruthy();
    const claims = await repository.listClaims(principal, profile!.id);
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every((claim) => claim.status === 'APPROVED')).toBe(true);
    const customers = await repository.listCustomers(principal, companyId);
    expect(customers.length).toBe(8);
    const conversations = await repository.listConversations(principal, companyId);
    expect(conversations.length).toBe(6);
  });

  it('画像分析经 HTTP chat 闭环：审批后工作流跑通，版本递增且新主张待人工复核（reviewRequired 等价语义）', async () => {
    const { app, repository, principal, token, companyId } = setup;
    const before = await repository.getLatestProfile(principal, companyId);
    expect(before).toBeTruthy();

    // 记录 profile_analysis 工作流运行事件，便于精确等待完成。
    const runIds: string[] = [];
    const off = app.workflowRunner.onEvent((event) => {
      if (event.workflow === 'profile_analysis' && event.type === 'run.queued') runIds.push(event.runId);
    });

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(token),
      payload: { companyId, title: '画像分析验收' },
    });
    expect(created.statusCode).toBe(201);
    const threadId = created.json().thread.id as string;

    const posted = await app.inject({
      method: 'POST',
      url: `/api/v1/threads/${threadId}/messages`,
      headers: auth(token),
      payload: { content: '请生成企业画像' },
    });
    expect(posted.statusCode).toBe(202);
    const runId = posted.json().run.id as string;
    const waiting = await app.runtime.waitForRun(runId, { timeoutMs: 5000, until: ['waiting_approval', 'failed', 'completed'] });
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
    const finalRun = await app.runtime.waitForRun(runId, { timeoutMs: 5000 });
    expect(finalRun.status).toBe('completed');

    // 等待工作流终结并断言版本递增。
    expect(runIds.length).toBe(1);
    const workflowRun = await waitForWorkflowRun(app, runIds[0]!);
    off();
    expect(workflowRun.status).toBe('completed');

    const after = await repository.getLatestProfile(principal, companyId);
    expect(after).toBeTruthy();
    expect(after!.id).not.toBe(before!.id);
    expect(after!.version).toBe(before!.version + 1);
    // reviewRequired 等价语义：新版本画像与全部新主张处于 PENDING，必须人工复核后才可被下游引用。
    expect(after!.status).toBe('PENDING');
    const newClaims = await repository.listClaims(principal, after!.id);
    expect(newClaims.length).toBeGreaterThan(0);
    expect(newClaims.every((claim) => claim.status === 'PENDING')).toBe(true);

    const audits = await repository.listAudit(principal, 50);
    expect(audits.some((row) => row.action === 'WORKFLOW_PROFILE_ANALYSIS' && row.entityId === after!.id)).toBe(true);
  }, 30_000);

  it('触达草稿经工作流生成：渠道类型对齐 + 显式 English 参数 + 中文主稿/本地化稿齐备', async () => {
    const { app, repository, principal, companyId, ctx } = setup;
    // 上一场景重新分析画像后，最新版本主张为 PENDING（reviewRequired 语义）。
    // 真实操作闭环要求先人工复核批准，触达才可引用 —— 这里完成复核动作（等价旧测试的 claims decision 调用）。
    const latestProfile = await repository.getLatestProfile(principal, companyId);
    for (const claim of await repository.listClaims(principal, latestProfile!.id)) {
      if (claim.status !== 'APPROVED') await repository.decideClaim(principal, claim.id, 'APPROVED');
    }
    // 首触守卫（恢复旧系统语义）：客户必须 READY_FOR_OUTREACH/ACTIVE 且无既有往来会话。
    const found = await findFirstTouchCustomer(repository, principal, companyId);
    expect(found, '种子中应存在满足首触门槛的客户').toBeTruthy();
    const active = found!;
    const channels = await repository.listCustomerChannels(principal, active.id);
    expect(channels.length).toBeGreaterThan(0);

    // 至少覆盖 EMAIL + 一个非 EMAIL 渠道（对齐旧测试按全渠道循环的语义，适配种子实际渠道）。
    const email = channels.find((channel) => channel.type === 'EMAIL');
    const social = channels.find((channel) => channel.type !== 'EMAIL');
    for (const channel of [email, social].filter((x) => x !== undefined)) {
      const result = await setup.tool('outreach_generate_draft').execute(ctx, {
        companyId,
        customerId: active.id,
        channelId: channel!.id,
        targetLanguage: 'English',
      });
      const runId = (result.output as { runId: string }).runId;
      const run = await waitForWorkflowRun(app, runId);
      expect(run.status).toBe('completed');
      const draft = (
        run.output as {
          draft: {
            channelType: string;
            targetLanguage: string;
            localizedText: string;
            chineseText: string;
            channelId: string;
            customerId: string;
          };
        }
      ).draft;
      expect(draft.channelType).toBe(channel!.type);
      expect(draft.channelId).toBe(channel!.id);
      expect(draft.customerId).toBe(active.id);
      expect(draft.targetLanguage).toBe('English');
      expect(draft.localizedText.length).toBeGreaterThan(80);
      expect(draft.chineseText.length).toBeGreaterThan(0);
    }
  }, 30_000);

  it('触达草稿缺省语言按客户国家推断（inferLanguage 经工作流生效）', async () => {
    const { app, repository, principal, companyId, ctx } = setup;
    // 同上一场景：确保最新画像主张已批准（顺序无关化）。
    const latestProfile = await repository.getLatestProfile(principal, companyId);
    for (const claim of await repository.listClaims(principal, latestProfile!.id)) {
      if (claim.status !== 'APPROVED') await repository.decideClaim(principal, claim.id, 'APPROVED');
    }
    // 安玻种子覆盖 ID/VN/BR/SA/MA；首触候选中只有READY_FOR_OUTREACH 客户（巴西 BR→葡萄牙语）
    // 同时满足「无既有会话」门槛与非英语推断（ACTIVE 客户均已有往来，按守卫只能走会话续接）。
    const localized = await findFirstTouchCustomer(
      repository,
      principal,
      companyId,
      (customer) => inferLanguage(customer.countryCode) !== 'English',
    );
    expect(localized, '种子中应存在满足首触门槛的非英语国家客户').toBeTruthy();
    const channels = await repository.listCustomerChannels(principal, localized!.id);
    const channel = channels.find((item) => item.type === 'EMAIL') ?? channels[0]!;
    const result = await setup
      .tool('outreach_generate_draft')
      .execute(ctx, { companyId, customerId: localized!.id, channelId: channel.id });
    const run = await waitForWorkflowRun(app, (result.output as { runId: string }).runId);
    expect(run.status).toBe('completed');
    const draft = (run.output as { draft: { targetLanguage: string } }).draft;
    expect(draft.targetLanguage).toBe(inferLanguage(localized!.countryCode));
  }, 30_000);

  it('回复草稿经工作流生成：communicationSummary/缺失信息/下一步结构齐备', async () => {
    const { app, repository, principal, companyId, ctx } = setup;
    const conversations = await repository.listConversations(principal, companyId);
    let target: { id: string } | null = null;
    for (const conversation of conversations) {
      const messages = await repository.listConversationMessages(principal, conversation.id);
      if (messages.some((message) => message.direction === 'INBOUND')) {
        target = conversation;
        break;
      }
    }
    expect(target, '种子中应存在有入站消息的会话').toBeTruthy();

    const result = await setup.tool('reply_generate_draft').execute(ctx, { companyId, conversationId: target!.id });
    const run = await waitForWorkflowRun(app, (result.output as { runId: string }).runId);
    expect(run.status).toBe('completed');
    const draft = (
      run.output as {
        draft: {
          conversationId: string;
          channelType: string;
          communicationSummary: string;
          missingInformation: string[];
          recommendedNextAction: string;
          chineseText: string;
          localizedText: string;
          status: string;
        };
      }
    ).draft;
    expect(draft.conversationId).toBe(target!.id);
    expect(draft.status).toBe('DRAFT');
    // communicationSummary 结构断言（对照旧测试 communicationSummary 非空且为中文沟通摘要；
    // 旧 curated 文案「最近回复」为演示数据专属，新 fake 输出为「客户已通过…提出具体问题」语义等价）。
    expect(typeof draft.communicationSummary).toBe('string');
    expect(draft.communicationSummary.length).toBeGreaterThan(0);
    expect(draft.communicationSummary).toContain('客户');
    expect(Array.isArray(draft.missingInformation)).toBe(true);
    expect(draft.missingInformation.length).toBeGreaterThan(0);
    expect(draft.recommendedNextAction.length).toBeGreaterThan(0);
    expect(draft.chineseText.length).toBeGreaterThan(0);
    expect(draft.localizedText.length).toBeGreaterThan(0);
  }, 30_000);

  it('种子幂等（HTTP 级）：重复登录不重复产出（对照旧测试第二次登录断言）', async () => {
    const { app, repository, principal, companyId } = setup;
    const before = {
      customers: (await repository.listCustomers(principal, companyId)).length,
      companies: (await repository.listCompanies(principal)).length,
    };
    const relogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { login: 'egoint', password: 'demo-pass-123' },
    });
    expect(relogin.statusCode).toBe(200);
    expect((await repository.listCompanies(principal)).length).toBe(before.companies);
    expect((await repository.listCustomers(principal, companyId)).length).toBe(before.customers);
  }, 30_000);
});
