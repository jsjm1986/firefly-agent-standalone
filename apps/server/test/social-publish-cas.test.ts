/**
 * 社媒发布 CAS 认领（安全终审 Wave 1）：三个审查维度独立互证的重复外发缺陷整改锁定。
 * 整改前：读状态→置 PUBLISHING 两步无原子性+扫描无互斥，同一帖可向 FB/LinkedIn 真实重复外发。
 * 整改后：CAS 认领至多一人胜出；PUBLISHING 卡死不再自动重发（UNCERTAIN 纪律——
 * 发布途中崩溃结局不确定，系统绝不替人做「重发」决断）。
 */
import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/server.js';
import { testEnv } from '../src/env.js';
import { MemoryRepository } from '../src/db/memory-repository.js';
import { auth, registerUser } from './helpers/app.js';
import { executeSocialPost } from '../src/social/publish-chain.js';
import type { FetchLike } from '../src/social/providers.js';

/** 计数+人为延迟的 fetcher：拉宽竞态窗口，实证 CAS 而非依赖时运气。 */
function countingFetch(counter: { publishCalls: number }, delayMs = 30): FetchLike {
  return async (url, init) => {
    if (url.includes('graph.facebook.com') && init?.method === 'POST') {
      counter.publishCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { ok: true, status: 200, json: async () => ({ id: '123456_789012' }) };
    }
    return { ok: true, status: 200, json: async () => ({ name: '测试主页' }) };
  };
}

async function fixture(counter: { publishCalls: number }) {
  const repository = new MemoryRepository();
  const app = await buildServer({
    env: testEnv({ EMAIL_TOKEN_ENCRYPTION_KEY: 'test-social-key-32bytes-padding!!' }),
    repository,
    seedAnboDemo: false,
    fetchFn: countingFetch(counter) as never,
  });
  const user = await registerUser(app, 'cas-owner@anbo.test');
  const company = await repository.createCompany(user.principal as never, { legalName: '测试企业', displayName: '测试' });
  await app.inject({
    method: 'POST',
    url: `/api/v1/companies/${company.id}/social-accounts`,
    headers: auth(user.token),
    payload: { platform: 'FACEBOOK', displayName: '测试主页', externalPageId: '123456', accessToken: 'EAAG-test-token' },
  });
  const accounts = await repository.listSocialAccounts(user.principal as never, company.id);
  const post = await repository.createSocialPost(user.principal as never, {
    accountId: accounts[0]!.id,
    companyId: company.id,
    body: '并发认领测试帖',
    linkUrl: '',
    mediaAssetIds: [],
  });
  // 走真实状态机：REVIEWED → SCHEDULED
  await repository.updateSocialPost(user.principal as never, post.id, { status: 'REVIEWED' });
  await repository.updateSocialPost(user.principal as never, post.id, {
    status: 'SCHEDULED',
    scheduledAt: new Date(Date.now() - 1000).toISOString(),
  });
  return { repository, principal: user.principal, postId: post.id };
}

describe('社媒发布 CAS 认领', () => {
  it('并发双执行者：至多一人胜出，供应商只被调用一次——重复外发在咽喉处封死', async () => {
    const counter = { publishCalls: 0 };
    const { repository, principal, postId } = await fixture(counter);
    const env = { EMAIL_TOKEN_ENCRYPTION_KEY: 'test-social-key-32bytes-padding!!' };

    const [r1, r2] = await Promise.all([
      executeSocialPost(repository, principal as never, postId, env, countingFetch(counter)),
      executeSocialPost(repository, principal as never, postId, env, countingFetch(counter)),
    ]);
    const outcomes = [r1.outcome, r2.outcome].sort();
    expect(outcomes).toEqual(['PUBLISHED', 'SKIPPED']);
    expect(counter.publishCalls).toBe(1);
  });

  it('串行重入：已发布帖再次执行被拒——状态机不再回到发布咽喉', async () => {
    const counter = { publishCalls: 0 };
    const { repository, principal, postId } = await fixture(counter);
    const env = { EMAIL_TOKEN_ENCRYPTION_KEY: 'test-social-key-32bytes-padding!!' };
    const first = await executeSocialPost(repository, principal as never, postId, env, countingFetch(counter));
    expect(first.outcome).toBe('PUBLISHED');
    const second = await executeSocialPost(repository, principal as never, postId, env, countingFetch(counter));
    expect(second.outcome).toBe('FAILED');
    expect(second.error).toContain('PUBLISHED');
    expect(counter.publishCalls).toBe(1);
  });

  it('UNCERTAIN 纪律：卡死 PUBLISHING 帖不再自动重发——崩溃时结局不确定，系统不替人做重发决断', async () => {
    const counter = { publishCalls: 0 };
    const { repository, principal, postId } = await fixture(counter);
    const env = { EMAIL_TOKEN_ENCRYPTION_KEY: 'test-social-key-32bytes-padding!!' };
    // 模拟发布途中崩溃：帖卡 PUBLISHING
    await repository.updateSocialPost(principal as never, postId, { status: 'PUBLISHING' });
    const res = await executeSocialPost(repository, principal as never, postId, env, countingFetch(counter));
    expect(res.outcome).toBe('FAILED');
    expect(res.error).toContain('PUBLISHING');
    expect(counter.publishCalls).toBe(0); // 关键：供应商零调用——旧逻辑此处会重发
  });
});
