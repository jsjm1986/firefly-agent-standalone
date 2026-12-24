import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { validateUiBlock } from '@firefly/shared';
import { appendComplianceFooter, classifyInboundIntent, tradeCore } from '@firefly/domain';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { auth, registerUser } from './helpers/app.js';
import type { ImapFetchedMail, ImapTransport, SmtpSendRequest, SmtpTransport } from '../src/mail/smtp-imap.js';
import { buildMimeMessage, parseRawImapMessage } from '../src/mail/smtp-imap.js';
import { saveAutopilotPolicy } from '../src/workflows/autopilot.js';
import {
  getPriceCatalog,
  AUTOPILOT_WORKFLOW,
  defineAutopilotWorkflow,
  markCustomerRfqHandledByQuotation,
} from '../src/workflows/autopilot.js';
import { MemoryWorkflowRunner } from '../src/workflows/runner.js';
import { waitForWorkflow } from './helpers/workflows.js';
import { contactPolicies } from '../src/db/contact-policy.js';
import type { Principal } from '../src/db/types.js';

type RegisteredUser = Awaited<ReturnType<typeof registerUser>>;
const principalOf = (user: RegisteredUser): Principal => ({ ...user.principal, role: user.principal.role as Principal['role'] });

/**
 * run-once 已 durable 化：接口立即返回、巡检在后台工作流执行。
 * 测试辅助：发起并等待单轮巡检工作流终结，返回与旧同步响应同形的
 * { summary, dashboard }（dashboard 为完成后重取），尽量降低断言迁移成本。
 */
