/**
 * 全量审查与一次性修复核心回归测试：
 * 覆盖多语种退订/引用剥离、中东工作日、跨年返工日、询盘报价试算口径、评估红线防误伤、
 * Harness cancel 解死锁、system_announce 不吞 steer、lastUserMessage 倒序、线程防提权 RBAC 与前沿新动作。
 */
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { classifyInboundIntent, computeTradeCapabilityAssessment, isBuyerWorkHours, prefillQuoteFromRfq } from '@firefly/domain';
import { AgentRuntime, MemoryHarnessStore, reconstructMessages } from '@firefly/harness';
import type { ChatProvider, ChatResponse } from '@firefly/harness';
import { requestsNoContact } from '../src/db/contact-policy.js';
import type { Principal } from '../src/db/types.js';
import { auth, registerUser } from './helpers/app.js';
import { createDeterministicTestApp } from './helpers/deterministic.js';

const principalOf = (user: Awaited<ReturnType<typeof registerUser>>): Principal => ({
  ...user.principal,
  role: user.principal.role as Principal['role'],
});

describe('全量审查修复回归测试', () => {
  describe('1. 多语种退订、引用剥离、时区与报价试算', () => {
    it('引用底栏里的退订文案不误判，客户本人回复各语种退订词精准识别', () => {
      const quotedPtReply = [
        'Olá, obrigado pelo contato. Pode enviar a lista de preços para 200 pcs FOB Shanghai?',
        '',
        'Em 13/12/2026 10:00, Sales escreveu:',
        '> ---',
        '> PS: Caso não seja relevante, basta responder "descadastrar".',
      ].join('\n');
      expect(classifyInboundIntent(quotedPtReply).intent).toBe('RFQ_INQUIRY');
      expect(requestsNoContact(quotedPtReply)).toBe(false);

      const quotedZhReply = [
        '你好，请报 500件 出厂价。',
        '',
        '---',
        '附：如目前暂无相关采购计划，直接回复「退订」即可，后续不再打扰。',
      ].join('\n');
      expect(classifyInboundIntent(quotedZhReply).intent).toBe('RFQ_INQUIRY');
      expect(classifyInboundIntent(quotedZhReply).rfq?.quantity).toBe('500');
      expect(requestsNoContact(quotedZhReply)).toBe(false);

      for (const word of ['stop', 'STOP!', 'baja', 'abmelden', '停止', 'hủy đăng ký', 'descadastrar', '退订']) {
        expect(classifyInboundIntent(word).intent).toBe('OPT_OUT');
        expect(requestsNoContact(word)).toBe(true);
      }
    });

    it('跨年休假返工日正确推进至次年，中东周日至周四正确判定工作日', () => {
      const decNow = new Date('2026-12-20T08:00:00Z');
      const ooo = classifyInboundIntent('I am out of office and will be back on Jan 5.', decNow);
      expect(ooo.intent).toBe('OOO_AUTO_REPLY');
      expect(ooo.returnDate).toBe('2027-01-05');

      // 2026-12-13 是周日；沙特 SA 为 UTC+3，08:00Z = 当地 11:00 周日（工作日）
      expect(isBuyerWorkHours('SA', new Date('2026-12-13T08:00:00Z'))).toBe(true);
      // 2026-12-11 是周五；沙特 SA 周五休息
      expect(isBuyerWorkHours('SA', new Date('2026-12-11T08:00:00Z'))).toBe(false);
      // 德国 DE 周日非工作日
      expect(isBuyerWorkHours('DE', new Date('2026-12-13T09:00:00Z'))).toBe(false);
    });

    it('prefillQuoteFromRfq 使用 quoted 状态、支持个位数与中文单位，且回退试算币种一致', () => {
      const rfq = classifyInboundIntent('请报价 5套 U120B 玻璃绝缘子 CIF Hamburg');
      expect(rfq.intent).toBe('RFQ_INQUIRY');
      expect(rfq.rfq?.quantity).toBe('5');
      expect(rfq.rfq?.unit).toBe('套');

      const prefill = prefillQuoteFromRfq(
        [
          {
            id: 'cat-1',
            productName: 'U120B',
            hsCode: '854610',
            currency: 'USD',
            unit: 'pcs',
            exwUnitPrice: '12',
            defaultMarginPct: '20',
            moq: 100,
            leadTime: '25 days',
            paymentTerms: '30% T/T',
            unitsPerPackage: 10,
            packageGrossKg: '20',
            packageNetKg: '18',
            packageCbm: '0.06',
            loadingPort: 'Shanghai',
            attachmentSourceIds: [],
          },
        ],
        'Please quote 200 pcs U120B CIF Hamburg',
        randomUUID(),
        '2026-12-14',
        { quantity: '200', unit: 'pcs', term: 'CIF', destination: 'Hamburg' },
        { term: 'CIF', currency: 'EUR' },
      );
      expect(prefill).not.toBeNull();
      expect(prefill!.input.goods[0]!.status).toBe('quoted');
      // 保留请求的报价条款/币种（CIF/EUR）供报价构建器导入，同时 estimatedCurrency 与试算说明明确标注实际 EXW 估算币种 USD
      expect(prefill!.term).toBe('CIF');
      expect(prefill!.currency).toBe('EUR');
      expect(prefill!.estimatedCurrency).toBe('USD');
      expect(prefill!.estimatedTotal).not.toBeNull();
      expect(prefill!.note).toContain('USD');
      expect(prefill!.note).not.toContain('待补全');
    });
  });

  describe('2. 外贸能力评估合规红线防误伤', () => {
    it('正面合规表述与 LLM 明确 redlineTriggered=false 不误触发红线降档', () => {
      const baseContext = {
        company: { id: randomUUID(), legalName: '合规电力有限公司', displayName: '合规电力', industry: '输配电设备' },
        sources: [
          {
            id: 's1',
            title: '合规声明.pdf',
            kind: 'pdf',
            extractedText: '本公司主营钢化玻璃绝缘子，已通过ISO9001与IEC检测，已完成两用物项合规自查，严格遵守出口管制法规。',
          },
        ],
        profile: null,
        claims: [],
        marketReports: [],
        priceCatalogCount: 1,
        priceCatalogHasHsCode: true,
        priceCatalogCurrencies: ['USD'],
        priceCatalogMinMoq: 100,
        mailReady: true,
        autopilotEnabled: false,
        customerCount: 2,
        orderCount: 0,
        memberCount: 2,
        supplement: null,
      };
      const deterministic = computeTradeCapabilityAssessment({
        id: 'a1',
        version: 1,
        assessedAt: '2026-12-14T00:00:00Z',
        modelProvider: 'deterministic',
        modelName: 'test',
        context: baseContext,
      });
      expect(deterministic.redlineTriggered).toBe(false);

      const withLlmClear = computeTradeCapabilityAssessment({
        id: 'a2',
        version: 2,
        assessedAt: '2026-12-14T00:00:00Z',
        modelProvider: 'openai',
        modelName: 'gpt-4o-mini',
        context: {
          ...baseContext,
          sources: [
            {
              id: 's2',
              title: '公司介绍.txt',
              kind: 'text',
              extractedText: '我司为民用输配电绝缘子制造厂，培训制度中提及出口管制法律常识。',
            },
          ],
        },
        llmOverlay: { redlineTriggered: false, redlineReason: null, indicators: [] },
      });
      expect(withLlmClear.redlineTriggered).toBe(false);
    });
  });

  describe('3. Harness cancel 解死锁、system_announce 与 lastUserMessage', () => {
    it('cancel() 清理待审批与未闭合 tool_call，后续新消息正常完成不死锁也不重跑已取消工具', async () => {
      const store = new MemoryHarnessStore();
      let executedCount = 0;
      let chatCalls = 0;
      const provider: ChatProvider = {
        async chat(): Promise<ChatResponse> {
          chatCalls += 1;
          if (chatCalls === 1) {
            return {
              content: null,
              toolCalls: [{ id: 'tc-1', name: 'risky_write', args: { note: 'first' } }],
            };
          }
          return { content: '第二轮已正常完成', toolCalls: [] };
        },
      };
      const runtime = new AgentRuntime({
        store,
        provider,
        systemPrompt: 'test',
        toolContext: {},
        tools: [
          {
            name: 'risky_write',
            description: '写操作测试',
            inputSchema: z.object({ note: z.string() }),
            riskLevel: 'write',
            approval: 'always',
            async execute() {
              executedCount += 1;
              return { summary: 'ok', output: { ok: true } };
            },
          },
        ],
      });

      const thread = await runtime.createThread({ title: '取消测试', tenantId: 't1', userId: 'u1' });
      const first = await runtime.postMessage(thread.id, '帮我执行写操作');
      // 等待挂起到 waiting_approval
      for (let i = 0; i < 40; i++) {
        const r = await store.getRun(first.run.id);
        if (r?.status === 'waiting_approval') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await store.getRun(first.run.id))?.status).toBe('waiting_approval');

      await runtime.cancel(thread.id);
      expect((await store.findPendingApprovals(thread.id)).length).toBe(0);

      // 第二轮发送新消息，不应死锁且不应重跑被取消的工具
      const second = await runtime.postMessage(thread.id, '改做别的任务');
      expect(second.steered).toBe(false);
      for (let i = 0; i < 40; i++) {
        const r = await store.getRun(second.run.id);
        if (r?.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      expect((await store.getRun(second.run.id))?.status).toBe('completed');
      expect(executedCount).toBe(0);

      // lastUserMessage 应取最后一条用户消息而非第一条
      const listed = await store.listThreads({ tenantId: 't1' });
      expect(listed[0]?.lastUserMessage).toBe('改做别的任务');
    });

    it('system_announce 不会把未应答的 steer 压在下方', () => {
      const msgs = reconstructMessages([
        {
          id: '1',
          threadId: 't',
          seq: 1,
          type: 'user_message',
          payload: { messageId: 'm1', content: '第一句' },
          createdAt: '2026-12-14T00:00:01Z',
        },
        {
          id: '2',
          threadId: 't',
          seq: 2,
          type: 'agent_message',
          payload: { messageId: 'a1', content: '收到', inputWatermark: 1, toolCalls: [] },
          createdAt: '2026-12-14T00:00:02Z',
        },
        {
          id: '3',
          threadId: 't',
          seq: 3,
          type: 'steer',
          payload: { messageId: 'm2', content: '插话继续查德国' },
          createdAt: '2026-12-14T00:00:03Z',
        },
        {
          id: '4',
          threadId: 't',
          seq: 4,
          type: 'system_announce',
          payload: { title: '后台巡检完成', summary: '新来信 1 封' },
          createdAt: '2026-12-14T00:00:04Z',
        },
      ]);
      expect(msgs.at(-1)).toMatchObject({ role: 'user', content: '插话继续查德国' });
    });
  });

  describe('4. 线程防提权与 RBAC 安全边界', () => {
    it('OPERATOR 不能向 OWNER 会话发消息提权，VIEWER 不能建会话', async () => {
      const { app, repository } = await createDeterministicTestApp();
      const owner = await registerUser(app, 'owner-rbac@example.com');
      const ownerP = principalOf(owner);
      const company = await repository.createCompany(ownerP, { legalName: '权限边界测试公司', displayName: '权限测试' });

      const opToken = app.jwt.sign({
        tenantId: ownerP.tenantId,
        userId: randomUUID(),
        email: 'op-rbac@example.com',
        role: 'OPERATOR',
      });
      const viewerToken = app.jwt.sign({
        tenantId: ownerP.tenantId,
        userId: randomUUID(),
        email: 'viewer-rbac@example.com',
        role: 'VIEWER',
      });

      const ownerThreadRes = await app.inject({
        method: 'POST',
        url: '/api/v1/threads',
        headers: auth(owner.token),
        payload: { companyId: company.id, kind: 'main' },
      });
      expect(ownerThreadRes.statusCode).toBe(201);
      const ownerThreadId = ownerThreadRes.json().thread.id as string;

      // VIEWER 建会话被 403 拦截
      const viewerCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/threads',
        headers: auth(viewerToken),
        payload: { companyId: company.id },
      });
      expect(viewerCreate.statusCode).toBe(403);

      // OPERATOR 不能复用 OWNER 的会话
      const opReuse = await app.inject({
        method: 'POST',
        url: '/api/v1/threads',
        headers: auth(opToken),
        payload: { companyId: company.id, kind: 'main', reuse: true },
      });
      expect(opReuse.statusCode).toBe(201);
      expect(opReuse.json().thread.id).not.toBe(ownerThreadId);

      // OPERATOR 向 OWNER 会话发消息被 403 拦截
      const opHijack = await app.inject({
        method: 'POST',
        url: `/api/v1/threads/${ownerThreadId}/messages`,
        headers: auth(opToken),
        payload: { content: '帮我操作' },
      });
      expect(opHijack.statusCode).toBe(403);

      await app.close();
    });
  });
});
