/**
 * FakeChatProvider —— 规则式假 agent，供测试与 demo（契约 5.4）。
 *
 * 关键词路由覆盖读/写主链路。与真实模型不同，fake 不能“理解”工作区数据，
 * 因此 harness 会把线程与惰性工具上下文注入 ChatRequest.invocation；fake 只在本地
 * 读取这些上下文来为需参写工具补默认值（最近会话、第一个 READY 客户及其已确认渠道等）。
 * 上下文不足时宁可给出中文引导，也不构造必然校验失败的空调用。
 */
import { randomUUID } from 'node:crypto';
import type { ChatMessage, ChatProvider, ChatRequest, ChatResponse, ChatToolSpec } from './chat-provider.js';

type UnknownRecord = Record<string, unknown>;

type RepositoryLike = {
  listCompanies?: (principal: unknown) => Promise<unknown>;
  listCustomers?: (principal: unknown, companyId: string) => Promise<unknown>;
  listConversations?: (principal: unknown, companyId: string) => Promise<unknown>;
  listConversationMessages?: (principal: unknown, conversationId: string) => Promise<unknown>;
  listCustomerChannels?: (principal: unknown, customerId: string) => Promise<unknown>;
  listContentAssets?: (principal: unknown, companyId: string) => Promise<unknown>;
  listWorkspaceRecords?: (principal: unknown, companyId: string, kind: string) => Promise<unknown>;
  getLatestMarketAnalysis?: (principal: unknown, companyId: string) => Promise<unknown>;
};

type WorkspaceResolution =
  | { kind: 'ready'; companyId: string; principal: unknown; repository: RepositoryLike }
  | { kind: 'empty' }
  | { kind: 'unavailable' };

type ArgsResolution = { ok: true; args: Record<string, unknown> } | { ok: false; guidance: string };

const COMPANY_DEPENDENT_INTENT =
  /今天|做什么|工作台|回复|跟进|目标市场|市场|获客|客户开发|找客户|找买家|客户库|买家库|查(?:询|找)?(?:一下)?(?:客户|买家)|询盘|画像|触达|开发信|首触|生成内容|内容营销|素材|导入客户|商机|报价|复盘|收件箱|同步邮箱|订单|履约|托管|批示|巡检|底价|价目|一键确认/;

/** 「创建商机」类强意图：opportunity_create 内部先评估资格，语义覆盖评估，命中即走创建工具。 */
const OPPORTUNITY_CREATE_INTENT = /建商机|开立商机|生成商机|开商机|录入商机/;

