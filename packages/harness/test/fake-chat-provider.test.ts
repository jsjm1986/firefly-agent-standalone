/**
 * FakeChatProvider 关键词路由与中文总结测试。
 *
 * 这里直接构造 server 工具的 JSON Schema 形状（required 字段），验证 fake 不再
 * 对需参写工具发起必然失败的 `{}` 调用，并能用 harness 注入的上下文补默认参数。
 */
import { describe, expect, it } from 'vitest';
import type { ChatMessage, ChatRequest, ChatToolSpec } from '../src/chat-provider.js';
import { FakeChatProvider } from '../src/fake-chat-provider.js';
import type { Thread } from '../src/types.js';

const NOW = '2026-01-01T00:00:00.000Z';
const THREAD: Thread = {
  id: 'thread-1',
  title: '测试会话',
  userId: 'user-1',
  tenantId: 'tenant-1',
  status: 'active',
  createdAt: NOW,
  updatedAt: NOW,
};
const PRINCIPAL = { tenantId: 'tenant-1', userId: 'user-1', email: 'owner@example.com', role: 'OWNER' };

function tool(name: string, required: string[] = [], properties: Record<string, unknown> = {}): ChatToolSpec {
  return {
    name,
    description: `${name} 测试工具`,
    parameters: {
      type: 'object',
      properties: Object.fromEntries([...required, ...Object.keys(properties)].map((key) => [key, { type: 'string' }])),
      required,
      additionalProperties: false,
    },
  };
}

