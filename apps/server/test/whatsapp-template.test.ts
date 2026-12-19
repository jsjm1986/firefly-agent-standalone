/**
 * BE-07 模板消息回归测试：同步镜像+受控发送全链。
 * 锁定语义：未同步/未审批前置拦截、变量数校验、冷启动 outreach 守卫、
 * 演练阻断、发送落会话+审计、内容寻址防重、健康被动信号。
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
  expect(sync.json().results['11'].synced).toBe(2);
  const list = await app.inject({ url: base + '/templates', headers });
  const templates = list.json().templates;
  // PENDING 模板不下发（仅 APPROVED 可发送可选）
  expect(templates).toHaveLength(1);
  expect(templates[0].name).toBe('quote_followup');
  expect(templates[0].bodyParamCount).toBe(2);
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

  // 内容寻址防重：同人同模板同变量 → 409
  const dup = await app.inject({ url: sendUrl, headers, method: 'POST', payload });
  expect(dup.statusCode).toBe(409);
  // 变量不同=不同意图 → 放行
  const different = await app.inject({ url: sendUrl, headers, method: 'POST', payload: { ...payload, bodyParams: ['李总', '离心泵'] } });
  expect(different.statusCode).toBe(200);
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