async function runOnceAndWait(app: Awaited<ReturnType<typeof buildServer>>, token: string, companyId: string) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/companies/${companyId}/autopilot/run-once`,
    headers: auth(token),
    payload: {},
  });
  const body = res.json() as { runId?: string };
  if (res.statusCode !== 200 || !body.runId) {
    return { statusCode: res.statusCode, summary: {} as Record<string, never>, dashboard: {} as Record<string, never>, body };
  }
  const snap = await waitForWorkflow(app.workflowRunner as unknown as MemoryWorkflowRunner, body.runId);
  if (snap.status !== 'completed') throw new Error(`单轮巡检工作流未成功终结：${snap.status} ${snap.error ?? ''}`);
  const summary = ((snap.output as { summary?: Record<string, unknown> } | null)?.summary ?? {}) as Record<string, number> & {
    classifiedIntents: Record<string, number>;
    notes: string[];
  };
  const dash = await app.inject({ method: 'GET', url: `/api/v1/companies/${companyId}/autopilot/dashboard`, headers: auth(token) });
  return { statusCode: 200, summary, dashboard: dash.json() as Record<string, any>, body };
}

describe('全自动 B2B 外贸托管闭环（SMTP/IMAP、批示包、序列、意图路由、价目表、PDF 单证、通知）', () => {
  it('MIME 邮件构造支持 PDF 附件与 List-Unsubscribe 合规头', () => {
    const raw = buildMimeMessage(
      {
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        user: 'sales@factory.com',
        password: 'secret',
        from: 'sales@factory.com',
        fromName: '安玻外贸部',
        replyTo: 'sales@factory.com',
        to: 'buyer@grid.com',
        subject: '报价单 · Tempered Glass Insulator',
        body: 'Hello, please find our catalog attached.',
        unsubscribeEmail: 'sales@factory.com',
        attachments: [{ filename: 'catalog.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1.7 test') }],
      },
      'msg-001@factory.com',
    );
    expect(raw).toContain('multipart/mixed');
    expect(raw).toContain('List-Unsubscribe: <mailto:sales@factory.com?subject=unsubscribe>');
    expect(raw).toContain('Content-Disposition: attachment; filename="catalog.pdf"');
  });

  it('完整托管旅程：一屏档案确认 → 通用邮箱配置 → 商业补全入池 → 多步序列批示放行 → RFQ 预填报价+秒推 → 退信熔断', async () => {
    const sentMails: SmtpSendRequest[] = [];
    const webhookPayloads: Array<{ url: string; body: string }> = [];
    let inboxQueue: ImapFetchedMail[] = [];

    const mockSmtp: SmtpTransport = {
      async verify() {
        return;
      },
      async send(req) {
        sentMails.push(req);
        return { messageId: `mock-${sentMails.length}@factory.com` };
      },
    };
    const mockImap: ImapTransport = {
      async fetchNew({ sinceUid }) {
        const fresh = inboxQueue.filter((m) => m.uid > sinceUid);
        const lastUid = fresh.reduce((max, m) => Math.max(max, m.uid), sinceUid);
        return { messages: fresh, lastUid };
      },
    };
    const mockEnrichment = {
      async enrichDomain(domain: string) {
        if (domain === 'voltgrid.com.my') {
          return [
            {
              fullName: 'Ahmad Rahman',
              jobTitle: 'Procurement Manager',
              email: 'ahmad@voltgrid.com.my',
              source: 'APOLLO' as const,
              verified: true,
            },
          ];
        }
        return [];
      },
    };
    const mockFetch: typeof fetch = async (input, init) => {
      webhookPayloads.push({ url: String(input), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ errcode: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-encryption-key-for-autopilot-32b' }),
      repository,
      seedAnboDemo: false,
      smtpTransport: mockSmtp,
      imapTransport: mockImap,
      enrichmentClient: mockEnrichment,
      fetchFn: mockFetch,
    });

    const user = await registerUser(app, 'owner-a@anbo.test');
    const otherUser = await registerUser(app, 'owner-b@other.test');
    const p = principalOf(user);

    // 1. 建立企业、资料与待复核画像主张，用一屏式 quick-confirm 批量核准 + 授公开检索词
    const company = await repository.createCompany(p, { legalName: '安玻电力设备有限公司', displayName: '安玻电力' });
    const srcText = '安玻电力主营钢化玻璃绝缘子 U120B，用于 110kV-500kV 高压输电线路，具备 IEC 60383 认证。';
    const src = await repository.createSource(
      p,
      {
        companyId: company.id,
        kind: 'brochure',
        title: 'U120B 产品目录.pdf',
        mimeType: 'application/pdf',
        sha256: 'a'.repeat(64),
        extractedText: srcText,
      },
      [srcText],
    );
    const { claims } = await repository.createProfile(p, {
      companyId: company.id,
      profile: { summary: '高压绝缘子制造商' },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      claims: [
        {
          category: 'CORE_PRODUCT',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '主营钢化玻璃绝缘子 U120B',
          confidence: 0.95,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '安玻电力主营钢化玻璃绝缘子 U120B',
          status: 'DRAFT',
        },
        {
          category: 'APPLICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '适用于 110kV-500kV 高压输电线路',
          confidence: 0.92,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '用于 110kV-500kV 高压输电线路',
          status: 'DRAFT',
        },
      ],
    });

    const quick = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/profile/quick-confirm`,
      headers: auth(user.token),
      payload: {
        approveClaimIds: claims.map((c) => c.id),
        publicSearchTerms: [{ claimId: claims[0]!.id, term: 'tempered glass insulator U120B' }],
      },
    });
    expect(quick.statusCode).toBe(200);
    expect(quick.json()).toMatchObject({ approved: 2, rejected: 0, termsSaved: 1, profileReady: true, staleMarkets: 0 });

    // 2. 配置通用企业邮箱（SMTP/IMAP）并校验密码加密绝不回传，测试连通
    const saveMail = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/smtp-mailbox`,
      headers: auth(user.token),
      payload: {
        displayName: 'Anbo Export Team',
        senderEmail: 'export@anbopower.com',
        smtpHost: 'smtp.qiye.aliyun.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'export@anbopower.com',
        smtpPassword: 'super-secret-password',
        imapHost: 'imap.qiye.aliyun.com',
        imapPort: 993,
        imapSecure: true,
        enabled: true,
      },
    });
    expect(saveMail.statusCode).toBe(200);
    expect(saveMail.body).not.toContain('super-secret-password');
    expect(saveMail.json().mailbox.hasSmtpPassword).toBe(true);

    const testMail = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/test`,
      headers: auth(user.token),
      payload: {},
    });
    expect(testMail.statusCode).toBe(200);
    expect(testMail.json().ok).toBe(true);

    // 3. 配置基础价目表与推送通知（企业微信 Webhook）
    const catRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/price-catalog`,
      headers: auth(user.token),
      payload: {
        items: [
          {
            id: 'u120b',
            productName: 'U120B',
            hsCode: '854610',
            currency: 'USD',
            unit: 'pcs',
            exwUnitPrice: '12',
            defaultMarginPct: '20',
            moq: 500,
            leadTime: '25 days',
            paymentTerms: '30% T/T',
            unitsPerPackage: 10,
            packageGrossKg: '22',
            packageNetKg: '20',
            packageCbm: '0.05',
            loadingPort: 'Shanghai',
          },
        ],
      },
    });
    expect(catRes.statusCode).toBe(200);
    expect(catRes.json().items).toHaveLength(1);

    // 直接保存推送配置（测试 fetchFn 绕过公网 DNS 检查，通过 PUT 设 enabled: false 后用测试验证或使用公开域名）
    await repository.updateWorkspaceRecord(p, company.id, 'NOTIFICATION_CHANNEL', 'primary', {
      enabled: true,
      provider: 'WECOM',
      webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
      notifyOnRfq: true,
      notifyOnCircuitBreak: true,
      notifyDailyDigest: true,
    });

    // 4. 构造一条缺联系人的已核实市场候选，触发首轮托管巡检（稳健批示模式）
    const { analysis } = await repository.createMarketAnalysis(p, {
      companyId: company.id,
      scope: { product: '钢化玻璃绝缘子 U120B', countries: ['MY'] },
      analysis: { priorityCountries: [{ countryCode: 'MY', score: 90 }] },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      evidence: [],
    });
    await repository.createDiscoveryJob(p, {
      companyId: company.id,
      marketAnalysisId: analysis.id,
      mode: 'ICP',
      criteria: { product: '钢化玻璃绝缘子 U120B', countries: ['MY'] },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      leads: [
        {
          legalName: 'VoltGrid Power Sdn Bhd',
          domain: 'voltgrid.com.my',
          countryCode: 'MY',
          buyerType: 'Utility',
          fitScore: 90,
          intentScore: 70,
          reachabilityScore: 60,
          dedupeKey: 'my:voltgridpower',
          profile: { sourceQuality: { identity: 'SOURCE_CHECKED' } },
          evidence: [],
          contacts: [],
        },
      ],
    });

    await saveAutopilotPolicy(repository, p as never, company.id, { enabled: true, autonomyLevel: 'L0_ADVISORY' });
    const observe = await runOnceAndWait(app, user.token, company.id);
    expect(observe.summary).toMatchObject({ autoImported: 0, queuedForApproval: 0, autoSent: 0 });
    expect(await repository.openDrafts(p as never, company.id)).toHaveLength(0);
    // enabled 闸纪律（BE-00）：未启用托管的企业手动巡检不再自动入池——先启用托管再巡检
    await saveAutopilotPolicy(repository, p as never, company.id, { enabled: true, mode: 'SUPERVISED_BATCH' });

    const c1 = await runOnceAndWait(app, user.token, company.id);
    expect(c1.summary.autoEnriched).toBe(1);
    expect(c1.summary.autoImported).toBe(1);
    expect(c1.summary.sequencesAdvanced).toBe(1);
    expect(c1.summary.queuedForApproval).toBe(1);
    expect(c1.dashboard.pendingApprovals).toHaveLength(1);
    expect(c1.dashboard.pendingApprovals[0].toEmail).toBe('ahmad@voltgrid.com.my');
    expect(c1.dashboard.pendingApprovals[0].kind).toBe('OUTREACH_FIRST');

    // 5. 一键放行批示包 → 真实走 mock SMTP 发出并推进多步序列到第 1 步
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/approvals/decide`,
      headers: auth(user.token),
      payload: { ids: [c1.dashboard.pendingApprovals[0].id], decision: 'APPROVE' },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json().result.executed).toBe(1);
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0]!.to).toBe('ahmad@voltgrid.com.my');
    expect(approveRes.json().dashboard.sequences.active).toBe(1);
    expect(approveRes.json().dashboard.sentToday).toBe(1);

    // 6. 模拟客户通过 IMAP 回复明确询盘（RFQ 2000 pcs U120B CIF Port Klang）→ 触发 L3 红线批示 + 确定性报价预填 + 企微秒推
    inboxQueue = [
      {
        uid: 101,
        messageId: 'rfq-001@voltgrid.com.my',
        fromAddress: 'ahmad@voltgrid.com.my',
        subject: 'RFQ for 2,000 pcs U120B',
        text: 'Thanks for reaching out. Please send quotation for 2,000 pcs U120B CIF Port Klang.',
        receivedAt: new Date().toISOString(),
      },
    ];
    const c2 = await runOnceAndWait(app, user.token, company.id);
    expect(c2.summary.syncedInbound).toBe(1);
    expect(c2.summary.classifiedIntents.RFQ_INQUIRY).toBe(1);
    expect(c2.summary.redlineAlerts).toBe(1);
    const rfqItem = c2.dashboard.pendingApprovals.find((a: { kind: string }) => a.kind === 'RFQ_RESPONSE');
    expect(rfqItem).toBeTruthy();
    expect(rfqItem.riskTier).toBe('L3_REDLINE');
    // 12 / (1 - 0.2) = 15.00 * 2000 = 30000.00 USD
    expect(rfqItem.prefillQuote.estimatedTotal).toBe('30000.00');
    expect(webhookPayloads.length).toBeGreaterThanOrEqual(1);
    expect(webhookPayloads[0]!.body).toContain('VoltGrid Power Sdn Bhd');
    // 序列应因客户回复自动中止
    expect(c2.dashboard.sequences.replied).toBe(1);

    // 7. 正式报价单证 PDF 下载端点验收
    const customer = (await repository.listCustomers(p, company.id))[0]!;
    const qInput = tradeCore.demo();
    qInput.customerId = customer.id;
    qInput.simulation = false;
    const quoteRes = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
      payload: qInput,
    });
    expect(quoteRes.statusCode).toBe(201);
    const versionId = quoteRes.json().version.id;
    const docRes = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations/${versionId}/documents`,
      headers: auth(user.token),
      payload: { type: 'QUOTATION' },
    });
    expect(docRes.statusCode).toBe(200);
    const docId = docRes.json().document.id;
    const pdfRes = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/quotations/${versionId}/documents/${docId}/pdf`,
      headers: auth(user.token),
    });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(pdfRes.rawPayload.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    // 8. 跨租户隔离验收：他租户访问一律 404
    const cross1 = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/autopilot/dashboard`,
      headers: auth(otherUser.token),
    });
    expect(cross1.statusCode).toBe(404);
    const cross2 = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/quotations/${versionId}/documents/${docId}/pdf`,
      headers: auth(otherUser.token),
    });
    expect(cross2.statusCode).toBe(404);

    // 9. 模拟硬退信达到阈值触发发信熔断并验证重置恢复
    const storedSmtp = (await repository.listWorkspaceRecords(p, company.id, 'SMTP_MAILBOX', 'primary'))[0]!;
    await repository.updateWorkspaceRecord(p, company.id, 'SMTP_MAILBOX', 'primary', {
      ...storedSmtp.data,
      recentSentCount: 10,
      recentBounceCount: 0,
    });
    inboxQueue = [
      {
        uid: 102,
        messageId: 'dsn-001@voltgrid.com.my',
        fromAddress: 'ahmad@voltgrid.com.my',
        subject: 'Delivery Status Notification (Failure)',
        text: '550 5.1.1 user unknown - permanent error',
        receivedAt: new Date(Date.now() + 1000).toISOString(),
      },
    ];
    const cycle3 = await runOnceAndWait(app, user.token, company.id).then((r) => Object.assign(r, { json: () => r }));
    expect(cycle3.statusCode).toBe(200);
    expect(cycle3.json().summary.classifiedIntents.HARD_BOUNCE).toBe(1);
    expect(cycle3.json().dashboard.circuitOpen).toBe(true);

    const resetRes = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/reset-circuit`,
      headers: auth(user.token),
      payload: {},
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().mailbox.circuitOpen).toBe(false);

    await app.close();
  });

  it('零外贸经验纯对话全流程：一键确认资料 → 录入底价 → 开启自动托管 → 巡检 → 查看待拍板 → 一键放行（全量 AI2UI 校验）', async () => {
    const sentMails: SmtpSendRequest[] = [];
    const mockSmtp: SmtpTransport = {
      async verify() {
        return;
      },
      async send(req) {
        sentMails.push(req);
        return { messageId: `chat-sent-${sentMails.length}@factory.com` };
      },
    };
    const mockEnrichment = {
      async enrichDomain(domain: string) {
        if (domain === 'nordicgrid.de') {
          return [
            {
              fullName: 'Klaus Weber',
              jobTitle: 'Head of Procurement',
              email: 'weber@nordicgrid.de',
              source: 'APOLLO' as const,
              verified: true,
            },
          ];
        }
        return [];
      },
    };

    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-encryption-key-for-chat-e2e-32b' }),
      repository,
      seedAnboDemo: false,
      smtpTransport: mockSmtp,
      enrichmentClient: mockEnrichment,
    });

    const user = await registerUser(app, 'novice@factory.test');
    const p = principalOf(user);
    const company = await repository.createCompany(p, { legalName: '智造电气有限公司', displayName: '智造电气' });
    const srcText = '智造电气专业生产钢化玻璃绝缘子 U120B，用于 220kV 输电线路，具备完整 IEC 试验报告。';
    const src = await repository.createSource(
      p,
      {
        companyId: company.id,
        kind: 'brochure',
        title: '产品简介.pdf',
        mimeType: 'application/pdf',
        sha256: 'b'.repeat(64),
        extractedText: srcText,
      },
      [srcText],
    );
    await repository.createProfile(p, {
      companyId: company.id,
      profile: { summary: '绝缘子工厂' },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      claims: [
        {
          category: 'CORE_PRODUCT',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '主营钢化玻璃绝缘子 U120B',
          confidence: 0.95,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '专业生产钢化玻璃绝缘子 U120B',
          status: 'DRAFT',
        },
        {
          category: 'APPLICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '用于 220kV 输电线路',
          confidence: 0.91,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '用于 220kV 输电线路',
          status: 'DRAFT',
        },
      ],
    });

    // 绑定好企业邮箱（模拟已选预设保存过一次邮箱）
    const mailRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/smtp-mailbox`,
      headers: auth(user.token),
      payload: {
        displayName: 'Zhizao Export',
        senderEmail: 'sales@zhizao.com',
        smtpHost: 'smtp.qiye.aliyun.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'sales@zhizao.com',
        smtpPassword: 'app-password',
        enabled: true,
      },
    });
    expect(mailRes.statusCode).toBe(200);

    // 预置一条候选买家，验证对话巡检后自动补全邮箱并进入今日批示包
    const { analysis } = await repository.createMarketAnalysis(p, {
      companyId: company.id,
      scope: { product: '钢化玻璃绝缘子 U120B', countries: ['DE'] },
      analysis: { priorityCountries: [{ countryCode: 'DE', score: 92 }] },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      evidence: [],
    });
    await repository.createDiscoveryJob(p, {
      companyId: company.id,
      marketAnalysisId: analysis.id,
      mode: 'ICP',
      criteria: { product: '钢化玻璃绝缘子 U120B', countries: ['DE'] },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      leads: [
        {
          legalName: 'NordicGrid GmbH',
          domain: 'nordicgrid.de',
          countryCode: 'DE',
          buyerType: 'Grid Utility',
          fitScore: 91,
          intentScore: 72,
          reachabilityScore: 65,
          dedupeKey: 'de:nordicgrid',
          profile: { sourceQuality: { identity: 'SOURCE_CHECKED' } },
          evidence: [],
          contacts: [],
        },
      ],
    });

    const threadRes = await app.inject({
      method: 'POST',
      url: '/api/v1/threads',
      headers: auth(user.token),
      payload: { companyId: company.id, title: '零基础外贸对话' },
    });
    expect(threadRes.statusCode).toBe(201);
    const threadId = threadRes.json().thread.id as string;

    // 辅助函数：发送一条对话消息，如遇审批自动批准，等待回合完成并返回线程全量事件
    const chatTurn = async (content: string, expectApproval = false) => {
      const sendRes = await app.inject({
        method: 'POST',
        url: `/api/v1/threads/${threadId}/messages`,
        headers: auth(user.token),
        payload: { content },
      });
      expect(sendRes.statusCode).toBe(202);
      const runId = sendRes.json().run.id as string;
      const first = await app.runtime.waitForRun(runId, {
        timeoutMs: 4000,
        until: ['waiting_approval', 'completed', 'failed', 'cancelled'],
      });
      if (expectApproval) {
        expect(first.status).toBe('waiting_approval');
        const pending = await app.runtime.listPendingApprovals(threadId);
        expect(pending.length).toBeGreaterThanOrEqual(1);
        const decRes = await app.inject({
          method: 'POST',
          url: `/api/v1/approvals/${pending[0]!.id}/decision`,
          headers: auth(user.token),
          payload: { decision: 'approved' },
        });
        expect(decRes.statusCode).toBe(200);
        const finalRun = await app.runtime.waitForRun(runId, { timeoutMs: 4000 });
        expect(finalRun.status).toBe('completed');
      } else {
        expect(first.status).toBe('completed');
      }
      const evRes = await app.inject({
        method: 'GET',
        url: `/api/v1/threads/${threadId}/events`,
        headers: auth(user.token),
      });
      expect(evRes.statusCode).toBe(200);
      return evRes.json().events as Array<{ type: string; runId?: string; payload: Record<string, unknown> }>;
    };

    // 第 1 步：对话一键确认企业资料
    await chatTurn('帮我一键确认企业资料', true);
    const claimsAfter = await repository.listCompanyClaims(p, company.id);
    expect(claimsAfter.every((c) => c.status === 'APPROVED')).toBe(true);

    // 第 2 步：对话录入产品出厂底价，再查价目表
    await chatTurn('帮我录入底价：钢化玻璃绝缘子 U120B 出厂价 12.5 美元，起订量 500 件，毛利 20%', true);
    expect(await getPriceCatalog(repository, p, company.id)).toContainEqual(
      expect.objectContaining({ productName: '钢化玻璃绝缘子 U120B', currency: 'USD', moq: 500, unit: 'pcs', exwUnitPrice: '12.5' }),
    );
    const eventsAfterCatalog = await chatTurn('查看基础出厂价目表', false);
    expect(
      eventsAfterCatalog.some((e) => e.type === 'ui_block' && (e.payload['block'] as { component?: string })?.component === 'DataTable'),
    ).toBe(true);

    // 第 3 步：对话开启自动托管（稳健批示，每天 25 封）
    await chatTurn('帮我开启自动托管，采用稳健批示模式，每天最多发 25 封', true);
    const policyRes = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/autopilot/policy`,
      headers: auth(user.token),
    });
    expect(policyRes.json().policy.enabled).toBe(true);
    expect(policyRes.json().policy.autonomyLevel).toBe('L1_DRAFT_REVIEW');
    expect(policyRes.json().policy.dailySendCap).toBe(25);

    // 第 4 步：对话立即巡检 → 自动补全 NordicGrid GmbH 邮箱并入批示包
    await chatTurn('立即执行一轮外贸托管巡检', true);

    // 第 5 步：对话查看今日托管进展和待拍板邮件 → 返回 MetricRow + DataTable
    const eventsStatus = await chatTurn('查看今日托管进展和待拍板邮件', false);
    const statusBlocks = eventsStatus
      .filter((e) => e.type === 'ui_block')
      .map((e) => e.payload['block'] as { component?: string; props?: Record<string, unknown> });
    expect(statusBlocks.some((b) => b.component === 'MetricRow')).toBe(true);
    expect(statusBlocks.some((b) => b.component === 'DataTable' && String(b.props?.['title'] ?? '').includes('今日待拍板清单'))).toBe(true);

    // 未确认市场和交付价值的客户须单独确认，对话一键放行不得越过。
    const allEvents = await chatTurn('帮我一键放行今天的常规开发信', true);
    expect(sentMails).toHaveLength(0);
    const base = '/api/v1/companies/' + company.id + '/autopilot';
    const dashboard = (await app.inject({ method: 'GET', url: base + '/dashboard', headers: auth(user.token) })).json();
    expect(dashboard.pendingApprovals[0].riskTier).toBe('L3_REDLINE');
    const single = await app.inject({
      method: 'POST',
      url: base + '/approvals/decide',
      headers: auth(user.token),
      payload: { decision: 'APPROVE', ids: [dashboard.pendingApprovals[0].id] },
    });
    expect(single.statusCode).toBe(200);
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0]!.to).toBe('weber@nordicgrid.de');

    // 第 7 步：严格 AI2UI 回归校验 —— 本线程产出的所有 ui_block 全部通过服务端权威 validateUiBlock，且零 error 事件
    const errorEvents = allEvents.filter((e) => e.type === 'error');
    expect(errorEvents).toEqual([]);
    const uiBlocks = allEvents.filter((e) => e.type === 'ui_block').map((e) => e.payload['block']);
    expect(uiBlocks.length).toBeGreaterThanOrEqual(8);
    for (const block of uiBlocks) {
      expect(validateUiBlock(block)).toEqual({ ok: true });
    }

    await app.close();
  });

  it('全链路业务逻辑回归：MIME/DSN解析、统一SMTP收发、幂等分诊、断邮补发、驳回解冻、全自动时区顺延、24轮永续续签与报价直发', async () => {
    // 1. MIME 多段正文 + RFC2047 主题 + In-Reply-To 线程头 + mailer-daemon DSN 退信解析
    const threadedMime = buildMimeMessage(
      {
        host: 'smtp.example.com',
        port: 465,
        secure: true,
        user: 'sales@factory.com',
        password: 'pw',
        from: 'sales@factory.com',
        to: 'buyer@client.de',
        subject: 'Re: Inquiry',
        body: 'Follow-up content',
        inReplyTo: 'orig-1@client.de',
        references: ['root-0@factory.com', 'orig-1@client.de'],
      },
      'reply-2@factory.com',
    );
    expect(threadedMime).toContain('In-Reply-To: <orig-1@client.de>');
    expect(threadedMime).toContain('References: <root-0@factory.com> <orig-1@client.de>');

    const b64Body = Buffer.from('Please quote 1,000 pcs U120B CIF Hamburg. 请报价', 'utf8').toString('base64');
    const encodedSubj = `=?UTF-8?B?${Buffer.from('询盘：U120B 绝缘子', 'utf8').toString('base64')}?=`;
    const rawMultipart = [
      `From: Buyer <buyer@client.de>`,
      `Subject: ${encodedSubj}`,
      `Message-ID: <mp-01@client.de>`,
      `Content-Type: multipart/alternative; boundary="bnd123"`,
      ``,
      `--bnd123`,
      `Content-Type: text/plain; charset="UTF-8"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      b64Body,
      `--bnd123--`,
    ].join('\r\n');
    const parsedMp = parseRawImapMessage(1, rawMultipart);
    expect(parsedMp?.subject).toBe('询盘：U120B 绝缘子');
    expect(parsedMp?.text).toContain('Please quote 1,000 pcs U120B CIF Hamburg. 请报价');

    const rawDsn = [
      `From: Mail Delivery Subsystem <mailer-daemon@mx.example.com>`,
      `Subject: Delivery Status Notification (Failure)`,
      `Message-ID: <dsn-99@mx.example.com>`,
      `Content-Type: multipart/report; report-type=delivery-status; boundary="dsn-bnd"`,
      ``,
      `--dsn-bnd`,
      `Content-Type: text/plain`,
      ``,
      `550 5.1.1 user unknown`,
      `--dsn-bnd`,
      `Content-Type: message/delivery-status`,
      ``,
      `Final-Recipient: rfc822; broken@client.de`,
      `Status: 5.1.1`,
      `--dsn-bnd--`,
    ].join('\r\n');
    const parsedDsn = parseRawImapMessage(2, rawDsn);
    expect(parsedDsn?.isBounce).toBe(true);
    expect(parsedDsn?.bounceRecipient).toBe('broken@client.de');

    // 2. 服务端完整集成验证
    const sentMails: SmtpSendRequest[] = [];
    let inboxQueue: ImapFetchedMail[] = [];
    const mockSmtp: SmtpTransport = {
      async verify() {
        return;
      },
      async send(req) {
        sentMails.push(req);
        return { messageId: `unified-${sentMails.length}@factory.com` };
      },
    };
    const mockImap: ImapTransport = {
      async fetchNew({ sinceUid }) {
        const fresh = inboxQueue.filter((m) => m.uid > sinceUid);
        const lastUid = fresh.reduce((max, m) => Math.max(max, m.uid), sinceUid);
        return { messages: fresh, lastUid };
      },
    };

    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-key-comprehensive-fix-32bytes!' }),
      repository,
      seedAnboDemo: false,
      smtpTransport: mockSmtp,
      imapTransport: mockImap,
    });
    const user = await registerUser(app, 'audit-fix@anbo.test');
    const p = principalOf(user);
    const company = await repository.createCompany(p, { legalName: '安玻测试制造', displayName: '安玻制造' });
    const srcText = '安玻制造主营钢化玻璃绝缘子 U120B，专用于 220kV 高压电网输电线路。';
    const src = await repository.createSource(
      p,
      {
        companyId: company.id,
        kind: 'brochure',
        title: '手册.pdf',
        mimeType: 'application/pdf',
        sha256: 'c'.repeat(64),
        extractedText: srcText,
      },
      [srcText],
    );
    const { claims } = await repository.createProfile(p, {
      companyId: company.id,
      profile: { summary: '绝缘子工厂' },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      claims: [
        {
          category: 'CORE_PRODUCT',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '主营钢化玻璃绝缘子 U120B',
          confidence: 0.95,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '主营钢化玻璃绝缘子 U120B',
          status: 'DRAFT',
        },
        {
          category: 'APPLICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '专用于 220kV 高压电网输电线路',
          confidence: 0.92,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: '专用于 220kV 高压电网输电线路',
          status: 'DRAFT',
        },
      ],
    });

    // 2a. 信任倒置：用途事实带原文依据即计入内部就绪（DRAFT 即可）——核准不再门控研究管线，
    // 只核准产品时 profileReady 已为 true；核准动作本身影响的是对外承诺级使用
    const partialQuick = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/profile/quick-confirm`,
      headers: auth(user.token),
      payload: { approveClaimIds: [claims[0]!.id] },
    });
    expect(partialQuick.statusCode).toBe(200);
    expect(partialQuick.json().profileReady).toBe(true);
    expect(partialQuick.json().missingGuidance).toBeNull();

    // 核准用途事实（承诺级升格）后就绪保持，批量核准机制照常记账
    const fullQuick = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/profile/quick-confirm`,
      headers: auth(user.token),
      payload: { approveClaimIds: [claims[1]!.id] },
    });
    expect(fullQuick.json().profileReady).toBe(true);
    expect(fullQuick.json().approved).toBe(1);

    // 建立两位客户：客户 A 用于测试「未绑邮箱先批示→绑邮箱后自动补发→驳回解冻→退订落黑名单」，客户 B 用于测试「mailer-daemon 退信幂等+统一 SMTP 预览发送+报价直发」
    const { analysis } = await repository.createMarketAnalysis(p, {
      companyId: company.id,
      scope: { product: '钢化玻璃绝缘子 U120B', countries: ['DE'] },
      analysis: { priorityCountries: [{ countryCode: 'DE', score: 90 }] },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      evidence: [],
    });
    const { job, leads } = await repository.createDiscoveryJob(p, {
      companyId: company.id,
      marketAnalysisId: analysis.id,
      mode: 'ICP',
      criteria: { product: '钢化玻璃绝缘子 U120B', countries: ['DE'] },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      leads: [
        {
          legalName: 'Alpha Grid GmbH',
          domain: 'alphagrid.de',
          countryCode: 'DE',
          buyerType: 'Utility',
          fitScore: 90,
          intentScore: 70,
          reachabilityScore: 80,
          dedupeKey: 'de:alphagrid',
          profile: { sourceQuality: { identity: 'SOURCE_CHECKED' } },
          evidence: [],
          contacts: [
            {
              fullName: 'Hans',
              jobTitle: 'Buyer',
              email: 'hans@alphagrid.de',
              verificationStatus: 'VERIFIED',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
            },
          ],
        },
        {
          legalName: 'Beta Power GmbH',
          domain: 'betapower.de',
          countryCode: 'DE',
          buyerType: 'Utility',
          fitScore: 88,
          intentScore: 68,
          reachabilityScore: 80,
          dedupeKey: 'de:betapower',
          profile: { sourceQuality: { identity: 'SOURCE_CHECKED' } },
          evidence: [],
          contacts: [
            {
              fullName: 'Greta',
              jobTitle: 'Director',
              email: 'greta@betapower.de',
              verificationStatus: 'VERIFIED',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
            },
          ],
        },
      ],
    });

    // 2b. 未绑邮箱时先巡检 → 两位客户自动入池并进入待批示；批准 Alpha（变为 APPROVED）、驳回 Beta（作废底层草稿解冻）
    // enabled 闸纪律（BE-00）：先启用托管，手动巡检才执行自动入池
    await saveAutopilotPolicy(repository, p as never, company.id, { enabled: true, mode: 'SUPERVISED_BATCH' });
    const r1 = await runOnceAndWait(app, user.token, company.id).then((r) => Object.assign(r, { json: () => r }));
    expect(r1.statusCode).toBe(200);
    const pending1 = r1.json().dashboard.pendingApprovals as Array<{
      id: string;
      customerName: string;
      draftId: string;
      customerId: string;
    }>;
    expect(pending1).toHaveLength(2);
    const alphaItem = pending1.find((x) => x.customerName === 'Alpha Grid GmbH')!;
    const betaItem = pending1.find((x) => x.customerName === 'Beta Power GmbH')!;

    // 确认联系人已同步写入客户档案（修复 #12）
    const alphaCust = await repository.getCustomer(p, alphaItem.customerId);
    expect(alphaCust?.contacts.length).toBeGreaterThanOrEqual(1);

    // 批准 Alpha（尚无邮箱 → APPROVED）
    const appAlpha = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/approvals/decide`,
      headers: auth(user.token),
      payload: { ids: [alphaItem.id], decision: 'APPROVE' },
    });
    expect(appAlpha.json().result.approved).toBe(1);
    expect(appAlpha.json().result.executed).toBe(0);

    // 驳回 Beta → 底层草稿必须转为 SUPERSEDED，不再滞留 openDrafts（修复 #7）
    const rejBeta = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/approvals/decide`,
      headers: auth(user.token),
      payload: { ids: [betaItem.id], decision: 'REJECT', reason: '话术需调整' },
    });
    expect(rejBeta.json().result.rejected).toBe(1);
    const betaDraftAfterReject = await repository.getOutreachDraft(p, betaItem.draftId);
    expect(betaDraftAfterReject?.status).toBe('SUPERSEDED');

    // 2c. 绑定通用 SMTP/IMAP 邮箱后，统一 /email-connection/automation 立即识别为已连接，且下轮巡检自动补发 APPROVED 的 Alpha（修复 #2 & #4）
    await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/smtp-mailbox`,
      headers: auth(user.token),
      payload: {
        displayName: 'Anbo Sales',
        senderEmail: 'sales@anbo.test',
        smtpHost: 'smtp.qiye.aliyun.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'sales@anbo.test',
        smtpPassword: 'secret-password',
        imapHost: 'imap.qiye.aliyun.com',
        imapPort: 993,
        imapSecure: true,
        enabled: true,
      },
    });
    const autoState = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/email-connection/automation`,
      headers: auth(user.token),
    });
    expect(autoState.statusCode).toBe(200);
    expect(autoState.json().connected).toBe(true);
    expect(autoState.json().transport).toBe('SMTP');

    const r2 = await runOnceAndWait(app, user.token, company.id).then((r) => Object.assign(r, { json: () => r }));
    expect(r2.statusCode).toBe(200);
    // Alpha 已从 APPROVED 队列自动补发，且 Beta 因草稿已解冻被重新起草进入待批示
    expect(sentMails.some((m) => m.to === 'hans@alphagrid.de')).toBe(true);
    expect(r2.json().dashboard.sequences.active).toBe(1);

    // 2d. /inbox 传统邮件预览与发信接口对通用 SMTP 直接可用（无需 Zoho，修复 #2）
    const betaNewItem = (r2.json().dashboard.pendingApprovals as Array<{ customerName: string; draftId: string }>).find(
      (x) => x.customerName === 'Beta Power GmbH',
    )!;
    expect(betaNewItem).toBeTruthy();
    await repository.transitionOutreachDraft(p, betaNewItem.draftId, 'DRAFT', 'REVIEWED');
    const previewRes = await app.inject({
      method: 'GET',
      url: `/api/v1/outreach-drafts/${betaNewItem.draftId}/email-preview`,
      headers: auth(user.token),
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.json().from).toBe('sales@anbo.test');
    const emergency = { url: '/api/v1/emergency-stop', headers: auth(user.token) };
    expect((await app.inject({ ...emergency, method: 'POST' })).statusCode).toBe(200);
    const count = sentMails.length;
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/outreach-drafts/' + betaNewItem.draftId + '/send-email',
      headers: auth(user.token),
      payload: previewRes.json(),
    });
    expect(blocked.statusCode).toBe(423);
    expect(sentMails).toHaveLength(count);
    expect((await app.inject({ ...emergency, method: 'DELETE' })).statusCode).toBe(200);
    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/v1/outreach-drafts/${betaNewItem.draftId}/send-email`,
      headers: auth(user.token),
      payload: previewRes.json(),
    });
    expect(sendRes.statusCode).toBe(200);
    expect(sendRes.json().provider).toBe('SMTP');
    const dispatch = (await repository.listWorkspaceRecords(p, company.id, 'DISPATCH', betaNewItem.draftId))[0]?.data;
    expect((dispatch?.['sales'] as { route?: string } | undefined)?.route).toBeTruthy();

    // 2e. mailer-daemon 退信通过 IMAP 精准匹配 Beta，且连跑 3 轮巡检退信仅记 1 次（修复 #2 & #3）
    inboxQueue = [
      {
        uid: 501,
        messageId: 'dsn-beta-1@mx.de',
        fromAddress: 'mailer-daemon@mx.de',
        subject: 'Delivery Status Notification (Failure)',
        text: '550 5.1.1 user unknown',
        receivedAt: new Date().toISOString(),
        isBounce: true,
        bounceRecipient: 'greta@betapower.de',
      },
      {
        uid: 502,
        messageId: 'optout-alpha-1@alphagrid.de',
        fromAddress: 'hans@alphagrid.de',
        subject: 'Re: Inquiry',
        text: 'Please unsubscribe me and do not contact us anymore.',
        receivedAt: new Date().toISOString(),
      },
    ];
    await runOnceAndWait(app, user.token, company.id);
    await runOnceAndWait(app, user.token, company.id);
    await runOnceAndWait(app, user.token, company.id);

    const smtpAfterBounce = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/smtp-mailbox`,
      headers: auth(user.token),
    });
    expect(smtpAfterBounce.json().mailbox.recentBounceCount).toBe(1);

    // Alpha 退订后必须写入全局 CONTACT_PREFERENCE 停联黑名单（修复 #3）
    const policies = await contactPolicies(repository, p, company.id);
    expect(policies.blocked.has(alphaItem.customerId)).toBe(true);

    // 2f. 正式报价单通过统一企业邮箱直发给客户（需未停联客户 Beta，修复 #8）
    const qInput = tradeCore.demo();
    qInput.customerId = betaItem.customerId;
    qInput.simulation = false;
    const qCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
      payload: qInput,
    });
    expect(qCreate.statusCode).toBe(201);
    const qSend = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations/${qCreate.json().version.id}/send-email`,
      headers: auth(user.token),
      payload: { note: 'Attached is our best offer.' },
    });
    expect(qSend.statusCode).toBe(200);
    expect(qSend.json().sent).toBe(true);
    expect(qSend.json().toEmail).toBe('greta@betapower.de');
    // 发送给 Beta 的第二封报价邮件必须带有 In-Reply-To 线程头（修复 #10）
    const quoteMail = sentMails.at(-1)!;
    expect(quoteMail.inReplyTo).toBeTruthy();

    // 2f-2. 验证 OOO 休假回复只处理一次并转为 NURTURING，到期后序列自动恢复推进（修复 #3）
    const gammaLead = await repository.createDiscoveryJob(p, {
      companyId: company.id,
      marketAnalysisId: analysis.id,
      mode: 'ICP',
      criteria: { product: '钢化玻璃绝缘子 U120B', countries: ['US'] },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      leads: [
        {
          legalName: 'Gamma Energy Inc',
          domain: 'gammaenergy.us',
          countryCode: 'US',
          buyerType: 'Utility',
          fitScore: 86,
          intentScore: 66,
          reachabilityScore: 80,
          dedupeKey: 'us:gammaenergy',
          profile: { sourceQuality: { identity: 'SOURCE_CHECKED' } },
          evidence: [],
          contacts: [
            {
              fullName: 'Bob',
              jobTitle: 'Buyer',
              email: 'bob@gammaenergy.us',
              verificationStatus: 'VERIFIED',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
            },
          ],
        },
      ],
    });
    const rGamma1 = await runOnceAndWait(app, user.token, company.id).then((r) => Object.assign(r, { json: () => r }));
    const gammaPending = (
      rGamma1.json().dashboard.pendingApprovals as Array<{ id: string; customerName: string; customerId: string }>
    ).find((x) => x.customerName === 'Gamma Energy Inc')!;
    expect(gammaPending).toBeTruthy();
    // 放行 Gamma 第 1 封
    await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/approvals/decide`,
      headers: auth(user.token),
      payload: { ids: [gammaPending.id], decision: 'APPROVE' },
    });
    // Gamma 发回 OOO 休假回复（返工日设为过去以便测试立即到期恢复）
    inboxQueue = [
      {
        uid: 601,
        messageId: 'ooo-gamma-1@gammaenergy.us',
        fromAddress: 'bob@gammaenergy.us',
        subject: 'Automatic reply: Out of office',
        text: 'I am out of the office until 2020-01-01.',
        receivedAt: new Date().toISOString(),
      },
    ];
    const rOoo1 = await runOnceAndWait(app, user.token, company.id).then((r) => Object.assign(r, { json: () => r }));
    expect(rOoo1.json().summary.classifiedIntents.OOO_AUTO_REPLY).toBe(1);
    const gammaConv = await repository.getCustomerConversation(p, gammaPending.customerId);
    expect(gammaConv?.state).toBe('NURTURING');
    // 因为返工日已过且会话已离开 NEEDS_REPLY，Gamma 的序列第 2 步自动恢复进入批示包，且不会再次重复分类 OOO
    const gammaStep2 = (rOoo1.json().dashboard.pendingApprovals as Array<{ id: string; customerId: string; sequenceStep?: number }>).find(
      (x) => x.customerId === gammaPending.customerId && x.sequenceStep === 2,
    );
    expect(gammaStep2).toBeTruthy();
    const approvalDetailRes = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/autopilot/approvals/${gammaStep2!.id}`,
      headers: auth(user.token),
    });
    expect(approvalDetailRes.statusCode).toBe(200);
    expect(approvalDetailRes.json().item.id).toBe(gammaStep2!.id);
    expect(gammaLead.job.id).toBeTruthy();

    // 2g. 持久化工作流满 24 轮后自动 continue-as-new 续签，永不静默停摆（修复 #1）
    const chainedCalls: Array<{ round: number; activation: string }> = [];
    const runner = new MemoryWorkflowRunner();
    const policySaved = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/autopilot/policy`,
      headers: auth(user.token),
      payload: { enabled: true, mode: 'SUPERVISED_BATCH', dailySendCap: 20 },
    });
    const activation = policySaved.json().policy.activation as string;
    runner.register(
      defineAutopilotWorkflow({
        env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-key-comprehensive-fix-32bytes!' }),
        repository,
        modelGateway: new (await import('@firefly/domain')).FakeModelGateway(),
        smtpTransport: mockSmtp,
        imapTransport: mockImap,
        scheduleNextAutopilotChunk: async (_pr, nextInput) => {
          chainedCalls.push({ round: nextInput.round, activation: nextInput.activation });
        },
      }),
    );
    const wfStart = await runner.startWorkflow(
      AUTOPILOT_WORKFLOW,
      { companyId: company.id, userId: p.userId, activation, round: 0 },
      { tenantId: p.tenantId },
    );
    // 等待内存执行器跑完 24 轮（MemoryWorkflowRunner.sleep 为空操作，毫秒级完成）
    for (let i = 0; i < 40; i++) {
      const snap = await runner.queryRun(wfStart.runId);
      if (snap.status === 'completed' || snap.status === 'failed') {
        expect(snap.status).toBe('completed');
        expect((snap.output as { chained?: boolean; nextRound?: number }).chained).toBe(true);
        expect((snap.output as { nextRound?: number }).nextRound).toBe(24);
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(chainedCalls).toEqual([{ round: 24, activation }]);

    // 避免未使用变量告警
    expect(job.id).toBeTruthy();
    expect(leads.length).toBe(2);

    await app.close();
  });

  it('生产托管五大加固闭环：多语言合规退订尾注 + 域名DNS防进垃圾箱体检 + 多发件箱轮询与防封节拍 + 陌生冷询盘自动建档 + 角色邮箱兜底 + 报价后自动跟进', async () => {
    // A. 多语言合规退订尾注幂等性 + 索样意图识别
    const enOnce = appendComplianceFooter('Hello, we manufacture U120B glass insulators.', 'en');
    expect(enOnce).toContain('reply "stop"');
    expect(appendComplianceFooter(enOnce, 'en')).toBe(enOnce);
    const zhOnce = appendComplianceFooter('您好，我们是高压绝缘子工厂。', 'zh');
    expect(zhOnce).toContain('退订');
    expect(appendComplianceFooter(zhOnce, 'zh')).toBe(zhOnce);
    const esOnce = appendComplianceFooter('Hola, somos fabricantes.', 'es');
    expect(esOnce).toContain('baja');
    expect(appendComplianceFooter(esOnce, 'es')).toBe(esOnce);
    const deOnce = appendComplianceFooter('Guten Tag, wir liefern Isolatoren.', 'de');
    expect(deOnce).toContain('abmelden');
    expect(appendComplianceFooter(deOnce, 'de')).toBe(deOnce);
    const jaOnce = appendComplianceFooter('こんにちは。', 'ja');
    expect(jaOnce).toContain('停止');
    expect(appendComplianceFooter(jaOnce, 'ja')).toBe(jaOnce);

    const sampleRfq = classifyInboundIntent(
      'RFQ & Sample request for U120B\nPlease quote 2000 pcs U120B CIF Hamburg and advise if you can send 2 pcs sample for lab test.',
    );
    expect(sampleRfq.intent).toBe('RFQ_INQUIRY');
    expect(sampleRfq.sampleRequested).toBe(true);

    const sampleCat = classifyInboundIntent(
      'Product catalog and sample\nCould you share your catalog and send us a free sample to evaluate?',
    );
    expect(sampleCat.intent).toBe('CATALOG_INQUIRY');
    expect(sampleCat.sampleRequested).toBe(true);

    // B. 准备完整托管环境（含 mock DNS、mock SMTP/IMAP、mock Enrichment、mock Webhook 与防封发信节拍探针）
    const sentMails: SmtpSendRequest[] = [];
    const pacingDelaysMs: number[] = [];
    const webhookPayloads: Array<{ url: string; body: string }> = [];
    let inboxQueue: ImapFetchedMail[] = [];
    let dnsHealthy = true;

    const mockDns = {
      async resolveMx(domain: string) {
        return dnsHealthy ? [{ exchange: `mx.${domain}`, priority: 10 }] : [];
      },
      async resolveTxt(host: string) {
        if (!dnsHealthy) return [];
        if (host.startsWith('_dmarc.')) return [['v=DMARC1; p=quarantine; rua=mailto:dmarc@anbo.test']];
        if (host.includes('._domainkey.')) return [['v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4']];
        return [['v=spf1 include:spf.qiye.aliyun.com ~all']];
      },
    };
    const mockSmtp: SmtpTransport = {
      async verify() {
        return;
      },
      async send(req) {
        sentMails.push(req);
        return { messageId: `pool-msg-${sentMails.length}@anbo.test` };
      },
    };
    const mockImap: ImapTransport = {
      async fetchNew({ sinceUid }) {
        const fresh = inboxQueue.filter((m) => m.uid > sinceUid);
        const lastUid = fresh.reduce((max, m) => Math.max(max, m.uid), sinceUid);
        return { messages: fresh, lastUid };
      },
    };
    const mockEnrichment = {
      async enrichDomain(domain: string) {
        if (domain === 'midfactory.my') {
          return [
            {
              fullName: 'Purchasing Department',
              jobTitle: 'Purchasing Team',
              email: 'purchasing@midfactory.my',
              source: 'HUNTER' as const,
              verified: true,
              isRoleEmail: true,
            },
          ];
        }
        return [];
      },
    };
    const mockFetch: typeof fetch = async (input, init) => {
      webhookPayloads.push({ url: String(input), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ errcode: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-key-prod-hardening-32bytes!' }),
      repository,
      seedAnboDemo: false,
      emailDns: mockDns,
      smtpTransport: mockSmtp,
      imapTransport: mockImap,
      enrichmentClient: mockEnrichment,
      fetchFn: mockFetch,
      pauseBetweenSends: async (ms) => {
        pacingDelaysMs.push(ms);
      },
    });

    const user = await registerUser(app, 'hardening@anbo.test');
    const p = principalOf(user);
    const company = await repository.createCompany(p, { legalName: '安玻国际电力设备有限公司', displayName: '安玻国际' });
    const srcText = '安玻国际主营钢化玻璃绝缘子 U120B，用于 220kV 高压输电线路，支持样品寄送与 IEC 60383 型式试验。';
    const src = await repository.createSource(
      p,
      {
        companyId: company.id,
        kind: 'brochure',
        title: '产品目录.pdf',
        mimeType: 'application/pdf',
        sha256: 'd'.repeat(64),
        extractedText: srcText,
      },
      [srcText],
    );
    const { claims } = await repository.createProfile(p, {
      companyId: company.id,
      profile: { summary: '高压绝缘子制造商' },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      claims: [
        {
          category: 'CORE_PRODUCT',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '主营钢化玻璃绝缘子 U120B',
          confidence: 0.96,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: srcText,
          status: 'APPROVED',
        },
        {
          category: 'APPLICATION',
          product: '钢化玻璃绝缘子 U120B',
          claimText: '用于 220kV 高压输电线路',
          confidence: 0.95,
          sensitive: false,
          evidenceSourceId: src.id,
          evidenceExcerpt: srcText,
          status: 'APPROVED',
        },
      ],
    });
    expect(claims.length).toBe(2);
    for (const c of claims) await repository.decideClaim(p, c.id, 'APPROVED');

    // 配置主发信邮箱、价目表与企微通知
    await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/smtp-mailbox`,
      headers: auth(user.token),
      payload: {
        displayName: 'Anbo Export 1',
        senderEmail: 'export1@anbo.test',
        smtpHost: 'smtp.qiye.aliyun.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'export1@anbo.test',
        smtpPassword: 'primary-secret-password',
        imapHost: 'imap.qiye.aliyun.com',
        imapPort: 993,
        imapSecure: true,
        enabled: true,
      },
    });
    await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/price-catalog`,
      headers: auth(user.token),
      payload: {
        items: [
          {
            id: 'u120b',
            productName: 'U120B',
            hsCode: '854610',
            currency: 'USD',
            unit: 'pcs',
            exwUnitPrice: '10',
            defaultMarginPct: '20',
            moq: 500,
            leadTime: '20 days',
            paymentTerms: '30% T/T',
            unitsPerPackage: 10,
            packageGrossKg: '20',
            packageNetKg: '18',
            packageCbm: '0.05',
            loadingPort: 'Shanghai',
          },
        ],
      },
    });
    await repository.updateWorkspaceRecord(p, company.id, 'NOTIFICATION_CHANNEL', 'primary', {
      enabled: true,
      provider: 'WECOM',
      webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=hardening',
      notifyOnRfq: true,
      notifyOnCircuitBreak: true,
      notifyDailyDigest: true,
    });

    // C. 通用 SMTP 发信域名 DNS 健康体检（健康 vs 高风险）
    const dnsOk = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/dns-check`,
      headers: auth(user.token),
      payload: {},
    });
    expect(dnsOk.statusCode).toBe(200);
    expect(dnsOk.json().report.domain).toBe('anbo.test');
    expect(dnsOk.json().report.score).toBe('GOOD');
    expect(dnsOk.json().report.checks.every((c: { status: string }) => c.status === 'PASS')).toBe(true);

    dnsHealthy = false;
    const dnsBad = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/dns-check`,
      headers: auth(user.token),
      payload: { domain: 'risk-factory.test' },
    });
    expect(dnsBad.statusCode).toBe(200);
    expect(dnsBad.json().report.score).toBe('RISK');
    expect(dnsBad.json().report.checks.some((c: { code: string; status: string }) => c.code === 'SPF' && c.status === 'FAIL')).toBe(true);
    dnsHealthy = true;

    // D. 配置多发件箱轮询池（新增 2 个备用发件箱，确认密码绝不泄露且看板日上限自动扩容）
    const addPool1 = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/pool`,
      headers: auth(user.token),
      payload: {
        displayName: 'Anbo Export 2',
        senderEmail: 'export2@anbo.test',
        smtpHost: 'smtp.qiye.aliyun.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'export2@anbo.test',
        smtpPassword: 'pool2-secret-password',
        dailyLimit: 30,
        enabled: true,
      },
    });
    expect(addPool1.statusCode).toBe(200);
    expect(addPool1.body).not.toContain('pool2-secret-password');
    const addPool2 = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/pool`,
      headers: auth(user.token),
      payload: {
        displayName: 'Anbo Export 3',
        senderEmail: 'export3@anbo.test',
        smtpHost: 'smtp.qiye.aliyun.com',
        smtpPort: 465,
        smtpSecure: true,
        smtpUser: 'export3@anbo.test',
        smtpPassword: 'pool3-secret-password',
        dailyLimit: 30,
        enabled: true,
      },
    });
    expect(addPool2.statusCode).toBe(200);
    const poolListRes = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/pool`,
      headers: auth(user.token),
    });
    expect(poolListRes.statusCode).toBe(200);
    expect(poolListRes.json().items).toHaveLength(2);

    // 保存托管策略：开启角色邮箱兜底、陌生冷询盘自动建档、报价后自动跟进、每封间隔 60 秒
    const policyRes = await app.inject({
      method: 'PUT',
      url: `/api/v1/companies/${company.id}/autopilot/policy`,
      headers: auth(user.token),
      payload: {
        enabled: true,
        mode: 'SUPERVISED_BATCH',
        warmupEnabled: false,
        respectBuyerWorkHours: false,
        dailySendCap: 30,
        minSendIntervalSec: 60,
        allowRoleEmailFallback: true,
        autoCaptureColdRfq: true,
        autoFollowUpPostQuote: true,
      },
    });
    expect(policyRes.statusCode).toBe(200);
    expect(policyRes.json().policy).toMatchObject({
      allowRoleEmailFallback: true,
      autoCaptureColdRfq: true,
      autoFollowUpPostQuote: true,
      minSendIntervalSec: 60,
    });

    const dashWithPool = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/autopilot/dashboard`,
      headers: auth(user.token),
    });
    // 主箱 30 + 备用箱 30 + 备用箱 30 = 90 封日安全上限
    expect(dashWithPool.json().effectiveDailyCap).toBe(90);

    // E. 准备 3 个待开发买家（其中 1 个是仅角色邮箱 purchasing@midfactory.my，验证角色邮箱兜底入池）
    const { analysis } = await repository.createMarketAnalysis(p, {
      companyId: company.id,
      scope: { product: '钢化玻璃绝缘子 U120B', countries: ['MY', 'DE'] },
      analysis: { priorityCountries: [{ countryCode: 'MY', score: 90 }] },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      evidence: [],
    });
    await repository.createDiscoveryJob(p, {
      companyId: company.id,
      marketAnalysisId: analysis.id,
      mode: 'ICP',
      criteria: { product: '钢化玻璃绝缘子 U120B', countries: ['MY', 'DE'] },
      modelProvider: 'fake',
      modelName: 'fake',
      modelMode: 'live',
      leads: [
        {
          legalName: 'MidFactory Power Sdn Bhd',
          domain: 'midfactory.my',
          countryCode: 'MY',
          buyerType: 'Factory',
          fitScore: 88,
          intentScore: 70,
          reachabilityScore: 60,
          dedupeKey: 'my:midfactory',
          profile: { sourceQuality: { identity: 'SOURCE_CHECKED' } },
          evidence: [],
          contacts: [],
        },
        {
          legalName: 'Rhine Grid GmbH',
          domain: 'rhinegrid.de',
          countryCode: 'DE',
          buyerType: 'Utility',
          fitScore: 90,
          intentScore: 75,
          reachabilityScore: 85,
          dedupeKey: 'de:rhinegrid',
          profile: { sourceQuality: { identity: 'SOURCE_CHECKED' } },
          evidence: [],
          contacts: [
            {
              fullName: 'Lukas Meyer',
              jobTitle: 'Purchasing Manager',
              email: 'lukas@rhinegrid.de',
              verificationStatus: 'VERIFIED',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
            },
          ],
        },
        {
          legalName: 'Elbe Transmission AG',
          domain: 'elbetrans.de',
          countryCode: 'DE',
          buyerType: 'EPC',
          fitScore: 87,
          intentScore: 72,
          reachabilityScore: 82,
          dedupeKey: 'de:elbetrans',
          profile: { sourceQuality: { identity: 'SOURCE_CHECKED' } },
          evidence: [],
          contacts: [
            {
              fullName: 'Anna Klein',
              jobTitle: 'Head of Sourcing',
              email: 'anna@elbetrans.de',
              verificationStatus: 'VERIFIED',
              linkedinUrl: null,
              facebookUrl: null,
              whatsapp: null,
            },
          ],
        },
      ],
    });

    const cycle1 = await runOnceAndWait(app, user.token, company.id).then((r) => Object.assign(r, { json: () => r }));
    expect(cycle1.statusCode).toBe(200);
    expect(cycle1.json().summary.autoEnriched).toBe(1);
    expect(cycle1.json().summary.autoImported).toBe(3);
    const pending3 = cycle1.json().dashboard.pendingApprovals as Array<{ id: string; toEmail: string; customerId: string }>;
    expect(pending3).toHaveLength(3);
    // 校验角色邮箱客户已成功入库并打上「角色邮箱」标签
    const roleCustomer = (await repository.listCustomers(p, company.id)).find((c) => c.domain === 'midfactory.my');
    expect(roleCustomer).toBeTruthy();
    expect(roleCustomer!.tags).toContain('角色邮箱');

    // 混合批次拒绝后逐封确认，验证：
    // 1) 多发件箱均衡轮询（export1 / export2 / export3 各发 1 封！）
    // 2) 发信防封节拍器在 3 封之间调用了 2 次 pauseBetweenSends（每次 >= 60_000ms）
    // 3) 每封邮件正文都自动附带礼貌合规退订尾注
    const decideAll = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/autopilot/approvals/decide`,
      headers: auth(user.token),
      payload: { ids: pending3.map((x) => x.id), decision: 'APPROVE' },
    });
    expect(decideAll.statusCode).toBe(409);
    expect(sentMails).toHaveLength(0);
    for (const entry of pending3) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/companies/' + company.id + '/autopilot/approvals/decide',
        headers: auth(user.token),
        payload: { ids: [entry.id], decision: 'APPROVE' },
      });
      expect(res.json().result.executed).toBe(1);
    }
    expect(sentMails).toHaveLength(3);
    const usedSenders = new Set(sentMails.map((m) => m.from));
    expect(usedSenders).toEqual(new Set(['export1@anbo.test', 'export2@anbo.test', 'export3@anbo.test']));
    expect(pacingDelaysMs).toHaveLength(2);
    expect(pacingDelaysMs.every((ms) => ms >= 45_000 && ms <= 210_000)).toBe(true);
    for (const mail of sentMails) {
      expect(mail.body).toMatch(/reply "stop"|退订/i);
    }

    // 删除其中 1 个备用发件箱
    const firstPoolId = (poolListRes.json().items as Array<{ id: string }>)[0]!.id;
    const delPool = await app.inject({
      method: 'DELETE',
      url: `/api/v1/companies/${company.id}/smtp-mailbox/pool/${firstPoolId}`,
      headers: auth(user.token),
    });
    expect(delPool.statusCode).toBe(200);
    expect(delPool.json().items).toHaveLength(1);

    // F. 陌生买家冷询盘自动建档（同时验证系统营销垃圾邮件被自动过滤不建档）
    inboxQueue = [
      {
        uid: 801,
        messageId: 'cold-rfq-001@newutility.de',
        fromAddress: 'procurement@newutility.de',
        fromName: 'NewUtility Energy GmbH',
        subject: 'RFQ for 3,000 pcs U120B + sample request',
        text: 'Hello Anbo team, we found your U120B glass insulators. Please send formal quotation for 3,000 pcs CIF Hamburg and 2 pcs sample.',
        receivedAt: new Date().toISOString(),
      },
      {
        uid: 802,
        messageId: 'spam-001@promo-mailer.com',
        fromAddress: 'noreply@promo-mailer.com',
        fromName: 'Promo Bot',
        subject: 'Special quotation discount newsletter',
        text: 'Click here to verify your account and subscribe to our quotation tool.',
        receivedAt: new Date().toISOString(),
      },
    ];
    const cycleCold = await runOnceAndWait(app, user.token, company.id).then((r) => Object.assign(r, { json: () => r }));
    expect(cycleCold.statusCode).toBe(200);
    expect(cycleCold.json().summary.syncedInbound).toBe(1);
    expect(cycleCold.json().summary.redlineAlerts).toBe(1);

    const allCustomers = await repository.listCustomers(p, company.id);
    const coldBuyer = allCustomers.find((c) => c.domain === 'newutility.de');
    expect(coldBuyer).toBeTruthy();
    expect(coldBuyer!.countryCode).toBe('DE');
    expect(coldBuyer!.tags).toEqual(expect.arrayContaining(['主动冷询盘', '待核实主体']));
    // 营销 noreply 发件人绝不建档
    expect(allCustomers.find((c) => c.domain === 'promo-mailer.com')).toBeUndefined();

    const coldRfqApproval = (
      cycleCold.json().dashboard.pendingApprovals as Array<{
        kind: string;
        riskTier: string;
        customerId: string;
        prefillQuote?: { estimatedTotal: string } | null;
      }>
    ).find((a) => a.customerId === coldBuyer!.id && a.kind === 'RFQ_RESPONSE');
    expect(coldRfqApproval).toBeTruthy();
    expect(coldRfqApproval!.riskTier).toBe('L3_REDLINE');
    // 10 / (1 - 0.2) = 12.50 * 3000 = 37500.00
    expect(coldRfqApproval!.prefillQuote?.estimatedTotal).toBe('37500.00');
    expect(webhookPayloads.some((w) => w.body.includes(coldBuyer!.legalName))).toBe(true);

    // G. 发出正式报价单后自动开启 D+3 / D+7 / D+14 报价后跟进序列，到期自动起草跟进，买家回复后自动停止
    const qInput = tradeCore.demo();
    qInput.customerId = coldBuyer!.id;
    qInput.simulation = false;
    const qCreate = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations`,
      headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
      payload: qInput,
    });
    expect(qCreate.statusCode).toBe(201);
    const versionId = qCreate.json().version.id as string;
    const coldChannel = (await repository.listCustomerChannels(p, coldBuyer!.id)).find((c) => c.type === 'EMAIL')!;
    expect(coldChannel.verificationStatus).toBe('UNVERIFIED');
    const blockedSend = await app.inject({
      method: 'POST',
      url: '/api/v1/companies/' + company.id + '/quotations/' + versionId + '/send-email',
      headers: auth(user.token),
      payload: {},
    });
    expect(blockedSend.statusCode).toBe(409);
    await repository.createCustomerChannel(p, { ...coldChannel, verificationStatus: 'OPERATOR_CONFIRMED' });
    await repository.updateCustomer(p, coldBuyer!.id, { status: 'ACTIVE' });
    for (const task of await repository.listCustomerTasks(p, coldBuyer!.id)) await repository.decideCustomerTask(p, task.id, 'DONE');
    const qSend = await app.inject({
      method: 'POST',
      url: `/api/v1/companies/${company.id}/quotations/${versionId}/send-email`,
      headers: auth(user.token),
      payload: { note: 'Please find our formal U120B quotation attached.' },
    });
    expect(qSend.statusCode).toBe(200);
    expect(qSend.json().sent).toBe(true);

    // 校验已自动创建 POST_QUOTE 序列（按项目或报价版本区分），且旧待批示 RFQ 已自动结案
    const seqRecs = await repository.listWorkspaceRecords(p, company.id, 'OUTREACH_SEQUENCE', coldBuyer!.id);
    expect(seqRecs).toHaveLength(1);
    expect(seqRecs[0]!.data).toMatchObject({
      stage: 'POST_QUOTE',
      status: 'ACTIVE',
      currentStep: 0,
      maxSteps: 3,
      quoteVersionId: versionId,
    });

    // 把报价跟进到期时间回调到过去，触发巡检自动起草 D+3 报价跟进
    await repository.updateWorkspaceRecord(p, company.id, 'OUTREACH_SEQUENCE', seqRecs[0]!.recordKey, {
      ...seqRecs[0]!.data,
      nextStepAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const quoteConv = await repository.getCustomerConversation(p, coldBuyer!.id);
    expect(quoteConv?.followUpAt).toBeTruthy();
    await repository.updateConversation(p, quoteConv!.id, { followUpAt: new Date(Date.now() - 60_000).toISOString() });
    const cyclePostQuote = await runOnceAndWait(app, user.token, company.id).then((r) => Object.assign(r, { json: () => r }));
    expect(cyclePostQuote.statusCode).toBe(200);
    const postQuoteFollowUp = (
      cyclePostQuote.json().dashboard.pendingApprovals as Array<{
        kind: string;
        customerId: string;
        chineseSummary: string;
        sequenceStep?: number;
      }>
    ).find((a) => a.customerId === coldBuyer!.id && a.kind === 'SEQUENCE_FOLLOWUP');
    expect(postQuoteFollowUp).toBeTruthy();
    expect(postQuoteFollowUp!.chineseSummary).toContain('报价跟进');
    expect(postQuoteFollowUp!.sequenceStep).toBe(1);

    // 回归校验 BUG-5：发正式报价单时应同步自动结案该客户待批示的 ROUTINE_REPLY（原代码误判了不存在的 CATALOG_REPLY/GENERAL_REPLY）
    const routineApprovalId = randomUUID();
    await repository.updateWorkspaceRecord(p, company.id, 'AUTOPILOT_BATCH', routineApprovalId, {
      id: routineApprovalId,
      kind: 'ROUTINE_REPLY',
      riskTier: 'L2_BATCH',
      status: 'PENDING',
      customerId: coldBuyer!.id,
      customerName: coldBuyer!.legalName,
      countryCode: coldBuyer!.countryCode,
      channelId: 'ch-test',
      toEmail: 'buyer@coldgrid.test',
      draftId: 'draft-routine-1',
      draftKind: 'reply',
      subject: 'Catalog follow-up',
      chineseSummary: '常规目录回复待批示',
      createdAt: new Date().toISOString(),
      revision: 1,
    });
    const closedCount = await markCustomerRfqHandledByQuotation(repository, p, company.id, coldBuyer!.id);
    expect(closedCount).toBe(1);
    const updatedApproval = (await repository.listWorkspaceRecords(p, company.id, 'AUTOPILOT_BATCH', routineApprovalId))[0]!;
    expect(updatedApproval.data['status']).toBe('EXECUTED');
    expect(String(updatedApproval.data['chineseSummary'])).toContain('已发正式报价单自动结案');

    await app.close();
  });
});
