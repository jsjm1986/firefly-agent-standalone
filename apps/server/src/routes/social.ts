/**
 * 社媒发布链确定性 API（BE-08）。
 *
 * 账号接入：当前开放 MANUAL_TOKEN 路径（Facebook 主页 Token / LinkedIn 组织 Token）——
 * 填入即测，真实外呼验证通过才落库，令牌 AES-256-GCM 加密、永不回传前端。
 * 聚合（Zernio）/官方应用直连路径在模型中登记占位，未实现前诚实拒绝而非伪造成功。
 * 发布链：拟稿 → 审核（发前必审硬约束）→ 跨时区排期 → 守护扫描发布 → 回执/失败重试。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import type { SocialAccount } from '../db/types.js';
import type { ServerEnv } from '../env.js';
import { authenticate, requireRole, writeRoles } from '../auth/index.js';
import { encryptSocialToken, decryptSocialToken } from '../social/token-crypto.js';
import { testAccountConnection, type FetchLike } from '../social/providers.js';
import { assertPostTransition, schedulePost, executeSocialPost } from '../social/publish-chain.js';
import { syncPublishedPosts } from '../social/sync.js';

export type SocialRoutesContext = {
  env: ServerEnv;
  repository: Repository;
  fetcher?: FetchLike;
};

const companyParams = z.object({ companyId: z.string().uuid() });
const idParams = z.object({ id: z.string().uuid() });
const notFound = (entity: string): AppError => new AppError(404, 'NOT_FOUND', `${entity}不存在`);

const connectBody = z.object({
  platform: z.enum(['FACEBOOK', 'LINKEDIN']),
  displayName: z.string().trim().min(1).max(120),
  externalPageId: z.string().trim().min(1).max(160),
  accessToken: z.string().trim().min(8).max(4000),
  tokenExpiresAt: z.string().datetime().optional().nullable(),
});

const composeBody = z.object({
  accountId: z.string().uuid(),
  body: z.string().trim().min(1).max(10000),
  linkUrl: z.string().trim().max(2000).default(''),
  mediaAssetIds: z.array(z.string().uuid()).max(9).default([]),
  contentProjectId: z.string().uuid().nullable().default(null),
  timezone: z.string().trim().max(64).default('Asia/Shanghai'),
});

const scheduleBody = z.object({
  scheduledAt: z.string().datetime(),
  timezone: z.string().trim().max(64).default('Asia/Shanghai'),
});

/** 账号视图脱敏：令牌密文永不出网。 */
function accountView(account: SocialAccount) {
  const { tokenEncrypted: _drop, ...rest } = account;
  return rest;
}

const defaultFetcher: FetchLike = async (url, init) => {
  const res = await fetch(url, init as RequestInit);
  return { ok: res.ok, status: res.status, json: () => res.json() as Promise<unknown> };
};

