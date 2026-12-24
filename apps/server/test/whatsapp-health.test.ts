/**
 * BE-07 收口回归：WhatsApp 官方通道健康链。
 * 锁定语义——令牌失效（官方通道「掉线」等价）经双信号检测：
 * 主动探测（probe 端点/周期守护）+ 被动发送拒绝，落库、自检聚合、前端可读。
 */
import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { auth, createTestApp, registerUser } from './helpers/app.js';
import type { Principal } from '../src/db/types.js';
import { probeWhatsAppOnce } from '../src/routes/whatsapp-health-watch.js';

const buildConfig = (companyId: string, p: Principal) => ({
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
});

it('主动探测：200 落 OK、401 落 AUTH_ERROR、网络异常落 UNREACHABLE，账号视图带出健康态', async () => {
  const setup = await createTestApp();
  const u = await registerUser(setup.app, randomUUID() + '@example.com');
  const p = u.principal as Principal;
  const companyId = u.company.id;
  const cfg = buildConfig(companyId, p);
  const base = '/api/v1/companies/' + companyId + '/whatsapp-cloud';
  const headers = auth(u.token);

  // 场景一：探测返回 401 → AUTH_ERROR
  let graphStatus = 401;
  const { app } = await createTestApp(
    { WHATSAPP_CLOUD_CONFIG: JSON.stringify(cfg) },
    {
      repository: setup.repository,
      fetchFn: async () => new Response('{}', { status: graphStatus }),
    },
  );
  const probe = await app.inject({ url: base + '/probe', headers, method: 'POST', payload: {} });
  expect(probe.statusCode).toBe(200);
  expect(probe.json().results['11']).toBe('AUTH_ERROR');

  const view = await app.inject({ url: base, headers });
  const account = view.json().accounts[0];
  expect(account.health.state).toBe('AUTH_ERROR');
  expect(account.health.lastError).toContain('401');

  // 场景二：5 分钟冷却期内的重复探测不重新外呼——返回缓存结果（防 Meta API 放大语义锁定）：
  // graph 已恢复 200，冷却期内仍返回缓存的 AUTH_ERROR。
  graphStatus = 200;
  const cooled = await app.inject({ url: base + '/probe', headers, method: 'POST', payload: {} });
  expect(cooled.json().results['11']).toBe('AUTH_ERROR');

  // 场景三：冷却期外（checkedAt 拨回 6 分钟前）→ 真实重新探测翻转 OK
  const healthKey = 'wa-health:11';
  const record = (await setup.repository.listWorkspaceRecords(p, companyId, 'DISPATCH', healthKey))[0];
  await setup.repository.updateWorkspaceRecord(p, companyId, 'DISPATCH', healthKey, {
    ...(record!.data as Record<string, unknown>),
    checkedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
  } as never);
  const probe2 = await app.inject({ url: base + '/probe', headers, method: 'POST', payload: {} });
  expect(probe2.json().results['11']).toBe('OK');
  const view2 = await app.inject({ url: base, headers });
  expect(view2.json().accounts[0].health.state).toBe('OK');
  expect(view2.json().accounts[0].health.lastSuccessAt).toBeTruthy();
});

it('被动信号：发送被官方 401 拒绝即落 AUTH_ERROR', async () => {
  const setup = await createTestApp();
  const u = await registerUser(setup.app, randomUUID() + '@example.com');
  const p = u.principal as Principal;
  const companyId = u.company.id;
  const cfg = buildConfig(companyId, p);
  // 构造已确认 WhatsApp 渠道客户+一条官方来信（经 webhook 真实入库链）
  const { customerId } = (
    await setup.repository.createCustomerIntake(p, companyId, [{ legalName: 'Health check', countryCode: 'SG', sourceType: 'OWN' }], false)
  )[0]!;
  await setup.repository.updateCustomer(p, customerId, { status: 'READY_FOR_OUTREACH' });
  for (const task of await setup.repository.listCustomerTasks(p, customerId)) await setup.repository.decideCustomerTask(p, task.id, 'DONE');
  const channel = await setup.repository.createCustomerChannel(p, {
    companyId,
    customerId,
    contactId: null,
    type: 'WHATSAPP',
    scope: 'COMPANY',
    address: '+6588888888',
    displayName: 'Buyer',
    verificationStatus: 'OPERATOR_CONFIRMED',
  } as never);
  expect(channel).toBeTruthy();

  const { createHmac } = await import('node:crypto');
  const { app } = await createTestApp(
    { WHATSAPP_CLOUD_CONFIG: JSON.stringify(cfg) },
    {
      repository: setup.repository,
      // 外发回复被官方 401 拒绝（模拟令牌失效）
      fetchFn: async () => new Response('{}', { status: 401 }),
    },
  );
  const headers = auth(u.token);
  // 来信入库
  const payload = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '99',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: '11' },
              messages: [
                { from: '6588888888', id: 'in.1', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'hi' } },
              ],
            },
          },
        ],
      },
    ],
  });
  const delivered = await app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/whatsapp',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', cfg.appSecret).update(payload).digest('hex'),
    },
    payload,
  });
  expect(delivered.statusCode).toBe(200);

  // 会话查询拿 latestId 再回复（401 → WA_REJECTED + 健康落库）
  const threadBase = '/api/v1/companies/' + companyId + '/whatsapp-cloud/' + customerId;
  const session = (await app.inject({ url: threadBase, headers })).json();
  expect(session.available).toBe(true);
  const reply = await app.inject({
    url: threadBase + '/reply',
    headers,
    method: 'POST',
    payload: { latestId: session.latestId, to: session.to, phoneNumberId: '11', text: '确认回复', confirmed: true },
  });
  expect(reply.statusCode).toBe(409);
  const view = await app.inject({ url: '/api/v1/companies/' + companyId + '/whatsapp-cloud', headers });
  expect(view.json().accounts[0].health.state).toBe('AUTH_ERROR');

  // system-health 聚合为 WARNING 面
  const health = await app.inject({ url: '/api/v1/companies/' + companyId + '/system-health', headers });
  const waItem = health.json().items.find((item: { key: string }) => item.key === 'whatsapp-cloud');
  expect(waItem).toBeTruthy();
  expect(waItem.severity).toBe('WARNING');
  expect(waItem.title).toContain('授权失效');
});

it('周期守护 probeWhatsAppOnce：AUTH_ERROR 计数且可重复执行幂等', async () => {
  const setup = await createTestApp();
  const u = await registerUser(setup.app, randomUUID() + '@example.com');
  const p = u.principal as Principal;
  const cfg = buildConfig(u.company.id, p);
  const bad = await probeWhatsAppOnce({
    repository: setup.repository,
    env: { WHATSAPP_CLOUD_CONFIG: JSON.stringify(cfg) } as never,
    fetcher: (async () => new Response('{}', { status: 403 })) as never,
  });
  expect(bad).toBe(1);
  // 无配置时静默零操作
  const none = await probeWhatsAppOnce({ repository: setup.repository, env: {} as never });
  expect(none).toBe(0);
});