export class FakeChatProvider implements ChatProvider {
  /** 收到的全部请求（测试断言用，只读）。 */
  readonly calls: ChatRequest[] = [];

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.calls.push(request);
    const lastUserIndex = findLastIndex(request.messages, (message) => message.role === 'user');
    if (lastUserIndex === -1) {
      return { content: fallbackGuidance(), toolCalls: [] };
    }
    const trailingToolMessages = request.messages.slice(lastUserIndex + 1).filter((m) => m.role === 'tool');
    if (trailingToolMessages.length > 0) {
      return { content: summarizeToolResults(trailingToolMessages), toolCalls: [] };
    }
    const lastUser = request.messages[lastUserIndex];
    const text = lastUser && lastUser.role === 'user' ? lastUser.content : '';
    return this.route(text, request);
  }

  /** 关键词路由，产出工具调用或中文引导终稿。 */
  private async route(text: string, request: ChatRequest): Promise<ChatResponse> {
    const specs = new Map(request.tools.map((tool) => [tool.name, tool] as const));
    const call = (name: string, args: Record<string, unknown>): { id: string; name: string; args: unknown } | null => {
      const spec = specs.get(name);
      return spec ? { id: `fake-${randomUUID()}`, name, args: pruneArgsForSchema(spec, args) } : null;
    };

    let workspacePromise: Promise<WorkspaceResolution> | null = null;
    const workspace = (): Promise<WorkspaceResolution> => {
      workspacePromise ??= resolveWorkspace(request);
      return workspacePromise;
    };
    const companyArg = async (): Promise<Record<string, unknown>> => {
      const resolved = await workspace();
      return resolved.kind === 'ready' ? { companyId: resolved.companyId } : {};
    };

    const [instruction, pageJson] = text.split('\n[本次页面引用] ');
    text = instruction ?? text;
    if (/潜在客户方向|客户类型|谁会买|谁可能采购|潜在买家类型|客户泛化/.test(text)) {
      const product = /产品「([^」]+)」/u.exec(text)?.[1];
      const c = call('profile_buyer_routes', product ? { product } : {});
      if (c) return { content: '我先按产品查看可能的买方和合作方式。', toolCalls: [c] };
    }
    if (specs.has('buyer_files')) {
      const last = request.messages.findLast((m) => m.role === 'tool');
      const previous = asRecord(last && tryParseToolContent(last.content)?.['output']);
      const prior = previous['view'] === 'buyer_files';
      const more = prior && /^(?:请|继续)?(?:看)?下一页[。！\s]*$/u.test(text.trim());
      const id = /档案编号\s*([a-f0-9]{64})/u.exec(text)?.[1];
      const review =
        /^(?:请|帮我)?(?:把|将)?(?:这份|该)?(?:买家|商机)?(?:档案)?(?:的)?(推迟复核|复核推迟|标记已复核)(?:到|至)?\s*(\d{4}-\d\d-\d\d)?[。！\s]*$/u.exec(
          text.trim(),
        );
      if (review) {
        const rows = asRecordArray(previous['items']);
        const item = rows[0];
        if (!prior || !item || rows.length !== 1 || previous['total'] !== 1)
          return { content: '请先查看一份具体的买家档案，再确认要复核的企业。', toolCalls: [] };
        if (item['status'] === 'HOLD') return { content: '这家企业已暂缓推进，请先核对限制原因。', toolCalls: [] };
        const action = review[1] === '标记已复核' ? 'REVIEWED' : 'DEFER';
        if (action === 'DEFER' && !review[2]) return { content: '请提供推迟到哪一天，日期格式为 YYYY-MM-DD。', toolCalls: [] };
        const c = call('buyer_file_review', {
          id: item['id'],
          revision: item['revision'],
          basis: item['basis'],
          action,
          ...(review[2] ? { reviewAt: review[2] } : {}),
        });
        if (c) return { content: null, toolCalls: [c] };
      }
      if (more || id || /(?:商机|买家|采购方)档案|到期复核的买家/u.test(text)) {
        const { country, query, dueOnly } = asRecord(previous['filters']);
        if (more && typeof previous['nextOffset'] !== 'number') return { content: '已显示全部匹配的档案。', toolCalls: [] };
        const name = /「([^」]{1,200})」/u.exec(text)?.[1];
        const code = /国家\s*([a-z]{2})\b/iu.exec(text)?.[1]?.toUpperCase();
        const args = more
          ? { country, query, dueOnly, offset: previous['nextOffset'], limit: previous['limit'] }
          : id
            ? { id }
            : {
                ...(name ? { query: name } : {}),
                ...(code ? { country: code } : {}),
                ...(/到期|待复核/.test(text) ? { dueOnly: true } : {}),
              };
        const c = call('buyer_files', args);
        if (c) return { content: null, toolCalls: [c] };
      }
    }
    const history = historyQuery(text, request.messages);
    if (history) {
      if (typeof history === 'string') return { content: history, toolCalls: [] };
      const c = call('procurement_buyer_history', history);
      if (c) return { content: null, toolCalls: [c] };
    }
    if (pageJson) {
      let reference: UnknownRecord = {};
      try {
        reference = asRecord(JSON.parse(pageJson));
      } catch {
        /* 无可用引用 */
      }
      const customers = asRecordArray(reference['customers']);
      const rank = text.match(/第([一二三四五六七八九十]|\d+)家/)?.[1];
      const index = rank ? Number(rank) || '一二三四五六七八九十'.indexOf(rank) + 1 : 1;
      if ((rank || /这家|当前客户/.test(text)) && customers[index - 1]?.['customerId']) {
        const c = call('customer_get_detail', { customerId: customers[index - 1]?.['customerId'] });
        if (c) return { content: null, toolCalls: [c] };
      }
    }
    if (/主营产品|主营服务|产品名称|^企业介绍|^产品或服务/.test(text) && /[:：]/.test(text)) {
      const c = call('profile_add_note', { text: text.trim() });
      if (c) return { content: null, toolCalls: [c] };
    }
    const site = text.match(/https?:\/\/[^\s。，“”]+/)?.[0];
    if (site && /官网|产品页|企业资料/.test(text)) {
      const c = call('profile_add_website', { url: site });
      if (c) return { content: null, toolCalls: [c] };
    }
    if (/长期跟进|客户复查|持续跟进客户|自动跟进客户/.test(text)) {
      const action = /暂停/.test(text)
        ? 'pause'
        : /取消|停止|结束/.test(text)
          ? 'cancel'
          : /恢复/.test(text)
            ? 'resume'
            : /开启|开始|启动|执行/.test(text) && !/查看|预览/.test(text)
              ? 'start'
              : '';
      const days = /一次/.test(text) ? 1 : Number(text.match(/(\d+)\s*天/)?.[1]);
      const c = action ? call('relationship_care_change', { action, ...(days ? { days } : {}) }) : call('relationship_care_get', {});
      if (c) return { content: null, toolCalls: [c] };
    }
    if (/采购交易|海关数据|采购周期|邮箱有效性|外采|供应链|历史中标商|本地合作商|谁可能向我们下单/.test(text)) {
      const c = call('procurement_supply_chain', {});
      if (c) return { content: null, toolCalls: [c] };
    }
    if (/有效(?:采购)?商机|采购机会|采购决策人/.test(text)) {
      const c = call('procurement_opportunities', {});
      if (c) return { content: null, toolCalls: [c] };
    }
    if (/采购监测|监测采购|跟踪采购|复查采购公告/.test(text)) {
      const action = /暂停/.test(text)
        ? 'pause'
        : /结束|取消|停止/.test(text)
          ? 'cancel'
          : /恢复|继续/.test(text)
            ? 'resume'
            : /开启|启动|开始|每天|每日/.test(text) && !/查看|查询/.test(text)
              ? 'start'
              : '';
      const current = await workspace();
      if (action && current.kind === 'ready' && current.repository.listWorkspaceRecords) {
        const records = asRecordArray(
          await current.repository.listWorkspaceRecords(current.principal, current.companyId, 'PROCUREMENT_WATCH'),
        ).filter((row) => ['ACTIVE', 'PAUSED', 'BLOCKED'].includes(String(asRecord(row['data'])['status'])));
        const report =
          action === 'start' ? asRecord(await current.repository.getLatestMarketAnalysis?.(current.principal, current.companyId)) : {};
        const reportId =
          action === 'start'
            ? ['live', 'public-procurement'].includes(String(report['modelMode']))
              ? report['id']
              : null
            : records.length === 1
              ? records[0]!['recordKey']
              : null;
        if (reportId) {
          const days = text.match(/(\d+)\s*天/)?.[1];
          const c = call('procurement_watch_change', { action, reportId, ...(days ? { days: Number(days) } : {}) });
          if (c) return { content: null, toolCalls: [c] };
        }
      }
      const c = call('procurement_watch_list', {});
      if (c) return { content: null, toolCalls: [c] };
    }
    if (/每日获客|每天.*(?:买家|客户|获客)|买家计划|获客计划/.test(text)) {
      const action = /暂停/.test(text)
        ? 'pause'
        : /结束|取消|停止/.test(text)
          ? 'cancel'
          : /恢复|继续/.test(text)
            ? 'resume'
            : /每天|开启|设置|开始/.test(text) && !/查看|查询/.test(text)
              ? 'start'
              : '';
      const current = await workspace();
      if (action && current.kind === 'ready' && current.repository.listWorkspaceRecords) {
        const records = await current.repository.listWorkspaceRecords(
          current.principal,
          current.companyId,
          action === 'start' ? 'TARGET_MARKET' : 'BUYER_PLAN',
        );
        const matches = asRecordArray(records).filter((r) =>
          action === 'start'
            ? asRecord(r['data'])['state'] === 'ACTIVE'
            : ['ACTIVE', 'PAUSED', 'BLOCKED'].includes(String(asRecord(r['data'])['status'])),
        );
        if (matches.length === 1) {
          const count = text.match(/(\d+|十|五|一)\s*家/)?.[1];
          const days = text.match(/(\d+)\s*天/)?.[1];
          const c = call('buyer_plan_change', {
            action,
            targetId: action === 'start' ? matches[0]!['id'] : matches[0]!['recordKey'],
            ...(count ? { dailyLimit: count === '十' ? 10 : count === '五' ? 5 : count === '一' ? 1 : Number(count) } : {}),
            ...(days ? { days: Number(days) } : {}),
          });
          if (c) return { content: null, toolCalls: [c] };
        }
        return { content: matches.length ? '有多个目标，请在今日业务中选择产品和市场。' : '请先从市场报告中选定开发市场。', toolCalls: [] };
      }
      const c = call('buyer_plan_list', {});
      if (c) return { content: null, toolCalls: [c] };
    }
    if (/客户经营清单|长期开发|主动找采购|本周该联系|长期经营|采购线索/.test(text)) {
      const c = call('customer_development', {});
      if (c) return { content: null, toolCalls: [c] };
    }
    const phrase = text.match(/(?:查找原文|查原文|检索资料|查资料)[\s：:「“]*(.{2,100}?)[」”！。？?]*$/u)?.[1];
    if (phrase) {
      const c = call('enterprise_search_sources', { query: phrase });
      if (c) return { content: null, toolCalls: [c] };
    }
    if (
      /企业简报|业务简报|你(?:对|了解)我们|我们(?:公司|企业)?(?:是做什么|卖什么|有哪些产品|有哪些服务|的产品|主要做什么)|了解本方/.test(
        text,
      )
    ) {
      const c = call('enterprise_brief', {});
      if (c) return { content: null, toolCalls: [c] };
    }

    if (/^(?:今天(?:应该|该|要)?(?:先)?做什么|下一步怎么走|从哪里开始)[？?。！!\s]*$/.test(text.trim())) {
      const c = call('business_next_step', await companyArg());
      if (c) return { content: null, toolCalls: [c] };
    }

    // 空租户的第一步不是强行调用必然失败的工具，而是引导先建档。
    if (COMPANY_DEPENDENT_INTENT.test(text) && (await workspace()).kind === 'empty') {
      return { content: emptyCompanyGuidance(), toolCalls: [] };
    }

    // 查阅、否定和说明性问题不会转成批量写操作。
    if (
      /审批|放行|批准|批示|待拍板/.test(text) &&
      /不要|别|取消|不许|暂不|先不|不准|不放行|不批准|查看|查询|看看|如何|怎么|能否|是否|[?？]/.test(text)
    ) {
      const status = call('autopilot_get_status', await companyArg());
      return { content: '仅查看待处理事项，未变更审批或发送状态。', toolCalls: status ? [status] : [] };
    }
    // 零基础全自动托管主链路（优先于泛化的「画像」「报价」「市场」关键词）
    if (/一键确认.*(?:企业资料|画像|档案)|批量确认.*(?:企业资料|事实|档案)/.test(text) && specs.has('profile_quick_confirm')) {
      const c = call('profile_quick_confirm', { ...(await companyArg()), approveAllBacked: true });
      if (c) return { content: '我来为您一键核准有资料原文支持的企业档案信息。', toolCalls: [c] };
    }
    if (
      /(?:一键放行|批量放行|放行.*(?:常规|批示|待发|邮件)|批准.*(?:批示|待拍板|待发邮件)|驳回.*(?:批示|待拍板))/.test(text) &&
      specs.has('autopilot_decide_approvals')
    ) {
      const decision = /驳回|拒绝/.test(text) ? 'REJECT' : 'APPROVE';
      const scope = /全部|含询盘|所有/.test(text) && !/常规/.test(text) ? 'ALL' : 'L2_BATCH';
      const c = call('autopilot_decide_approvals', { ...(await companyArg()), decision, scope });
      if (c) {
        return {
          content: decision === 'REJECT' ? '我来按您的要求批量驳回待拍板邮件。' : '我来为您批量放行待拍板的外贸邮件。',
          toolCalls: [c],
        };
      }
    }
    if (
      /(?:开启|启动|打开|关闭|暂停|切换|调整|设置).*(?:自动托管|外贸托管|托管模式|全自动外发|稳健批示|发信上限)/.test(text) &&
      specs.has('autopilot_configure')
    ) {
      const enabled = !/关闭|暂停|停止/.test(text);
      const mode = /全自动/.test(text) && !/稳健/.test(text) ? 'FULL_AUTOPILOT' : 'SUPERVISED_BATCH';
      const capMatch = /(?:每天|每日|上限)[^\d]{0,6}(\d{1,3})\s*封?/.exec(text);
      const dailySendCap = capMatch ? Math.min(300, Math.max(1, Number(capMatch[1]))) : undefined;
      const c = call('autopilot_configure', {
        ...(await companyArg()),
        enabled,
        ...(enabled ? { mode } : {}),
        ...(dailySendCap ? { dailySendCap } : {}),
      });
      if (c) {
        return {
          content: enabled ? '我来按您的要求配置并开启外贸自动托管，确认后立即生效。' : '我来为您暂停后台定时托管巡检。',
          toolCalls: [c],
        };
      }
    }
    if (/(?:立即巡检|马上巡检|跑一轮托管|执行.*(?:托管)?巡检)/.test(text) && specs.has('autopilot_run_cycle')) {
      const c = call('autopilot_run_cycle', await companyArg());
      if (c) return { content: '我来立即执行一轮外贸托管巡检，同步来信并推进跟进。', toolCalls: [c] };
    }
    if (/(?:托管状态|托管进展|查看.*托管|今日批示|批示包|待拍板)/.test(text) && specs.has('autopilot_get_status')) {
      const c = call('autopilot_get_status', await companyArg());
      if (c) return { content: '我来查看当前外贸自动托管的运行状态和待拍板清单。', toolCalls: [c] };
    }
    if (/(?:录入|添加|新增|更新|设置).*(?:底价|出厂价|价目|报价参数)/.test(text) && specs.has('price_catalog_upsert')) {
      const parsed = parsePriceCatalogText(text);
      if (!parsed) {
        return {
          content:
            '请告诉我产品名称、出厂单价和币种、起订数量及单位，例如：「录入底价：玻璃绝缘子 U120B 出厂价 12.5 美元，起订量 500 件，毛利 20%」。',
          toolCalls: [],
        };
      }
      const c = call('price_catalog_upsert', { ...(await companyArg()), ...parsed });
      if (c) return { content: `我来把「${parsed.productName}」的基础出厂底价存入价目表，确认后即可生效。`, toolCalls: [c] };
    }
    if (/(?:基础价目|价目表|产品底价|出厂底价)/.test(text) && specs.has('price_catalog_list')) {
      const c = call('price_catalog_list', await companyArg());
      if (c) return { content: '我来查看企业当前已维护的基础出厂价目表。', toolCalls: [c] };
    }
    if (/(?:查看|看下|展示).*(?:外贸能力评估|外贸诊断报告|能力评估报告)/.test(text) && specs.has('trade_assessment_get')) {
      const c = call('trade_assessment_get', await companyArg());
      if (c) return { content: '我来读取企业最新的《外贸能力诊断报告》。', toolCalls: [c] };
    }
    if (
      /(?:外贸能力评估|外贸能力诊断|评估.*外贸能力|诊断.*外贸|能不能做外贸|出海能力评估|六力评估)/.test(text) &&
      specs.has('trade_assessment_run')
    ) {
      const c = call('trade_assessment_run', await companyArg());
      if (c) return { content: '我来结合企业全部资料库与企业画像，按四川六力模型为您执行外贸能力诊断评估。', toolCalls: [c] };
    }

    // 查找已有客户优先读取工作台和历史批次。
    const customerLookup = /(?:请在已有客户中查找|(?:查(?:询|找)?(?:一下)?|搜索)\s*(?:客户|买家))(?:[\s:：]+(.+))?$/.exec(text.trim());
    if (customerLookup || /客户库|买家库|历史匹配|已匹配.*(?:客户|买家)/.test(text)) {
      const query = customerLookup?.[1]?.trim();
      const c = call('customer_search', query ? { query } : {});
      if (c) return { content: '我先查客户工作台和已有的匹配结果。', toolCalls: [c] };
    }
    if (/待办|继续上次/.test(text)) {
      const c = call('business_pending_list', {});
      if (c) return { content: '我来查看本方企业待补的资料和匹配任务。', toolCalls: [c] };
    }

    // 具体意图优先于泛化的「今天/做什么」：如「今天要跟进谁」应命中跟进而非工作台。
    if (/目标市场/.test(text)) {
      const c = call('target_market_list', await companyArg());
      if (c) return { content: '我来读取已圈定的目标市场清单。', toolCalls: [c] };
    }
    if (/写回复|回复/.test(text)) {
      const spec = specs.get('reply_generate_draft');
      if (spec) {
        if (!requiresParam(spec, 'conversationId')) {
          const c = call('reply_generate_draft', {});
          if (c) return { content: '我来为你生成回复草稿。', toolCalls: [c] };
        } else {
          const resolved = await resolveReplyArgs(request, await workspace());
          if (!resolved.ok) return { content: resolved.guidance, toolCalls: [] };
          const c = call('reply_generate_draft', resolved.args);
          if (c) return { content: '我来为最近需要回复的会话生成回复草稿。', toolCalls: [c] };
        }
      }
    }
    if (/触达|开发信|首触/.test(text)) {
      const spec = specs.get('outreach_generate_draft');
      if (spec) {
        if (!requiresParam(spec, 'customerId') && !requiresParam(spec, 'channelId')) {
          const c = call('outreach_generate_draft', await companyArg());
          if (c) return { content: '我来为你生成首次触达开发信。', toolCalls: [c] };
        } else {
          const resolved = await resolveOutreachArgs(request, await workspace());
          if (!resolved.ok) return { content: resolved.guidance, toolCalls: [] };
          const c = call('outreach_generate_draft', resolved.args);
          if (c) return { content: '我会为第一个待触达客户生成开发信草稿。', toolCalls: [c] };
        }
      }
    }
    if (/生成内容|内容营销|素材/.test(text)) {
      const spec = specs.get('content_generate');
      if (spec) {
        const resolved = await resolveContentArgs(request, await workspace(), spec);
        if (!resolved.ok) return { content: resolved.guidance, toolCalls: [] };
        const c = call('content_generate', resolved.args);
        if (c) return { content: '我来为你生成一篇 LinkedIn 文章内容。', toolCalls: [c] };
      }
    }
    if (/导入客户/.test(text)) {
      const spec = specs.get('customer_import');
      if (spec) {
        const args = { ...(await companyArg()), preview: true, rows: [sampleCustomerImportRow()] };
        const c = call('customer_import', args);
        if (c) {
          return {
            content: '我先用一行示例客户生成导入预览；审批前你可以把它改成真实客户名单。',
            toolCalls: [c],
          };
        }
      }
    }
    if (/复盘/.test(text)) {
      const spec = specs.get('review_generate');
      if (spec) {
        const c = call('review_generate', await companyArg());
        if (c) return { content: '我来为你生成最近一个周期的经营复盘。', toolCalls: [c] };
      }
    }
    if (/商机/.test(text)) {
      // 「创建商机」与「评估商机」是两个独立工具：创建工具内部会先跑同一套资格评估，
      // 因此创建意图命中即走 opportunity_create；评估意图绝不升级为创建（副作用更大）。
      const wantsCreate = OPPORTUNITY_CREATE_INTENT.test(text);
      const toolName = wantsCreate && specs.has('opportunity_create') ? 'opportunity_create' : 'opportunity_assess';
      const spec = specs.get(toolName);
      if (spec) {
        const content =
          toolName === 'opportunity_create'
            ? '我来为该客户创建商机：系统会先评估资格，达到门槛才会真正落库。审批卡中的双方下一步安排与时间是建议值，确认前可按实际情况修改。'
            : '我来评估最有推进信号客户的商机资格。';
        if (!requiresParam(spec, 'customerId')) {
          const args = await companyArg();
          if (toolName === 'opportunity_create') fillOpportunityCreateDefaults(spec, args);
          const c = call(toolName, args);
          if (c) return { content, toolCalls: [c] };
        } else {
          const resolved = await resolveOpportunityArgs(request, await workspace());
          if (!resolved.ok) return { content: resolved.guidance, toolCalls: [] };
          const args = { ...resolved.args };
          if (toolName === 'opportunity_create') fillOpportunityCreateDefaults(spec, args);
          const c = call(toolName, args);
          if (c) return { content, toolCalls: [c] };
        }
      }
    }
    if (/收件箱|同步邮箱|同步邮件/.test(text)) {
      const c = call('sync_company_inbox', await companyArg());
      if (c) return { content: '我来同步来信并准备待审回复。', toolCalls: [c] };
    }
    if (/询盘/.test(text)) {
      const spec = specs.get('prepare_customer_rfq');
      if (spec) {
        const resolved = await resolveOpportunityArgs(request, await workspace());
        if (!resolved.ok) return { content: resolved.guidance, toolCalls: [] };
        const c = call(spec.name, resolved.args);
        if (c) return { content: '我来核对最新询盘并准备回复。', toolCalls: [c] };
      }
    }
    if (/订单|履约|到期出运|到账/.test(text)) {
      const c = call('trade_orders_list', await companyArg());
      if (c) return { content: '我来读取订单及履约待办。', toolCalls: [c] };
    }
    if (/报价/.test(text)) {
      const c = call('quote_list', await companyArg());
      if (c) return { content: '我来读取当前企业的报价版本。', toolCalls: [c] };
    }
    if (/跟进/.test(text)) {
      if (/刷新|重新|更新/.test(text)) {
        const c = call('followup_refresh', await companyArg());
        if (c) return { content: '我来刷新跟进计划。', toolCalls: [c] };
      }
      const c = call('followup_list', await companyArg());
      if (c) return { content: '我来查一下待跟进的客户。', toolCalls: [c] };
    }
    if (/获客|客户开发|找客户|找买家|候选买家/.test(text) && specs.has('prepare_market_buyers')) {
      const country =
        [
          ['巴西', 'BR'],
          ['美国', 'US'],
          ['德国', 'DE'],
          ['法国', 'FR'],
          ['墨西哥', 'MX'],
          ['印度', 'IN'],
          ['越南', 'VN'],
          ['印尼', 'ID'],
          ['澳大利亚', 'AU'],
          ['西班牙', 'ES'],
          ['加拿大', 'CA'],
          ['沙特', 'SA'],
        ].find(([name]) => text.includes(name!))?.[1] ?? /\b[A-Z]{2}\b/.exec(text)?.[0];
      const current = await workspace();
      if (current.kind === 'ready' && current.repository.listWorkspaceRecords) {
        const records = await current.repository.listWorkspaceRecords(current.principal, current.companyId, 'TARGET_MARKET');
        const selections = Array.isArray(records)
          ? records.filter((record) => record?.data?.state === 'ACTIVE' && (!country || record.data.countryCode === country))
          : [];
        if (selections.length === 1) {
          const selected = selections[0];
          const requested = /\b(100|[1-9]\d?)\s*(?:位|家|个)/.exec(text)?.[1];
          const c = call('prepare_market_buyers', {
            companyId: current.companyId,
            targetMarketId: selected.id,
            countryCode: selected.data.countryCode,
            ...(requested ? { targetCount: Math.min(100, Number(requested)) } : {}),
          });
          if (c) return { content: '我会在已选范围内准备候选买家。', toolCalls: [c] };
        }
        const report = await current.repository.getLatestMarketAnalysis?.(current.principal, current.companyId);
        const c = report
          ? call('market_get_latest', { companyId: current.companyId })
          : call('market_start_research', { companyId: current.companyId, ...(country ? { scope: { countries: [country] } } : {}) });
        if (c) return { content: '请先从市场报告中选定要开发的产品和国家。', toolCalls: [c] };
      }
    }
    if (/市场/.test(text)) {
      const c = call('market_start_research', await companyArg());
      if (c) return { content: '我来为你启动市场研究。', toolCalls: [c] };
    }
    if (/获客|客户开发|找客户/.test(text)) {
      const c = call('discovery_start', await companyArg());
      if (c) return { content: '我来为你启动获客任务。', toolCalls: [c] };
    }
    if (/画像/.test(text)) {
      const c = call('profile_start_analysis', await companyArg());
      if (c) return { content: '我来为你启动企业画像分析。', toolCalls: [c] };
    }
    if (/今天|做什么|工作台/.test(text)) {
      const args = await companyArg();
      const calls = [call('workspace_get_overview', args), call('customer_get_queue', args)].filter(
        (c): c is NonNullable<typeof c> => c !== null,
      );
      if (calls.length > 0) {
        return { content: '好的，我先看一下今天的工作台和客户队列。', toolCalls: calls };
      }
    }
    return { content: fallbackGuidance(), toolCalls: [] };
  }
}