export function registerSocialRoutes(app: FastifyInstance, context: SocialRoutesContext) {
  const { repository } = context;
  const fetcher = context.fetcher ?? defaultFetcher;
  const envRecord = context.env as unknown as Record<string, string | undefined>;

  const requireCompany = async (principal: { tenantId: string }, companyId: string) => {
    const company = await repository.getCompany(principal as never, companyId);
    if (!company) throw notFound('企业');
    return company;
  };

  /* ---------- 主页账号 ---------- */

  app.get('/api/v1/companies/:companyId/social-accounts', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const rows = await repository.listSocialAccounts(request.user, companyId);
    return { items: rows.map(accountView) };
  });

  app.post('/api/v1/companies/:companyId/social-accounts', { preHandler: requireRole(...writeRoles) }, async (request, reply) => {
    const { companyId } = companyParams.parse(request.params);
    const input = connectBody.parse(request.body);
    await requireCompany(request.user, companyId);
    // 填入即测：真实外呼验证通过才落库——失败的授权不进系统冒充可用。
    const test = await testAccountConnection(
      fetcher,
      { platform: input.platform, connectionPath: 'MANUAL_TOKEN', externalPageId: input.externalPageId },
      input.accessToken,
    );
    if (!test.ok) {
      throw new AppError(422, 'SOCIAL_CONNECTION_TEST_FAILED', `连接测试未通过：${test.error}`);
    }
    const account = await repository.createSocialAccount(request.user, {
      companyId,
      platform: input.platform,
      displayName: test.displayName || input.displayName,
      externalPageId: input.externalPageId,
      connectionPath: 'MANUAL_TOKEN',
      tokenEncrypted: encryptSocialToken(envRecord, input.accessToken),
      tokenExpiresAt: input.tokenExpiresAt ?? null,
      capabilities: test.capabilities,
      createdBy: request.user.userId,
    });
    await repository.appendAudit(request.user, {
      action: 'social_account.connected',
      entityType: 'social_account',
      entityId: account.id,
      requestId: request.id,
      after: { companyId, platform: input.platform, displayName: account.displayName, externalPageId: input.externalPageId },
    });
    return reply.code(201).send({ account: accountView(account) });
  });

  app.post('/api/v1/social-accounts/:id/test', { preHandler: authenticate }, async (request) => {
    const { id } = idParams.parse(request.params);
    const account = await repository.getSocialAccount(request.user, id);
    if (!account) throw notFound('主页账号');
    const token = decryptSocialToken(envRecord, account.tokenEncrypted);
    const test = await testAccountConnection(fetcher, account, token);
    const patch = test.ok
      ? {
          status: 'ACTIVE',
          lastError: '',
          lastVerifiedAt: new Date().toISOString(),
          capabilities: test.capabilities,
          displayName: test.displayName,
        }
      : { status: 'ERROR', lastError: test.error, lastVerifiedAt: new Date().toISOString() };
    const updated = await repository.updateSocialAccount(request.user, id, patch);
    return { ok: test.ok, error: test.ok ? null : test.error, account: updated ? accountView(updated) : null };
  });

  app.delete('/api/v1/social-accounts/:id', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { id } = idParams.parse(request.params);
    const account = await repository.getSocialAccount(request.user, id);
    if (!account) throw notFound('主页账号');
    await repository.deleteSocialAccount(request.user, id);
    await repository.appendAudit(request.user, {
      action: 'social_account.disconnected',
      entityType: 'social_account',
      entityId: id,
      requestId: request.id,
      before: { platform: account.platform, displayName: account.displayName },
    });
    return { ok: true };
  });

  /* ---------- 发布链 ---------- */

  app.get('/api/v1/companies/:companyId/social-posts', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const posts = await repository.listSocialPosts(request.user, companyId);
    const metrics = await repository.latestSocialPostMetrics(
      request.user,
      posts.map((post) => post.id),
    );
    return {
      items: posts.map((post) => {
        const metric = metrics.get(post.id);
        return {
          ...post,
          metrics: metric ? { impressions: metric.impressions, engagedUsers: metric.engagedUsers, fetchedAt: metric.fetchedAt } : null,
        };
      }),
    };
  });

  app.post('/api/v1/companies/:companyId/social-posts', { preHandler: requireRole(...writeRoles) }, async (request, reply) => {
    const { companyId } = companyParams.parse(request.params);
    const input = composeBody.parse(request.body);
    await requireCompany(request.user, companyId);
    const account = await repository.getSocialAccount(request.user, input.accountId);
    if (!account || account.companyId !== companyId) throw new AppError(422, 'SOCIAL_ACCOUNT_MISMATCH', '主页账号不属于本企业');
    const post = await repository.createSocialPost(request.user, { ...input, companyId, createdBy: request.user.userId });
    return reply.code(201).send({ post });
  });

  const loadPost = async (principal: Parameters<typeof repository.getSocialPost>[0], id: string) => {
    const post = await repository.getSocialPost(principal, id);
    if (!post) throw notFound('帖子');
    return post;
  };

  app.post('/api/v1/social-posts/:id/review', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { id } = idParams.parse(request.params);
    const post = await loadPost(request.user, id);
    assertPostTransition(post, 'REVIEWED');
    const updated = await repository.updateSocialPost(request.user, id, {
      status: 'REVIEWED',
      reviewedBy: request.user.userId,
      reviewedAt: new Date().toISOString(),
    });
    return { post: updated };
  });

  app.post('/api/v1/social-posts/:id/unreview', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { id } = idParams.parse(request.params);
    const post = await loadPost(request.user, id);
    assertPostTransition(post, 'DRAFT');
    const updated = await repository.updateSocialPost(request.user, id, { status: 'DRAFT', reviewedBy: null, reviewedAt: null });
    return { post: updated };
  });

  app.post('/api/v1/social-posts/:id/schedule', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { id } = idParams.parse(request.params);
    const input = scheduleBody.parse(request.body);
    const post = await schedulePost(repository, request.user, id, input);
    return { post };
  });

  app.post('/api/v1/social-posts/:id/publish-now', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { id } = idParams.parse(request.params);
    const post = await loadPost(request.user, id);
    // 发前必审：仅 REVIEWED/SCHEDULED 可立即发布；立即发布复用同一执行咽喉。
    if (!['REVIEWED', 'SCHEDULED'].includes(post.status)) {
      throw new AppError(409, 'SOCIAL_POST_NOT_REVIEWED', '发布前必须先审核通过');
    }
    if (post.status === 'REVIEWED') {
      await repository.updateSocialPost(request.user, id, { status: 'SCHEDULED', scheduledAt: new Date().toISOString() });
    }
    const result = await executeSocialPost(repository, request.user, id, envRecord, fetcher);
    const updated = await repository.getSocialPost(request.user, id);
    if (result.outcome === 'SKIPPED') {
      throw new AppError(409, 'SOCIAL_POST_CLAIMED', '帖子正在发布中，请稍候查看结果');
    }
    if (result.outcome !== 'PUBLISHED') {
      return { post: updated, outcome: 'FAILED', error: result.error ?? '发布失败' };
    }
    await repository.appendAudit(request.user, {
      action: 'social_post.published',
      entityType: 'social_post',
      entityId: id,
      requestId: request.id,
      after: { externalPostId: updated?.externalPostId ?? '' },
    });
    return { post: updated, outcome: 'PUBLISHED' };
  });

  app.post('/api/v1/social-posts/:id/retry', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { id } = idParams.parse(request.params);
    const post = await loadPost(request.user, id);
    assertPostTransition(post, 'SCHEDULED');
    const updated = await repository.updateSocialPost(request.user, id, {
      status: 'SCHEDULED',
      scheduledAt: new Date(Date.now() + 60_000).toISOString(),
      lastError: '',
    });
    return { post: updated, note: '已重新排期，约 1 分钟内由发布守护扫描执行' };
  });

  app.post('/api/v1/social-posts/:id/cancel', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { id } = idParams.parse(request.params);
    const post = await loadPost(request.user, id);
    assertPostTransition(post, 'CANCELLED');
    const updated = await repository.updateSocialPost(request.user, id, { status: 'CANCELLED', scheduledAt: null });
    return { post: updated };
  });

  app.patch('/api/v1/social-posts/:id', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { id } = idParams.parse(request.params);
    const input = z
      .object({ body: z.string().trim().min(1).max(10000), linkUrl: z.string().trim().max(2000).default('') })
      .parse(request.body);
    const post = await loadPost(request.user, id);
    if (post.status !== 'DRAFT') throw new AppError(409, 'SOCIAL_POST_LOCKED', '仅草稿状态可编辑正文');
    const updated = await repository.updateSocialPost(request.user, id, input);
    return { post: updated };
  });

  /* ---------- 数据/评论回流（切片二） ---------- */

  app.post('/api/v1/companies/:companyId/social-sync', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    return syncPublishedPosts(repository, request.user, envRecord, fetcher, { companyId });
  });

  app.get('/api/v1/companies/:companyId/social-comments', { preHandler: authenticate }, async (request) => {
    const { companyId } = companyParams.parse(request.params);
    await requireCompany(request.user, companyId);
    const comments = await repository.listSocialComments(request.user, companyId);
    const posts = await repository.listSocialPosts(request.user, companyId);
    const postMap = new Map(posts.map((post) => [post.id, post]));
    return {
      items: comments.map((comment) => {
        const post = postMap.get(comment.postId);
        return {
          ...comment,
          postBody: post ? (post.body.length > 80 ? `${post.body.slice(0, 80)}…` : post.body) : '',
          postStatus: post?.status ?? '',
        };
      }),
    };
  });

  // 评论认领：仅可关联既有客户——社媒评论者显示名不足以支撑自动建档（对齐入池质量纪律）。
  // 认领后评论作为 INBOUND 消息进入该客户会话（渠道类型随平台），沟通中心可见可回复。
  app.post('/api/v1/social-comments/:id/claim', { preHandler: requireRole(...writeRoles) }, async (request) => {
    const { id } = idParams.parse(request.params);
    const input = z.object({ customerId: z.string().uuid() }).parse(request.body);
    const customer = await repository.getCustomer(request.user, input.customerId);
    if (!customer) throw notFound('客户');
    const claimed = await repository.claimSocialComment(request.user, id, input.customerId);
    if (!claimed) throw notFound('评论');
    const account = await repository.getSocialAccount(request.user, claimed.accountId);
    const channelType = account?.platform === 'LINKEDIN' ? 'LINKEDIN' : 'FACEBOOK';
    const channels = await repository.listCustomerChannels(request.user, input.customerId);
    let channel = channels.find((row) => row.type === channelType && row.address === (claimed.authorExternalId || claimed.authorName));
    if (!channel) {
      channel = await repository.createCustomerChannel(request.user, {
        companyId: claimed.companyId,
        customerId: input.customerId,
        contactId: null,
        type: channelType,
        scope: 'CONTACT',
        address: claimed.authorExternalId || claimed.authorName,
        displayName: claimed.authorName,
        verificationStatus: 'UNVERIFIED',
        sourceUrl: null,
      });
    }
    const conversation = await repository.ensureConversation(request.user, claimed.companyId, input.customerId);
    await repository.createConversationMessage(request.user, {
      companyId: claimed.companyId,
      conversationId: conversation.id,
      customerId: input.customerId,
      channelId: channel.id,
      channelType,
      direction: 'INBOUND',
      origin: 'SOCIAL_COMMENT_CLAIM',
      originalText: claimed.body,
      chineseText: claimed.body,
      externalReference: `social-comment:${claimed.externalCommentId}`,
      occurredAt: claimed.occurredAt ?? claimed.createdAt,
    });
    await repository.appendAudit(request.user, {
      action: 'social_comment.claimed',
      entityType: 'social_comment',
      entityId: id,
      requestId: request.id,
      after: { customerId: input.customerId, authorName: claimed.authorName },
    });
    return { comment: claimed };
  });
}
