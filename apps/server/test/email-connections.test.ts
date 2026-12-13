import { verifyFixture } from './verified-fixture.js';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FakeModelGateway } from '@firefly/domain';
import { auth, createTestApp, registerUser } from './helpers/app.js';
import { assertContact } from '../src/db/customer-verification.js';
import { createDeterministicTestApp, type DeterministicTestApp } from './helpers/deterministic.js';
import type { BuiltServer } from '../src/server.js';
import type { MemoryRepository } from '../src/db/memory-repository.js';
import type { Principal } from '../src/db/types.js';

type RegisteredUser = Awaited<ReturnType<typeof registerUser>>;
const principalOf = (user: RegisteredUser): Principal => ({ ...user.principal, role: user.principal.role as Principal['role'] });

const zohoEnv = {
  ZOHO_CLIENT_ID: 'zoho-test-client',
  ZOHO_CLIENT_SECRET: 'zoho-test-secret',
  ZOHO_REDIRECT_URI: 'https://app.example.com/api/v1/email-connections/zoho/callback',
  EMAIL_TOKEN_ENCRYPTION_KEY: 'email-test-key-32-characters-0001',
};

const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

async function createCompany(repository: MemoryRepository, user: RegisteredUser) {
  return repository.createCompany(principalOf(user), { legalName: '邮箱测试制造有限公司', displayName: '邮箱测试', countryCode: 'CN' });
}

async function saveConnection(app: BuiltServer, token: string, companyId: string) {
  const response = await app.inject({
    method: 'PUT',
    url: `/api/v1/companies/${companyId}/email-connection`,
    headers: auth(token),
    payload: {
      provider: 'ZOHO',
      domain: 'manufacturer.example',
      primarySender: 'sales@manufacturer.example',
      replyAddress: 'contact@manufacturer.example',
      dkimSelector: 'zmail',
    },
  });
  expect(response.statusCode).toBe(200);
  return response;
}

async function connectZoho(test: DeterministicTestApp, user: RegisteredUser, companyId: string): Promise<string> {
  const { app, repository, fetcher } = test;
  await saveConnection(app, user.token, companyId);
  const dns = await app.inject({
    method: 'POST',
    url: `/api/v1/companies/${companyId}/email-connection/dns-check`,
    headers: auth(user.token),
  });
  expect(dns.statusCode).toBe(200);
  expect(dns.json().connection.status).toBe('DNS_READY');
  fetcher.setHandler((url) => {
    if (url.includes('/oauth/v2/token'))
      return jsonResponse({ access_token: 'zoho-access-token', refresh_token: 'zoho-refresh-token', expires_in: 3600 });
    if (url.endsWith('/api/accounts'))
      return jsonResponse({ data: [{ accountId: 'account-1', primaryEmailAddress: 'sales@manufacturer.example' }] });
    return jsonResponse({ data: [] });
  });
  const started = await app.inject({
    method: 'POST',
    url: `/api/v1/companies/${companyId}/email-connection/oauth/start`,
    headers: auth(user.token),
  });
  expect(started.statusCode).toBe(200);
  const authorizationUrl = new URL(started.json().authorizationUrl as string);
  const state = authorizationUrl.searchParams.get('state');
  expect(state).toBeTruthy();
  const callback = await app.inject({
    method: 'GET',
    url: `/api/v1/email-connections/zoho/callback?code=auth-code&state=${encodeURIComponent(state ?? '')}`,
  });
  expect(callback.statusCode).toBe(302);
  expect(callback.headers.location).toContain('emailConnected=1');
  expect(new URL(callback.headers.location!, 'https://example.invalid').searchParams.get('company')).toBe(companyId);
  const connection = await repository.getEmailConnection(principalOf(user), companyId);
  expect(connection?.status).toBe('CONNECTED');
  return state ?? '';
}