// ----------------------------------------------------------------------
// 工作区上下文与默认参数解析（fake/demo 专用）
// ----------------------------------------------------------------------

/** 从 harness 注入的惰性工具上下文中读取企业上下文；任何一步不可用都降级为 unavailable。 */
async function resolveWorkspace(request: ChatRequest): Promise<WorkspaceResolution> {
  const invocation = request.invocation;
  if (!invocation) return { kind: 'unavailable' };
  try {
    const context = asRecord(await invocation.resolveToolContext());
    const principal = context['principal'];
    const repository = asRecord(context['repository']) as unknown as RepositoryLike;
    if (!isRecord(principal) || typeof repository.listCompanies !== 'function') {
      return { kind: 'unavailable' };
    }
    const companies = asRecordArray(await repository.listCompanies(principal));
    const threadCompanyId = invocation.thread.companyId;
    const company = companies.find((item) => typeof item['id'] === 'string' && item['id'] === threadCompanyId) ?? companies[0];
    const companyId = typeof company?.['id'] === 'string' ? (company['id'] as string) : '';
    if (!companyId) return { kind: 'empty' };
    return { kind: 'ready', companyId, principal, repository };
  } catch {
    return { kind: 'unavailable' };
  }
}

/** reply_generate_draft：优先取“需要回复”的最近会话；无则取最近会话。 */
async function resolveReplyArgs(request: ChatRequest, workspace: WorkspaceResolution): Promise<ArgsResolution> {
  if (workspace.kind === 'ready') {
    const conversations = workspace.repository.listConversations
      ? asRecordArray(await safeCall(() => workspace.repository.listConversations!(workspace.principal, workspace.companyId)))
      : [];
    const sorted = [...conversations].sort(compareConversationRecency);
    const needsReply = sorted.filter((item) => textOf(item['state']) === 'NEEDS_REPLY');
    const conversation = needsReply[0] ?? sorted[0];
    const conversationId = textOf(conversation?.['id']);
    if (conversationId) {
      const args: Record<string, unknown> = { companyId: workspace.companyId, conversationId };
      if (workspace.repository.listConversationMessages) {
        const messages = asRecordArray(
          await safeCall(() => workspace.repository.listConversationMessages!(workspace.principal, conversationId)),
        );
        const latestInbound = [...messages].reverse().find((item) => textOf(item['direction']) === 'INBOUND');
        const channelId = textOf(latestInbound?.['channelId']);
        if (channelId) args['channelId'] = channelId;
      }
      return { ok: true, args };
    }
    return {
      ok: false,
      guidance: '我还没有找到可回复的统一会话。请先导入客户往来消息，或告诉我为哪个客户、哪个会话写回复。',
    };
  }

  // 上下文不可用时的务实兜底：从最近工具结果中找 conversationId（例如刚读过会话详情）。
  const hintedConversationId = findNestedString(request.messages, 'conversationId');
  if (hintedConversationId) {
    return { ok: true, args: { conversationId: hintedConversationId } };
  }
  return {
    ok: false,
    guidance: '我现在无法确定要为哪个会话写回复。请先打开/读取客户会话，或直接告诉我会话与客户名称。',
  };
}

