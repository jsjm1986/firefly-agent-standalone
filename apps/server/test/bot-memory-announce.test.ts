/**
 * Bot 类 Harness 记忆与主动汇报回归测试（OpenClaw / Hermes / Nanobot 范式）：
 * 1. 跨线程回忆工具（thread_list / thread_search / thread_read_history）；
 * 2. 企业长期经营记忆 CRUD + 防递归雪球 + System Prompt 自动注入；
 * 3. 压缩前静默落盘（Pre-Compaction Memory Flush）；
 * 4. 夜间/手动对话记忆整理（Dreaming）；
 * 5. 后台事件主动回传主对话（Announce）幂等去重 + 后续对话上下文衔接。
 */
import { describe, expect, it } from 'vitest';
import type { ChatProvider, ChatRequest, ChatResponse } from '@firefly/harness';
import { createTestApp, registerUser, auth } from './helpers/app.js';
import { announceToMainThread } from '../src/workflows/announce.js';

describe('Bot 跨线程回忆、企业长期记忆、压缩落盘、Dreaming 与主动汇报', () => {
  it('支持跨页面协助线程检索回忆、压缩前静默落盘、Dreaming 沉淀、主动汇报去重及上下文注入', async () => {
    const seenRequests: ChatRequest[] = [];
    let toolPlan: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];

    const provider: ChatProvider = {
      async chat(request: ChatRequest): Promise<ChatResponse> {
        seenRequests.push(request);
        if (toolPlan.length > 0 && !request.messages.some((m) => m.role === 'tool' && m.toolCallId === toolPlan[0]!.id)) {
          return { content: null, toolCalls: toolPlan };
        }
        const toolResults = request.messages.filter((m) => m.role === 'tool');
        const lastTool = toolResults.at(-1)?.content ?? '';
        return {
          content: lastTool ? `已查阅并处理：${lastTool.slice(0, 120)}` : '已收到并记下您的要求。',
          toolCalls: [],
        };
      },
    };

    const fixture = await createTestApp({}, { chatProvider: provider });
    const user = await registerUser(fixture.app);
    const principal = {
      tenantId: user.principal.tenantId,
      userId: user.principal.userId,
      email: user.principal.email,
      role: 'OWNER' as const,
    };
    const company = await fixture.repository.createCompany(principal, {
      legalName: '萤火电力设备有限公司',
      displayName: '萤火电力',
    });

    // 1) 创建主对话与「全球市场 · 页面协助」线程
    const mainRes = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'main', reuse: true },
    });
    expect(mainRes.statusCode).toBe(201);
    const mainThreadId = mainRes.json().thread.id as string;

    const marketAssistRes = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, kind: 'page_assist', pageKey: 'market', title: '全球市场 · 页面协助', reuse: true },
    });
    expect(marketAssistRes.statusCode).toBe(201);
    const assistThreadId = marketAssistRes.json().thread.id as string;

    // 在「全球市场 · 页面协助」中留下一条偏好发言
    const assistMsg = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/threads/${assistThreadId}/messages`,
      headers: auth(user.token),
      payload: { content: '以后优先开发马来西亚 110kV EPC 电网买家，暂不做越南国内标' },
    });
    expect(assistMsg.statusCode).toBe(202);
    await fixture.app.runtime.waitForRun(assistMsg.json().run.id as string, { timeoutMs: 3000 });

    // 2) 在主对话调用跨线程工具 thread_search + thread_read_history 回忆页面协助原话
    toolPlan = [
      { id: 'tc-search-1', name: 'thread_search', args: { query: '马来西亚 110kV' } },
      { id: 'tc-hist-1', name: 'thread_read_history', args: { threadId: assistThreadId, limit: 5 } },
    ];
    const recallMsg = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/threads/${mainThreadId}/messages`,
      headers: auth(user.token),
      payload: { content: '按我刚才在市场页说的条件整理一下' },
    });
    expect(recallMsg.statusCode).toBe(202);
    await fixture.app.runtime.waitForRun(recallMsg.json().run.id as string, { timeoutMs: 3000 });
    toolPlan = [];

    const mainEventsAfterRecall = await fixture.app.runtime.listEvents(mainThreadId);
    const searchToolResult = mainEventsAfterRecall.find((e) => e.type === 'tool_result' && e.payload['toolCallId'] === 'tc-search-1');
    expect(String(searchToolResult?.payload['content'])).toContain('马来西亚 110kV EPC');
    expect(String(searchToolResult?.payload['content'])).toContain('[跨线程召回]');
    const histToolResult = mainEventsAfterRecall.find((e) => e.type === 'tool_result' && e.payload['toolCallId'] === 'tc-hist-1');
    expect(String(histToolResult?.payload['content'])).toContain('暂不做越南国内标');

    // 3) 压缩前静默落盘（Pre-Compaction Memory Flush）：在主对话表达报价/账期红线后手动压缩
    const redlineMsg = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/threads/${mainThreadId}/messages`,
      headers: auth(user.token),
      payload: { content: '记住：报价统一报 FOB 上海，不接受 OA 90 天账期。' },
    });
    expect(redlineMsg.statusCode).toBe(202);
    await fixture.app.runtime.waitForRun(redlineMsg.json().run.id as string, { timeoutMs: 3000 });

    const compactRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/threads/${mainThreadId}/compact`,
      headers: auth(user.token),
      payload: { topicLabel: '定偏好' },
    });
    expect(compactRes.statusCode).toBe(200);
    expect(compactRes.json().compacted).toBe(true);

    // 验证压缩前静默落盘已将红线写入 COMPANY_MEMORY
    const memAfterFlush = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/memory`,
      headers: auth(user.token),
    });
    expect(memAfterFlush.statusCode).toBe(200);
    const flushedItems = memAfterFlush.json().items as Array<{ id: string; category: string; content: string; source: string }>;
    expect(flushedItems.some((i) => i.content.includes('FOB 上海') && i.source === 'flush')).toBe(true);

    // 4) Dreaming 跨线程记忆整理：自动扫描「全球市场 · 页面协助」并沉淀马来西亚偏好
    const dreamRes = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/memory/dream`,
      headers: auth(user.token),
      payload: {},
    });
    expect(dreamRes.statusCode).toBe(200);
    expect(dreamRes.json().lastDreamAt).toBeTruthy();
    const dreamedItems = dreamRes.json().snapshot.items as Array<{ id: string; content: string; source: string }>;
    expect(dreamedItems.some((i) => i.content.includes('马来西亚 110kV EPC'))).toBe(true);

    // 防递归雪球：包含 [跨线程召回] 标记的内容拒绝入库
    const badMem = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/memory`,
      headers: auth(user.token),
      payload: { content: '[跨线程召回] 不要写入这条回放文本' },
    });
    expect(badMem.statusCode).toBe(400);

    // 手动增删长期记忆 API
    const addedMem = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/memory`,
      headers: auth(user.token),
      payload: { category: 'outreach_style', content: '开发信保持英文简短专业，重点写交期和检测报告' },
    });
    expect(addedMem.statusCode).toBe(201);
    const addedId = addedMem.json().item.id as string;

    // 5) 主动回传主对话（Announce）幂等去重 + 后续回合上下文无缝衔接
    const annDeps = { runtime: fixture.app.runtime, harnessStore: fixture.harnessStore };
    const firstAnn = await announceToMainThread(annDeps, principal, company.id, {
      dedupeKey: 'rfq:test-001',
      category: 'rfq',
      title: '收到真实客户询盘 · VoltGrid Power',
      summary: '买家询问 500 件 U120B 绝缘子 FOB 上海报价与交期。',
      actionPrompt: '帮我处理 VoltGrid Power 刚发来的询盘',
      link: `/inbox?company=${company.id}`,
    });
    expect(firstAnn.published).toBe(true);
    expect(firstAnn.threadId).toBe(mainThreadId);

    // 相同 dedupeKey 二次推送自动幂等跳过
    const dupAnn = await announceToMainThread(annDeps, principal, company.id, {
      dedupeKey: 'rfq:test-001',
      category: 'rfq',
      title: '收到真实客户询盘 · VoltGrid Power',
      summary: '重复推送不应入流',
    });
    expect(dupAnn.published).toBe(false);

    // 用户紧接着在主对话回复，验证：
    // ① System Prompt 已自动注入 COMPANY_MEMORY；
    // ② 模型消息序列已包含 [后台主动汇报] VoltGrid Power，确保指代消解不断层。
    const followMsg = await fixture.app.inject({
      method: 'POST',
      url: `/api/v1/threads/${mainThreadId}/messages`,
      headers: auth(user.token),
      payload: { content: '按我记住的口径，回复刚才那条询盘' },
    });
    expect(followMsg.statusCode).toBe(202);
    await fixture.app.runtime.waitForRun(followMsg.json().run.id as string, { timeoutMs: 3000 });

    const lastModelReq = seenRequests.at(-1)!;
    const sysText = lastModelReq.messages[0]?.content ?? '';
    expect(sysText).toContain('企业长期经营记忆');
    expect(sysText).toContain('FOB 上海');
    expect(sysText).toContain('开发信保持英文简短专业');
    expect(
      lastModelReq.messages.some(
        (m) =>
          m.role === 'assistant' &&
          typeof m.content === 'string' &&
          m.content.includes('[后台主动汇报]') &&
          m.content.includes('VoltGrid Power'),
      ),
    ).toBe(true);

    // 删除测试添加的记忆项
    const delMem = await fixture.app.inject({
      method: 'DELETE',
      url: `/api/v1/companies/${company.id}/memory/${addedId}`,
      headers: auth(user.token),
    });
    expect(delMem.statusCode).toBe(200);
    expect(delMem.json().deleted).toBe(true);

    await fixture.app.close();
  });
});