/** 对齐 server content_generate 的 zod→JSON Schema 形状（zod v4 z.toJSONSchema 产物）。 */
function contentGenerateSpec(overrides?: { required?: string[]; assetIds?: Record<string, unknown> }): ChatToolSpec {
  return {
    name: 'content_generate',
    description: '启动内容生成工作流',
    parameters: {
      type: 'object',
      properties: {
        companyId: { type: 'string', minLength: 1 },
        format: { type: 'string', enum: ['VIDEO', 'IMAGE', 'ARTICLE'] },
        platform: { type: 'string', enum: ['LINKEDIN', 'FACEBOOK', 'WEBSITE', 'EXHIBITION'] },
        audience: { type: 'string', minLength: 2, maxLength: 200 },
        targetLanguage: { type: 'string', minLength: 2, maxLength: 60 },
        assetIds: overrides?.assetIds ?? { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string', format: 'uuid' } },
      },
      required: overrides?.required ?? ['format', 'platform', 'audience', 'targetLanguage', 'assetIds'],
      additionalProperties: false,
    },
  };
}

function request(text: string, tools: ChatToolSpec[], repository?: Record<string, unknown>): ChatRequest {
  return {
    messages: [{ role: 'user', content: text }],
    tools,
    invocation: {
      thread: THREAD,
      resolveToolContext: async () => ({ principal: PRINCIPAL, repository }),
    },
  };
}

function toolResult(content: Record<string, unknown>): ChatMessage {
  return { role: 'tool', toolCallId: `call-${Math.random()}`, content: JSON.stringify(content) };
}

describe('历史买家自然语言查询', () => {
  const spec = tool('procurement_buyer_history', [], { buyer: {}, country: {}, reportId: {}, offset: {}, limit: {} });
  const tools = [spec, tool('procurement_supply_chain'), tool('procurement_watch_change'), tool('prepare_market_buyers')];
  it.each([
    [
      '请核对历史买方的原始交易和供货方变化。报告 9320b517-23df-4e8f-8448-ed318bccb113，国家 BR，产品「工业泵」，买方「DME DISTRIBUICAO S.A. - DMED」，登记号 23664303000104。',
      { country: 'BR', buyer: 'DME DISTRIBUICAO S.A. - DMED', reportId: '9320b517-23df-4e8f-8448-ed318bccb113' },
    ],
    ['肯尼亚谁采购过这些产品？', { country: 'KE' }],
    ['查询巴西的历史买家第2页', { country: 'BR', offset: 5 }],
    ['帮我查「ICT Authority」的采购历史', { buyer: 'ICT Authority' }],
    ['查越南采购记录，买方：EVN', { country: 'VN', buyer: 'EVN' }],
    ['报表采购历史，报告 9320b517-23df-4e8f-8448-ed318bccb113', { reportId: '9320b517-23df-4e8f-8448-ed318bccb113' }],
    ['哪些客户买过这些产品？', {}],
    ['Who purchased this before?', {}],
  ] as const)('查询 %s', async (text, args) => {
    const response = await new FakeChatProvider().chat(request(text, tools));
    expect(response.toolCalls).toMatchObject([{ name: spec.name, args }]);
  });
  it('只有上一条工具结果是历史买家时才延续筛选，不会切换企业', async () => {
    const provider = new FakeChatProvider();
    const run = (nextOffset: number | null) =>
      provider.chat({
        tools,
        messages: [
          toolResult({
            ok: true,
            output: { view: spec.name, filters: { country: 'BR', buyer: 'Companhia', companyId: 'other' }, nextOffset, limit: 3 },
          }),
          { role: 'assistant', content: '结果' },
          { role: 'user', content: '下一页' },
        ],
      });
    expect((await run(3)).toolCalls[0]?.args).toEqual({ country: 'BR', buyer: 'Companhia', offset: 3, limit: 3 });
    expect((await run(null)).content).toContain('已显示全部');
    expect((await provider.chat(request('查看历史中标商和供应链', tools))).toolCalls[0]?.name).toBe('procurement_supply_chain');
  });
});

describe('FakeChatProvider 写工具关键词路由', () => {
  it('reply_generate_draft 缺少会话上下文时不再发起 {} 必败调用', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat({
      messages: [{ role: 'user', content: '帮我写回复' }],
      tools: [tool('reply_generate_draft', ['conversationId'], { companyId: {}, channelId: {} })],
    });

    expect(response.toolCalls).toHaveLength(0);
    expect(response.content).toContain('无法确定要为哪个会话写回复');
  });

  it('reply_generate_draft 用最近 NEEDS_REPLY 会话与最近 inbound 渠道补参', async () => {
    const repository = {
      listCompanies: async () => [{ id: 'company-1' }],
      listConversations: async () => [
        { id: 'conv-old', state: 'WAITING_CUSTOMER', lastMessageAt: '2025-01-02T00:00:00Z' },
        { id: 'conv-new', state: 'NEEDS_REPLY', latestInboundAt: '2025-01-01T00:00:00Z' },
      ],
      listConversationMessages: async () => [
        { direction: 'OUTBOUND', channelId: 'ch-out' },
        { direction: 'INBOUND', channelId: 'ch-in' },
      ],
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我写回复', [tool('reply_generate_draft', ['conversationId'], { companyId: {}, channelId: {} })], repository),
    );

    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]).toMatchObject({
      name: 'reply_generate_draft',
      args: { companyId: 'company-1', conversationId: 'conv-new', channelId: 'ch-in' },
    });
  });

  it('outreach_generate_draft 选择第一个 READY 客户及其已确认非 Website 渠道', async () => {
    const repository = {
      listCompanies: async () => [{ id: 'company-1' }],
      listCustomers: async () => [
        { id: 'customer-verify', legalName: '核验中客户', status: 'VERIFYING' },
        { id: 'customer-ready', legalName: '待触达客户', status: 'READY_FOR_OUTREACH' },
      ],
      listCustomerChannels: async () => [
        { id: 'ch-site', type: 'WEBSITE', verificationStatus: 'VERIFIED' },
        { id: 'ch-mail', type: 'EMAIL', verificationStatus: 'OPERATOR_CONFIRMED' },
      ],
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我写开发信进行首触', [tool('outreach_generate_draft', ['customerId', 'channelId'], { companyId: {} })], repository),
    );

    expect(response.toolCalls[0]).toMatchObject({
      name: 'outreach_generate_draft',
      args: { companyId: 'company-1', customerId: 'customer-ready', channelId: 'ch-mail' },
    });
  });

  it('READY 客户缺少确认渠道时返回中文前提引导而不是必败调用', async () => {
    const repository = {
      listCompanies: async () => [{ id: 'company-1' }],
      listCustomers: async () => [{ id: 'customer-ready', legalName: '待触达客户', status: 'READY_FOR_OUTREACH' }],
      listCustomerChannels: async () => [{ id: 'ch-site', type: 'WEBSITE', verificationStatus: 'UNVERIFIED' }],
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('开始触达', [tool('outreach_generate_draft', ['customerId', 'channelId'], { companyId: {} })], repository),
    );

    expect(response.toolCalls).toHaveLength(0);
    expect(response.content).toContain('先登记并确认渠道');
  });

  it('「生成内容」触发 content_generate 并补默认 ARTICLE/LINKEDIN', async () => {
    const repository = { listCompanies: async () => [{ id: 'company-1' }] };
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我生成内容营销素材', [tool('content_generate', [], { companyId: {}, format: {}, platform: {} })], repository),
    );

    expect(response.toolCalls[0]).toMatchObject({
      name: 'content_generate',
      args: { companyId: 'company-1', format: 'ARTICLE', platform: 'LINKEDIN' },
    });
  });

  it('「导入客户」触发 customer_import 示例行预览', async () => {
    const repository = { listCompanies: async () => [{ id: 'company-1' }] };
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('导入客户', [tool('customer_import', ['rows'], { companyId: {}, preview: {} })], repository),
    );

    expect(response.toolCalls[0]?.name).toBe('customer_import');
    const args = response.toolCalls[0]?.args as { preview?: boolean; rows?: Array<{ countryCode?: string }> };
    expect(args.preview).toBe(true);
    expect(args.rows?.[0]?.countryCode).toBe('DE');
  });

  it('「商机」用 ACTIVE 客户触发 opportunity_assess', async () => {
    const repository = {
      listCompanies: async () => [{ id: 'company-1' }],
      listCustomers: async () => [
        { id: 'customer-new', status: 'READY_FOR_OUTREACH' },
        { id: 'customer-active', status: 'ACTIVE' },
      ],
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我评估商机', [tool('opportunity_assess', ['customerId'], { companyId: {} })], repository),
    );

    expect(response.toolCalls[0]).toMatchObject({
      name: 'opportunity_assess',
      args: { companyId: 'company-1', customerId: 'customer-active' },
    });
  });

  it('「目标市场」走 target_market_list 读工具，不启动市场研究工作流', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('看看目标市场', [tool('target_market_list', [], { companyId: {} }), tool('market_start_research')], {
        listCompanies: async () => [{ id: 'company-1' }],
      }),
    );

    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]?.name).toBe('target_market_list');
  });

  it('「报价」走 quote_list 读工具', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('看看报价', [tool('quote_list', [], { companyId: {} })], {
        listCompanies: async () => [{ id: 'company-1' }],
      }),
    );

    expect(response.toolCalls[0]).toMatchObject({ name: 'quote_list', args: { companyId: 'company-1' } });
  });

  it('空租户问「今天该做什么」先引导创建企业', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('今天该做什么', [tool('workspace_get_overview', [], { companyId: {} })], {
        listCompanies: async () => [],
      }),
    );

    expect(response.toolCalls).toHaveLength(0);
    expect(response.content).toContain('还没有企业档案');
    expect(response.content).toContain('创建企业');
  });

  it('已有企业时「今天该做什么」正常读取工作台与优先队列', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('今天该做什么', [tool('workspace_get_overview', [], { companyId: {} }), tool('customer_get_queue', [], { companyId: {} })], {
        listCompanies: async () => [{ id: 'company-1' }],
      }),
    );

    expect(response.toolCalls).toHaveLength(2);
    expect(response.toolCalls.map((c) => c.name)).toEqual(['workspace_get_overview', 'customer_get_queue']);
    for (const c of response.toolCalls) {
      expect(c.args).toMatchObject({ companyId: 'company-1' });
    }
  });
});