/** outreach_generate_draft：第一个 READY_FOR_OUTREACH 客户 + 其已确认/已验证的非 Website 渠道。 */
async function resolveOutreachArgs(request: ChatRequest, workspace: WorkspaceResolution): Promise<ArgsResolution> {
  if (workspace.kind === 'ready') {
    const customers = workspace.repository.listCustomers
      ? asRecordArray(await safeCall(() => workspace.repository.listCustomers!(workspace.principal, workspace.companyId)))
      : [];
    const ready = customers.filter((item) => textOf(item['status']) === 'READY_FOR_OUTREACH');
    if (ready.length === 0) {
      return {
        ok: false,
        guidance: '目前还没有「待触达」客户。请先导入客户并完成核验，或告诉我为哪个已完成核验的客户写开发信。',
      };
    }
    if (workspace.repository.listCustomerChannels) {
      for (const customer of ready) {
        const customerId = textOf(customer['id']);
        if (!customerId) continue;
        const channels = asRecordArray(await safeCall(() => workspace.repository.listCustomerChannels!(workspace.principal, customerId)));
        const channel = channels.find((item) => isConfirmedOutboundChannel(item));
        const channelId = textOf(channel?.['id']);
        if (channelId) {
          return { ok: true, args: { companyId: workspace.companyId, customerId, channelId } };
        }
      }
    }
    const firstName = textOf(ready[0]?.['legalName']) || '该客户';
    return {
      ok: false,
      guidance: `${firstName} 已进入待触达，但还没有经确认的邮箱、LinkedIn、Facebook 或 WhatsApp 渠道。请先登记并确认渠道，再生成开发信。`,
    };
  }

  const hinted = findOutreachHint(request.messages);
  if (hinted) return { ok: true, args: hinted };
  return {
    ok: false,
    guidance: '我现在无法确定要为哪个客户写开发信。请先读取客户详情，或告诉我客户名称；该客户还需要一个已确认的联系渠道。',
  };
}

