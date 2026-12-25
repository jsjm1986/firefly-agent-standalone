import { dispatchOnce } from '../mail/dispatch-once.js';
/**
 * 全自动外贸托管（Autopilot）控制面 REST API。
 *
 * 收束所有托管核心配置与操作：
 * - 托管策略、仪表盘快照、立即执行一轮、批示包单条/一键全部放行；
 * - 一屏式《企业托管档案确认单》（批量核准事实 + 授权公开检索词）；
 * - 通用企业邮箱 SMTP/IMAP 配置、测试、增量同步、解除熔断；
 * - 企业基础价目与包装参数表；
 * - 离屏推送通知（企微/飞书/钉钉/ntfy/邮件）配置与测试。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, quickConfirmProfileSchema, type Principal } from '@firefly/shared';
import { renderTradeDocumentPdf } from '@firefly/domain';
import { authenticate, requireRole } from '../auth/index.js';
import { createTradeDocumentForQuote } from './trade-documents.js';
import { assertContact } from '../db/customer-verification.js';
import { factsFingerprint } from '../db/profile-facts.js';
import { reconcileQuestions, researchState } from '../workflows/business-state.js';
import { scheduleOutboundFollowUp } from '../workflows/outbound-follow-up.js';
import {
  AUTOPILOT_ONCE_WORKFLOW,
  AUTOPILOT_WORKFLOW,
  checkAutopilotReadiness,
  decideAutopilotApprovals,
  getAutopilotDashboard,
  getAutopilotPolicy,
  getPriceCatalog,
  listApprovalItems,
  markCustomerRfqHandledByQuotation,
  saveAutopilotPolicy,
  savePriceCatalog,
  startPostQuoteFollowUpSequence,
  type AutopilotDeps,
} from '../workflows/autopilot.js';
import {
  defaultImapTransport,
  defaultSmtpTransport,
  deleteSmtpSenderPoolItem,
  extractMailThreadHeaders,
  inspectSmtpDomainDns,
  listSmtpSenderPool,
  loadStoredSmtpMailbox,
  resetMailboxCircuit,
  resetUnifiedMailCircuit,
  saveSmtpMailbox,
  sendViaSmtpMailbox,
  syncImapMailbox,
  testSmtpMailbox,
  toPublicSmtpMailbox,
  upsertSmtpSenderPoolItem,
} from '../mail/smtp-imap.js';
import { dispatchNotification, getNotificationConfig, saveNotificationConfig } from '../workflows/notifier.js';
import { evaluateFullAutoReadiness } from '../workflows/autonomy-readiness.js';
import { scheduleProductSpecsAutoCompile } from '../workflows/dossier-automation.js';
import { assertQuoteSendable, businessDate, businessZone } from './trade-orders.js';
import type { WorkflowRunner } from '../workflows/runner.js';

export type AutopilotRoutesContext = AutopilotDeps & {
  workflowRunner: WorkflowRunner;
};

export const sendQuoteEmailInputSchema = z.object({
  subject: z.string().trim().min(1).max(240).optional(),
  note: z.string().trim().max(3000).optional(),
  body: z.string().trim().min(1).max(8000).optional(),
  targetLanguage: z.string().trim().min(2).max(40).optional(),
  toEmail: z.string().trim().email().optional(),
  attachPdf: z.boolean().optional().default(true),
  documentType: z.enum(['QUOTATION', 'PI']).optional(),
});

export async function sendQuoteEmailWithPdf(
  context: Pick<AutopilotDeps, 'repository' | 'env' | 'smtpTransport' | 'sendZohoEmail'>,
  principal: Principal,
  companyId: string,
  versionId: string,
  rawBody: unknown,
) {
  const { repository: repo, env } = context;
  const company = await repo.getCompany(principal, companyId);
  if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '未找到可访问的企业');
  const body = sendQuoteEmailInputSchema.parse(rawBody ?? {});

  const versions = await repo.listQuoteVersions(principal.tenantId, companyId);
  const version = versions.find((v) => v.id === versionId);
  if (!version) throw new AppError(404, 'QUOTE_VERSION_NOT_FOUND', '未找到该正式报价版本');
  const quoteInput = version.input as Record<string, unknown>;
  await assertQuoteSendable(repo, principal, companyId, quoteInput);
  const quoteResult = version.result as Record<string, unknown>;
  const customerId = typeof quoteInput['customerId'] === 'string' ? quoteInput['customerId'] : '';
  if (!customerId) throw new AppError(409, 'QUOTE_CUSTOMER_REQUIRED', '该报价未关联客户，无法直接发送');

  const customer = await repo.getCustomer(principal, customerId);
  if (!customer || customer.companyId !== companyId) throw new AppError(404, 'CUSTOMER_NOT_FOUND', '报价关联客户不存在');
  if (customer.profile?.['sourceType'] === 'EXERCISE' || customer.domain?.endsWith('.invalid')) {
    throw new AppError(409, 'EXERCISE_CHANNEL', '演练客户不支持真实外发报价邮件');
  }

  const channels = await repo.listCustomerChannels(principal, customerId);
  if (
    !body.toEmail &&
    channels.filter((c) => c.type === 'EMAIL' && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus)).length > 1
  )
    throw new AppError(409, 'RECIPIENT_REQUIRED', '该客户有多个已核实邮箱，请明确选择收件人。');
  const emailChannel = body.toEmail
    ? channels.find(
        (c) =>
          c.type === 'EMAIL' &&
          c.address.toLowerCase() === body.toEmail!.toLowerCase() &&
          ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus),
      )
    : channels.find((c) => c.type === 'EMAIL' && ['VERIFIED', 'OPERATOR_CONFIRMED'].includes(c.verificationStatus));
  if (!emailChannel) {
    throw new AppError(409, 'EMAIL_CHANNEL_UNVERIFIED', '该客户尚无已核验邮箱，请先在客户档案登记并确认收件邮箱');
  }

  await assertContact(repo, principal, { companyId, customerId, channelId: emailChannel.id }, 'quotation');

  const smtp = await loadStoredSmtpMailbox(repo, principal, companyId);
  const zoho = await repo.getEmailConnection(principal, companyId).catch(() => null);
  // 与托管引擎 resolveMailTransport / email-connections.ts 保持一致：已连接的 Zoho 优先，否则走已启用的通用 SMTP
  const useZoho = Boolean(zoho?.status === 'CONNECTED' && context.sendZohoEmail);
  const useSmtp = !useZoho && Boolean(smtp?.enabled && smtp.status === 'READY');
  if (!useSmtp && !useZoho) {
    throw new AppError(409, 'EMAIL_NOT_CONNECTED', '尚未绑定可用企业邮箱，请先在「设置 → 发信邮箱」完成配置');
  }

  if (useZoho && body.attachPdf)
    throw new AppError(409, 'ATTACHMENTS_UNSUPPORTED', '当前 Zoho 通道不支持 PDF，请明确取消附件或改用 SMTP。');
  const term = String(quoteInput['term'] ?? 'EXW');
  const currency = String(quoteInput['currency'] ?? 'USD');
  const total = String(quoteResult['computedTotal'] ?? 'TBD');
  const validUntil = String(quoteInput['validUntil'] ?? '');
  const goods = Array.isArray(quoteInput['goods']) ? (quoteInput['goods'] as Array<Record<string, unknown>>) : [];
  const conditions = (quoteInput['conditions'] ?? {}) as Record<string, unknown>;
  const goodsLines = goods
    .map(
      (g, idx) =>
        `${idx + 1}. ${String(g['description'] ?? 'Product')} — Qty: ${String(g['quantity'] ?? '')} ${String(g['unit'] ?? 'pcs')}`,
    )
    .join('\n');

  // 准备正式报价单 / 形式发票 PDF 附件（SMTP 通道默认随邮件发送真实 PDF 单证）
  let pdfAttachment: { filename: string; contentType: string; content: Buffer } | undefined;
  let attachedDocumentType: 'QUOTATION' | 'PI' | undefined;
  let attachedDocumentId: string | undefined;
  if (useSmtp && body.attachPdf !== false) {
    try {
      const existingDocs = await repo.listTradeDocuments(principal, companyId, version.id);
      const desiredType: 'QUOTATION' | 'PI' =
        body.documentType ?? (existingDocs.some((d) => String(d['type']) === 'PI') ? 'PI' : 'QUOTATION');
      let targetDoc = existingDocs
        .filter((d) => String(d['type']) === desiredType)
        .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
      if (!targetDoc) {
        const created = await createTradeDocumentForQuote(repo, principal, companyId, version.id, { type: desiredType });
        targetDoc = created.document;
      }
      const pdfBytes = await renderTradeDocumentPdf({
        document: targetDoc as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['document'],
        version: version as unknown as Parameters<typeof renderTradeDocumentPdf>[0]['version'],
      });
      const filename = `${desiredType}-V${version.revision}-${targetDoc.id.slice(0, 8)}.pdf`;
      pdfAttachment = { filename, contentType: 'application/pdf', content: Buffer.from(pdfBytes) };
      attachedDocumentType = desiredType;
      attachedDocumentId = targetDoc.id;
    } catch {
      throw new AppError(409, 'ATTACHMENT_UNAVAILABLE', '报价 PDF 生成失败，邮件未发出。');
    }
  }

  const docTitleEn = attachedDocumentType === 'PI' ? 'Proforma Invoice (PI)' : 'Official Quotation';
  const subject = body.subject || `${docTitleEn} V${version.revision} (${term} ${currency} ${total}) - ${company.displayName}`;
  const emailBody =
    body.body ||
    [
      `Dear ${customer.legalName} Team,`,
      '',
      body.note
        ? body.note
        : pdfAttachment
          ? `Please find attached our ${docTitleEn} (${pdfAttachment.filename}) along with the key terms below:`
          : `Please find below our formal quotation (Revision V${version.revision}) for your review:`,
      '',
      `Trade Term: ${term}`,
      `Total Amount: ${currency} ${total}`,
      validUntil ? `Valid Until: ${validUntil}` : '',
      conditions['leadTime'] ? `Lead Time: ${String(conditions['leadTime'])}` : '',
      conditions['payment'] ? `Payment Terms: ${String(conditions['payment'])}` : '',
      goodsLines ? `\nItems:\n${goodsLines}` : '',
      '',
      'Please let us know if you need any technical datasheet, sample arrangement, or proforma invoice.',
      '',
      `Best regards,`,
      company.displayName,
    ]
      .filter((line) => line !== '')
      .join('\n');

  const chineseSummary = `已向 ${customer.legalName} 发送${attachedDocumentType === 'PI' ? '形式发票 (PI)' : '正式报价单'} V${version.revision}（${term} ${currency} ${total}${pdfAttachment ? `，附 ${pdfAttachment.filename}` : ''}）`;
  const conversation = await repo.ensureConversation(principal, companyId, customerId);
  const priorMsgs = await repo.listConversationMessages(principal, conversation.id);
  const threadHeaders = extractMailThreadHeaders(priorMsgs);
  const policy = await getAutopilotPolicy(repo, principal, companyId);

  return dispatchOnce(
    repo,
    principal,
    companyId,
    customerId,
    [
      'quote',
      version.id,
      emailChannel.address,
      subject,
      emailBody,
      attachedDocumentType,
      priorMsgs.findLast((m) => m.direction === 'INBOUND')?.id,
    ],
    async () => {
      await assertQuoteSendable(repo, principal, companyId, quoteInput);
      if (useSmtp) {
        const sent = await sendViaSmtpMailbox({
          repo,
          env,
          principal,
          companyId,
          to: emailChannel.address,
          subject,
          body: emailBody,
          ...(pdfAttachment ? { attachments: [pdfAttachment] } : {}),
          ...threadHeaders,
          dailySendCap: policy.dailySendCap,
          warmupEnabled: policy.warmupEnabled,
          warmupStartDate: policy.warmupStartDate,
          bounceThresholdPct: policy.bounceCircuitThresholdPct,
          transport: context.smtpTransport ?? defaultSmtpTransport,
        });
        const extRef = `smtp:${sent.messageId}`;
        const msg = await repo.createConversationMessage(principal, {
          companyId,
          conversationId: conversation.id,
          customerId,
          channelId: emailChannel.id,
          channelType: 'EMAIL',
          direction: 'OUTBOUND',
          origin: 'SMTP_API',
          originalText: `Subject: ${subject}\n\n${emailBody}`,
          chineseText: chineseSummary,
          externalReference: extRef,
          occurredAt: new Date().toISOString(),
        });
        await scheduleOutboundFollowUp(repo, principal, conversation, msg, version.id);
        await markCustomerRfqHandledByQuotation(repo, principal, companyId, customerId, emailChannel.id);
        let postQuoteSequence = false;
        if (policy.autoFollowUpPostQuote) {
          await startPostQuoteFollowUpSequence(repo, principal, companyId, {
            customerId,
            customerName: customer.legalName,
            countryCode: customer.countryCode,
            channelId: emailChannel.id,
            quoteVersionId: version.id,
          });
          postQuoteSequence = true;
        }
        await repo.appendAudit(principal, {
          action: 'QUOTATION_SENT_BY_EMAIL',
          entityType: 'quote_version',
          entityId: version.id,
          after: {
            customerId,
            toEmail: emailChannel.address,
            transport: 'SMTP',
            messageId: extRef,
            postQuoteSequence,
            attachedPdfFilename: pdfAttachment?.filename ?? null,
          },
        });
        return {
          sent: true,
          transport: 'SMTP' as const,
          toEmail: emailChannel.address,
          customerName: customer.legalName,
          revision: version.revision,
          messageId: extRef,
          subject,
          postQuoteSequence,
          attachedPdfFilename: pdfAttachment?.filename ?? null,
          attachedDocumentType: attachedDocumentType ?? null,
          attachedDocumentId: attachedDocumentId ?? null,
        };
      }

      // Zoho 分支：通过正式回复草稿走现有 Zoho 发送管线
      const draft = await repo.createReplyDraft(principal, {
        companyId,
        conversationId: conversation.id,
        customerId,
        channelId: emailChannel.id,
        channelType: 'EMAIL',
        targetLanguage: 'en',
        subject,
        chineseText: chineseSummary,
        localizedText: emailBody,
        rationale: [`发送正式报价单 V${version.revision}`],
        communicationSummary: chineseSummary,
        missingInformation: [],
        recommendedNextAction: '3 天后跟进报价反馈',
        warnings: [],
        evidenceClaimIds: [],
        basisMessageId: priorMsgs.at(-1)?.id ?? null,
        modelProvider: 'quotation',
        modelName: 'deterministic',
        modelMode: 'live',
        parentDraftId: null,
      });
      await repo.transitionReplyDraft(principal, draft.id, 'DRAFT', 'REVIEWED');
      const zohoRes = await context.sendZohoEmail!(principal, draft.id, 'reply', companyId, {
        from: zoho!.primarySender,
        to: emailChannel.address,
        subject,
        body: emailBody,
      });
      const extRef = String(zohoRes.draft.externalReference ?? 'zoho');
      await markCustomerRfqHandledByQuotation(repo, principal, companyId, customerId, emailChannel.id);
      let postQuoteSequence = false;
      if (policy.autoFollowUpPostQuote) {
        await startPostQuoteFollowUpSequence(repo, principal, companyId, {
          customerId,
          customerName: customer.legalName,
          countryCode: customer.countryCode,
          channelId: emailChannel.id,
          quoteVersionId: version.id,
        });
        postQuoteSequence = true;
      }
      await repo.appendAudit(principal, {
        action: 'QUOTATION_SENT_BY_EMAIL',
        entityType: 'quote_version',
        entityId: version.id,
        after: { customerId, toEmail: emailChannel.address, transport: 'ZOHO', messageId: extRef, postQuoteSequence },
      });
      return {
        sent: true,
        transport: 'ZOHO' as const,
        toEmail: emailChannel.address,
        customerName: customer.legalName,
        revision: version.revision,
        messageId: extRef,
        subject,
        postQuoteSequence,
        attachedPdfFilename: null,
        attachedDocumentType: null,
        attachedDocumentId: null,
      };
    },
  );
}

const companyParams = z.object({ companyId: z.string().uuid() });
const decideBodySchema = z.object({
  ids: z.array(z.string().min(1)).min(1, '请至少选择一项批示内容').max(100),
  decision: z.enum(['APPROVE', 'REJECT']),
  reason: z.string().trim().max(400).optional(),
});

export async function registerAutopilotRoutes(app: FastifyInstance, context: AutopilotRoutesContext): Promise<void> {
  const { repository: repo, env, workflowRunner } = context;
  const write = requireRole('OWNER', 'ADMIN', 'OPERATOR');
  const admin = requireRole('OWNER', 'ADMIN');
  const review = requireRole('OWNER', 'ADMIN', 'REVIEWER');

  const requireCompany = async (p: Parameters<typeof repo.getCompany>[0], companyId: string) => {
    const company = await repo.getCompany(p, companyId);
    if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '未找到可访问的企业');
    return company;
  };

  /* ---------- 1. 托管总控驾驶舱与策略 ---------- */

  app.get('/api/v1/companies/:companyId/autopilot/dashboard', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    return getAutopilotDashboard(repo, request.user, companyId);
  });

  app.get('/api/v1/companies/:companyId/autopilot/policy', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    return { policy: await getAutopilotPolicy(repo, request.user, companyId) };
  });

  app.put('/api/v1/companies/:companyId/autopilot/policy', { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const policy = await saveAutopilotPolicy(repo, request.user, companyId, request.body);
    let workflowRunId: string | null = null;
    if (policy.enabled && workflowRunner.persistent) {
      const started = await workflowRunner.startWorkflow(
        AUTOPILOT_WORKFLOW,
        { companyId, userId: request.user.userId, activation: policy.activation, round: 0 },
        { tenantId: request.user.tenantId, idempotencyKey: `autopilot:${companyId}:${policy.activation}` },
      );
      workflowRunId = started.runId;
    }
    const readiness = await checkAutopilotReadiness(repo, request.user, companyId);
    return { policy, workflowRunId, readiness };
  });

  /** 切换自治分级（L0 仅建议 / L1 草稿待审 / L2 白名单自动 / L3 全自动）。L3 强校验硬门槛+冲突扫描且须显式授权。 */
  app.post('/api/v1/companies/:companyId/autopilot/mode', { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = z
      .object({
        autonomyLevel: z.enum(['L0_ADVISORY', 'L1_DRAFT_REVIEW', 'L2_WHITELIST_AUTO', 'L3_FULL_AUTO']).optional(),
        /** 旧二级模式输入读取兼容。 */
        mode: z.enum(['SUPERVISED_BATCH', 'FULL_AUTOPILOT']).optional(),
        authorizeFullAuto: z.boolean().optional(),
        enabled: z.boolean().optional(),
      })
      .parse(request.body ?? {});
    const targetLevel = body.autonomyLevel ?? (body.mode === 'FULL_AUTOPILOT' ? 'L3_FULL_AUTO' : 'L1_DRAFT_REVIEW');
    const autonomyReadiness = await evaluateFullAutoReadiness(repo, request.user, companyId);
    if (targetLevel === 'L3_FULL_AUTO' && body.enabled !== false && !autonomyReadiness.eligibleForFullAuto) {
      throw new AppError(409, 'FULL_AUTO_NOT_READY', autonomyReadiness.headline, { autonomyReadiness });
    }
    const policy = await saveAutopilotPolicy(repo, request.user, companyId, {
      autonomyLevel: targetLevel,
      ...(body.authorizeFullAuto === true ? { authorizeFullAuto: true } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
    });
    let workflowRunId: string | null = null;
    if (policy.enabled && workflowRunner.persistent) {
      const started = await workflowRunner.startWorkflow(
        AUTOPILOT_WORKFLOW,
        { companyId, userId: request.user.userId, activation: policy.activation, round: 0 },
        { tenantId: request.user.tenantId, idempotencyKey: `autopilot:${companyId}:${policy.activation}` },
      );
      workflowRunId = started.runId;
    }
    const dashboard = await getAutopilotDashboard(repo, request.user, companyId);
    const message =
      targetLevel === 'L3_FULL_AUTO'
        ? '已切换为「全自动（L3）」：常规开发信与跟进将按买家工作时段自动发出；高意向询盘、正式报价与 VIP 客户仍保留人工拍板。'
        : targetLevel === 'L2_WHITELIST_AUTO'
          ? '已切换为「信任国家自动发（L2）」：信任国家名单内的常规动作自动执行，越界一律转人工批示。'
          : targetLevel === 'L0_ADVISORY'
            ? '已切换为「只提建议（L0）」：托管照常巡检分析但不产出草稿与审批项，只在主对话汇报建议。'
            : '已切换为「我批了才发（L1）」：AI 后台自动找买家、收信分诊并拟好草稿，汇总到今日批示包等你一键确认后发出。';
    return {
      ok: true,
      policy,
      dashboard,
      autonomyReadiness,
      workflowRunId,
      message: !policy.enabled ? '已保存托管级别，定时巡检未启用。' : message,
    };
  });

  app.get('/api/v1/companies/:companyId/autopilot/approvals/:approvalId', { preHandler: authenticate }, async (request) => {
    const { companyId, approvalId } = companyParams.extend({ approvalId: z.string().min(1).max(120) }).parse(request.params);
    await requireCompany(request.user, companyId);
    const items = await listApprovalItems(repo, request.user, companyId);
    const item = items.find((a) => a.id === approvalId);
    if (!item) throw new AppError(404, 'APPROVAL_NOT_FOUND', '批示记录不存在');
    return { item };
  });

  app.post('/api/v1/companies/:companyId/autopilot/run-once', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    // durable 单轮巡检（autopilot_cycle_once）：替代原同步内联执行——原路径无任务身份、无法取消、
    // 取消后副作用静默落库（BE-00 事故）。并发连击由巡检级咨询锁吸收（后到轮次如实跳过并汇报），
    // 完成后经 system_announce 向主对话如实汇报。
    const started = await workflowRunner.startWorkflow(
      AUTOPILOT_ONCE_WORKFLOW,
      { companyId, userId: request.user.userId },
      { tenantId: request.user.tenantId },
    );
    const dashboard = await getAutopilotDashboard(repo, request.user, companyId);
    return { started: true, runId: started.runId, alreadyExisted: started.alreadyExisted ?? false, dashboard };
  });

  app.post('/api/v1/companies/:companyId/autopilot/approvals/decide', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = decideBodySchema.parse(request.body);
    const result = await decideAutopilotApprovals(context, request.user, companyId, body);
    const dashboard = await getAutopilotDashboard(repo, request.user, companyId);
    return { result, dashboard };
  });

  /* ---------- 2. 一屏式《企业托管档案确认单》 ---------- */

  app.post('/api/v1/companies/:companyId/profile/quick-confirm', { preHandler: review }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = quickConfirmProfileSchema.parse(request.body);

    const claims = await repo.listCompanyClaims(request.user, companyId);
    const byId = new Map(claims.map((c) => [c.id, c]));

    let approved = 0;
    let rejected = 0;
    let termsSaved = 0;

    if (body.approveClaimIds.some((id) => body.rejectClaimIds.includes(id)))
      throw new AppError(409, 'CLAIM_CONFLICT', '同一条资料同时选中了确认和驳回，请重新核对。');
    for (const id of [...new Set(body.approveClaimIds)]) {
      if (body.rejectClaimIds.includes(id)) continue;
      const claim = byId.get(id);
      if (!claim || claim.status === 'APPROVED' || claim.status === 'SUPERSEDED') continue;
      await repo.decideClaim(request.user, id, 'APPROVED', '通过企业托管档案确认单批量核准');
      approved++;
    }
    for (const id of [...new Set(body.rejectClaimIds)]) {
      const claim = byId.get(id);
      if (!claim || claim.status === 'REJECTED' || claim.status === 'SUPERSEDED') continue;
      await repo.decideClaim(request.user, id, 'REJECTED', '通过企业托管档案确认单批量驳回');
      rejected++;
    }

    const refreshed = await repo.listCompanyClaims(request.user, companyId);
    const refreshedMap = new Map(refreshed.map((c) => [c.id, c]));
    for (const entry of body.publicSearchTerms) {
      const claim = refreshedMap.get(entry.claimId);
      if (!claim || claim.sensitive || claim.status !== 'APPROVED') continue;
      const key = factsFingerprint([claim]);
      await repo.updateWorkspaceRecord(request.user, companyId, 'PROFILE_PUBLIC_SEARCH_TERM', key, {
        claimId: claim.id,
        product: claim.product ?? '',
        category: claim.category,
        text: entry.term,
        term: entry.term,
        authorizedBy: request.user.userId,
        authorizedAt: new Date().toISOString(),
      });
      termsSaved++;
    }

    await reconcileQuestions(repo, request.user, companyId, workflowRunner);
    const state = await researchState(repo, request.user, companyId);
    const profileReady = state.progress.profileReady;
    if (profileReady) {
      scheduleProductSpecsAutoCompile(
        { repository: repo, ...(context.compactionProvider ? { chatProvider: context.compactionProvider } : {}) },
        request.user,
        companyId,
      );
    }
    const staleMarkets = state.progress.markets.filter((m) => !m.current).length;
    const missingGuidance = !profileReady
      ? '尚未同时确认「主营产品」与「应用场景/用途」，请补充产品用途后再选定目标市场。'
      : staleMarkets > 0
        ? `企业档案已确认，原有 ${staleMarkets} 份旧市场报告基于此前画像生成，请先刷新市场报告再勾选出口国家。`
        : null;
    await repo.appendAudit(request.user, {
      action: 'PROFILE_QUICK_CONFIRMED',
      entityType: 'company',
      entityId: companyId,
      after: { approved, rejected, termsSaved, profileReady },
    });
    return { approved, rejected, termsSaved, profileReady, readyProducts: state.progress.products, staleMarkets, missingGuidance };
  });

  /* ---------- 3. 通用企业邮箱 SMTP/IMAP 配置与健康控制 ---------- */

  app.get('/api/v1/companies/:companyId/smtp-mailbox', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const stored = await loadStoredSmtpMailbox(repo, request.user, companyId);
    const today = businessDate(new Date(), await businessZone(repo, request.user, companyId));
    return { mailbox: toPublicSmtpMailbox(stored, today) };
  });

  app.put('/api/v1/companies/:companyId/smtp-mailbox', { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const mailbox = await saveSmtpMailbox(repo, env, request.user, companyId, request.body);
    return { mailbox };
  });

  app.post('/api/v1/companies/:companyId/smtp-mailbox/test', { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    // 填入即测：body 携带完整连接参数时直测未保存配置（密码不落库）；空 body 回退测已存配置。
    const inlineBody = z
      .object({
        smtpHost: z.string().trim().min(1),
        smtpPort: z.number().int().min(1).max(65535),
        smtpSecure: z.boolean().default(true),
        smtpUser: z.string().trim().min(1),
        smtpPassword: z.string().min(1),
      })
      .partial()
      .parse(request.body ?? {});
    const inline =
      inlineBody.smtpHost && inlineBody.smtpUser && inlineBody.smtpPassword
        ? {
            smtpHost: inlineBody.smtpHost,
            smtpPort: inlineBody.smtpPort ?? 465,
            smtpSecure: inlineBody.smtpSecure ?? true,
            smtpUser: inlineBody.smtpUser,
            smtpPassword: inlineBody.smtpPassword,
          }
        : undefined;
    return testSmtpMailbox(repo, env, request.user, companyId, context.smtpTransport ?? defaultSmtpTransport, inline);
  });

  app.post('/api/v1/companies/:companyId/smtp-mailbox/sync', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const policy = await getAutopilotPolicy(repo, request.user, companyId);
    const res = await syncImapMailbox(repo, env, request.user, companyId, context.imapTransport ?? defaultImapTransport, {
      autoCaptureColdRfq: policy.autoCaptureColdRfq,
    });
    return {
      imported: res.imported,
      skipped: res.skipped,
      coldCaptured: res.coldCaptured,
      unmatchedSenders: res.unmatchedSenders,
    };
  });

  app.post('/api/v1/companies/:companyId/smtp-mailbox/reset-circuit', { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    await resetUnifiedMailCircuit(repo, request.user, companyId);
    const stored = await loadStoredSmtpMailbox(repo, request.user, companyId);
    const mailbox = stored ? await resetMailboxCircuit(repo, request.user, companyId) : toPublicSmtpMailbox(null);
    return { mailbox };
  });

  /** 通用企业邮箱发信域名 DNS 健康体检（MX / SPF / DKIM / DMARC，防进垃圾箱）。 */
  app.post('/api/v1/companies/:companyId/smtp-mailbox/dns-check', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = z
      .object({
        domain: z.string().trim().max(253).optional(),
        dkimSelector: z.string().trim().max(63).optional(),
      })
      .parse(request.body ?? {});
    const stored = await loadStoredSmtpMailbox(repo, request.user, companyId);
    const targetDomain = body.domain || stored?.senderEmail.split('@')[1] || '';
    if (!targetDomain) throw new AppError(400, 'MAIL_DOMAIN_REQUIRED', '请先配置发件企业邮箱或传入待检测域名');
    const report = await inspectSmtpDomainDns(targetDomain, {
      ...(body.dkimSelector ? { dkimSelector: body.dkimSelector } : {}),
      ...(context.emailDns ? { resolver: context.emailDns } : {}),
    });
    return { report };
  });

  /** 多发件箱轮询防封池：增删改查备用发信邮箱，发信时自动按最低今日发送量负载均衡。 */
  app.get('/api/v1/companies/:companyId/smtp-mailbox/pool', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    return { items: await listSmtpSenderPool(repo, request.user, companyId) };
  });

  app.post('/api/v1/companies/:companyId/smtp-mailbox/pool', { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const items = await upsertSmtpSenderPoolItem(repo, env, request.user, companyId, request.body);
    return { items };
  });

  app.delete('/api/v1/companies/:companyId/smtp-mailbox/pool/:senderId', { preHandler: admin }, async (request) => {
    const { companyId, senderId } = companyParams.extend({ senderId: z.string().min(1).max(80) }).parse(request.params);
    await requireCompany(request.user, companyId);
    const items = await deleteSmtpSenderPoolItem(repo, request.user, companyId, senderId);
    return { items };
  });

  /* ---------- 3.5 正式报价单通过企业邮箱一键发给买家并写入会话 ---------- */

  app.post('/api/v1/companies/:companyId/quotations/:versionId/send-email', { preHandler: write }, async (request) => {
    const { companyId, versionId } = companyParams.extend({ versionId: z.string().uuid() }).parse(request.params);
    return sendQuoteEmailWithPdf(context, request.user, companyId, versionId, request.body);
  });

  /* ---------- 4. 企业基础价目与包装参数表 ---------- */

  app.get('/api/v1/companies/:companyId/price-catalog', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    return { items: await getPriceCatalog(repo, request.user, companyId) };
  });

  app.put('/api/v1/companies/:companyId/price-catalog', { preHandler: write }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const body = z.object({ items: z.array(z.unknown()) }).parse(request.body);
    const items = await savePriceCatalog(repo, request.user, companyId, body.items);
    return { items };
  });

  /* ---------- 5. 离屏主动推送通知 ---------- */

  app.get('/api/v1/companies/:companyId/notifications', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    return { config: await getNotificationConfig(repo, request.user, companyId) };
  });

  app.put('/api/v1/companies/:companyId/notifications', { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const config = await saveNotificationConfig(repo, request.user, companyId, request.body);
    return { config };
  });

  app.post('/api/v1/companies/:companyId/notifications/test', { preHandler: admin }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    const company = await requireCompany(request.user, companyId);
    return dispatchNotification({
      repo,
      env,
      principal: request.user,
      companyId,
      forceTest: true,
      payload: {
        title: `${company.displayName} · 推送通道测试`,
        body: '这是一条来自萤火 AI 外贸托管系统的测试消息。收到即表示您的询盘秒推与每日战报通道已畅通。',
        severity: 'INFO',
        linkPath: `/?company=${encodeURIComponent(companyId)}`,
      },
      fetchFn: context.fetchFn,
      smtpTransport: context.smtpTransport,
    });
  });
}
