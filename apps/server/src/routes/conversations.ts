/**
 * 统一会话确定性端点：截图解析工作流触发与运行查询。
 * 截图解析保持两阶段语义：只产出预览，不落会话库；人工确认后走 import-messages。
 */
import type { FastifyInstance } from 'fastify';
import '@fastify/multipart';
import type { MultipartFile } from '@fastify/multipart';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import { customerVerification, confirmedOutreachChannel } from '../db/customer-verification.js';
import type { Repository } from '../db/types.js';
import type { WorkflowRunner } from '../workflows/runner.js';
import { isMaskedOrFormatDocEmail } from '@firefly/domain';
import type { ModelGateway } from '@firefly/domain';
import { assessConversationInquiry } from '../conversations/inquiry-assessment.js';
import { authenticate, requireRole, reviewRoles, writeRoles } from '../auth/index.js';
import type { UploadStorage } from './sources.js';

export type ConversationRoutesContext = {
  repository: Repository;
  workflowRunner: WorkflowRunner;
  storage: UploadStorage;
  modelGateway?: ModelGateway;
};

const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);
const multipartErrorCode = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : '';

export async function registerConversationRoutes(app: FastifyInstance, context: ConversationRoutesContext): Promise<void> {
  app.get('/api/v1/drafts/:draftId/evidence', { preHandler: authenticate }, async (request) => {
    const { draftId } = z.object({ draftId: z.string().uuid() }).parse(request.params);
    const draft =
      (await context.repository.getOutreachDraft(request.user, draftId)) ?? (await context.repository.getReplyDraft(request.user, draftId));
    if (!draft) throw notFound('草稿');
    const claims = await context.repository.listCompanyClaims(request.user, draft.companyId);
    return {
      items: claims
        .filter((c) => draft.evidenceClaimIds?.includes(c.id))
        .map((c) => ({
          id: c.id,
          text: c.sensitive ? '仅限内部，请重新拟稿' : c.claimText,
          company: c.companyId,
          source: c.evidenceSourceId,
          part: c.evidenceOrdinal,
        })),
    };
  });

  app.get('/api/v1/customers/:customerId/messages', { preHandler: authenticate }, async (request) => {
    const { customerId } = z.object({ customerId: z.string().uuid() }).parse(request.params);
    const { before } = z.object({ before: z.string().uuid() }).parse(request.query);
    const conversation = await context.repository.getCustomerConversation(request.user, customerId);
    if (!conversation) throw notFound('客户会话');
    return { messages: await context.repository.olderMessages(request.user, conversation.id, before) };
  });

  /* 打开会话即读：团队共享游标语义——任一成员看过即对该团队已读。
   * 用 authenticate 而非 write：VIEWER 也消费往来内容，其阅读行为同样是真实已读事实。幂等。 */
  app.post('/api/v1/customers/:customerId/messages/mark-read', { preHandler: authenticate }, async (request) => {
    const { customerId } = z.object({ customerId: z.string().uuid() }).parse(request.params);
    const conversation = await context.repository.getCustomerConversation(request.user, customerId);
    if (!conversation) throw notFound('客户会话');
    const marked = await context.repository.markConversationInboundRead(request.user, conversation.id);
    return { marked };
  });

  /* 询盘意向手动重估：force 语义——运营判定时效/内容已变可直接刷新。
   * 自动链只在「有更新来信未评估」时触发（staleness 闸门在 service 内）。 */
  app.post('/api/v1/customers/:customerId/inquiry-assess', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { customerId } = z.object({ customerId: z.string().uuid() }).parse(request.params);
    if (!context.modelGateway) throw new AppError(503, 'MODEL_NOT_CONFIGURED', '模型服务尚未配置');
    if (!(await context.repository.getCustomer(request.user, customerId))) throw notFound('客户档案');
    const outcome = await assessConversationInquiry(context.repository, context.modelGateway, request.user, customerId, { force: true });
    if (!outcome.assessed) {
      const reasonMap: Record<string, string> = {
        NO_CONVERSATION: '尚无会话，无可评估内容',
        NO_INBOUND: '尚无客户来信，无意向信号可判',
        CUSTOMER_NOT_FOUND: '客户档案不存在',
        FRESH: '意向评估已是最新',
      };
      throw new AppError(422, 'INQUIRY_NOT_ASSESSABLE', reasonMap[outcome.reason] ?? '当前不可评估');
    }
    return outcome;
  });

  app.get('/api/v1/customers/:customerId/verification', { preHandler: authenticate }, async (request) => {
    const { customerId } = z.object({ customerId: z.string().uuid() }).parse(request.params);
    const customer = await context.repository.getCustomer(request.user, customerId);
    if (!customer) throw notFound('客户档案');
    const { tasks, channels, hasConfirmedChannel, pendingTasks } = await customerVerification(context.repository, request.user, customerId);
    // 联系人附着邮箱桥（12-29 实证悬空）：深抓来的决策人邮箱此前只躺在联系人卡片里——
    //  pill 可见但永不可确认、写信台永不可用。凡未入渠的联系人在册邮箱，以虚拟候选下发；
    //  确认走 register-channel 幂等链一步成渠。掩码/格式文档噪声（xxxxxxxx@、first.last@）
    //  与提取侧同一纪律剔除——垃圾永不可被确认升格。
    const channelKeys = new Set(channels.map((channel) => `${channel.type}:${channel.address.toLowerCase()}`));
    const contactEmailCandidates = [
      ...new Map(
        customer.contacts
          .map((contact) => ({ contact, email: (contact.email ?? '').trim().toLowerCase() }))
          .filter(({ email }) => email && !isMaskedOrFormatDocEmail(email) && !channelKeys.has(`EMAIL:${email}`))
          .map(({ contact, email }) => [
            email,
            {
              id: `contact-email:${email}`,
              type: 'EMAIL',
              address: email,
              displayName: contact.fullName || email,
              sourceUrl: null,
            },
          ]),
      ).values(),
    ];
    return {
      channels: channels
        .filter(confirmedOutreachChannel)
        .map(({ id, type, address, displayName, contactId }) => ({ id, type, address, displayName, contactId })),
      // 未验证渠道同步下发：发现链抓取的官网邮箱就在这里——核验面板据此刻一键确认，
      // 不再要求用户重打系统已知的地址（登记链后台幂等原位升格）。
      unverifiedChannels: [
        ...channels
          .filter(
            (channel) =>
              channel.type !== 'WEBSITE' &&
              channel.verificationStatus === 'UNVERIFIED' &&
              !(channel.type === 'EMAIL' && isMaskedOrFormatDocEmail(channel.address)),
          )
          .map(({ id, type, address, displayName, sourceUrl }) => ({ id, type, address, displayName, sourceUrl })),
        ...contactEmailCandidates,
      ],
      tasks: tasks.map(({ id, title, type, status }) => ({ id, title, type, status })),
      hasConfirmedChannel,
      pendingTasks,
      canReview: reviewRoles.includes(request.user.role),
      canWrite: writeRoles.includes(request.user.role),
    };
  });

  app.post(
    '/api/v1/customers/:customerId/messages/parse-screenshot',
    { preHandler: requireRole(...writeRoles) },
    async (request, reply) => {
      const { customerId } = z.object({ customerId: z.string().uuid() }).parse(request.params);
      const customer = await context.repository.getCustomer(request.user, customerId);
      if (!customer) throw notFound('客户档案');
      let part: MultipartFile | undefined;
      try {
        part = await request.file({ limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
      } catch (error) {
        if (multipartErrorCode(error) === 'FST_REQ_FILE_TOO_LARGE')
          throw new AppError(413, 'SCREENSHOT_TOO_LARGE', '会话截图不能超过 10MB');
        throw new AppError(400, 'SCREENSHOT_MULTIPART_INVALID', '截图上传请求无法读取，请重新选择图片');
      }
      if (!part) throw new AppError(400, 'SCREENSHOT_REQUIRED', '请选择一张客户会话截图');
      const mimeType = part.mimetype.toLowerCase();
      if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mimeType)) {
        throw new AppError(415, 'SCREENSHOT_TYPE_UNSUPPORTED', '会话截图仅支持 JPG、PNG、WebP 或 GIF');
      }
      let data: Buffer;
      try {
        data = await part.toBuffer();
      } catch (error) {
        if (multipartErrorCode(error) === 'FST_REQ_FILE_TOO_LARGE')
          throw new AppError(413, 'SCREENSHOT_TOO_LARGE', '会话截图不能超过 10MB');
        throw new AppError(422, 'SCREENSHOT_READ_FAILED', '截图文件读取失败，请重新选择图片');
      }
      if (!data.length) throw new AppError(422, 'SCREENSHOT_EMPTY', '截图文件为空');
      let imageRef: string;
      try {
        imageRef = await context.storage.put(part.filename, data);
      } catch {
        throw new AppError(503, 'SCREENSHOT_STORAGE_FAILED', '截图文件保存失败，请稍后重试');
      }
      const run = await context.workflowRunner.startWorkflow(
        'screenshot_parse',
        {
          companyId: customer.companyId,
          customerId: customer.id,
          userId: request.user.userId,
          mimeType,
          imageBase64: data.toString('base64'),
          imageRef,
        },
        { tenantId: request.user.tenantId },
      );
      await context.repository.appendAudit(request.user, {
        action: 'workflow.started',
        entityType: 'workflow_run',
        entityId: run.runId,
        after: { workflow: 'screenshot_parse', companyId: customer.companyId, customerId: customer.id, imageRef },
      });
      return reply.code(202).send({
        runId: run.runId,
        status: run.status,
        workflow: 'screenshot_parse',
        requiresOperatorConfirmation: true,
        savedToConversation: false,
      });
    },
  );

  //  deterministic 页面没有 thread/SSE 上下文时的轮询入口；run 仍按 tenantId 隔离。
  app.get('/api/v1/workflow-runs/:runId', { preHandler: authenticate }, async (request) => {
    const { runId } = z.object({ runId: z.string().min(1) }).parse(request.params);
    let snapshot;
    try {
      snapshot = await context.workflowRunner.queryRun(runId);
    } catch {
      throw notFound('工作流运行');
    }
    if (snapshot.tenantId !== request.user.tenantId || snapshot.workflow === 'source_extraction') throw notFound('工作流运行');
    if (['mailbox_triage', 'outreach_batch'].includes(snapshot.workflow) && !writeRoles.includes(request.user.role)) {
      throw new AppError(403, 'FORBIDDEN', '当前角色无权查看该后台任务详情');
    }
    const { input: _input, tenantId: _tenantId, ...publicRun } = snapshot;
    return { run: publicRun };
  });
}