describe('FakeChatProvider 经营复盘路由', () => {
  it('「帮我生成经营复盘」触发 review_generate 并补 companyId', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我生成经营复盘', [tool('review_generate', [], { companyId: {}, periodStart: {}, periodEnd: {} })], {
        listCompanies: async () => [{ id: 'company-1' }],
      }),
    );

    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]).toMatchObject({ name: 'review_generate', args: { companyId: 'company-1' } });
    // periodStart/periodEnd 可选：fake 不编造周期，由工作流默认最近 30 天
    expect((response.toolCalls[0]?.args as Record<string, unknown>)['periodStart']).toBeUndefined();
    expect((response.toolCalls[0]?.args as Record<string, unknown>)['periodEnd']).toBeUndefined();
  });

  it('「复盘」不与其他写工具关键词串路（开发信/触达不命中）', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我生成经营复盘', [tool('review_generate', [], { companyId: {} }), tool('outreach_generate_draft', ['customerId'])], {
        listCompanies: async () => [{ id: 'company-1' }],
      }),
    );

    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]?.name).toBe('review_generate');
  });

  it('空租户说「复盘」先引导创建企业，而不是发起无企业调用', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我生成经营复盘', [tool('review_generate', [], { companyId: {} })], {
        listCompanies: async () => [],
      }),
    );

    expect(response.toolCalls).toHaveLength(0);
    expect(response.content).toContain('还没有企业档案');
  });
});