async function createCustomerWithEmail(
  repository: MemoryRepository,
  user: RegisteredUser,
  companyId: string,
  address = 'buyer@real-buyer.example.com',
) {
  const principal = principalOf(user);
  await repository.createCustomerIntake(
    principal,
    companyId,
    [{ legalName: '真实采购商', countryCode: 'US', domain: 'real-buyer.example.com', contact: 'Buyer', email: address }],
    false,
  );
  const customer = (await repository.listCustomers(principal, companyId))[0];
  if (!customer) throw new Error('测试客户创建失败');
  const channel = await repository.createCustomerChannel(principal, {
    companyId,
    customerId: customer.id,
    contactId: customer.contacts[0]?.id ?? null,
    type: 'EMAIL',
    scope: 'CONTACT',
    address,
    displayName: 'Buyer',
    verificationStatus: 'VERIFIED',
    sourceUrl: null,
  });
  return { principal, customer, channel };
}

describe('企业邮箱连接 API', () => {
  it('首封和回复共用同一客户的发送回执限制，换收件渠道也要先核对', async () => {
    const { app, repository } = await createTestApp();
    try {
      const user = await registerUser(app);
      const { principal, customer, channel } = await createCustomerWithEmail(repository, user, user.company.id);
      await verifyFixture(repository, principal, customer.id);
      const target = { companyId: user.company.id, customerId: customer.id, channelId: channel.id };
      const other = await repository.createCustomerChannel(principal, {
        companyId: target.companyId,
        customerId: customer.id,
        type: 'EMAIL',
        scope: 'COMPANY',
        contactId: null,
        address: 'projects@real-buyer.example.com',
        displayName: 'Projects',
        verificationStatus: 'VERIFIED',
        sourceUrl: null,
      });
      const another = { ...target, channelId: other.id };
      const common = {
        ...target,
        channelType: 'EMAIL',
        targetLanguage: 'en',
        subject: 'Catalogue',
        chineseText: '需要我们提供目录吗？',
        localizedText: 'May I send a catalogue?',
        rationale: [],
        warnings: [],
        evidenceClaimIds: [],
        modelProvider: 'fake',
        modelName: 'fake',
        modelMode: 'simulated',
        parentDraftId: null,
      };
      const first = await repository.createOutreachDraft(principal, common);
      await repository.transitionOutreachDraft(principal, first.id, 'DRAFT', 'REVIEWED');
      await repository.transitionOutreachDraft(principal, first.id, 'REVIEWED', 'SENDING');
      await expect(assertContact(repository, principal, target, 'outreach', first.id)).resolves.toMatchObject({ id: channel.id });
      const conversation = await repository.ensureConversation(principal, target.companyId, customer.id);
      const receive = (channelId: string, occurredAt: number) =>
        repository.createConversationMessage(principal, {
          ...target,
          channelId,
          conversationId: conversation.id,
          channelType: 'EMAIL',
          direction: 'INBOUND',
          originalText: 'Please share a catalogue.',
          chineseText: '请提供目录。',
          origin: 'MANUAL_IMPORT',
          externalReference: null,
          occurredAt: new Date(occurredAt).toISOString(),
        });
      const latest = await receive(channel.id, Date.now() - 1000);
      await expect(assertContact(repository, principal, target, 'reply')).rejects.toMatchObject({ code: 'ALREADY_DISPATCHING' });
      await repository.transitionOutreachDraft(principal, first.id, 'SENDING', 'SUPERSEDED');
      const reply = await repository.createReplyDraft(principal, {
        ...common,
        conversationId: conversation.id,
        basisMessageId: latest.id,
        communicationSummary: '需要目录',
        missingInformation: [],
        recommendedNextAction: '提供目录',
      });
      await repository.transitionReplyDraft(principal, reply.id, 'DRAFT', 'REVIEWED');
      await repository.transitionReplyDraft(principal, reply.id, 'REVIEWED', 'SENDING');
      await receive(other.id, Date.now());
      await expect(assertContact(repository, principal, another, 'reply')).rejects.toMatchObject({ code: 'ALREADY_DISPATCHING' });
      await repository.transitionReplyDraft(principal, reply.id, 'SENDING', 'SUPERSEDED');
      await expect(assertContact(repository, principal, another, 'reply')).resolves.toMatchObject({ id: other.id });
    } finally {
      await app.close();
    }
  });

  it('改稿继承原风险提示，重译期间停止联系后不再写入新版本或重复扣费', async () => {
    const modelGateway = new FakeModelGateway();
    const { app, repository } = await createTestApp({}, { modelGateway });
    try {
      const user = await registerUser(app);
      const { principal, customer, channel } = await createCustomerWithEmail(repository, user, user.company.id);
      await verifyFixture(repository, principal, customer.id);
      const original = await repository.createOutreachDraft(principal, {
        companyId: user.company.id,
        customerId: customer.id,
        channelId: channel.id,
        channelType: 'EMAIL',
        targetLanguage: 'English',
        subject: 'Catalogue',
        chineseText: '请确认目录。',
        localizedText: 'Please confirm.',
        rationale: [],
        warnings: ['认证范围待核实'],
        evidenceClaimIds: [],
        modelProvider: 'fake',
        modelName: 'fake',
        modelMode: 'simulated',
        parentDraftId: null,
      });
      const post = (url: string, payload: Record<string, unknown>) =>
        app.inject({ method: 'POST', url, headers: auth(user.token), payload });
      const edit = (draftId: string) =>
        post('/api/v1/ui-actions', { action: 'edit-draft', payload: { draftId, body: '可否告知收到的产品目录适合您当前的使用需求吗？' } });
      const response = await edit(original.id);
      expect(response.statusCode, response.body).toBe(200);
      const next = response.json().data.draft;
      expect(next.warnings).toEqual(
        expect.arrayContaining(['认证范围待核实', expect.stringContaining('模拟翻译'), expect.stringContaining('重新核对')]),
      );
      const localize = modelGateway.localizeOutreachDraft.bind(modelGateway);
      const spy = vi.spyOn(modelGateway, 'localizeOutreachDraft').mockImplementationOnce(async (input) => {
        const url = '/api/v1/workspace/contact-preference';
        const companyId = user.company.id;
        const preview = await post(url, { companyId, customerId: customer.id, action: 'stop', reason: '客户明确退订', confirm: false });
        expect((await post(url, { companyId, ...preview.json().args, confirm: true })).statusCode).toBe(200);
        return localize(input);
      });
      expect((await edit(next.id)).json().error.code).toBe('CONTACT_STOPPED');
      expect((await edit(next.id)).json().error.code).toBe('CONTACT_STOPPED');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await repository.listOutreachDrafts(principal, customer.id)).toHaveLength(2);
      expect((await repository.getOutreachDraft(principal, next.id))?.status).toBe('DRAFT');
    } finally {
      await app.close();
    }
  });

  it('保存 Zoho 域名配置并审计；令牌字段永不外露；跨租户 404', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const other = await registerUser(app, 'other@example.com');
    const company = await createCompany(repository, user);
    const saved = await saveConnection(app, user.token, company.id);
    expect(saved.json().connection.status).toBe('DOMAIN_PENDING');
    expect(saved.json().connection.domain).toBe('manufacturer.example');
    expect(saved.json().connection.encryptedAccessToken).toBeUndefined();
    expect(saved.json().connection.encryptedRefreshToken).toBeUndefined();
    expect(saved.json().connection.oauthStateHash).toBeUndefined();
    expect(saved.json().providerReadiness.configured).toBe(false);
    expect(saved.json().providerReadiness.missing).toContain('ZOHO_CLIENT_ID');

    const auditRows = await repository.listAudit(principalOf(user), 20);
    expect(auditRows.some((row) => row.action === 'email_connection.configured')).toBe(true);
    const cross = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/email-connection`, headers: auth(other.token) });
    expect(cross.statusCode).toBe(404);
    await app.close();
  });

  it('域名不一致返回中文 400；OPERATOR/VIEWER 无权保存配置', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const company = await createCompany(repository, user);
    const mismatch = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/email-connection`,
      headers: auth(user.token),
      payload: {
        provider: 'ZOHO',
        domain: 'company.example',
        primarySender: 'sales@another.example',
        replyAddress: 'contact@company.example',
        dkimSelector: 'zmail',
      },
    });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error.code).toBe('EMAIL_DOMAIN_MISMATCH');
    expect(mismatch.json().error.message).toBe('发件邮箱和回复邮箱必须属于当前企业域名');

    for (const role of ['OPERATOR', 'VIEWER'] as const) {
      const token = app.jwt.sign({ tenantId: user.principal.tenantId, userId: randomUUID(), email: `${role}@example.com`, role });
      const denied = await app.inject({
        method: 'PUT',
        url: `/api/v1/companies/${company.id}/email-connection`,
        headers: auth(token),
        payload: {
          provider: 'ZOHO',
          domain: 'manufacturer.example',
          primarySender: 'sales@manufacturer.example',
          replyAddress: 'contact@manufacturer.example',
        },
      });
      expect(denied.statusCode).toBe(403);
    }
    await app.close();
  });

  it('fake DNS 执行 MX/SPF/DKIM/DMARC 中文检查并进入 DNS_READY', async () => {
    const { app, repository } = await createDeterministicTestApp(zohoEnv);
    const user = await registerUser(app);
    const company = await createCompany(repository, user);
    await saveConnection(app, user.token, company.id);
    const checked = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/email-connection/dns-check`,
      headers: auth(user.token),
    });
    expect(checked.statusCode).toBe(200);
    expect(checked.json().connection.status).toBe('DNS_READY');
    expect(checked.json().connection.dnsChecks).toHaveLength(5);
    expect(checked.json().connection.dnsChecks.every((item: { status: string }) => item.status === 'PASS')).toBe(true);
    expect(checked.json().connection.dnsChecks.map((item: { label: string }) => item.label)).toEqual([
      '域名归属验证',
      '收信服务器（MX）',
      '发信身份（SPF）',
      '邮件签名（DKIM）',
      '反冒用策略（DMARC）',
    ]);
    const auditRows = await repository.listAudit(principalOf(user), 20);
    expect(auditRows.some((row) => row.action === 'email_connection.dns_checked')).toBe(true);
    await app.close();
  });

  it('OAuth start 保存 state 哈希与 10 分钟过期；回调错误重定向中文信息', async () => {
    const { app, repository, fetcher } = await createDeterministicTestApp(zohoEnv);
    const user = await registerUser(app);
    const company = await createCompany(repository, user);
    await saveConnection(app, user.token, company.id);

    const tooEarly = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/email-connection/oauth/start`,
      headers: auth(user.token),
    });
    expect(tooEarly.statusCode).toBe(409);
    expect(tooEarly.json().error.code).toBe('EMAIL_DNS_NOT_READY');

    await app.inject({ method: 'POST', url: `/api/v1/companies/${company.id}/email-connection/dns-check`, headers: auth(user.token) });
    const started = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/email-connection/oauth/start`,
      headers: auth(user.token),
    });
    expect(started.statusCode).toBe(200);
    const authorizationUrl = new URL(started.json().authorizationUrl as string);
    expect(authorizationUrl.origin).toBe('https://accounts.zoho.com');
    expect(authorizationUrl.searchParams.get('client_id')).toBe(zohoEnv.ZOHO_CLIENT_ID);
    expect(authorizationUrl.searchParams.get('scope')).toBe('ZohoMail.accounts.READ,ZohoMail.messages.ALL');
    const state = authorizationUrl.searchParams.get('state');
    expect(state).toBeTruthy();
    const pending = await repository.getEmailConnection(principalOf(user), company.id);
    expect(pending?.status).toBe('OAUTH_PENDING');
    expect(pending?.oauthStateHash).toBeTruthy();
    expect(pending?.oauthStateHash).not.toBe(state);
    expect(new Date(pending?.oauthStateExpiresAt ?? 0).getTime() - Date.now()).toBeGreaterThan(9 * 60 * 1000);
    expect(new Date(pending?.oauthStateExpiresAt ?? 0).getTime() - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000);

    const other = await registerUser(app, 'oauth-other@example.com');
    const crossStart = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/email-connection/oauth/start`,
      headers: auth(other.token),
    });
    expect(crossStart.statusCode).toBe(404);

    const missing = await app.inject({ method: 'GET', url: '/api/v1/email-connections/zoho/callback' });
    expect(missing.statusCode).toBe(302);
    expect(String(missing.headers.location)).toContain('emailError=');
    const invalid = await app.inject({ method: 'GET', url: '/api/v1/email-connections/zoho/callback?code=abc&state=wrong-state' });
    expect(invalid.statusCode).toBe(302);
    expect(decodeURIComponent(String(invalid.headers.location))).toContain('授权请求已过期');
    fetcher.setHandler((url) =>
      url.includes('/oauth/v2/token')
        ? jsonResponse({ access_token: 'token' })
        : jsonResponse({ data: [{ accountId: 'other', primaryEmailAddress: 'different@manufacturer.example' }] }),
    );
    const mismatch = await app.inject({ url: '/api/v1/email-connections/zoho/callback?code=test&state=' + encodeURIComponent(state!) });
    expect(decodeURIComponent(String(mismatch.headers.location))).toContain('发件邮箱不匹配');
    expect((await repository.getEmailConnection(principalOf(user), company.id))?.status).toBe('OAUTH_PENDING');
    await app.close();
  });

  it('【开放重定向修复】回调回跳不采信 x-forwarded-host：未配 PUBLIC_APP_URL 只发相对路径，配置后只用配置值', async () => {
    // 未配置 PUBLIC_APP_URL：即使攻击者注入 x-forwarded-host，Location 也必须是相对路径。
    const plain = await createDeterministicTestApp(zohoEnv);
    const malicious = await plain.app.inject({
      method: 'GET',
      url: '/api/v1/email-connections/zoho/callback',
      headers: { 'x-forwarded-host': 'evil-phishing.example', 'x-forwarded-proto': 'https', host: 'evil-phishing.example' },
    });
    expect(malicious.statusCode).toBe(302);
    const location = String(malicious.headers.location);
    expect(location.startsWith('/email-settings?')).toBe(true);
    expect(location).not.toContain('evil-phishing.example');
    await plain.app.close();

    // 配置 PUBLIC_APP_URL：回跳 host 严格等于配置值，与请求头无关。
    const configured = await createDeterministicTestApp({ ...zohoEnv, PUBLIC_APP_URL: 'https://ai.egoint.com' });
    const redirected = await configured.app.inject({
      method: 'GET',
      url: '/api/v1/email-connections/zoho/callback',
      headers: { 'x-forwarded-host': 'evil-phishing.example', host: 'evil-phishing.example' },
    });
    expect(redirected.statusCode).toBe(302);
    expect(String(redirected.headers.location).startsWith('https://ai.egoint.com/email-settings?')).toBe(true);
    await configured.app.close();
  });

  it('OAuth 成功回调加密落库并隐藏令牌；断开后不能再同步', async () => {
    const test = await createDeterministicTestApp(zohoEnv);
    const { app, repository } = test;
    const user = await registerUser(app);
    const company = await createCompany(repository, user);
    await connectZoho(test, user, company.id);
    const connected = await repository.getEmailConnection(principalOf(user), company.id);
    expect(connected?.encryptedAccessToken).toBeTruthy();
    expect(connected?.encryptedAccessToken).not.toBe('zoho-access-token');
    expect(connected?.encryptedRefreshToken).toBeTruthy();
    expect(connected?.encryptedRefreshToken).not.toBe('zoho-refresh-token');
    expect(connected?.oauthStateHash).toBeNull();

    const publicView = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/email-connection`,
      headers: auth(user.token),
    });
    expect(publicView.statusCode).toBe(200);
    expect(publicView.json().connection.status).toBe('CONNECTED');
    expect(publicView.json().connection.encryptedAccessToken).toBeUndefined();
    expect(publicView.json().connection.encryptedRefreshToken).toBeUndefined();
    expect(publicView.json().connection.oauthStateHash).toBeUndefined();

    const disconnected = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/email-connection/disconnect`,
      headers: auth(user.token),
    });
    expect(disconnected.statusCode).toBe(200);
    expect(disconnected.json().connection.status).toBe('DISCONNECTED');
    const after = await repository.getEmailConnection(principalOf(user), company.id);
    expect(after?.encryptedAccessToken).toBeNull();
    expect(after?.encryptedRefreshToken).toBeNull();
    const sync = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/email-connection/sync`,
      headers: auth(user.token),
    });
    expect(sync.statusCode).toBe(409);
    expect(sync.json().error.code).toBe('EMAIL_NOT_CONNECTED');
    await app.close();
  });

  it('收件翻过第 250 封，遇到中断保留进度，再次同步按消息编号去重', async () => {
    const test = await createDeterministicTestApp(zohoEnv);
    const { app, repository, fetcher } = test;
    const user = await registerUser(app);
    const company = await createCompany(repository, user);
    await connectZoho(test, user, company.id);
    const { customer } = await createCustomerWithEmail(repository, user, company.id);
    let interrupted = false;
    fetcher.setHandler((url) => {
      if (!url.includes('/messages/search')) return jsonResponse({ data: { content: 'Please send the catalogue' } });
      const start = Number(new URL(url).searchParams.get('start'));
      if (start === 101 && !interrupted) {
        interrupted = true;
        return jsonResponse({}, 503);
      }
      return jsonResponse({
        data: Array.from({ length: Math.min(50, 252 - start) }, (_, i) => ({
          messageId: 'msg-' + (start + i),
          folderId: 'inbox',
          fromAddress: 'buyer@real-buyer.example.com',
          receivedTime: Date.now(),
        })),
      });
    });
    const sync = () =>
      app.inject({ method: 'POST', url: '/api/v1/companies/' + company.id + '/email-connection/sync', headers: auth(user.token) });
    expect((await sync()).json()).toMatchObject({ imported: 100, incomplete: true, next: 101 });
    expect((await sync()).json()).toMatchObject({ imported: 151, incomplete: false });
    expect((await sync()).json()).toMatchObject({ imported: 0 });
    const conversation = await repository.getCustomerConversation(principalOf(user), customer.id);
    expect(await repository.listConversationMessages(principalOf(user), conversation!.id)).toHaveLength(251);
    await app.close();
  });

  it('Zoho 收件箱同步按客户邮箱匹配导入会话并审计', async () => {
    const test = await createDeterministicTestApp(zohoEnv);
    const { app, repository, fetcher } = test;
    const user = await registerUser(app);
    const company = await createCompany(repository, user);
    await connectZoho(test, user, company.id);
    const { customer } = await createCustomerWithEmail(repository, user, company.id);
    fetcher.setHandler((url) => {
      if (url.includes('/messages/search')) {
        return jsonResponse({
          data: [
            { messageId: 'm-1', folderId: 'inbox', fromAddress: 'Buyer <buyer@real-buyer.example.com>', receivedTime: Date.now() },
            { messageId: 'm-2', folderId: 'inbox', fromAddress: 'stranger@example.net', receivedTime: Date.now() },
          ],
        });
      }
      if (url.includes('/messages/m-1/content'))
        return jsonResponse({ data: { content: '<p>Please send your best price.<br>Thanks</p>' } });
      return jsonResponse({ data: {} }, 404);
    });
    const synced = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/email-connection/sync`,
      headers: auth(user.token),
    });
    expect(synced.statusCode).toBe(200);
    expect(synced.json()).toMatchObject({ imported: 1, unmatched: 1, failed: 0 });
    const conversation = await repository.getCustomerConversation(principalOf(user), customer.id);
    expect(conversation).toBeTruthy();
    const messages = conversation ? await repository.listConversationMessages(principalOf(user), conversation.id) : [];
    expect(messages).toHaveLength(1);
    expect(messages[0]?.origin).toBe('ZOHO_API_SYNC');
    expect(messages[0]?.direction).toBe('INBOUND');
    expect(messages[0]?.externalReference).toBe('zoho:m-1');
    expect(messages[0]?.originalText).toContain('Please send your best price.');
    const auditRows = await repository.listAudit(principalOf(user), 30);
    expect(auditRows.some((row) => row.action === 'email_connection.inbox_synced')).toBe(true);
    await app.close();
  });

  it('复核后的邮件草稿经 Zoho 发送：状态机 EXECUTED、写会话并审计', async () => {
    const test = await createDeterministicTestApp(zohoEnv);
    const { app, repository, fetcher } = test;
    const user = await registerUser(app);
    const company = await createCompany(repository, user);
    await connectZoho(test, user, company.id);
    const { principal, customer, channel } = await createCustomerWithEmail(repository, user, company.id);
    const draft = await repository.createOutreachDraft(principal, {
      companyId: company.id,
      customerId: customer.id,
      channelId: channel.id,
      channelType: 'EMAIL',
      targetLanguage: 'en',
      subject: 'Insulator quotation',
      chineseText: '您好，这是绝缘子报价。',
      localizedText: 'Hello, please find our insulator quotation.',
      rationale: [],
      warnings: [],
      evidenceClaimIds: [],
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'test',
      parentDraftId: null,
    });
    const unreviewed = await app.inject({
      method: 'POST',
      url: `/api/v1/outreach-drafts/${draft.id}/send-email`,
      headers: auth(user.token),
    });
    expect(unreviewed.statusCode).toBe(409);
    expect(unreviewed.json().error.code).toBe('OUTREACH_REVIEW_REQUIRED');
    const reviewed = await repository.transitionOutreachDraft(principal, draft.id, 'DRAFT', 'REVIEWED');
    expect(reviewed?.status).toBe('REVIEWED');

    fetcher.setHandler((url, init) => {
      if (url.endsWith('/messages') && init?.method === 'POST') return jsonResponse({ data: { messageId: 'provider-message-1' } });
      return jsonResponse({ data: {} }, 404);
    });
    await verifyFixture(repository, principal, customer.id);
    const base = '/api/v1/outreach-drafts/' + draft.id;
    const missing = await app.inject({ method: 'POST', url: base + '/send-email', headers: auth(user.token) });
    expect(missing.json().error.code).toBe('EMAIL_PREVIEW_REQUIRED');
    const preview = (await app.inject({ url: base + '/email-preview', headers: auth(user.token) })).json();
    const sent = await app.inject({ method: 'POST', url: base + '/send-email', headers: auth(user.token), payload: preview });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ sentBySystem: true, provider: 'ZOHO' });
    expect(sent.json().draft.status).toBe('EXECUTED');
    expect(sent.json().draft.externalReference).toBe('provider-message-1');
    const sendCall = fetcher.calls.find((call) => call.url.endsWith('/messages') && call.init?.method === 'POST');
    expect(sendCall).toBeTruthy();
    const sendBody = JSON.parse(String(sendCall?.init?.body ?? '{}')) as Record<string, unknown>;
    expect(sendBody).toMatchObject({
      fromAddress: 'sales@manufacturer.example',
      toAddress: 'buyer@real-buyer.example.com',
      replyTo: 'contact@manufacturer.example',
      mailFormat: 'plaintext',
    });

    const conversation = await repository.getCustomerConversation(principal, customer.id);
    const messages = conversation ? await repository.listConversationMessages(principal, conversation.id) : [];
    expect(
      messages.some(
        (message) =>
          message.direction === 'OUTBOUND' && message.origin === 'ZOHO_API' && message.externalReference === 'provider-message-1',
      ),
    ).toBe(true);
    const auditRows = await repository.listAudit(principal, 30);
    expect(auditRows.some((row) => row.action === 'outreach_draft.sent_by_company_email')).toBe(true);
    await app.close();
  });
});
