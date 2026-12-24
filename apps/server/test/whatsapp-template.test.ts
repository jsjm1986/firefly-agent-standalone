/**
 * BE-07 模板消息回归测试：同步镜像+受控发送全链。
 * 锁定语义：未同步/未审批/不支持形态前置拦截、变量数与变量内容校验、冷启动状态闸、
 * 演练阻断、发送落会话、内容寻址防重、同人冷却帽分层、canonical 渲染器（$不腐蚀/不递归）、
 * dispatchOnce 不确定态矩阵（5xx→UNCERTAIN 永占防重 / 4xx→REJECTED 可重试 / 成功→EXECUTED 防重）。
 */
import { createHmac, randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { auth, createTestApp, registerUser } from './helpers/app.js';
import type { Principal } from '../src/db/types.js';

const TEMPLATE_LIST = {
  data: [
    {
      name: 'quote_followup',
      language: 'zh_CN',
      category: 'UTILITY',
      status: 'APPROVED',
      components: [{ type: 'BODY', text: '您好 {{1}}，关于 {{2}} 的报价已就绪，请查收。' }],
    },
    { name: 'pending_one', language: 'en_US', category: 'MARKETING', status: 'PENDING', components: [{ type: 'BODY', text: 'Hi' }] },
    {
      name: 'named_params',
      language: 'en_US',
      category: 'UTILITY',
      status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Hi {{name}}, your order {{order_id}}' }],
    },
    {
      name: 'header_var',
      language: 'en_US',
      category: 'UTILITY',
      status: 'APPROVED',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Order {{1}}' },
        { type: 'BODY', text: 'Static body' },
      ],
    },
    {
      name: 'dynamic_button',
      language: 'en_US',
      category: 'UTILITY',
      status: 'APPROVED',
      components: [
        { type: 'BODY', text: 'Track here' },
        { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Track', url: 'https://x.com/{{1}}' }] },
      ],
    },
  ],
};

async function setup() {
  const setupApp = await createTestApp();
  const u = await registerUser(setupApp.app, randomUUID() + '@example.com');
  const p = u.principal as Principal;
  const companyId = u.company.id;
  const cfg = {
    version: 'v23.0',
    verifyToken: randomUUID(),
    appSecret: randomUUID(),
    routes: [
      {
        phoneNumberId: '11',
        wabaId: '99',
        companyId,
        tenantId: p.tenantId,
        userId: p.userId,
        displayPhone: '+6580000011',
        name: 'Business 11',
        accessToken: randomUUID(),
      },
    ],
  };
  const sent: Array<{ url: string; payload: Record<string, unknown> }> = [];
  const { app } = await createTestApp(
    { WHATSAPP_CLOUD_CONFIG: JSON.stringify(cfg) },
    {
      repository: setupApp.repository,
      fetchFn: async (url: string, init?: RequestInit) => {
        if (url.includes('message_templates')) return new Response(JSON.stringify(TEMPLATE_LIST), { status: 200 });
        sent.push({ url, payload: JSON.parse(String(init?.body ?? '{}')) });
        return new Response(JSON.stringify({ messages: [{ id: 'tpl.1' }] }), { status: 200 });
      },
    },
  );
  return { app, repo: setupApp.repository, u, p, companyId, cfg, sent };
}

it('模板同步：镜像已审批模板、变量数从 BODY 占位符推导', async () => {
  const { app, u, companyId } = await setup();
  const base = '/api/v1/companies/' + companyId + '/whatsapp-cloud';
  const headers = auth(u.token);
  const sync = await app.inject({ url: base + '/templates/sync', headers, method: 'POST', payload: {} });
  expect(sync.statusCode).toBe(200);
  expect(sync.json().results['11'].synced).toBe(5);
  const list = await app.inject({ url: base + '/templates', headers });
  const templates = list.json().templates;
  // PENDING 模板不下发；APPROVED 全量呈现——不支持形态携带 unsupportedReason 标记如实告知
  expect(templates).toHaveLength(4);
  const positional = templates.find((t: { name: string }) => t.name === 'quote_followup');
  expect(positional.bodyParamCount).toBe(2);
  expect(positional.unsupportedReason).toBeNull();
  expect(templates.find((t: { name: string }) => t.name === 'named_params').unsupportedReason).toContain('命名参数');
});

it('模板发送全链：守卫分层+落会话审计+内容寻址防重', async () => {
  const { app, repo, u, p, companyId, sent } = await setup();
  const base = '/api/v1/companies/' + companyId + '/whatsapp-cloud';
  const headers = auth(u.token);
  await app.inject({ url: base + '/templates/sync', headers, method: 'POST', payload: {} });

  // 客户+已确认 WhatsApp 渠道（READY_FOR_OUTREACH 冷启动合规状态）
  const { customerId } = (
    await repo.createCustomerIntake(p, companyId, [{ legalName: 'Template Buyer', countryCode: 'SG', sourceType: 'OWN' }], false)
  )[0]!;
  await repo.updateCustomer(p, customerId, { status: 'READY_FOR_OUTREACH' });
  for (const task of await repo.listCustomerTasks(p, customerId)) await repo.decideCustomerTask(p, task.id, 'DONE');
  await repo.createCustomerChannel(p, {
    companyId,
    customerId,
    contactId: null,
    type: 'WHATSAPP',
    scope: 'COMPANY',
    address: '+6588888888',
    displayName: 'Buyer',
    verificationStatus: 'OPERATOR_CONFIRMED',
  } as never);

  const sendUrl = base + '/' + customerId + '/send-template';
  const payload = {
    phoneNumberId: '11',
    templateName: 'quote_followup',
    language: 'zh_CN',
    bodyParams: ['张先生', '离心泵'],
    confirmed: true,
  };

  // 变量数不匹配 → 422
  const badParams = await app.inject({ url: sendUrl, headers, method: 'POST', payload: { ...payload, bodyParams: ['张先生'] } });
  expect(badParams.statusCode).toBe(422);
  // 未同步模板 → 409
  const unknown = await app.inject({ url: sendUrl, headers, method: 'POST', payload: { ...payload, templateName: 'nonexistent' } });
  expect(unknown.statusCode).toBe(409);
  expect(unknown.json().error.code).toBe('WA_TEMPLATE_UNKNOWN');

  // 正常发送 → 200+官方 payload 形状正确
  const ok = await app.inject({ url: sendUrl, headers, method: 'POST', payload });
  expect(ok.statusCode).toBe(200);
  expect(ok.json().accepted).toBe(true);
  const graphCall = sent.find((s) => s.url.includes('/messages'));
  expect(graphCall).toBeTruthy();
  expect(graphCall!.payload['type']).toBe('template');
  const tpl = graphCall!.payload['template'] as {
    name: string;
    language: { code: string };
    components: Array<{ parameters: Array<{ text: string }> }>;
  };
  expect(tpl.name).toBe('quote_followup');
  expect(tpl.components[0]!.parameters.map((x) => x.text)).toEqual(['张先生', '离心泵']);

  // 会话落库：渲染后变量替换
  const conversation = await repo.getCustomerConversation(p, customerId);
  expect(conversation).toBeTruthy();
  const messages = await repo.listConversationMessages(p, conversation!.id);
  const outbound = messages.find((m) => m.direction === 'OUTBOUND');
  expect(outbound).toBeTruthy();
  expect(outbound!.originalText).toContain('您好 张先生，关于 离心泵 的报价已就绪');
  expect(outbound!.originalText).toContain('[模板 quote_followup]');

  // 内容寻址防重：同人同模板同变量 → 409（dispatchOnce 在外层，先于冷却帽命中）
  const dup = await app.inject({ url: sendUrl, headers, method: 'POST', payload });
  expect(dup.statusCode).toBe(409);

  // 变量不同=不同意图——但同人 20h 冷却帽（防垃圾信息硬约束）在防重之后命中：
  // 分层语义正确性——冷却帽不是防重绕过面，两次命中不同守卫各有 409 码区分。
  const cooled = await app.inject({ url: sendUrl, headers, method: 'POST', payload: { ...payload, bodyParams: ['李总', '离心泵'] } });
  expect(cooled.statusCode).toBe(409);
  expect(cooled.json().error.code).toBe('WA_CUSTOMER_COOLDOWN');

  // 另一客户（无冷却）变量不同 → 放行——防重的内容寻址语义本身不因冷却帽改变
  const { customerId: secondId } = (
    await repo.createCustomerIntake(p, companyId, [{ legalName: 'Second Buyer', countryCode: 'SG', sourceType: 'OWN' }], false)
  )[0]!;
  await repo.updateCustomer(p, secondId, { status: 'READY_FOR_OUTREACH' });
  for (const task of await repo.listCustomerTasks(p, secondId)) await repo.decideCustomerTask(p, task.id, 'DONE');
  await repo.createCustomerChannel(p, {
    companyId,
    customerId: secondId,
    contactId: null,
    type: 'WHATSAPP',
    scope: 'COMPANY',
    address: '+6577777777',
    displayName: 'Buyer2',
    verificationStatus: 'OPERATOR_CONFIRMED',
  } as never);
  const different = await app.inject({
    url: base + '/' + secondId + '/send-template',
    headers,
    method: 'POST',
    payload: { ...payload, bodyParams: ['李总', '离心泵'] },
  });
  expect(different.statusCode).toBe(200);
});

it('canonical 渲染器回归：$ 不腐蚀+{{n}} 字面量不递归+控制字符拒绝', async () => {
  const { app, repo, u, p, companyId } = await setup();
  const base = '/api/v1/companies/' + companyId + '/whatsapp-cloud';
  const headers = auth(u.token);
  await app.inject({ url: base + '/templates/sync', headers, method: 'POST', payload: {} });
  const { customerId } = (
    await repo.createCustomerIntake(p, companyId, [{ legalName: 'Dollar Buyer', countryCode: 'SG', sourceType: 'OWN' }], false)
  )[0]!;
  await repo.updateCustomer(p, customerId, { status: 'READY_FOR_OUTREACH' });
  for (const task of await repo.listCustomerTasks(p, customerId)) await repo.decideCustomerTask(p, task.id, 'DONE');
  await repo.createCustomerChannel(p, {
    companyId,
    customerId,
    contactId: null,
    type: 'WHATSAPP',
    scope: 'COMPANY',
    address: '+6566666666',
    displayName: 'Buyer',
    verificationStatus: 'OPERATOR_CONFIRMED',
  } as never);
  const sendUrl = base + '/' + customerId + '/send-template';
  // $1000 变量值：旧实现替换串语义会把存档腐蚀为 000——审计文本证据完整性回归锁
  const ok = await app.inject({
    url: sendUrl,
    headers,
    method: 'POST',
    payload: { phoneNumberId: '11', templateName: 'quote_followup', language: 'zh_CN', bodyParams: ['$1000', '{{2}}'], confirmed: true },
  });
  expect(ok.statusCode).toBe(200);
  const conversation = await repo.getCustomerConversation(p, customerId);
  const messages = await repo.listConversationMessages(p, conversation!.id);
  const outbound = messages.find((m) => m.direction === 'OUTBOUND');
  // $ 原样保留；{{2}} 字面量不被递归替换为自身（一遍式语义）
  expect(outbound!.originalText).toContain('您好 $1000，关于 {{2}} 的报价已就绪');
  // 控制字符/换行 → 422（Meta 参数语义+防审计失真）
  const badChar = await app.inject({
    url: sendUrl,
    headers,
    method: 'POST',
    payload: {
      phoneNumberId: '11',
      templateName: 'quote_followup',
      language: 'zh_CN',
      bodyParams: ['a\nb', '离心泵'],
      confirmed: true,
    },
  });
  expect(badChar.statusCode).toBe(422);
});

it('演练客户硬阻断+未审批模板拦截', async () => {
  const { app, repo, u, p, companyId } = await setup();
  const base = '/api/v1/companies/' + companyId + '/whatsapp-cloud';
  const headers = auth(u.token);
  await app.inject({ url: base + '/templates/sync', headers, method: 'POST', payload: {} });

  // 演练客户（.invalid 域名）
  const { customerId } = (
    await repo.createCustomerIntake(
      p,
      companyId,
      [{ legalName: 'Exercise Co', countryCode: 'SG', domain: 'exercise.invalid', sourceType: 'OWN' }],
      false,
    )
  )[0]!;
  await repo.updateCustomer(p, customerId, { status: 'READY_FOR_OUTREACH' });
  for (const task of await repo.listCustomerTasks(p, customerId)) await repo.decideCustomerTask(p, task.id, 'DONE');
  await repo.createCustomerChannel(p, {
    companyId,
    customerId,
    contactId: null,
    type: 'WHATSAPP',
    scope: 'COMPANY',
    address: '+6588888888',
    displayName: 'Buyer',
    verificationStatus: 'OPERATOR_CONFIRMED',
  } as never);
  const res = await app.inject({
    url: base + '/' + customerId + '/send-template',
    headers,
    method: 'POST',
    payload: { phoneNumberId: '11', templateName: 'quote_followup', language: 'zh_CN', bodyParams: ['a', 'b'], confirmed: true },
  });
  expect(res.statusCode).toBe(409);
  expect(res.json().error.code).toBe('EXERCISE_CHANNEL');

  // 未审批模板（PENDING 不下发，WA_TEMPLATE_UNKNOWN 拦截）
  const { customerId: c2 } = (
    await repo.createCustomerIntake(p, companyId, [{ legalName: 'Real Co', countryCode: 'SG', sourceType: 'OWN' }], false)
  )[0]!;
  const pending = await app.inject({
    url: base + '/' + c2 + '/send-template',
    headers,
    method: 'POST',
    payload: { phoneNumberId: '11', templateName: 'pending_one', language: 'en_US', bodyParams: [], confirmed: true },
  });
  expect(pending.statusCode).toBe(409);
});

it('dispatchOnce 不确定态矩阵：5xx 永占防重 / 4xx 可重试 / 成功防重', async () => {
  const setupApp = await createTestApp();
  const u = await registerUser(setupApp.app, randomUUID() + '@example.com');
  const p = u.principal as Principal;
  const companyId = u.company.id;
  const cfg = {
    version: 'v23.0',
    verifyToken: randomUUID(),
    appSecret: randomUUID(),
    routes: [
      {
        phoneNumberId: '11',
        wabaId: '99',
        companyId,
        tenantId: p.tenantId,
        userId: p.userId,
        displayPhone: '+6580000011',
        name: 'Business 11',
        accessToken: randomUUID(),
      },
    ],
  };
  let graphStatus = 500;
  const { app } = await createTestApp(
    { WHATSAPP_CLOUD_CONFIG: JSON.stringify(cfg) },
    {
      repository: setupApp.repository,
      fetchFn: async (url: string) => {
        if (url.includes('message_templates')) return new Response(JSON.stringify(TEMPLATE_LIST), { status: 200 });
        return new Response(JSON.stringify({ messages: [{ id: 'tpl.1' }] }), { status: graphStatus });
      },
    },
  );
  const repo = setupApp.repository;
  const base = '/api/v1/companies/' + companyId + '/whatsapp-cloud';
  const headers = auth(u.token);
  await app.inject({ url: base + '/templates/sync', headers, method: 'POST', payload: {} });

  const mkCustomer = async (name: string, phone: string) => {
    const { customerId } = (
      await repo.createCustomerIntake(p, companyId, [{ legalName: name, countryCode: 'SG', sourceType: 'OWN' }], false)
    )[0]!;
    await repo.updateCustomer(p, customerId, { status: 'READY_FOR_OUTREACH' });
    for (const task of await repo.listCustomerTasks(p, customerId)) await repo.decideCustomerTask(p, task.id, 'DONE');
    await repo.createCustomerChannel(p, {
      companyId,
      customerId,
      contactId: null,
      type: 'WHATSAPP',
      scope: 'COMPANY',
      address: phone,
      displayName: name,
      verificationStatus: 'OPERATOR_CONFIRMED',
    } as never);
    return customerId;
  };
  const payload = {
    phoneNumberId: '11',
    templateName: 'quote_followup',
    language: 'zh_CN',
    bodyParams: ['张先生', '离心泵'],
    confirmed: true,
  };

  // ---- 场景一：Graph 5xx → 502 WA_UNCERTAIN + 同内容重发被 409 永占拦截（不确定即摩擦——
  // 网络超时/5xx 不能解释为未发送，宁可人工核对也不双发） ----
  const c1 = await mkCustomer('Uncertain Buyer', '+6511111111');
  const url1 = base + '/' + c1 + '/send-template';
  const first = await app.inject({ url: url1, headers, method: 'POST', payload });
  expect(first.statusCode).toBe(502);
  expect(first.json().error.code).toBe('WA_UNCERTAIN');
  // 官方恢复 200 后同内容重发——仍被防重占位拦截（UNCERTAIN 不自动放行，须人工核对）
  graphStatus = 200;
  const blocked = await app.inject({ url: url1, headers, method: 'POST', payload });
  expect(blocked.statusCode).toBe(409);
  expect(blocked.json().error.code).toBe('DUPLICATE_MAIL');

  // ---- 场景二：Graph 4xx → 409 WA_REJECTED + REJECTED 占位可重试——官方恢复后同内容重发成功 ----
  const c2 = await mkCustomer('Rejected Buyer', '+6522222222');
  const url2 = base + '/' + c2 + '/send-template';
  graphStatus = 400;
  const rejected = await app.inject({ url: url2, headers, method: 'POST', payload });
  expect(rejected.statusCode).toBe(409);
  expect(rejected.json().error.code).toBe('WA_REJECTED');
  graphStatus = 200;
  const retried = await app.inject({ url: url2, headers, method: 'POST', payload });
  expect(retried.statusCode).toBe(200);
  expect(retried.json().accepted).toBe(true);

  // ---- 场景三：成功 → EXECUTED 占位——同内容重发 409 防重 ----
  const dup = await app.inject({ url: url2, headers, method: 'POST', payload });
  expect(dup.statusCode).toBe(409);
  expect(dup.json().error.code).toBe('DUPLICATE_MAIL');
});

it('负向守卫矩阵：冷启动状态闸+不支持形态拦截+跨客户号码冲突+发送审计落库', async () => {
  const { app, repo, u, p, companyId } = await setup();
  const base = '/api/v1/companies/' + companyId + '/whatsapp-cloud';
  const headers = auth(u.token);
  await app.inject({ url: base + '/templates/sync', headers, method: 'POST', payload: {} });

  const mkCustomer = async (name: string, phone: string, status: string) => {
    const { customerId } = (
      await repo.createCustomerIntake(p, companyId, [{ legalName: name, countryCode: 'SG', sourceType: 'OWN' }], false)
    )[0]!;
    await repo.updateCustomer(p, customerId, { status: status as never });
    // 核验任务一律收尾：本矩阵逐闸独立验证——状态闸（NOT_READY）不与任务闸（TASKS_PENDING）串扰
    for (const task of await repo.listCustomerTasks(p, customerId)) await repo.decideCustomerTask(p, task.id, 'DONE');
    await repo.createCustomerChannel(p, {
      companyId,
      customerId,
      contactId: null,
      type: 'WHATSAPP',
      scope: 'COMPANY',
      address: phone,
      displayName: name,
      verificationStatus: 'OPERATOR_CONFIRMED',
    } as never);
    return customerId;
  };
  const payload = {
    phoneNumberId: '11',
    templateName: 'quote_followup',
    language: 'zh_CN',
    bodyParams: ['张先生', '离心泵'],
    confirmed: true,
  };

  // ---- 冷启动状态闸：无 WhatsApp 来信且客户未核验（VERIFYING）→ 409 CUSTOMER_NOT_READY ----
  const unready = await mkCustomer('Unready Buyer', '+6533333333', 'VERIFYING');
  const blocked = await app.inject({ url: base + '/' + unready + '/send-template', headers, method: 'POST', payload });
  expect(blocked.statusCode).toBe(409);
  expect(blocked.json().error.code).toBe('CUSTOMER_NOT_READY');

  // ---- 不支持形态：命名参数/HEADER 变量/动态按钮模板已审批但必被官方拒绝——前置 409 如实告知 ----
  const ready = await mkCustomer('Ready Buyer', '+6544444444', 'READY_FOR_OUTREACH');
  for (const [templateName, fragment] of [
    ['named_params', '命名参数'],
    ['header_var', 'HEADER'],
    ['dynamic_button', '按钮'],
  ] as const) {
    const res = await app.inject({
      url: base + '/' + ready + '/send-template',
      headers,
      method: 'POST',
      payload: { ...payload, templateName, language: 'en_US', bodyParams: [] },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('WA_TEMPLATE_UNSUPPORTED');
    expect(res.json().error.message).toContain(fragment);
  }
  // 不支持形态在列表中携带标记呈现（发送端点硬阻断，列表不隐藏以免「模板去哪了」困惑）
  const list = await app.inject({ url: base + '/templates', headers });
  const rows = list.json().templates;
  const byName = Object.fromEntries(rows.map((t: { name: string; unsupportedReason: string | null }) => [t.name, t.unsupportedReason]));
  expect(byName['quote_followup']).toBeNull();
  expect(byName['named_params']).toContain('命名参数');
  expect(byName['header_var']).toContain('HEADER');
  expect(byName['dynamic_button']).toContain('按钮');

  // ---- 跨客户号码冲突：同号登记两客户 → 409 WA_NUMBER_CONFLICT（来信归属必歧义，发送无意义） ----
  const dup1 = await mkCustomer('Dup One', '+6555555555', 'READY_FOR_OUTREACH');
  await mkCustomer('Dup Two', '+6555555555', 'READY_FOR_OUTREACH');
  const conflict = await app.inject({ url: base + '/' + dup1 + '/send-template', headers, method: 'POST', payload });
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().error.code).toBe('WA_NUMBER_CONFLICT');

  // ---- 正向发送的审计落库：动作+模板+变量值全留痕 ----
  const clean = await mkCustomer('Audit Buyer', '+6566666666', 'READY_FOR_OUTREACH');
  const ok = await app.inject({ url: base + '/' + clean + '/send-template', headers, method: 'POST', payload });
  expect(ok.statusCode).toBe(200);
  const audits = await repo.listAudit(p, 50);
  const sendAudit = audits.find((a) => a.action === 'whatsapp.template_sent' && a.entityId === clean);
  expect(sendAudit).toBeTruthy();
  expect((sendAudit!.after as Record<string, unknown>)['template']).toBe('quote_followup');
  expect((sendAudit!.after as Record<string, unknown>)['bodyParams']).toEqual(['张先生', '离心泵']);
});