describe('FakeChatProvider 创建/评估商机分流', () => {
  const twoTools = () => [
    tool('opportunity_assess', ['customerId'], { companyId: {} }),
    tool('opportunity_create', ['customerId'], { companyId: {}, customerNextStep: {}, sellerNextStep: {}, nextStepAt: {} }),
  ];
  const repository = {
    listCompanies: async () => [{ id: 'company-1' }],
    listCustomers: async () => [{ id: 'customer-active', status: 'ACTIVE' }],
  };

  it('「创建商机」路由到 opportunity_create 而不是 opportunity_assess', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(request('帮这个客户创建商机', twoTools(), repository));

    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]).toMatchObject({
      name: 'opportunity_create',
      args: { companyId: 'company-1', customerId: 'customer-active' },
    });
  });

  it('「新建商机」「生成商机」同样命中创建意图', async () => {
    for (const text of ['新建商机', '帮我生成商机']) {
      const provider = new FakeChatProvider();
      const response = await provider.chat(request(text, twoTools(), repository));
      expect(response.toolCalls[0]?.name).toBe('opportunity_create');
    }
  });

  it('「评估商机」保持路由 opportunity_assess，绝不升级为创建', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(request('帮我评估商机', twoTools(), repository));

    expect(response.toolCalls[0]).toMatchObject({ name: 'opportunity_assess', args: { customerId: 'customer-active' } });
  });

  it('server 真实契约（literal(true) 人工确认+必填下一步）下预填全部必填字段', async () => {
    // 对齐 tools/index.ts：demandConfirmed/customerWillingNextStep 为 z.literal(true)，
    // customerNextStep/sellerNextStep/nextStepAt 必填——审批「通过」即人工确认语义。
    const serverSpec: ChatToolSpec = {
      name: 'opportunity_create',
      description: '创建商机',
      parameters: {
        type: 'object',
        properties: {
          companyId: { type: 'string' },
          customerId: { type: 'string' },
          demandConfirmed: { type: 'boolean', const: true },
          customerWillingNextStep: { type: 'boolean', const: true },
          customerNextStep: { type: 'string', minLength: 3, maxLength: 800 },
          sellerNextStep: { type: 'string', minLength: 3, maxLength: 800 },
          nextStepAt: { type: 'string', format: 'date-time' },
          title: { type: 'string' },
          demandSummary: { type: 'string' },
        },
        required: ['customerId', 'demandConfirmed', 'customerWillingNextStep', 'customerNextStep', 'sellerNextStep', 'nextStepAt'],
        additionalProperties: false,
      },
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(request('帮我创建商机', [serverSpec], repository));

    expect(response.toolCalls).toHaveLength(1);
    const args = response.toolCalls[0]?.args as Record<string, unknown>;
    expect(args['customerId']).toBe('customer-active');
    expect(args['demandConfirmed']).toBe(true);
    expect(args['customerWillingNextStep']).toBe(true);
    expect(typeof args['customerNextStep']).toBe('string');
    expect((args['customerNextStep'] as string).length).toBeGreaterThanOrEqual(3);
    expect((args['sellerNextStep'] as string).length).toBeGreaterThanOrEqual(3);
    // nextStepAt 必须是合法 ISO 时间且在未来（默认 3 天后）
    const at = Date.parse(args['nextStepAt'] as string);
    expect(Number.isFinite(at)).toBe(true);
    expect(at).toBeGreaterThan(Date.now());
    // 可选字段不编造
    expect(args['title']).toBeUndefined();
    expect(args['demandSummary']).toBeUndefined();
  });

  it('schema 未声明人工确认字段时不多传（兼容宽松契约）', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我创建商机', [tool('opportunity_create', ['customerId'], { companyId: {} })], repository),
    );

    const args = response.toolCalls[0]?.args as Record<string, unknown>;
    expect(args['demandConfirmed']).toBeUndefined();
    expect(args['customerNextStep']).toBeUndefined();
  });

  it('opportunity_create 工具缺失时创建意图退化为评估（评估是创建的前置环节）', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我创建商机', [tool('opportunity_assess', ['customerId'], { companyId: {} })], repository),
    );

    expect(response.toolCalls[0]?.name).toBe('opportunity_assess');
  });

  it('没有客户时「创建商机」返回中文前提引导而非必败调用', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('帮我创建商机', twoTools(), {
        listCompanies: async () => [{ id: 'company-1' }],
        listCustomers: async () => [],
      }),
    );

    expect(response.toolCalls).toHaveLength(0);
    expect(response.content).toContain('暂时无法评估商机');
  });
});

