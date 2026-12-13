import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { seedAnboDemo } from '@firefly/domain';
import { createDeterministicTestApp } from './helpers/deterministic.js';
import { auth, registerUser } from './helpers/app.js';
import { waitForWorkflow } from './helpers/workflows.js';
import type { Principal } from '../src/db/types.js';

function multipartFile(filename: string, mimeType: string, content: string | Buffer): { payload: Buffer; headers: Record<string, string> } {
  const boundary = `----firefly-test-${randomUUID().replace(/-/g, '')}`;
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf8',
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(payload.length) } };
}

const principalOf = (user: Awaited<ReturnType<typeof registerUser>>): Principal => ({
  ...user.principal,
  role: user.principal.role as Principal['role'],
});

describe('内容素材确定性端点', () => {
  it('multipart 上传执行双确认头/MIME 白名单，列表与下载可读', async () => {
    const { app, repository, storage } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '素材测试制造有限公司', displayName: '素材测试' });
    const file = multipartFile('factory.txt', 'text/plain', '已授权工厂照片说明素材');

    const missingConfirm = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/content-assets/file`,
      headers: { ...auth(user.token), ...file.headers },
      payload: file.payload,
    });
    expect(missingConfirm.statusCode).toBe(409);
    expect(missingConfirm.json().error.code).toBe('CONTENT_RIGHTS_REQUIRED');

    const badTypeFile = multipartFile('factory.gif', 'image/gif', 'gif');
    const badType = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/content-assets/file`,
      headers: { ...auth(user.token), ...badTypeFile.headers, 'x-content-rights-confirmed': 'true', 'x-content-public-approved': 'true' },
      payload: badTypeFile.payload,
    });
    expect(badType.statusCode).toBe(415);
    expect(badType.json().error.code).toBe('CONTENT_TYPE_UNSUPPORTED');

    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/content-assets/file`,
      headers: {
        ...auth(user.token),
        ...file.headers,
        'x-content-rights-confirmed': 'true',
        'x-content-public-approved': 'true',
        'x-content-description': '工厂授权素材',
      },
      payload: file.payload,
    });
    expect(created.statusCode).toBe(201);
    const asset = created.json().asset as {
      id: string;
      type: string;
      rightsConfirmed: boolean;
      publicApproved: boolean;
      storageKey: string;
      description: string;
    };
    expect(asset.type).toBe('DOCUMENT');
    expect(asset.rightsConfirmed).toBe(true);
    expect(asset.publicApproved).toBe(true);
    expect(asset.description).toBe('工厂授权素材');
    expect(storage.files.has(asset.storageKey)).toBe(true);

    const listed = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/content-assets`, headers: auth(user.token) });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().items).toHaveLength(1);
    const download = await app.inject({ method: 'GET', url: `/api/v1/content-assets/${asset.id}/file`, headers: auth(user.token) });
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toContain('text/plain');
    expect(download.body).toBe('已授权工厂照片说明素材');
    const chineseName = '企业产品素材.txt';
    const chineseFile = multipartFile(chineseName, 'text/plain', '已授权内容');
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/content-assets/file`,
      headers: { ...auth(user.token), ...chineseFile.headers, 'x-content-rights-confirmed': 'true', 'x-content-public-approved': 'true' },
      payload: chineseFile.payload,
    });
    expect(uploaded.statusCode).toBe(201);
    const downloaded = await app.inject({ url: `/api/v1/content-assets/${uploaded.json().asset.id}/file`, headers: auth(user.token) });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.headers['content-disposition']).toContain("filename*=UTF-8''" + encodeURIComponent(chineseName));
    expect(downloaded.body).toBe('已授权内容');
    const audits = await repository.listAudit(principal, 20);
    expect(audits.some((row) => row.action === 'content_asset.ingested')).toBe(true);
    await app.close();
  });

  it('x-content-description 按线上字节做 latin1→utf8 恢复（中文不再乱码）', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '描述乱码测试制造有限公司', displayName: '描述乱码' });
    const file = multipartFile('factory.txt', 'text/plain', 'x');
    // 模拟真实线上链路：客户端以 UTF-8 字节发送中文头，Node 按 latin1 解码后的字符串。
    const wireValue = Buffer.from('已授权工厂素材·可用于公开内容', 'utf8').toString('latin1');
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/content-assets/file`,
      headers: {
        ...auth(user.token),
        ...file.headers,
        'x-content-rights-confirmed': 'true',
        'x-content-public-approved': 'true',
        'x-content-description': wireValue,
      },
      payload: file.payload,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().asset.description).toBe('已授权工厂素材·可用于公开内容');
    // 进程内直传的中文 JS 字符串（非 latin1 字节产物）必须原样保留，不被误恢复
    const direct = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/content-assets/file`,
      headers: {
        ...auth(user.token),
        ...file.headers,
        'x-content-rights-confirmed': 'true',
        'x-content-public-approved': 'true',
        'x-content-description': '工厂授权素材',
      },
      payload: file.payload,
    });
    expect(direct.statusCode).toBe(201);
    expect(direct.json().asset.description).toBe('工厂授权素材');
    await app.close();
  });

  it('跨租户素材列表与下载均为 404', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const other = await registerUser(app, 'other@example.com');
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '隔离素材制造有限公司', displayName: '隔离素材' });
    const asset = await repository.createContentAsset(principal, {
      companyId: company.id,
      type: 'DOCUMENT',
      originalName: 'a.txt',
      mimeType: 'text/plain',
      storageKey: 'missing',
      sha256: 'x',
      sizeBytes: 1,
      description: '',
      rightsConfirmed: true,
      publicApproved: true,
    });
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/content-assets`, headers: auth(other.token) })).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/content-assets/${asset.id}/file`, headers: auth(other.token) })).statusCode,
    ).toBe(404);
    await app.close();
  });
});

describe('会话截图解析端点', () => {
  it('multipart 截图触发 screenshot_parse 工作流，轮询返回两阶段预览且不写会话', async () => {
    const { app, repository, workflowRunner } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const company = await repository.createCompany(principal, { legalName: '截图客户制造有限公司', displayName: '截图客户' });
    await repository.createCustomerIntake(
      principal,
      company.id,
      [{ legalName: '海外采购商', countryCode: 'BR', email: 'buyer@example.com' }],
      false,
    );
    const customer = (await repository.listCustomers(principal, company.id))[0]!;
    const file = multipartFile('chat.png', 'image/png', Buffer.from([1, 2, 3, 4, 5]));
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/customers/${customer.id}/messages/parse-screenshot`,
      headers: { ...auth(user.token), ...file.headers },
      payload: file.payload,
    });
    expect(response.statusCode).toBe(202);
    expect(response.json().runId).toBeTruthy();
    expect(response.json().requiresOperatorConfirmation).toBe(true);
    const runId = response.json().runId as string;
    const finished = await waitForWorkflow(workflowRunner, runId);
    expect(finished.status).toBe('completed');
    expect((finished.output as { savedToConversation?: boolean }).savedToConversation).toBe(false);

    const polled = await app.inject({ method: 'GET', url: `/api/v1/workflow-runs/${runId}`, headers: auth(user.token) });
    expect(polled.statusCode).toBe(200);
    expect(polled.json().run.status).toBe('completed');
    expect(polled.json().run).not.toHaveProperty('input');
    expect(polled.json().run).not.toHaveProperty('tenantId');
    expect(polled.json().run.output.requiresOperatorConfirmation).toBe(true);
    expect(await repository.getCustomerConversation(principal, customer.id)).toBeNull();

    const badTypeFile = multipartFile('chat.tif', 'image/tiff', 'tif');
    const badType = await app.inject({
      method: 'POST',
      url: `/api/v1/customers/${customer.id}/messages/parse-screenshot`,
      headers: { ...auth(user.token), ...badTypeFile.headers },
      payload: badTypeFile.payload,
    });
    expect(badType.statusCode).toBe(415);
    expect(badType.json().error.code).toBe('SCREENSHOT_TYPE_UNSUPPORTED');
    await app.close();
  });
});