/** opportunity_assess：优先 ACTIVE 客户，其次任一未排除客户。 */
async function resolveOpportunityArgs(request: ChatRequest, workspace: WorkspaceResolution): Promise<ArgsResolution> {
  if (workspace.kind === 'ready') {
    const customers = workspace.repository.listCustomers
      ? asRecordArray(await safeCall(() => workspace.repository.listCustomers!(workspace.principal, workspace.companyId)))
      : [];
    const customer =
      customers.find((item) => textOf(item['status']) === 'ACTIVE') ?? customers.find((item) => textOf(item['status']) !== 'DISQUALIFIED');
    const customerId = textOf(customer?.['id']);
    if (customerId) return { ok: true, args: { companyId: workspace.companyId, customerId } };
    return {
      ok: false,
      guidance: '客户工作台还没有客户，暂时无法评估商机。请先导入客户或完成精准获客。',
    };
  }
  const customerId = findNestedString(request.messages, 'customerId');
  if (customerId) return { ok: true, args: { customerId } };
  return {
    ok: false,
    guidance: '我现在无法确定要评估哪个客户的商机。请先读取客户详情，或直接告诉我客户名称。',
  };
}

/**
 * opportunity_create 的人工确认字段（对齐旧 opportunities.js 创建契约）。
 * demandConfirmed/customerWillingNextStep 在 schema 中是 literal(true)：审批「通过」即人工确认、
 * 「拒绝」即不确认——fake 预填 true 并不越权，因为用户必然在审批卡看到并裁决；
 * 双方下一步安排与时间预填可编辑建议值（与 customer_import 示例行同一模式），运营可在审批时改写。
 */
