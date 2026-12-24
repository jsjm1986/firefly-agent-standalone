import { createHmac, randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { auth, createTestApp, registerUser } from './helpers/app.js';
import { referenceRates } from '../src/workflows/reference-rates.js';
import { adviseStages } from '../src/workflows/customer-import.js';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import type { Principal } from '../src/db/types.js';
import type { ChatProvider } from '@firefly/harness';

it('参考价仅取报价日之前的近期数据，按目标币种换算', async () => {
  const xml =
    "<Cube time='2025-03-06'><Cube currency='USD' rate='1.5'/></Cube><Cube time='2025-03-04'><Cube currency='USD' rate='1.08'/><Cube currency='CNY' rate='7.2'/></Cube>";
  expect(await referenceRates('USD', '2025-03-05', xml)).toMatchObject({
    asOf: '2025-03-04',
    rates: { CNY: '0.15000000', EUR: '1.08000000' },
  });
  for (const date of ['2025-02-30', '2025-03-01', '2025-04-01']) await expect(referenceRates('USD', date, xml)).rejects.toThrow();
});
it('拒绝截断否定句、编造原文、询价冒充成交和重复建议', async () => {
  const stage = '已成交复购';
  const suggestions = ['收到货款', '编造原文', '询价', '已收到首笔订单货款'].map((evidence, i) => ({ row: i + 1, stage, evidence }));
  const chat = { chat: async () => ({ content: JSON.stringify([...suggestions, ...suggestions]) }) } as unknown as ChatProvider;
  expect(
    await adviseStages(
      chat,
      ['未收到货款', '未谈过', '询价', '已收到首笔订单货款'].map((note, i) => ({ row: i + 1, note })),
    ),
  ).toEqual([suggestions[3]]);
});
it.each(process.env.DATABASE_URL ? ['memory', 'postgres'] : ['memory'])(
  '%s 官方多号签名、归属、补匹配、回复窗口、防重、停联和回执',
  async (mode) => {
    const setup =
      mode === 'memory' ? (await createTestApp()).app : await buildServer({ env: testEnv({ DATABASE_URL: process.env.DATABASE_URL! }) });
    const repo = setup.repository;
    const u = await registerUser(setup, randomUUID() + '@example.com');
    const outside = await registerUser(setup, randomUUID() + '@example.org');
    const p = u.principal as Principal;
    const companyId = u.company.id;
    const base = '/api/v1/companies/' + companyId + '/whatsapp-cloud';
    const headers = auth(u.token);
    expect((await setup.inject({ url: base, headers })).json()).toEqual({ accounts: [], pending: [] });
    const cfg = {
      version: 'v23.0',
      verifyToken: randomUUID(),
      appSecret: randomUUID(),
      routes: ['11', '22'].map((phoneNumberId) => ({
        phoneNumberId,
        wabaId: '99',
        companyId,
        tenantId: p.tenantId,
        userId: p.userId,
        displayPhone: '+65800000' + phoneNumberId,
        name: 'Business ' + phoneNumberId,
        accessToken: randomUUID(),
      })),
    };
    const sent: { url: string; payload: unknown }[] = [];
    const { app } = await createTestApp(
      { WHATSAPP_CLOUD_CONFIG: JSON.stringify(cfg) },
      {
        repository: repo,
        fetchFn: async (url: string, init: RequestInit) => {
          sent.push({ url, payload: JSON.parse(String(init.body)) });
          return new Response(JSON.stringify({ messages: [{ id: 'out.1' }] }));
        },
      },
    );
    try {
      const webhook = '/api/v1/webhooks/whatsapp';
      expect((await app.inject({ url: webhook + '?hub.mode=subscribe&hub.challenge=123&hub.verify_token=' + cfg.verifyToken })).body).toBe(
        '123',
      );
      const get = async (path = '') => (await app.inject({ url: base + path, headers })).json();
      const post = (path: string, payload: object) => app.inject({ url: base + path, headers, method: 'POST', payload });
      expect((await get()).accounts).toHaveLength(2);
      expect(JSON.stringify(await get())).not.toContain(cfg.routes[0]!.accessToken);
      expect((await app.inject({ url: base, headers: auth(outside.token) })).statusCode).toBe(404);
      const deliver = (id: string, value: object, secret = cfg.appSecret) => {
        const payload = JSON.stringify(
          {
            object: 'whatsapp_business_account',
            entry: [{ id: '99', changes: [{ field: 'messages', value: { metadata: { phone_number_id: id }, ...value } }] }],
          },
          null,
          2,
        );
        return app.inject({
          method: 'POST',
          url: webhook,
          headers: {
            'content-type': 'application/json',
            'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex'),
          },
          payload,
        });
      };
      const from = '6588888888';
      const message = (id: string, seconds: number) => ({
        messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000) - seconds), type: 'text', text: { body: 'Please quote' } }],
      });
      await deliver('33', message('other', 2));
      expect((await deliver('11', message('invalid', 2), 'wrong')).statusCode).toBe(403);
      expect((await get()).pending).toHaveLength(0);
      const first = message('first', 90000);
      expect((await deliver('11', first)).statusCode).toBe(200);
      await deliver('11', first);
      const pending = (await get()).pending;
      expect(pending).toHaveLength(1);
      const key = pending[0].key;
      expect((await post('/reconcile', { key })).statusCode).toBe(409);
      const { customerId } = (
        await repo.createCustomerIntake(
          p,
          companyId,
          [{ legalName: 'Global software', countryCode: 'SG', domain: 'sample.test', sourceType: 'OWN' }],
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
        address: '+' + from,
        displayName: 'Buyer',
        verificationStatus: 'OPERATOR_CONFIRMED',
        sourceUrl: null,
      });
      await deliver('11', first);
      expect((await get()).pending).toHaveLength(1);
      expect((await post('/reconcile', { key })).statusCode).toBe(200);
      expect((await get()).pending).toHaveLength(0);
      const path = '/' + customerId;
      const old = await get(path);
      expect(old).toMatchObject({ available: false, phoneNumberId: '11' });
      const reply = (latestId: string, overrides = {}) =>
        post(path + '/reply', { latestId, text: 'How many licenses?', phoneNumberId: '22', confirmed: true, to: from, ...overrides });
      expect((await reply(old.latestId, { phoneNumberId: '11' })).statusCode).toBe(409);
      await deliver('22', message('second', 5));
      const latest = await get(path);
      expect(latest).toMatchObject({ available: true, phoneNumberId: '22', to: from });
      await deliver('22', message('second', 5));
      expect((await get(path)).latestId).toBe(latest.latestId);
      for (const overrides of [{ phoneNumberId: '11' }, { to: '6599999999' }, { confirmed: false }])
        expect((await reply(latest.latestId, overrides)).statusCode).toBeGreaterThanOrEqual(400);
      expect(sent).toHaveLength(0);
      const results = await Promise.all([reply(latest.latestId), reply(latest.latestId)]);
      expect(results.map((r) => r.statusCode).sort(), results.map((r) => r.body).join()).toEqual([200, 409]);
      expect(sent).toEqual([
        {
          url: 'https://graph.facebook.com/v23.0/22/messages',
          payload: expect.objectContaining({ to: from, context: { message_id: 'second' } }),
        },
      ]);
      await deliver('22', {
        statuses: [
          { id: 'out.1', status: 'delivered', timestamp: '1777777777' },
          { id: 'out.1', status: 'sent', timestamp: '1777777776' },
        ],
      });
      expect(await get(path)).toMatchObject({ available: false, receipt: 'delivered' });
      const stop = message('third', -2);
      stop.messages[0]!.text.body = 'STOP';
      await deliver('11', stop);
      const blocked = await get(path);
      expect(blocked.phoneNumberId).toBe('11');
      expect((await reply(blocked.latestId, { phoneNumberId: '11' })).json().error.code).toBe('CONTACT_STOPPED');
      expect(sent).toHaveLength(1);
    } finally {
      await app.close();
      await setup.close();
    }
  },
);
