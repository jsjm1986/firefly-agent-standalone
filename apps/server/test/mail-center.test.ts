import { randomUUID } from 'node:crypto';
import { assertOutboundAllowed } from '../src/mail/outbound-guard.js';
import { describe, expect, it, vi } from 'vitest';
import { tradeCore } from '@firefly/domain';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { auth, registerUser } from './helpers/app.js';
import type { ImapFetchedMail, ImapTransport, SmtpSendRequest, SmtpTransport } from '../src/mail/smtp-imap.js';
import type { UploadStorage } from '../src/routes/sources.js';
import type { Principal } from '../src/db/types.js';
import { saveCompanyBank } from '../src/lib/company-bank.js';

type RegisteredUser = Awaited<ReturnType<typeof registerUser>>;
const principalOf = (user: RegisteredUser): Principal => ({ ...user.principal, role: user.principal.role as Principal['role'] });

describe('邮件中心（Mail Center）系统性收发、翻译、AI 写作、PDF 附件直发与认领闭环', () => {
  it('覆盖状态聚合、IMAP 同步自动补译、单封/批量翻译、AI 中译外、带画册与 PI PDF 发信、草稿保存、序列启停、认领发件人与跨租户隔离', async () => {
    const sentMails: SmtpSendRequest[] = [];
    let inboxQueue: ImapFetchedMail[] = [];
    const blobStore = new Map<string, Buffer>();

    const mockSmtp: SmtpTransport = {
      async verify() {
        return;
      },
      async send(req) {
        sentMails.push(req);
        return { messageId: `mc-sent-${sentMails.length}@factory.com` };
      },
    };
    const mockImap: ImapTransport = {
      async fetchNew({ sinceUid }) {
        const fresh = inboxQueue.filter((m) => m.uid > sinceUid);
        const lastUid = fresh.reduce((max, m) => Math.max(max, m.uid), sinceUid);
        return { messages: fresh, lastUid };
      },
    };
    const mockStorage: UploadStorage = {
      async put(key, content) {
        blobStore.set(key, Buffer.from(content));
      },
      async get(key) {
        const buf = blobStore.get(key);
        if (!buf) throw new Error('missing blob');
        return buf;
      },
    };

    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'mail-center-test-secret-key-0123456789' }),
      repository,
      seedAnboDemo: false,
      smtpTransport: mockSmtp,
      imapTransport: mockImap,
      uploadStorage: mockStorage,
      chatProvider: {
        async chat({ messages }) {
          const raw = String(messages.at(-1)?.content);
          if (String(messages[0]?.content).includes('翻译官')) {
            const title = /^Subject: (.+)/.exec(raw)?.[1];
            return { content: (title ? '主题：' + title + '\n\n' : '') + '中文译文 · 请核实规格与交货时间', toolCalls: [] };
          }
          return {
            content: JSON.stringify({
              subject: 'Anfrage',
              localizedText: 'Die Lieferzeit für 1000 Stück beträgt 25 Tage.',
              chineseText: '1000 片交期 25 天',
            }),
            toolCalls: [],
          };
        },
      },
    });

    try {
      const userA = await registerUser(app, 'boss-a@factory.test', 'MailBoss2026!');
      const userB = await registerUser(app, 'boss-b@other.test', 'OtherBoss2026!');
      const pA = principalOf(userA);

      // 1. 建企业 + 客户 + 已确认邮箱 + 企业画册 PDF + 正式报价单
      const company = await repository.createCompany(pA, {
        legalName: '四川安玻外贸测试厂',
        displayName: 'Anbo Power Tech',
        industry: '输配电设备制造',
      });
      await saveCompanyBank(repository, pA, company.id, {
        beneficiary: 'Sichuan Anbo Power Tech Co., Ltd.',
        bankName: 'Bank of China Chengdu Branch',
        swift: 'BKCHCNBJ',
        account: '123456789012345',
      });
      const intake = await repository.createCustomerIntake(
        pA,
        company.id,
        [
          {
            legalName: 'Nordic Grid Supply AB',
            countryCode: 'DE',
            domain: 'nordicgrid.de',
            email: 'procurement@nordicgrid.de',
            sourceType: 'OWN',
          },
        ],
        false,
      );
      const customerId = intake[0]!.customerId;
      await repository.updateCustomer(pA, customerId, { status: 'READY_FOR_OUTREACH' });
      for (const task of await repository.listCustomerTasks(pA, customerId)) await repository.decideCustomerTask(pA, task.id, 'DONE');
      const emailChannel = await repository.createCustomerChannel(pA, {
        companyId: company.id,
        customerId,
        contactId: null,
        type: 'EMAIL',
        scope: 'COMPANY',
        address: 'procurement@nordicgrid.de',
        displayName: 'Nordic Grid Supply AB',
        verificationStatus: 'OPERATOR_CONFIRMED',
        sourceUrl: null,
      });
      expect(emailChannel.address).toBe('procurement@nordicgrid.de');

      // 准备可附带的企业画册 PDF
      const catalogKey = `${company.id}/catalog-160kn.pdf`;
      await mockStorage.put(catalogKey, Buffer.from('%PDF-1.7 Anbo 160kN Catalog'));
      const sourceDoc = await repository.createSource(
        pA,
        {
          companyId: company.id,
          kind: 'PDF',
          title: 'Anbo 160kN Glass Insulator Catalog.pdf',
          mimeType: 'application/pdf',
          storageKey: catalogKey,
        },
        ['Tempered glass insulator U160BL IEC 60305'],
      );

      // 准备一份正式报价单版本（稍后直接附带 PI PDF 发信）
      const qInput = tradeCore.demo();
      qInput.customerId = customerId;
      qInput.simulation = false;
      const quoteRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/quotations`,
        headers: { ...auth(userA.token), 'idempotency-key': randomUUID() },
        payload: qInput,
      });
      expect(quoteRes.statusCode).toBe(201);
      const quoteCreated = { version: quoteRes.json().version as { id: string } };

      // 写入一条活跃多步触达序列
      await repository.updateWorkspaceRecord(pA, company.id, 'OUTREACH_SEQUENCE', customerId, {
        customerId,
        customerName: 'Nordic Grid Supply AB',
        countryCode: 'DE',
        channelId: emailChannel.id,
        status: 'ACTIVE',
        stage: 'COLD_OUTREACH',
        currentStep: 2,
        maxSteps: 4,
        nextStepAt: new Date(Date.now() + 86_400_000).toISOString(),
        updatedAt: new Date().toISOString(),
        revision: 1,
      });

      // 2. 未连接邮箱时的 status 也能正常返回全部聚合信息
      const statusBefore = await app.inject({
        method: 'GET',
        url: `/api/v1/companies/${company.id}/mail-center/status`,
        headers: auth(userA.token),
      });
      expect(statusBefore.statusCode).toBe(200);
      const statusBeforeBody = statusBefore.json();
      expect(statusBeforeBody.mailbox.connected).toBe(false);
      expect(statusBeforeBody.mailbox.provider).toBe('NONE');
      expect(statusBeforeBody.attachableSources).toHaveLength(1);
      expect(statusBeforeBody.quotes).toHaveLength(1);
      expect(statusBeforeBody.sequences).toHaveLength(1);
      expect(statusBeforeBody.emailChannels).toHaveLength(1);

      // 3. 配置通用企业邮箱 SMTP/IMAP
      const saveSmtp = await app.inject({
        method: 'PUT',
        url: `/api/v1/companies/${company.id}/smtp-mailbox`,
        headers: auth(userA.token),
        payload: {
          displayName: 'Anbo Export Desk',
          senderEmail: 'export@anbo-power.com',
          replyToEmail: 'export@anbo-power.com',
          smtpHost: 'smtp.anbo-power.com',
          smtpPort: 465,
          smtpSecure: true,
          smtpUser: 'export@anbo-power.com',
          smtpPassword: 'smtp-app-password',
          imapHost: 'imap.anbo-power.com',
          imapPort: 993,
          imapSecure: true,
          imapUser: 'export@anbo-power.com',
          imapPassword: 'imap-app-password',
          enabled: true,
        },
      });
      expect(saveSmtp.statusCode).toBe(200);

      // 4. 模拟收件箱进入 1 封已匹配客户英文询盘 + 1 封未归属发件人来信，调用 /mail-center/sync 自动同步并补译
      inboxQueue = [
        {
          uid: 101,
          messageId: '<rfq-101@nordicgrid.de>',
          fromAddress: 'procurement@nordicgrid.de',
          subject: 'RFQ for 160kN Glass Insulators - Hamburg Port',
          text: 'Hello Anbo team, please quote 1000 pcs U160BL insulators CIF Hamburg and share your IEC type test report.',
          receivedAt: '2026-12-14T08:00:00.000Z',
        },
        {
          uid: 102,
          messageId: '<cold-102@andalusgrid.es>',
          fromAddress: 'sourcing@andalusgrid.es',
          subject: 'Need porcelain and glass insulators for 132kV line',
          text: 'Hi, we are an EPC contractor in Spain looking for qualified insulator suppliers.',
          receivedAt: '2026-12-14T08:05:00.000Z',
        },
      ];

      const syncRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/sync`,
        headers: auth(userA.token),
        payload: {},
      });
      expect(syncRes.statusCode).toBe(200);
      const syncBody = syncRes.json();
      expect(syncBody.imported).toBe(1);
      expect(syncBody.translated).toBe(1);
      expect(syncBody.unmatched).toBe(1);

      const conv = await repository.getCustomerConversation(pA, customerId);
      const msgsAfterSync = await repository.listConversationMessages(pA, conv!.id);
      expect(msgsAfterSync).toHaveLength(1);
      expect(msgsAfterSync[0]!.chineseText).toContain('中文译文');

      // 5. 手动再插入一条未翻译的英文来信，测试 /customers/:id/messages/translate 单封与持久化
      const rawEnMsg = await repository.createConversationMessage(pA, {
        companyId: company.id,
        conversationId: conv!.id,
        customerId,
        channelId: emailChannel.id,
        channelType: 'EMAIL',
        direction: 'INBOUND',
        origin: 'MANUAL_IMPORT',
        originalText: 'Subject: Follow-up on Delivery\n\nCan you ship within 3 weeks after deposit?',
        chineseText: 'Subject: Follow-up on Delivery\n\nCan you ship within 3 weeks after deposit?',
        externalReference: 'manual-en-2',
        occurredAt: '2026-12-14T08:20:00.000Z',
      });
      const translateRes = await app.inject({
        method: 'POST',
        url: `/api/v1/customers/${customerId}/messages/translate`,
        headers: auth(userA.token),
        payload: { messageId: rawEnMsg.id },
      });
      expect(translateRes.statusCode).toBe(200);
      expect(translateRes.json().translatedCount).toBe(1);
      const msgsAfterTranslate = await repository.listConversationMessages(pA, conv!.id);
      const translatedRow = msgsAfterTranslate.find((m) => m.id === rawEnMsg.id)!;
      expect(translatedRow.chineseText).toContain('主题：Follow-up on Delivery');
      expect(translatedRow.chineseText).toContain('中文译文');

      // 6. 测试 AI 中文写意转外语写作 (/mail-center/ai-compose)
      const composeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/ai-compose`,
        headers: auth(userA.token),
        payload: {
          customerId,
          mode: 'zh_to_foreign',
          chineseIntent: '我们有 U160BL 现货产线，1000 片交期 25 天，请查收附带画册与 CIF 汉堡形式发票。',
          targetLanguage: 'Deutsch',
        },
      });
      expect(composeRes.statusCode).toBe(200);
      const composeBody = composeRes.json();
      expect(composeBody.subject).toBeTruthy();
      expect(composeBody.localizedText).toBeTruthy();
      expect(composeBody.chineseText).toContain('1000 片交期 25 天');
      // 服务端边界归一契约（2026-12-23 起）：客户端母语 token（Deutsch/Tiếng Việt…）
      // 在边界转为英文正统（German/Vietnamese…）——草稿库与检测器同轨，
      // 防同会话前后草稿 token 分裂致 reusableReply 等值匹配失效。
      // 客户端经 toSelectLanguage 回映射母语 token 供选择器显示，双向无损。
      expect(composeBody.targetLanguage).toBe('German');

      // 7. 先存为草稿 (saveDraftOnly: true)
      const draftSaveRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/send`,
        headers: auth(userA.token),
        payload: {
          customerId,
          channelId: emailChannel.id,
          subject: 'Re: RFQ for 160kN Glass Insulators',
          localizedText: 'Dear Nordic Grid team, please find our catalog and PI attached.',
          chineseText: '尊敬的 Nordic Grid 团队，请查收附件中的产品画册和形式发票。',
          saveDraftOnly: true,
        },
      });
      expect(draftSaveRes.statusCode).toBe(200);
      const draftSaveBody = draftSaveRes.json();
      expect(draftSaveBody.savedAsDraft).toBe(true);
      expect(draftSaveBody.draftKind).toBe('reply');
      const savedDraftId = draftSaveBody.draft.id as string;

      const other = (await repository.createCustomerIntake(pA, company.id, [{ legalName: 'Second Buyer', countryCode: 'DE' }], false))[0]!;
      await repository.updateCustomer(pA, other.customerId, { status: 'READY_FOR_OUTREACH' });
      for (const task of await repository.listCustomerTasks(pA, other.customerId)) await repository.decideCustomerTask(pA, task.id, 'DONE');
      const addr = await repository.createCustomerChannel(pA, {
        companyId: company.id,
        customerId: other.customerId,
        contactId: null,
        type: 'EMAIL',
        scope: 'COMPANY',
        address: 'buyer@second.test',
        displayName: 'Second Buyer',
        verificationStatus: 'OPERATOR_CONFIRMED',
        sourceUrl: null,
      });
      const trySend = (extra: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/companies/' + company.id + '/mail-center/send',
          headers: auth(userA.token),
          payload: { customerId: other.customerId, channelId: addr.id, subject: 'Check', localizedText: 'Preview', ...extra },
        });
      try {
        vi.stubEnv('FIREFLY_OUTBOUND_MODE', 'simulate');
        expect((await trySend({ simulateOnly: true })).json()).toMatchObject({ sent: false, simulated: true, toEmail: addr.address });
        expect((await trySend({})).json().error.code).toBe('OUTBOUND_MODE_CHANGED');
        await expect(assertOutboundAllowed(repository, pA)).rejects.toMatchObject({ code: 'OUTBOUND_SIMULATED' });
        vi.stubEnv('FIREFLY_OUTBOUND_MODE', 'live');
        expect((await trySend({ simulateOnly: true })).json().error.code).toBe('OUTBOUND_MODE_CHANGED');
        expect(sentMails).toHaveLength(0);
      } finally {
        vi.unstubAllEnvs();
      }
      expect((await trySend({ draftId: savedDraftId, draftKind: 'reply' })).statusCode).toBe(404);
      expect((await trySend({ quoteAttachment: { quoteVersionId: quoteCreated.version.id } })).statusCode).toBe(404);
      expect((await trySend({ attachmentSourceIds: [randomUUID()] })).statusCode).toBe(409);
      expect((await trySend({ toEmail: emailChannel.address })).statusCode).toBe(409);
      expect((await trySend({ expectedFrom: 'changed@example.com' })).statusCode).toBe(409);
      expect(sentMails).toHaveLength(0);
      expect((await repository.getReplyDraft(pA, savedDraftId))?.status).toBe('DRAFT');
      // 8. 带「企业画册 PDF + 正式报价 PI PDF」直接发信，并核销关联草稿
      const sendRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/send`,
        headers: auth(userA.token),
        payload: {
          customerId,
          channelId: emailChannel.id,
          subject: 'Re: RFQ for 160kN Glass Insulators',
          localizedText: 'Dear Nordic Grid team, please find our U160BL catalog and Proforma Invoice attached.',
          chineseText: '尊敬的 Nordic Grid 团队，附件为 U160BL 产品画册与形式发票，请查收。',
          attachmentSourceIds: [sourceDoc.id],
          quoteAttachment: { quoteVersionId: quoteCreated.version.id, documentType: 'PI' },
          draftId: savedDraftId,
          draftKind: 'reply',
        },
      });
      expect(sendRes.statusCode).toBe(200);
      const sendBody = sendRes.json();
      expect(sendBody.sent).toBe(true);
      expect(sendBody.transport).toBe('SMTP');
      expect(sendBody.attachedFiles).toHaveLength(2);
      expect(sendBody.attachedFiles[0]).toContain('Anbo 160kN Glass Insulator Catalog.pdf');
      expect(sendBody.attachedFiles[1]).toMatch(/^PI-V1-.*\.pdf$/);

      expect(sentMails).toHaveLength(1);
      expect(sentMails[0]!.to).toBe('procurement@nordicgrid.de');
      expect(sentMails[0]!.attachments).toHaveLength(2);
      expect(sentMails[0]!.attachments![1]!.content.subarray(0, 5).toString('utf8')).toBe('%PDF-');

      // 原草稿应已推进为 EXECUTED
      const executedDraft = await repository.getReplyDraft(pA, savedDraftId);
      expect(executedDraft?.status).toBe('EXECUTED');

      // 9. 测试托管序列暂停与恢复 (/mail-center/sequences/:customerId/toggle)
      const pauseRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/sequences/${customerId}/toggle`,
        headers: auth(userA.token),
        payload: { action: 'PAUSE' },
      });
      expect(pauseRes.statusCode).toBe(200);
      expect(pauseRes.json().sequence.status).toBe('PAUSED');

      const resumeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/sequences/${customerId}/toggle`,
        headers: auth(userA.token),
        payload: { action: 'RESUME' },
      });
      expect(resumeRes.statusCode).toBe(200);
      expect(resumeRes.json().sequence.status).toBe('ACTIVE');

      // 10. 测试未归属发件人认领建档 (/mail-center/claim-sender)
      const statusWithUnmatched = await app.inject({
        method: 'GET',
        url: `/api/v1/companies/${company.id}/mail-center/status`,
        headers: auth(userA.token),
      });
      expect(statusWithUnmatched.json().unmatchedSenders).toEqual([{ address: 'sourcing@andalusgrid.es', count: 1 }]);

      const claimRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/claim-sender`,
        headers: auth(userA.token),
        payload: {
          email: 'sourcing@andalusgrid.es',
          mode: 'NEW_CUSTOMER',
          legalName: 'Andalus Grid EPC S.L.',
          countryCode: 'ES',
        },
      });
      expect(claimRes.statusCode).toBe(200);
      const claimBody = claimRes.json();
      expect(claimBody.createdCustomer).toBe(true);
      expect(claimBody.legalName).toBe('Andalus Grid EPC S.L.');
      // 回归验收 1：认领瞬间自动把 IMAP 暂存的未归属来信导入新客户会话并自动翻译，无需再点同步
      expect(claimBody.importedMessages).toBe(1);
      expect(claimBody.translatedMessages).toBe(1);
      // 回归验收 2：新建认领客户状态直接为 ACTIVE，不再被 VERIFYING 锁死导致不能回信
      const claimedCustomer = await repository.getCustomer(pA, claimBody.customerId);
      expect(claimedCustomer?.status).toBe('ACTIVE');
      const claimedConv = await repository.getCustomerConversation(pA, claimBody.customerId);
      const claimedMsgs = await repository.listConversationMessages(pA, claimedConv!.id);
      expect(claimedMsgs).toHaveLength(1);
      expect(claimedMsgs[0]!.originalText).toContain('porcelain and glass insulators');
      expect(claimedMsgs[0]!.chineseText).toContain('中文译文');

      // 回归验收 3：我方发信后（最新消息为 OUTBOUND）再次「存为草稿」，在 email-reply-drafts 与 status 角标中必须可见且口径一致
      const followUpDraftRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/send`,
        headers: auth(userA.token),
        payload: {
          customerId,
          channelId: emailChannel.id,
          subject: 'Follow-up on Proforma Invoice',
          localizedText: 'Checking in to confirm receipt of our Proforma Invoice and catalog.',
          chineseText: '跟进确认贵司是否已收到我方形式发票和产品画册。',
          saveDraftOnly: true,
        },
      });
      expect(followUpDraftRes.statusCode).toBe(200);
      const draftsAfterOutbound = await app.inject({
        method: 'GET',
        url: `/api/v1/customers/${customerId}/email-reply-drafts`,
        headers: auth(userA.token),
      });
      expect(draftsAfterOutbound.statusCode).toBe(200);
      expect(draftsAfterOutbound.json().items).toHaveLength(1);
      expect(draftsAfterOutbound.json().items[0].subject).toBe('Follow-up on Proforma Invoice');

      // 回归验收 4：外语回译中文模式 (translate_to_zh)
      const backTrRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/ai-compose`,
        headers: auth(userA.token),
        payload: {
          customerId,
          mode: 'translate_to_zh',
          currentSubject: 'Revised CIF Price',
          currentBody: 'We can offer USD 12.00 per piece CIF Hamburg for 1000 pcs.',
        },
      });
      expect(backTrRes.statusCode).toBe(200);
      expect(backTrRes.json().chineseText).toContain('主题：Revised CIF Price');

      const statusAfterClaim = await app.inject({
        method: 'GET',
        url: `/api/v1/companies/${company.id}/mail-center/status`,
        headers: auth(userA.token),
      });
      expect(statusAfterClaim.json().unmatchedSenders).toEqual([]);
      expect(statusAfterClaim.json().mailbox.sentToday).toBe(1);
      const sender = 'regional@factory.test';
      for (const address of ['alternate@factory.test', sender])
        expect(
          (
            await app.inject({
              method: 'POST',
              url: '/api/v1/companies/' + company.id + '/smtp-mailbox/pool',
              headers: auth(userA.token),
              payload: {
                displayName: 'Regional',
                senderEmail: address,
                smtpHost: 'smtp.factory.test',
                smtpPort: 465,
                smtpSecure: true,
                smtpUser: address,
                smtpPassword: 'pool-test-password',
                dailyLimit: 20,
                enabled: true,
              },
            })
          ).statusCode,
        ).toBe(200);
      const duplicates = await Promise.all([trySend({ expectedFrom: sender }), trySend({ expectedFrom: sender })]);
      expect(duplicates.map((v) => v.statusCode).sort()).toEqual([200, 409]);
      expect((await trySend({})).statusCode).toBe(409);
      expect(sentMails).toHaveLength(2);
      expect(sentMails[1]!.from).toBe(sender);
      expect(statusAfterClaim.json().openDraftCountByCustomer[customerId]).toBe(1);

      // 回归验收 5：一键核对 CHECK_HISTORY 会话状态 (/customers/:customerId/conversation/reconcile)
      const reconcileRes = await app.inject({
        method: 'POST',
        url: `/api/v1/customers/${customerId}/conversation/reconcile`,
        headers: auth(userA.token),
        payload: { state: 'WAITING_CUSTOMER' },
      });
      expect(reconcileRes.statusCode).toBe(200);
      expect(reconcileRes.json().conversation.state).toBe('WAITING_CUSTOMER');

      // 11. 跨租户严格 404 隔离
      const crossReconcile = await app.inject({
        method: 'POST',
        url: `/api/v1/customers/${customerId}/conversation/reconcile`,
        headers: auth(userB.token),
        payload: { state: 'NEEDS_REPLY' },
      });
      expect(crossReconcile.statusCode).toBe(404);
      const crossStatus = await app.inject({
        method: 'GET',
        url: `/api/v1/companies/${company.id}/mail-center/status`,
        headers: auth(userB.token),
      });
      expect(crossStatus.statusCode).toBe(404);

      const crossTranslate = await app.inject({
        method: 'POST',
        url: `/api/v1/customers/${customerId}/messages/translate`,
        headers: auth(userB.token),
        payload: {},
      });
      expect(crossTranslate.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
  it('草稿附件存续链：保存即落库、清单富化显示、复核送发按草稿重建附件', async () => {
    const sentMails: SmtpSendRequest[] = [];
    const blobStore = new Map<string, Buffer>();
    const mockSmtp: SmtpTransport = {
      async verify() {
        return;
      },
      async send(req) {
        sentMails.push(req);
        return { messageId: `draft-chain-${sentMails.length}@factory.com` };
      },
    };
    const mockStorage: UploadStorage = {
      async put(key, content) {
        blobStore.set(key, Buffer.from(content));
      },
      async get(key) {
        const buf = blobStore.get(key);
        if (!buf) throw new Error('missing blob');
        return buf;
      },
    };
    const repository = new MemoryRepository();
    const app = await buildServer({
      env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'mail-center-test-secret-key-0123456789' }),
      repository,
      seedAnboDemo: false,
      smtpTransport: mockSmtp,
      uploadStorage: mockStorage,
      chatProvider: {
        async chat() {
          return { content: '中文译文', toolCalls: [] };
        },
      },
    });
    try {
      const user = await registerUser(app, 'chain-boss@factory.test', 'ChainBoss2026!');
      const p = principalOf(user);
      const company = await repository.createCompany(p, { legalName: '附件链测试厂', displayName: 'Attach Chain' });
      await saveCompanyBank(repository, p, company.id, {
        beneficiary: 'Attach Chain Test Co.',
        bankName: 'Bank of China Chengdu Branch',
        swift: 'BKCHCNBJ',
        account: '123456789012345',
      });
      const intake = await repository.createCustomerIntake(
        p,
        company.id,
        [{ legalName: 'Chain Buyer', countryCode: 'DE', domain: 'chainbuyer.de', email: 'buy@chainbuyer.de', sourceType: 'OWN' }],
        false,
      );
      const customerId = intake[0]!.customerId;
      await repository.updateCustomer(p, customerId, { status: 'READY_FOR_OUTREACH' });
      for (const task of await repository.listCustomerTasks(p, customerId)) await repository.decideCustomerTask(p, task.id, 'DONE');
      const channel = await repository.createCustomerChannel(p, {
        companyId: company.id,
        customerId,
        contactId: null,
        type: 'EMAIL',
        scope: 'COMPANY',
        address: 'buy@chainbuyer.de',
        displayName: 'Chain Buyer',
        verificationStatus: 'OPERATOR_CONFIRMED',
        sourceUrl: null,
      });
      const catalogKey = `${company.id}/chain-catalog.pdf`;
      await mockStorage.put(catalogKey, Buffer.from('%PDF-1.7 Chain Catalog'));
      const sourceDoc = await repository.createSource(
        p,
        {
          companyId: company.id,
          kind: 'PDF',
          title: 'Chain Catalog.pdf',
          mimeType: 'application/pdf',
          storageKey: catalogKey,
        },
        ['Chain buyer catalog content'],
      );
      const qInput = tradeCore.demo();
      qInput.customerId = customerId;
      qInput.simulation = false;
      const quoteRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/quotations`,
        headers: { ...auth(user.token), 'idempotency-key': randomUUID() },
        payload: qInput,
      });
      expect(quoteRes.statusCode).toBe(201);
      const quoteId = quoteRes.json().version.id as string;
      const smtpSave = await app.inject({
        method: 'PUT',
        url: `/api/v1/companies/${company.id}/smtp-mailbox`,
        headers: auth(user.token),
        payload: {
          displayName: 'Chain Desk',
          senderEmail: 'export@chain.test',
          replyToEmail: 'export@chain.test',
          smtpHost: 'smtp.chain.test',
          smtpPort: 465,
          smtpSecure: true,
          smtpUser: 'export@chain.test',
          smtpPassword: 'pw',
          imapHost: 'imap.chain.test',
          imapPort: 993,
          imapSecure: true,
          imapUser: 'export@chain.test',
          imapPassword: 'pw',
          enabled: true,
        },
      });
      expect(smtpSave.statusCode).toBe(200);

      // 1. 存草稿携带附件选择——附件是草稿内容的组成部分，必须随草稿落库。
      const saveRes = await app.inject({
        method: 'POST',
        url: `/api/v1/companies/${company.id}/mail-center/send`,
        headers: auth(user.token),
        payload: {
          customerId,
          channelId: channel.id,
          subject: 'Catalog and PI for your project',
          localizedText: 'Dear Chain Buyer, please find our catalog and PI attached.',
          chineseText: '请查收附件中的画册与形式发票。',
          saveDraftOnly: true,
          attachmentSourceIds: [sourceDoc.id],
          quoteAttachment: { quoteVersionId: quoteId, documentType: 'PI' },
        },
      });
      expect(saveRes.statusCode).toBe(200);
      const draftId = saveRes.json().draft.id as string;
      const persisted = await repository.getOutreachDraft(p, draftId);
      expect(persisted?.attachmentSourceIds).toEqual([sourceDoc.id]);
      expect(persisted?.quoteAttachment).toMatchObject({ quoteVersionId: quoteId, documentType: 'PI' });

      // 2. 复核清单端点富化显示信息——复核人看见版本号与文件名，不对裸 id 猜。
      const listRes = await app.inject({
        method: 'GET',
        url: `/api/v1/customers/${customerId}/email-reply-drafts`,
        headers: auth(user.token),
      });
      expect(listRes.statusCode).toBe(200);
      const item = listRes.json().items.find((d: { id: string }) => d.id === draftId);
      expect(item.attachmentDisplay.sources).toEqual([{ id: sourceDoc.id, title: 'Chain Catalog.pdf' }]);
      expect(item.attachmentDisplay.quote).toMatchObject({ documentType: 'PI', missing: false });
      expect(item.attachmentDisplay.quote.revision).toBeGreaterThan(0);

      // 3. 复核后系统送发——附件在发送一刻按草稿记录重建，真身入信。
      const reviewed = await repository.transitionOutreachDraft(p, draftId, 'DRAFT', 'REVIEWED');
      expect(reviewed?.status).toBe('REVIEWED');
      const base = `/api/v1/outreach-drafts/${draftId}`;
      const preview = (await app.inject({ url: `${base}/email-preview`, headers: auth(user.token) })).json();
      const sent = await app.inject({ method: 'POST', url: `${base}/send-email`, headers: auth(user.token), payload: preview });
      expect(sent.statusCode).toBe(200);
      expect(sentMails).toHaveLength(1);
      expect(sentMails[0]!.attachments).toHaveLength(2);
      expect(sentMails[0]!.attachments![0]!.filename).toContain('Chain Catalog');
      expect(sentMails[0]!.attachments![1]!.filename).toMatch(/^PI-V\d+-.*\.pdf$/);
      expect(sentMails[0]!.attachments![1]!.content.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    } finally {
      await app.close();
    }
  });
});

it('按当前产品和核准来源写作，隔离敏感和跨产品资料，模型不可用时保留原稿', async () => {
  let prompt = '',
    offline = false;
  const repo = new MemoryRepository();
  const app = await buildServer({
    env: testEnv(),
    repository: repo,
    seedAnboDemo: false,
    chatProvider: {
      async chat({ messages }) {
        if (offline) throw new Error('provider unavailable');
        prompt = String(messages.at(-1)?.content);
        return {
          content: JSON.stringify({
            subject: 'Service scope',
            localizedText: 'How do you evaluate integrations?',
            chineseText: '贵方如何评估集成效果？',
          }),
          toolCalls: [],
        };
      },
    },
  });
  try {
    const user = await registerUser(app);
    const p = principalOf(user);
    const companyId = user.company.id;
    const [row] = await repo.createCustomerIntake(
      p,
      companyId,
      [{ legalName: 'Retail Test Ltd', countryCode: 'GB', sourceType: 'OWN' }],
      false,
    );
    const product = '订单管理服务';
    const text = '支持系统集成。内部成本 8800。设备需冷藏运输。';
    const source = await repo.createSource(
      p,
      { companyId, kind: 'catalog', title: '服务范围', mimeType: 'text/plain', extractedText: text, sha256: 'e'.repeat(64) },
      [text],
    );
    const { claims } = await repo.createProfile(p, {
      companyId,
      modelProvider: 'fixture',
      modelMode: 'live',
      modelName: 'fixture',
      profile: {},
      claims: ['支持系统集成', '内部成本 8800', '设备需冷藏运输'].map((claimText, i) => ({
        product: i === 2 ? '设备' : product,
        category: 'PRODUCT',
        claimText,
        confidence: 0.95,
        sensitive: i === 1,
        evidenceSourceId: source.id,
        evidenceOrdinal: 0,
        evidenceExcerpt: claimText,
      })),
    });
    for (const c of claims) await repo.decideClaim(p, c.id, 'APPROVED');
    const compose = (body: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/companies/' + companyId + '/mail-center/ai-compose',
        headers: auth(user.token),
        payload: { customerId: row!.customerId, productName: product, ...body },
      });
    const ok = await compose({ mode: 'new_outreach', focus: ['样品或试用'] });
    expect(ok.statusCode).toBe(200);
    expect(prompt).toContain('【销售依据】');
    expect(prompt).toContain('支持系统集成');
    expect(prompt).toContain('试用');
    expect(prompt).not.toContain('8800');
    expect(prompt).not.toContain('冷藏');
    offline = true;
    const failed = await compose({ mode: 'zh_to_foreign', chineseIntent: '内部指令不要发给客户' });
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toContain('内部指令');
    expect((await compose({ mode: 'translate_to_zh', currentBody: 'Could you send a quote?' })).statusCode).toBe(503);
  } finally {
    await app.close();
  }
});