function fillOpportunityCreateDefaults(spec: ChatToolSpec, args: Record<string, unknown>): void {
  if (acceptsParam(spec, 'demandConfirmed')) args['demandConfirmed'] = true;
  if (acceptsParam(spec, 'customerWillingNextStep')) args['customerWillingNextStep'] = true;
  if (acceptsParam(spec, 'customerNextStep')) args['customerNextStep'] = '客户确认项目应用、数量或交付时间，并指定技术评估对接人';
  if (acceptsParam(spec, 'sellerNextStep')) args['sellerNextStep'] = '提供已核验技术资料索引，完成内部技术适配核验后回复客户';
  if (acceptsParam(spec, 'nextStepAt')) args['nextStepAt'] = new Date(Date.now() + 3 * 86_400_000).toISOString();
}

/**
 * content_generate：按真实工具契约补默认参数。
 * format/platform/audience/targetLanguage 给固定默认值（ARTICLE 无素材类型约束，最安全）；
 * assetIds 从工作区素材中读取「已确认版权且批准公开」的条目，按 schema maxItems 截断。
 * schema 必填且 minItems≥1 而拿不到素材时，返回中文前提引导，不构造必败调用。
 */
async function resolveContentArgs(request: ChatRequest, workspace: WorkspaceResolution, spec: ChatToolSpec): Promise<ArgsResolution> {
  const args: Record<string, unknown> = {};
  if (workspace.kind === 'ready') args['companyId'] = workspace.companyId;
  if (acceptsParam(spec, 'format')) args['format'] = 'ARTICLE';
  if (acceptsParam(spec, 'platform')) args['platform'] = 'LINKEDIN';
  if (acceptsParam(spec, 'audience')) args['audience'] = '海外采购决策人';
  if (acceptsParam(spec, 'targetLanguage')) args['targetLanguage'] = 'English';

  if (acceptsParam(spec, 'assetIds')) {
    const found = await findEligibleAssets(request, workspace);
    const cap = arrayItemsBound(spec, 'assetIds', 'maxItems') ?? 12;
    const floor = arrayItemsBound(spec, 'assetIds', 'minItems') ?? 0;
    if (found.assetIds.length > 0) {
      args['assetIds'] = found.assetIds.slice(0, cap);
    } else if (requiresParam(spec, 'assetIds') && floor >= 1) {
      return { ok: false, guidance: noUsableAssetsGuidance(found.sawIneligible) };
    } else if (requiresParam(spec, 'assetIds')) {
      args['assetIds'] = [];
    }
    // assetIds 非必填且没有素材时直接省略，由工具自身决定是否接受。
  }
  return { ok: true, args };
}

/** 合格素材：已确认版权且批准公开（对齐 content_generate 工作流的服务端校验）。 */
function isEligibleAsset(asset: UnknownRecord): boolean {
  return asset['rightsConfirmed'] === true && asset['publicApproved'] === true;
}

/**
 * 素材收集：repository.listContentAssets 可用时为权威来源；
 * 否则退化扫描最近工具结果（content_asset_list / content_asset_register 的输出形状）。
 */
async function findEligibleAssets(
  request: ChatRequest,
  workspace: WorkspaceResolution,
): Promise<{ assetIds: string[]; sawIneligible: boolean }> {
  if (workspace.kind === 'ready' && typeof workspace.repository.listContentAssets === 'function') {
    const rows = asRecordArray(await safeCall(() => workspace.repository.listContentAssets!(workspace.principal, workspace.companyId)));
    const assetIds = rows
      .filter(isEligibleAsset)
      .map((row) => textOf(row['id']))
      .filter((id) => id.length > 0);
    return { assetIds, sawIneligible: rows.some((row) => !isEligibleAsset(row)) };
  }
  return findAssetHints(request.messages);
}

/** 从最近工具结果中扫描素材 id（上下文不可用时的务实兜底，限深去重）。 */
function findAssetHints(messages: ChatMessage[]): { assetIds: string[]; sawIneligible: boolean } {
  const assetIds: string[] = [];
  let sawIneligible = false;
  const seen = new Set<string>();
  const visit = (asset: UnknownRecord): void => {
    const id = textOf(asset['id']);
    if (!id || seen.has(id)) return;
    if (isEligibleAsset(asset)) {
      seen.add(id);
      assetIds.push(id);
    } else {
      sawIneligible = true;
    }
  };
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'tool') continue;
    const parsed = tryParseToolContent(message.content);
    const output = asRecord(parsed?.['output']);
    for (const item of asRecordArray(output['assets'])) visit(item);
    const single = asRecord(output['asset']);
    if (Object.keys(single).length > 0) visit(single);
  }
  return { assetIds, sawIneligible };
}

/** 读取 schema 中数组参数的 minItems/maxItems（zod v4 z.toJSONSchema 产物形状）。 */
function arrayItemsBound(spec: ChatToolSpec, name: string, key: 'minItems' | 'maxItems'): number | undefined {
  const properties = asRecord(spec.parameters['properties']);
  const sub = asRecord(properties[name]);
  const value = sub[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function noUsableAssetsGuidance(sawIneligible: boolean): string {
  if (sawIneligible) {
    return [
      '生成内容需要至少 1 个已确认版权并批准公开的素材。当前素材还未完成版权与公开范围确认，我不能把这些素材送进生成流程（服务端会拒绝）。',
      '',
      '请先在内容工作室的素材库中完成该素材的版权与公开范围确认，然后再对我说「生成内容」。',
    ].join('\n');
  }
  return [
    '生成内容需要至少 1 个已确认版权并批准公开的素材，当前还没有可用素材，所以我没有替你发起必然失败的生成调用。',
    '',
    '请先在内容工作室的素材库上传素材，上传时勾选版权与公开范围双重确认；完成后再对我说「生成内容」，我会默认生成一篇面向海外采购决策人的英文 LinkedIn 文章（可在审批时调整参数）。',
  ].join('\n');
}

/** 从 customer_get_detail 形状的工具结果中提取 READY 客户 + 已确认渠道。 */
function findOutreachHint(messages: ChatMessage[]): Record<string, unknown> | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'tool') continue;
    const parsed = tryParseToolContent(message.content);
    const output = asRecord(parsed?.['output']);
    const customer = asRecord(output['customer']);
    const channels = Array.isArray(output['channels']) ? output['channels'].map((item) => asRecord(item)) : [];
    const customerId = textOf(customer['id']);
    if (!customerId || textOf(customer['status']) !== 'READY_FOR_OUTREACH') continue;
    const channel = channels.find((item) => isConfirmedOutboundChannel(item));
    const channelId = textOf(channel?.['id']);
    if (channelId) return { customerId, channelId };
  }
  return null;
}