describe('P1 运营端点', () => {
  it('dev-session 仅非生产且 DEV_LOGIN_ENABLED 可用，私有租户拒绝', async () => {
    const disabled = await createDeterministicTestApp();
    expect((await disabled.app.inject({ method: 'POST', url: '/api/v1/auth/dev-session', payload: {} })).statusCode).toBe(404);
    await disabled.app.close();

    const privateTenantId = '99999999-9999-4999-8999-999999999999';
    const { app } = await createDeterministicTestApp({ DEV_LOGIN_ENABLED: true, FIREFLY_PRIVATE_TENANT_ID: privateTenantId });
    const rejected = await app.inject({ method: 'POST', url: '/api/v1/auth/dev-session', payload: { tenantId: privateTenantId } });
    expect(rejected.statusCode).toBe(403);
    expect(rejected.json().error.code).toBe('CREDENTIALS_REQUIRED');
    const created = await app.inject({ method: 'POST', url: '/api/v1/auth/dev-session', payload: { tenantName: '开发企业' } });
    expect(created.statusCode).toBe(200);
    expect(created.json().warning).toBe('development-only token');
    expect(created.json().token).toBeTruthy();
    const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: auth(created.json().token) });
    expect(me.statusCode).toBe(200);
    await app.close();
  });

  it('billing/plans 与 billing/orders 对齐本地自测禁用语义', async () => {
    const local = await createDeterministicTestApp();
    const localUser = await registerUser(local.app);
    const plansDisabled = await local.app.inject({ method: 'GET', url: '/api/v1/billing/plans' });
    expect(plansDisabled.statusCode).toBe(200);
    // 本地自测模式仍展示完整定价目录（含 TRIAL）供页面渲染；真正禁止的是下单，
    // 由 pricingStatus + POST /billing/orders 的 409 共同锁定。
    expect(plansDisabled.json().items.map((item: { code: string }) => item.code)).toEqual(['TRIAL', 'STARTER', 'GROWTH', 'SCALE']);
    expect(plansDisabled.json().pricingStatus).toBe('LOCAL_TEST_DISABLED');
    const orderDisabled = await local.app.inject({
      method: 'POST',
      url: '/api/v1/billing/orders',
      headers: auth(localUser.token),
      payload: { planCode: 'STARTER', billingCycle: 'MONTHLY' },
    });
    expect(orderDisabled.statusCode).toBe(409);
    expect(orderDisabled.json().error.code).toBe('BILLING_DISABLED_IN_LOCAL_TEST');
    await local.app.close();

    const enabled = await createDeterministicTestApp({ BILLING_ENFORCEMENT_ENABLED: true });
    const enabledUser = await registerUser(enabled.app);
    const plans = await enabled.app.inject({ method: 'GET', url: '/api/v1/billing/plans' });
    expect(plans.statusCode).toBe(200);
    expect(plans.json().items.map((item: { code: string }) => item.code)).toEqual(['TRIAL', 'STARTER', 'GROWTH', 'SCALE']);
    const order = await enabled.app.inject({
      method: 'POST',
      url: '/api/v1/billing/orders',
      headers: auth(enabledUser.token),
      payload: { planCode: 'STARTER', billingCycle: 'MONTHLY' },
    });
    expect(order.statusCode).toBe(201);
    expect(order.json().order.status).toBe('PENDING_QUOTE');
    expect(order.json().nextStep).toBe('CONFIGURE_PRICE_AND_PAYMENT');
    await enabled.app.close();
  });

  it('case-study/prepare 调用 domain prepareAnbo，journey-status 返回十步聚合', async () => {
    const { app, repository } = await createDeterministicTestApp();
    const user = await registerUser(app);
    const principal = principalOf(user);
    const seeded = await seedAnboDemo(repository as never, principal as never);
    const prepared = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${seeded.company.id}/case-study/prepare`,
      headers: auth(user.token),
    });
    expect(prepared.statusCode).toBe(200);
    expect(prepared.json().enabled).toBe(false);

    const journey = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${seeded.company.id}/journey-status`,
      headers: auth(user.token),
    });
    expect(journey.statusCode).toBe(200);
    expect(journey.json().totalSteps).toBe(10);
    expect(journey.json().steps).toHaveLength(10);
    expect(journey.json().steps.map((step: { code: string }) => step.code)).toEqual([
      'LOGIN',
      'PROFILE',
      'MARKET',
      'DISCOVERY',
      'CUSTOMER',
      'OUTREACH',
      'CONVERSATION',
      'FOLLOW_UP',
      'OPPORTUNITY',
      'REVIEW',
    ]);
    expect(journey.json().completedSteps).toBeGreaterThan(5);
    expect(journey.json().externalExecutionMode).toBe('MANUAL_COPY');
    await app.close();
  });
});