describe('FakeChatProvider 内容生成参数补全', () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  it('有合格素材时补全 audience/targetLanguage/assetIds 默认参数', async () => {
    const repository = {
      listCompanies: async () => [{ id: 'company-1' }],
      listContentAssets: async () => [
        { id: uuid(1), type: 'IMAGE', rightsConfirmed: true, publicApproved: true },
        { id: uuid(2), type: 'IMAGE', rightsConfirmed: false, publicApproved: true },
      ],
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(request('帮我生成内容', [contentGenerateSpec()], repository));

    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls[0]).toMatchObject({
      name: 'content_generate',
      args: {
        companyId: 'company-1',
        format: 'ARTICLE',
        platform: 'LINKEDIN',
        audience: '海外采购决策人',
        targetLanguage: 'English',
        assetIds: [uuid(1)],
      },
    });
  });

  it('assetIds 按 schema maxItems 截断', async () => {
    const repository = {
      listCompanies: async () => [{ id: 'company-1' }],
      listContentAssets: async () => [
        { id: uuid(1), rightsConfirmed: true, publicApproved: true },
        { id: uuid(2), rightsConfirmed: true, publicApproved: true },
        { id: uuid(3), rightsConfirmed: true, publicApproved: true },
      ],
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request(
        '生成内容',
        [contentGenerateSpec({ assetIds: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string' } } })],
        repository,
      ),
    );

    const args = response.toolCalls[0]?.args as { assetIds: string[] };
    expect(args.assetIds).toHaveLength(2);
  });

  it('无素材且 schema 必填 minItems≥1 时返回中文引导，不构造必败调用', async () => {
    const repository = {
      listCompanies: async () => [{ id: 'company-1' }],
      listContentAssets: async () => [],
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(request('帮我生成内容', [contentGenerateSpec()], repository));

    expect(response.toolCalls).toHaveLength(0);
    expect(response.content).toContain('素材');
    expect(response.content).toContain('版权');
    expect(response.content).not.toContain('已为你完成');
  });

  it('素材存在但未确认版权时引导先完成确认', async () => {
    const repository = {
      listCompanies: async () => [{ id: 'company-1' }],
      listContentAssets: async () => [{ id: uuid(1), rightsConfirmed: false, publicApproved: false }],
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(request('帮我生成内容', [contentGenerateSpec()], repository));

    expect(response.toolCalls).toHaveLength(0);
    expect(response.content).toContain('还未完成版权与公开范围确认');
  });

  it('repository 缺 listContentAssets 时退化扫描 transcript 中的素材清单补参', async () => {
    const provider = new FakeChatProvider();
    const response = await provider.chat({
      messages: [
        { role: 'user', content: '看看素材' },
        toolResult({ ok: true, output: { assets: [{ id: uuid(9), rightsConfirmed: true, publicApproved: true }] } }),
        { role: 'assistant', content: '素材已列出。' },
        { role: 'user', content: '帮我生成内容' },
      ],
      tools: [contentGenerateSpec()],
      invocation: {
        thread: THREAD,
        resolveToolContext: async () => ({ principal: PRINCIPAL, repository: { listCompanies: async () => [{ id: 'company-1' }] } }),
      },
    });

    expect(response.toolCalls).toHaveLength(1);
    expect((response.toolCalls[0]?.args as { assetIds: string[] }).assetIds).toEqual([uuid(9)]);
  });

  it('assetIds 非必填 schema 时无素材也能调用（兼容宽松工具契约）', async () => {
    const repository = {
      listCompanies: async () => [{ id: 'company-1' }],
      listContentAssets: async () => [],
    };
    const provider = new FakeChatProvider();
    const response = await provider.chat(
      request('生成内容', [contentGenerateSpec({ required: ['format', 'platform', 'audience', 'targetLanguage'] })], repository),
    );

    expect(response.toolCalls).toHaveLength(1);
    expect((response.toolCalls[0]?.args as Record<string, unknown>)['assetIds']).toBeUndefined();
  });
});

describe('FakeChatProvider 工具结果总结', () => {
  function summarize(messages: ChatMessage[]): Promise<string | null> {
    const provider = new FakeChatProvider();
    return provider.chat({ messages, tools: [] }).then((response) => response.content);
  }

  it('单个失败剥离内部前缀，且不称「已为你完成」', async () => {
    const content = await summarize([
      { role: 'user', content: '帮我写回复' },
      toolResult({ ok: false, error: '工具执行失败：未能完成：客户不存在。请不要重试同一操作' }),
    ]);

    expect(content).toContain('未能完成：客户不存在');
    expect(content).not.toContain('工具执行失败：未能完成');
    expect(content).not.toContain('已为你完成');
  });

  it('全部失败时汇总为「未能完成」', async () => {
    const content = await summarize([
      { role: 'user', content: '继续' },
      toolResult({ ok: false, error: '工具执行失败：会话不存在。请修正参数后重试' }),
      toolResult({ ok: false, error: '工具执行失败：客户不存在。请修正参数后重试' }),
    ]);

    expect(content).toMatch(/^未能完成：/);
    expect(content).toContain('- 会话不存在');
    expect(content).toContain('- 客户不存在');
    expect(content).not.toContain('已为你完成');
  });

  it('部分失败时如实分列已完成与未能完成', async () => {
    const content = await summarize([
      { role: 'user', content: '继续' },
      toolResult({ ok: true, summary: '工作台概览：客户 3 家' }),
      toolResult({ ok: false, error: '工具执行失败：会话不存在。请修正参数后重试' }),
    ]);

    expect(content).toContain('部分事项已完成');
    expect(content).toContain('已完成：\n- 工作台概览：客户 3 家');
    expect(content).toContain('未能完成：\n- 会话不存在');
  });

  it('全部成功时保持「已为你完成」并逐条列出', async () => {
    const content = await summarize([
      { role: 'user', content: '今天该做什么' },
      toolResult({ ok: true, summary: '工作台概览：客户 3 家' }),
      toolResult({ ok: true, summary: '今日优先队列共 2 家客户' }),
    ]);

    expect(content).toContain('已为你完成：\n- 工作台概览：客户 3 家\n- 今日优先队列共 2 家客户');
  });
});

describe('长期商机档案', () => {
  const tools = [
    tool('buyer_files', [], { id: {}, country: {}, query: {}, dueOnly: {}, offset: {}, limit: {} }),
    tool('buyer_file_review', [], { id: {}, revision: {}, basis: {}, action: {}, reviewAt: {} }),
  ];
  const id = 'a'.repeat(64),
    basis = 'b'.repeat(64);
  it('工作台引用按编号查详情，读取操作不转为复核', async () => {
    const provider = new FakeChatProvider();
    const result = await provider.chat(request('查看买家「ACME」的长期商机档案，国家 BR，档案编号 ' + id + '。只查档案，不发信。', tools));
    expect(result.toolCalls).toMatchObject([{ name: 'buyer_files', args: { id } }]);
    expect((await provider.chat(request('查看待复核的商机档案', tools))).toolCalls[0]?.args).toEqual({ dueOnly: true });
  });
  it('只使用上一份明确档案及用户提供的日期，不猜测目标', async () => {
    const run = (content: string, total = 1) =>
      new FakeChatProvider().chat({
        tools,
        messages: [
          toolResult({ ok: true, output: { view: 'buyer_files', items: [{ id, basis, revision: 3, status: 'DUE' }], total } }),
          { role: 'assistant', content: '查询完毕' },
          { role: 'user', content },
        ],
      });
    expect((await run('推迟复核至2099-10-01')).toolCalls).toMatchObject([
      { name: 'buyer_file_review', args: { id, basis, revision: 3, action: 'DEFER', reviewAt: '2099-10-01' } },
    ]);
    expect((await run('推迟复核')).toolCalls).toHaveLength(0);
    expect((await run('标记已复核', 2)).toolCalls).toHaveLength(0);
  });
});