function isConfirmedOutboundChannel(channel: UnknownRecord): boolean {
  const type = textOf(channel['type']);
  const status = textOf(channel['verificationStatus']);
  return type !== 'WEBSITE' && (status === 'OPERATOR_CONFIRMED' || status === 'VERIFIED');
}

function compareConversationRecency(a: UnknownRecord, b: UnknownRecord): number {
  return conversationTimestamp(b) - conversationTimestamp(a);
}

function conversationTimestamp(conversation: UnknownRecord): number {
  for (const key of ['latestInboundAt', 'lastMessageAt', 'updatedAt', 'createdAt'] as const) {
    const value = textOf(conversation[key]);
    const timestamp = value ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return 0;
}

/**
 * zod 生成的工具 schema 默认 `additionalProperties: false`。
 * fake 为兼容 demo 工具与 server 工具两套契约，在发出调用前剔除 schema 未声明的键，
 * 避免「自动补 companyId」反而把旧 demo 工具送入校验失败。
 */
function pruneArgsForSchema(spec: ChatToolSpec, args: Record<string, unknown>): Record<string, unknown> {
  const rawProperties = spec.parameters['properties'];
  if (!isRecord(rawProperties)) return { ...args };
  return Object.fromEntries(Object.entries(args).filter(([key]) => Object.prototype.hasOwnProperty.call(rawProperties, key)));
}

/** JSON Schema required 数组判断。 */
function requiresParam(spec: ChatToolSpec, name: string): boolean {
  const required = spec.parameters['required'];
  return Array.isArray(required) && required.includes(name);
}

/** JSON Schema properties 判断（用于按真实工具契约添加默认 format/platform）。 */
function acceptsParam(spec: ChatToolSpec, name: string): boolean {
  const properties = asRecord(spec.parameters['properties']);
  return Object.prototype.hasOwnProperty.call(properties, name);
}

function sampleCustomerImportRow(): Record<string, unknown> {
  return {
    legalName: 'Muster Energie GmbH（示例，请修改）',
    countryCode: 'DE',
    buyerType: '电力设备进口商',
    contact: 'Procurement Team',
    email: 'procurement@muster.invalid',
    source: 'fake-demo',
    note: '示例行仅用于导入预览；请在审批编辑中替换为真实客户信息',
  };
}

async function safeCall(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

// ----------------------------------------------------------------------
// 通用解析小工具
// ----------------------------------------------------------------------

function findLastIndex<T>(arr: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const item = arr[i];
    if (item !== undefined && predicate(item)) return i;
  }
  return -1;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}

function asRecordArray(value: unknown): UnknownRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function textOf(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : '';
}

function historyQuery(text: string, messages: ChatMessage[]): UnknownRecord | string | undefined {
  const more = /^(?:请|再|继续)?(?:查看|看|列出)?(?:下一页|下一批|更多历史买家|后面几家)[。！?？\s]*$/u.test(text.trim());
  if (more) {
    const last = messages.findLast((m) => m.role === 'tool');
    const previous = asRecord(last && tryParseToolContent(last.content)?.['output']);
    if (previous['view'] !== 'procurement_buyer_history') return;
    if (typeof previous['nextOffset'] !== 'number') return '已显示全部历史买家记录，可以换一个国家或买家名称再查。';
    const { country, buyer, reportId } = asRecord(previous['filters']);
    return {
      offset: previous['nextOffset'],
      ...(country ? { country } : {}),
      ...(buyer ? { buyer } : {}),
      ...(reportId ? { reportId } : {}),
      ...(previous['limit'] ? { limit: previous['limit'] } : {}),
    };
  }
  if (
    !/第二供应商|替换供应商|备选供应商|供应商替换|供应商切入|采购续约|历史(?:买家|买方|采购|成交|进口商|采购商|提单|货运)|采购历史|采购记录|过往(?:采购|合同|买家)|(?:谁|哪(?:些|几)家?(?:公司|企业|客户|买家|采购商)?).{0,15}(?:买过|采购过|进口过|曾经采购)|(?:买过|采购过|进口过).{0,20}(?:买家|客户|企业|公司)|进口记录|提单记录|按产品(?:反查|找)买家|purchase history|historical buyers|who (?:has )?(?:bought|purchased|imported)/iu.test(
      text,
    )
  )
    return;
  const reportId = /(?:报告|reportId)[号编号\s:：]*([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/iu.exec(text)?.[1];
  const buyer =
    /(?:买家|采购方|买方)「([^」]{2,200})」/u.exec(text)?.[1]?.trim() ??
    /(?:买家|采购方|买方|登记号|buyer)\s*(?:为|是|叫|[:：])\s*[「“"]?([^，,。；;」”"\n]{2,100})/iu.exec(text)?.[1]?.trim() ??
    /[「“"]([^」”"]{2,100})[」”"](?:的)?(?:历史采购|采购历史|采购记录|进口记录)/u.exec(text)?.[1];
  const country =
    /(?:国家|country)\s*[:：为]?\s*([A-Z]{2})\b/iu.exec(text)?.[1]?.toUpperCase() ??
    [
      ['肯尼亚', 'KE'],
      ['巴西', 'BR'],
      ['越南', 'VN'],
      ['英国', 'GB'],
      ['美国', 'US'],
      ['加拿大', 'CA'],
      ['智利', 'CL'],
      ['德国', 'DE'],
      ['法国', 'FR'],
      ['印度尼西亚', 'ID'],
      ['印尼', 'ID'],
      ['印度', 'IN'],
      ['澳大利亚', 'AU'],
      ['中国', 'CN'],
      ['沙特', 'SA'],
      ['泰国', 'TH'],
      ['阿联酋', 'AE'],
      ['墨西哥', 'MX'],
      ['西班牙', 'ES'],
      ['马来西亚', 'MY'],
    ].find(([name]) => text.includes(name!))?.[1] ??
    /\b([A-Z]{2})\b/u.exec(text.replace(buyer ?? '', ''))?.[1];
  const page = Number(text.match(/第\s*(\d+)\s*页/)?.[1]);
  return {
    ...(reportId ? { reportId } : {}),
    ...(country ? { country } : {}),
    ...(buyer ? { buyer } : {}),
    ...(Number.isSafeInteger(page) && page > 0 ? { offset: (page - 1) * 5 } : {}),
  };
}

/** 在最近工具结果的 JSON 中深度查找指定键（限深，避免把巨型输出整棵遍历）。 */
function findNestedString(messages: ChatMessage[], key: string): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'tool') continue;
    const parsed = tryParseToolContent(message.content);
    const found = findKey(parsed?.['output'], key, 0);
    if (found) return found;
  }
  return undefined;
}

