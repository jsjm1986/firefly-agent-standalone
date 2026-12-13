/**
 * 开发用契约模拟后端（仅本地视觉/交互联调，不属于交付运行时，不参与构建）。
 *
 * 用法：node scripts/mock-server.mjs  （监听 127.0.0.1:8787）
 * 按契约 5.2 实现最小面：auth/threads/events(SSE)/messages/ui-actions/approvals/workspace。
 * 发消息后在 SSE 上回放一段覆盖全部渲染路径的演示事件脚本。
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = 8787;
const threads = new Map();
const sseClients = new Set();

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(text);
}

function sseSend(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function broadcast(threadRes, events, { interval = 420 } = {}) {
  let index = 0;
  const timer = setInterval(() => {
    if (threadRes.destroyed) {
      clearInterval(timer);
      return;
    }
    if (index >= events.length) {
      clearInterval(timer);
      return;
    }
    const step = events[index++];
    if (typeof step === 'function') step(threadRes);
    else sseSend(threadRes, step);
  }, interval);
}

function demoScript() {
  const runId = randomUUID();
  const msg1 = randomUUID();
  const tool1 = randomUUID();
  const tool2 = randomUUID();
  const approvalId = randomUUID();
  const deltas = ['好的，我先看了一下今天的工作台。**有 3 位客户需要跟进**，其中 1 封回复还没处理。\n\n', '建议优先处理德国 ABC GmbH 的回复，对方询问了玻璃绝缘子的报价。'];
  let step = 0;
  return [
    { type: 'run.status', runId, status: 'running' },
    { type: 'tool.start', toolCallId: tool1, tool: 'customer_get_queue', argsSummary: '正在计算今日客户队列…' },
    { type: 'tool.end', toolCallId: tool1, tool: 'customer_get_queue', ok: true, summary: '队列已更新：12 位客户，3 位优先' },
    {
      type: 'ui.block',
      block: {
        id: randomUUID(),
        component: 'MetricRow',
        props: {
          metrics: [
            { label: '待跟进客户', value: 3, trend: 'up', hint: '较昨日 +1' },
            { label: '待复核断言', value: 5 },
            { label: '活跃商机', value: 2, trend: 'flat' },
            { label: '本周已触达', value: 18, trend: 'up', hint: '回复率 16.7%' },
          ],
        },
      },
    },
    {
      type: 'ui.block',
      block: {
        id: randomUUID(),
        component: 'CustomerTable',
        props: {
          title: '今日优先队列',
          customers: [
            { customerId: 'c1', companyName: 'ABC GmbH', country: '德国', stage: 'REPLY', priority: 95, nextAction: '回复报价询问', lastActivity: '昨天来信询问 CIF 汉堡报价' },
            { customerId: 'c2', companyName: 'VoltLines Inc.', country: '美国', stage: 'FOLLOW', priority: 82, nextAction: '发送第二封跟进邮件', lastActivity: '5 天前已读首封开发信' },
            { customerId: 'c3', companyName: 'ElectroGrid SpA', country: '意大利', stage: 'FIRST_TOUCH', priority: 71, nextAction: '首次触达', lastActivity: '上周导入工作台' },
          ],
        },
      },
    },
    { type: 'message.delta', messageId: msg1, delta: deltas[0] },
    { type: 'message.delta', messageId: msg1, delta: deltas[1] },
    { type: 'message.complete', messageId: msg1, content: deltas[0] + deltas[1] },
    { type: 'workflow.progress', runId: 'wf-1001', workflow: 'market_research', status: 'running', step: '拉取 UN Comtrade 数据', detail: '正在比较 6 个候选市场的年度进口规模' },
    { type: 'tool.start', toolCallId: tool2, tool: 'outreach_generate_draft', argsSummary: '为 ABC GmbH 起草回复草稿…' },
    {
      type: 'approval.request',
      approvalId,
      tool: 'outreach_generate_draft',
      description: '将基于客户会话与企业画像生成一封德语回复草稿，写入草稿库等待你复核。不会直接对外发送。',
      args: { customerId: 'c1', language: 'de', purpose: '会话回复' },
      riskLevel: 'write',
    },
    { type: 'run.status', runId, status: 'waiting_approval' },
  ];
}

function approvalFollowup(threadRes, approvalId) {
  const runId = randomUUID();
  const msg2 = randomUUID();
  const blockId = randomUUID();
  return () => {
    broadcast(threadRes, [
      { type: 'approval.resolved', approvalId, decision: 'approved' },
      { type: 'run.status', runId, status: 'running' },
      {
        type: 'ui.block',
        block: {
          id: blockId,
          component: 'OutreachDraftEditor',
          props: {
            draftId: 'd1',
            customerName: 'ABC GmbH',
            subject: 'Angebot für Glasisolatoren – Anfrage CIF Hamburg',
            body: 'Sehr geehrter Herr Weber,\n\nvielen Dank für Ihre Anfrage. Gerne senden wir Ihnen unser aktuelles Angebot für Hochspannungs-Glasisolatoren (U70BS, U120BP) mit CIF-Konditionen Hamburg.\n\nMit freundlichen Grüßen\nLi Ming',
            language: 'de',
            status: 'DRAFT',
            purpose: '会话回复',
          },
        },
      },
      { type: 'workflow.progress', runId: 'wf-1001', workflow: 'market_research', status: 'completed', detail: '市场优先级表已生成' },
      { type: 'message.delta', messageId: msg2, delta: '草稿已生成，请复核。复核通过后标记已复制即可粘贴到你的邮箱发送。' },
      { type: 'message.complete', messageId: msg2, content: '草稿已生成，请复核。复核通过后标记已复制即可粘贴到你的邮箱发送。' },
      { type: 'run.status', runId, status: 'completed' },
    ]);
  };
}

function demoHistory(threadId) {
  const now = new Date().toISOString();
  return [
    { id: randomUUID(), threadId, seq: 1, type: 'user_message', payload: { messageId: 'h-u1', content: '帮我看看企业画像复核进度' }, createdAt: now },
    { id: randomUUID(), threadId, seq: 2, type: 'agent_message', payload: { messageId: 'h-a1', content: '画像分析已完成，还有几条断言等你确认：' }, createdAt: now },
    {
      id: randomUUID(),
      threadId,
      seq: 3,
      type: 'ui_block',
      payload: {
        block: {
          id: 'h-block-claims',
          component: 'ClaimReviewList',
          props: {
            claims: [
              { claimId: 'cl1', field: '主营产品', value: '主营产品为高压线路用玻璃绝缘子（U70BS/U120BP 等型号）', confidence: 'high', status: 'pending', source: '官网产品中心' },
              { claimId: 'cl2', field: '企业规模', value: '员工约 300 人，年产能 400 万片', confidence: 'medium', status: 'pending', source: '官网关于我们' },
              { claimId: 'cl3', field: '出口经验', value: '具备东南亚与中东出口记录', confidence: 'low', status: 'approved', source: '公开海关报道' },
            ],
          },
        },
      },
      createdAt: now,
    },
    {
      id: randomUUID(),
      threadId,
      seq: 4,
      type: 'ui_block',
      payload: {
        block: {
          id: 'h-block-market',
          component: 'MarketComparisonTable',
          props: {
            period: '2023 全年',
            markets: [
              { countryCode: 'DE', countryName: '德国', importScale: '3.2 亿美元/年', growthRate: '+8.5%', competition: '高（中国供应商密集）', matchScore: 86, reason: '电网改造需求旺盛，对玻璃绝缘子有稳定进口', risk: '认证门槛高，需要 IEC 型式试验报告' },
              { countryCode: 'BR', countryName: '巴西', importScale: '1.1 亿美元/年', growthRate: '+12.1%', competition: '中', matchScore: 78, reason: '输变电投资加速' },
              { countryCode: 'SA', countryName: '沙特', importScale: '0.9 亿美元/年', growthRate: '+5.2%', competition: '低', matchScore: 64, risk: '价格竞争激烈，付款周期长' },
            ],
          },
        },
      },
      createdAt: now,
    },
    { id: randomUUID(), threadId, seq: 5, type: 'tool_call', payload: { toolCallId: 'h-t1', tool: 'followup_list', argsSummary: '查询本周到期跟进任务' }, createdAt: now },
    { id: randomUUID(), threadId, seq: 6, type: 'tool_result', payload: { toolCallId: 'h-t1', tool: 'followup_list', ok: true, summary: '本周 4 项跟进任务到期' }, createdAt: now },
    {
      id: randomUUID(),
      threadId,
      seq: 7,
      type: 'ui_block',
      payload: {
        block: {
          id: 'h-block-follow',
          component: 'FollowUpList',
          props: {
            title: '本周待跟进',
            followUps: [
              { followUpId: 'f1', customerName: 'VoltLines Inc.', dueAt: '今天 16:00', suggestedAction: '发送第二封跟进邮件', status: 'pending', note: '首封邮件已读未回' },
              { followUpId: 'f2', customerName: 'PowerNet SAS', dueAt: '昨天', suggestedAction: '社媒互动后转邮件', status: 'overdue' },
              { followUpId: 'f3', customerName: 'ElectroGrid SpA', dueAt: '周五', suggestedAction: '首触后第 3 天轻跟进', status: 'done' },
            ],
          },
        },
      },
      createdAt: now,
    },
    {
      id: randomUUID(),
      threadId,
      seq: 8,
      type: 'ui_block',
      payload: {
        block: {
          id: 'h-block-conv',
          component: 'ConversationTimeline',
          props: {
            customerName: 'ABC GmbH',
            messages: [
              { direction: 'outbound', content: 'Dear Mr. Weber, we are a manufacturer of glass insulators…', at: '周一 10:24', channel: 'email', status: '已读' },
              { direction: 'inbound', content: 'Hello, could you send us your quotation for U120BP CIF Hamburg?', at: '昨天 18:02', channel: 'email' },
            ],
          },
        },
      },
      createdAt: now,
    },
    { id: randomUUID(), threadId, seq: 9, type: 'error', payload: { code: 'MODEL_PROVIDER_TIMEOUT', message: '画像分析时模型供应商响应超时，已自动切换重试并完成。' }, createdAt: now },
    { id: randomUUID(), threadId, seq: 10, type: 'run_status', payload: { runId: 'h-run', status: 'completed' }, createdAt: now },
  ];
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  const readBody = () =>
    new Promise((resolve) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        try {
          resolve(JSON.parse(body || '{}'));
        } catch {
          resolve({});
        }
      });
    });

  void (async () => {
    if (path === '/api/v1/auth/login' || path === '/api/v1/auth/register') {
      json(res, 200, { token: 'mock-token', user: { email: 'demo@example.com', displayName: '演示用户', role: 'OWNER' } });
      return;
    }
    if (path === '/api/v1/threads' && req.method === 'GET') {
      json(res, 200, { threads: [...threads.values()] });
      return;
    }
    if (path === '/api/v1/threads' && req.method === 'POST') {
      const thread = { id: randomUUID(), title: '新的对话', status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      threads.set(thread.id, thread);
      json(res, 200, { thread });
      return;
    }
    const threadMatch = /^\/api\/v1\/threads\/([^/]+)(?:\/(events|messages|steer|cancel|archive))?$/.exec(path);
    if (threadMatch) {
      const [, threadId, action] = threadMatch;
      const thread = threads.get(threadId);
      if (!thread && action !== 'events') {
        json(res, 404, { error: { code: 'NOT_FOUND', message: '对话不存在' }, requestId: 'mock' });
        return;
      }
      if (!action) {
        json(res, 200, { thread, events: demoHistory(threadId) });
        return;
      }
      if (action === 'events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'access-control-allow-origin': '*',
        });
        res.write(': connected\n\n');
        const heartbeat = setInterval(() => res.write(': hb\n\n'), 15000);
        const client = { res, threadId };
        sseClients.add(client);
        req.on('close', () => {
          clearInterval(heartbeat);
          sseClients.delete(client);
        });
        return;
      }
      if (action === 'messages' || action === 'steer') {
        await readBody();
        json(res, 200, { ok: true });
        const client = [...sseClients].find((item) => item.threadId === threadId);
        if (client) {
          const script = demoScript();
          setTimeout(() => {
            broadcast(client.res, script, { interval: 500 });
            // 25s 后模拟用户批准审批的后续（仅供演示完整闭环，实际由 approvals 接口触发）
          }, 600);
        }
        return;
      }
      if (action === 'cancel' || action === 'archive') {
        json(res, 200, { ok: true });
        return;
      }
    }
    const approvalMatch = /^\/api\/v1\/approvals\/([^/]+)\/decision$/.exec(path);
    if (approvalMatch) {
      await readBody();
      json(res, 200, { ok: true });
      const client = [...sseClients][0];
      if (client) {
        const followup = approvalFollowup(client.res, approvalMatch[1]);
        setTimeout(followup, 700);
      }
      return;
    }
    if (path === '/api/v1/ui-actions') {
      await readBody();
      json(res, 200, { ok: true, result: 'accepted' });
      return;
    }
    if (path === '/api/v1/workspace/open') {
      json(res, 200, {
        company: { id: 'co1', name: '安玻玻璃制品有限公司', industry: '玻璃绝缘子制造' },
        profile: { claims: [{ status: 'PENDING' }, { status: 'PENDING' }, { status: 'APPROVED' }] },
        market: { id: 'm1' },
        customers: [{}, {}, {}, {}],
        followUps: [{ status: 'pending' }, { status: 'done' }],
        opportunities: [{}],
      });
      return;
    }
    if (path.startsWith('/api/v1/companies/')) {
      json(res, 200, {
        integrations: [
          { id: 'openai', name: 'OpenAI', group: 'model', purpose: '企业画像、公开资料研究、回复草稿', status: 'CONFIGURED', detail: '已配置平台模型服务，按工作区业务任务调用。' },
          { id: 'comtrade', name: 'UN Comtrade', group: 'data', purpose: '按 HS 税号比较进口需求', status: 'AVAILABLE', detail: '已接入公共年度统计。' },
          { id: 'zoho', name: '企业邮箱 · Zoho', group: 'channel', purpose: '企业域名、邮箱授权与邮件会话', status: 'SETUP', detail: '可登记企业邮箱并办理域名核验和授权。' },
          { id: 'whatsapp', name: 'WhatsApp Business', group: 'channel', purpose: '企业号码的客户消息与回执', status: 'PLANNED', detail: '后续需 Meta 商务资产授权。' },
        ],
      });
      return;
    }
    if (path === '/api/v1/tenant/members') {
      json(res, 200, { members: [{ id: 'u1', displayName: '演示用户', email: 'demo@example.com', role: 'OWNER', status: '在用', createdAt: new Date().toISOString() }] });
      return;
    }
    if (path === '/api/v1/billing/summary') {
      json(res, 200, { plan: { code: 'TRIAL', nameZh: '全功能试用', descriptionZh: '用于企业资料导入和完整闭环验证', memberLimit: 3 }, usage: [{ kind: 'AI_ACTION', used: 87, limit: 200 }, { kind: 'DISCOVERY_LEAD', used: 23, limit: 100 }, { kind: 'CONTENT_EXPORT', used: 4, limit: 20 }] });
      return;
    }
    if (path === '/api/v1/audit-events') {
      json(res, 200, { events: [{ id: 'a1', action: 'auth.login', actorEmail: 'demo@example.com', targetType: 'session', detail: '登录成功', createdAt: new Date().toISOString() }] });
      return;
    }
    if (path.startsWith('/api/v1/quotations/')) {
      json(res, 200, {
        id: 'q1',
        title: 'ABC GmbH · 玻璃绝缘子报价',
        customerName: 'ABC GmbH',
        status: 'DRAFT',
        incoterm: 'CIF',
        currency: 'USD',
        updatedAt: new Date().toISOString(),
        params: { 型号: 'U120BP', 数量: 12000, 单价: 8.4, 目的港: '汉堡', 保费率: 0.003 },
        versions: [{ id: 'v1', version: '1', createdAt: new Date().toISOString(), note: '初版报价', status: 'DRAFT' }],
        issues: [
          { severity: 'warning', code: 'INSURANCE_RATE_LOW', message: '保费率低于常见水平，建议确认承保范围。', field: '保费率' },
          { severity: 'info', message: 'CIF 术语下卖方负责海运保险与运费。' },
        ],
      });
      return;
    }
    json(res, 404, { error: { code: 'NOT_FOUND', message: '接口不存在' }, requestId: 'mock' });
  })();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock 契约后端已启动：http://127.0.0.1:${PORT}`);
});
