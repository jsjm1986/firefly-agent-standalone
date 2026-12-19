/**
 * BE-08 切片二：数据回流与评论回流。
 * 洞察按帖快照入库；评论幂等去重；认领进客户会话（仅既有客户，不自动建档）。
 */
import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { auth, registerUser } from './helpers/app.js';
import type { FetchLike } from '../src/social/providers.js';

const KEY = { EMAIL_TOKEN_ENCRYPTION_KEY: 'test-social-key-32bytes-padding!!' };

/** 全链 fetcher：连接/发布/洞察/评论全通。 */
const fullFetch: FetchLike = async (url, init) => {
  if (url.includes('/insights')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { name: 'post_impressions', values: [{ value: 1280 }] },
          { name: 'post_engaged_users', values: [{ value: 96 }] },
        ],
      }),
    };
  }
  if (url.includes('/comments')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          {
            id: 'cmt_001',
            message: '报价请联系我',
            from: { name: 'Carlos Mendez', id: 'psid_7788' },
            created_time: '2026-12-19T08:00:00Z',
          },
          { id: 'cmt_002', message: 'Good product', from: { name: 'Jane Wu', id: 'psid_9900' }, created_time: '2026-12-19T09:00:00Z' },
        ],
      }),
    };
  }
  if (url.includes('graph.facebook.com') && init?.method === 'POST') {
    return { ok: true, status: 200, json: async () => ({ id: '123456_789012' }) };
  }
  if (url.includes('graph.facebook.com')) {
    return { ok: true, status: 200, json: async () => ({ name: '安安玻纤官方主页' }) };
  }
  return { ok: false, status: 404, json: async () => ({ error: { message: 'unexpected' } }) };
};

async function bootWithPublishedPost() {
  const repository = new MemoryRepository();
  const app = await buildServer({ env: testEnv(KEY), repository, seedAnboDemo: false, fetchFn: fullFetch as never });
  const user = await registerUser(app, `sync-${Math.random()}@anbo.test`);
  const company = await repository.createCompany(user.principal as never, { legalName: '测试企业', displayName: '测试' });
  const accountRes = await app.inject({
    method: 'POST',
    url: `/api/v1/companies/${company.id}/social-accounts`,
    headers: auth(user.token),
    payload: { platform: 'FACEBOOK', displayName: '主页', externalPageId: '123456', accessToken: 'EAAG-token-12345678' },
  });
  const accountId = (accountRes.json() as { account: { id: string } }).account.id;
  const compose = await app.inject({
    method: 'POST',
    url: `/api/v1/companies/${company.id}/social-posts`,
    headers: auth(user.token),
    payload: { accountId, body: '产品发布帖正文' },
  });
  const postId = (compose.json() as { post: { id: string } }).post.id;
  await app.inject({ method: 'POST', url: `/api/v1/social-posts/${postId}/review`, headers: auth(user.token) });
  await app.inject({ method: 'POST', url: `/api/v1/social-posts/${postId}/publish-now`, headers: auth(user.token) });
  return { app, repository, user, company, postId };
}

describe('BE-08 数据回流', () => {
  it('同步后洞察快照入库并随帖子清单返回；评论幂等去重入库', async () => {
    const { app, user, company, postId } = await bootWithPublishedPost();
    const sync = await app.inject({ method: 'POST', url: `/api/v1/companies/${company.id}/social-sync`, headers: auth(user.token) });
    expect(sync.statusCode).toBe(200);
    const result = sync.json() as { posts: number; metricsRecorded: number; commentsIngested: number; errors: string[] };
    expect(result).toMatchObject({ posts: 1, metricsRecorded: 1, commentsIngested: 2, errors: [] });

    // 帖子清单携带最新指标
    const posts = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/social-posts`, headers: auth(user.token) });
    const items = (posts.json() as { items: Array<{ id: string; metrics: { impressions: number; engagedUsers: number } | null }> }).items;
    const mine = items.find((row) => row.id === postId);
    expect(mine?.metrics).toMatchObject({ impressions: 1280, engagedUsers: 96 });

    // 评论清单可见
    const comments = await app.inject({ method: 'GET', url: `/api/v1/companies/${company.id}/social-comments`, headers: auth(user.token) });
    const rows = (comments.json() as { items: Array<{ externalCommentId: string; authorName: string; postBody: string }> }).items;
    expect(rows).toHaveLength(2);
    expect(rows[0]?.postBody).toContain('产品发布帖');

    // 幂等：再次同步评论数不增
    const sync2 = await app.inject({ method: 'POST', url: `/api/v1/companies/${company.id}/social-sync`, headers: auth(user.token) });
    expect((sync2.json() as { commentsIngested: number }).commentsIngested).toBe(0);
    await app.close();
  });

  it('评论认领仅关联既有客户、入会话可查；不存在客户 404', async () => {
    const { app, repository, user, company } = await bootWithPublishedPost();
    await app.inject({ method: 'POST', url: `/api/v1/companies/${company.id}/social-sync`, headers: auth(user.token) });
    const commentsRes = await app.inject({
      method: 'GET',
      url: `/api/v1/companies/${company.id}/social-comments`,
      headers: auth(user.token),
    });
    const first = (commentsRes.json() as { items: Array<{ id: string; body: string }> }).items.find((row) => row.body === '报价请联系我');
    expect(first).toBeTruthy();

    // 不存在客户认领 404
    const bad = await app.inject({
      method: 'POST',
      url: `/api/v1/social-comments/${first!.id}/claim`,
      headers: auth(user.token),
      payload: { customerId: '00000000-0000-4000-8000-000000000000' },
    });
    expect(bad.statusCode).toBe(404);

    // 建客户并认领
    const intake = await repository.createCustomerIntake(
      user.principal as never,
      company.id,
      [{ legalName: 'Mendez Trading SA', countryCode: 'MX', source: '测试' }],
      false,
    );
    const customerId = intake[0]!.customerId;
    const claim = await app.inject({
      method: 'POST',
      url: `/api/v1/social-comments/${first!.id}/claim`,
      headers: auth(user.token),
      payload: { customerId },
    });
    expect(claim.statusCode).toBe(200);
    expect((claim.json() as { comment: { claimedCustomerId: string } }).comment.claimedCustomerId).toBe(customerId);

    // 会话中可查：INBOUND + 平台渠道 + 原文
    const conversation = await repository.ensureConversation(user.principal as never, company.id, customerId);
    const messages = await repository.listConversationMessages(user.principal as never, conversation.id);
    const social = messages.find((row) => row.externalReference === 'social-comment:cmt_001');
    expect(social).toBeTruthy();
    expect(social?.direction).toBe('INBOUND');
    expect(social?.channelType).toBe('FACEBOOK');
    expect(social?.originalText).toBe('报价请联系我');
    await app.close();
  });
});