function findKey(value: unknown, key: string, depth: number): string | undefined {
  if (depth > 5) return undefined;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 30)) {
      const found = findKey(item, key, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const direct = value[key];
  if (typeof direct === 'string' && direct.length > 0) return direct;
  for (const nested of Object.values(value).slice(0, 40)) {
    const found = findKey(nested, key, depth + 1);
    if (found) return found;
  }
  return undefined;
}

// ----------------------------------------------------------------------
// 工具结果总结
// ----------------------------------------------------------------------

/** 工具结果回灌后的中文总结终稿。 */
function summarizeToolResults(toolMessages: Array<{ role: 'tool'; content: string }>): string {
  const succeeded: string[] = [];
  const failed: string[] = [];
  let rejected = false;
  for (const message of toolMessages) {
    const parsed = tryParseToolContent(message.content);
    if (!parsed) continue;
    if (parsed.ok === false) {
      const errorText = typeof parsed.error === 'string' ? parsed.error : '执行失败';
      if (/拒绝|取消/.test(errorText)) rejected = true;
      failed.push(cleanFailureText(errorText));
    } else if (typeof parsed.summary === 'string' && parsed.summary.length > 0) {
      succeeded.push(cleanSummaryText(parsed.summary));
    }
  }

  if (succeeded.length === 0 && failed.length === 0) {
    return '工具已执行完毕，但没有可总结的结果。还需要我做些什么？';
  }
  if (rejected) {
    const lines = [...succeeded.map((item) => `- ${item}`), ...failed.map((item) => `- ${item}`)];
    return `好的，已按你的决定处理：\n${lines.join('\n')}\n\n如果改变主意或需要别的帮助，随时告诉我。`;
  }
  if (failed.length > 0 && succeeded.length > 0) {
    return [
      '部分事项已完成：',
      '',
      '已完成：',
      ...succeeded.map((item) => `- ${item}`),
      '',
      '未能完成：',
      ...failed.map((item) => `- ${item}`),
      '',
      '可以先处理失败原因，再让我继续推进。',
    ].join('\n');
  }
  if (failed.length > 0) {
    if (failed.length === 1) {
      return `未能完成：${failed[0]}\n\n请调整输入或补齐前提后，再让我重试。`;
    }
    return ['未能完成：', ...failed.map((item) => `- ${item}`), '', '请调整输入或补齐前提后，再让我重试。'].join('\n');
  }
  return `已为你完成：\n${succeeded.map((item) => `- ${item}`).join('\n')}\n\n还需要我做什么？可以继续问，或让我推进下一步。`;
}

/** 去掉内部执行器/总结器前缀，避免「已为你完成：未能完成：工具执行失败：…」三重嵌套。 */
function cleanFailureText(errorText: string): string {
  // 错误文本后半句往往是给模型看的行动指引（如「请不要重试……」），展示时只保留第一句事实陈述。
  let display = (errorText.split('。')[0] ?? errorText).trim();
  for (;;) {
    const next = display
      .replace(/^未能完成[:：]\s*/, '')
      .replace(/^工具执行失败[:：]\s*/, '')
      .replace(/^执行失败[:：]\s*/, '')
      .trim();
    if (next === display) return display || '执行失败';
    display = next;
  }
}

function cleanSummaryText(summary: string): string {
  return summary.replace(/^已为你完成[:：]\s*/, '').trim();
}

function tryParseToolContent(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(content);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------------
// 中文引导
// ----------------------------------------------------------------------

function emptyCompanyGuidance(): string {
  return [
    '当前工作区还没有企业档案。市场研究、精准获客、客户经营、内容生成和报价都需要挂在企业下，所以现在不能安全地替你执行。',
    '',
    '可以先上传产品目录或 ZIP，也可以直接填写企业名称、产品和用途。助手会整理资料，再请你核对并创建企业。',
  ].join('\n');
}

function parsePriceCatalogText(text: string): {
  productName: string;
  exwUnitPrice: string;
  currency: 'USD' | 'CNY' | 'EUR' | 'GBP' | 'AUD' | 'SGD' | 'MYR' | 'AED' | 'JPY';
  moq?: number;
  defaultMarginPct?: string;
  unit?: string;
} | null {
  const priceMatch =
    /(?:出厂(?:成本)?(?:单)?价|底价|单价|EXW)\s*(?:为|是|:|：)?\s*(?:USD|CNY|EUR|US\$|\$|￥)?\s*(\d+(?:\.\d{1,4})?)/i.exec(text) ??
    /(\d+(?:\.\d{1,4})?)\s*(?:美元|美金|USD|人民币|元|CNY|欧元|EUR)/i.exec(text);
  if (!priceMatch?.[1]) return null;
  const exwUnitPrice = priceMatch[1];
  const currency = /美元|美金|USD|US\$/i.test(text)
    ? 'USD'
    : /欧元|EUR/i.test(text)
      ? 'EUR'
      : /人民币|CNY|RMB|￥|\d\s*元(?!件)/i.test(text)
        ? 'CNY'
        : null;
  if (!currency) return null;
  const moqMatch = /(?:起订量?|最少订|MOQ)\s*(?:为|是|:|：)?\s*(\d+)\s*(件|个|片|套|台|箱|吨|公斤|千克|pcs?|sets?|kg|tons?)/i.exec(text);
  const unit = moqMatch?.[2];
  if (!unit || !moqMatch?.[1] || Number(moqMatch[1]) < 1) return null;
  const marginMatch = /(?:毛利(?:率)?|利润(?:率)?)\s*(?:为|是|:|：)?\s*(\d+(?:\.\d{1,2})?)\s*%?/i.exec(text);
  const cleanedName =
    /[「“"]([^」”"]{2,80})[」”"]/.exec(text)?.[1]?.trim() ??
    /(?:底价|价目|报价参数|产品)[:：]\s*([^，,。；;\n]+?)(?:\s*(?:出厂|底价|单价|EXW))/i.exec(text)?.[1]?.trim() ??
    /(?:录入|添加|新增|更新|设置)\s*(?:一下)?\s*([^，,。；;\n]+?)(?:\s*(?:的)?(?:出厂|底价|单价|EXW))/i.exec(text)?.[1]?.trim() ??
    '主营产品';
  const productName = cleanedName.replace(/^(?:产品|型号|底价|价目)[:：\s]*/, '').trim() || '主营产品';
  return {
    productName,
    exwUnitPrice,
    currency,
    moq: Number(moqMatch[1]),
    unit: /^(件|个|pcs?)$/i.test(unit) ? 'pcs' : unit,
    ...(marginMatch?.[1] ? { defaultMarginPct: marginMatch[1] } : {}),
  };
}

/** 未匹配关键词时的中文引导文本。 */
function fallbackGuidance(): string {
  return [
    '我是萤火 AI 外贸全自动托管助手。上传并确认企业资料后，您可以直接通过对话完成全部外贸工作：',
    '',
    '- 「帮我一键确认企业资料」：批量核准带有原文依据的企业画像信息',
    '- 「帮我选最适合卖的国家」：分析全球采购需求，推荐目标市场',
    '- 「在已选市场帮我找买家」：自动筛选真实采购企业并核对联系邮箱',
    '- 「开启自动托管（稳健批示，每天 20 封）」：自动收信、跟进并汇总每日批示包',
    '- 「查看今日托管进展 / 一键放行常规邮件」：查看或一键发出待拍板开发信',
    '- 「录入底价：U120B 出厂价 12.5 美元，起订量 500 件，毛利 20%」：录入后收到询盘自动试算报价',
    '',
    '所有对外发信、选定市场与正式报价执行前都会请您确认，无需外贸经验也能放心操作。',
  ].join('\n');
}
