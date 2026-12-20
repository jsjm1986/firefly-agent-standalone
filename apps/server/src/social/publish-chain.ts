import { assertOutboundAllowed } from '../mail/outbound-guard.js';
/**
 * 社媒发布链确定性状态机——BE-08 核心。
 *
 * 状态机：DRAFT → REVIEWED → SCHEDULED → PUBLISHING → PUBLISHED / FAILED
 * 硬约束「发前必审」：DRAFT 无法直达 SCHEDULED/PUBLISHING，未经 REVIEWED 一律 409。
 * 失败语义：瞬态错误（限流/5xx/网络）留 retryable 可人工重试；权限/参数错误如实标注。
 * 跨时区排期：前端以本地时间+时区提交，服务端一律存 UTC ISO，展示侧如实标注时区。
 */
import { AppError, type Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import type { SocialAccount, SocialPost } from '../db/types.js';
import { decryptSocialToken } from './token-crypto.js';
import { publishToAccount, type FetchLike } from './providers.js';

export function assertPostTransition(post: SocialPost, target: string): void {
  const legal: Record<string, string[]> = {
    DRAFT: ['REVIEWED', 'CANCELLED'],
    REVIEWED: ['SCHEDULED', 'DRAFT', 'CANCELLED'],
    SCHEDULED: ['PUBLISHING', 'CANCELLED', 'REVIEWED'],
    PUBLISHING: ['PUBLISHED', 'FAILED'],
    FAILED: ['SCHEDULED', 'CANCELLED'],
    PUBLISHED: [],
    CANCELLED: [],
  };
  if (!(legal[post.status] ?? []).includes(target)) {
    throw new AppError(409, 'SOCIAL_POST_TRANSITION_ILLEGAL', `帖子当前状态 ${post.status} 不允许转为 ${target}`);
  }
}

/** 排期前门禁：账号可发+发前必审+时间在未来。 */
export async function schedulePost(
  repository: Repository,
  principal: Principal,
  postId: string,
  input: { scheduledAt: string; timezone: string },
): Promise<SocialPost> {
  const post = await repository.getSocialPost(principal, postId);
  if (!post) throw new AppError(404, 'SOCIAL_POST_NOT_FOUND', '帖子不存在');
  assertPostTransition(post, 'SCHEDULED');
  const when = new Date(input.scheduledAt);
  if (!Number.isFinite(when.getTime())) throw new AppError(422, 'SCHEDULE_TIME_INVALID', '排期时间无法识别');
  if (when.getTime() <= Date.now()) throw new AppError(422, 'SCHEDULE_TIME_PAST', '排期时间必须在未来');
  const account = await repository.getSocialAccount(principal, post.accountId);
  if (!account || account.status !== 'ACTIVE') throw new AppError(409, 'SOCIAL_ACCOUNT_INACTIVE', '主页账号不可用，请先修复授权状态');
  const updated = await repository.updateSocialPost(principal, postId, {
    status: 'SCHEDULED',
    scheduledAt: when.toISOString(),
    timezone: input.timezone || post.timezone,
    lastError: '',
  });
  if (!updated) throw new AppError(409, 'SOCIAL_POST_CHANGED', '帖子状态已变化，请刷新后重试');
  return updated;
}

/** 单帖发布执行（守护扫描与立即发布共用咽喉）。 */
export async function executeSocialPost(
  repository: Repository,
  principal: Principal,
  postId: string,
  env: Record<string, string | undefined>,
  fetcher: FetchLike,
): Promise<{ outcome: 'PUBLISHED' | 'FAILED' | 'SKIPPED'; error?: string }> {
  const post = await repository.getSocialPost(principal, postId);
  if (!post) return { outcome: 'FAILED', error: '帖子不存在' };
  // UNCERTAIN 纪律（安全终审 Wave 1）：PUBLISHING 不再是合法入口——发布途中崩溃的帖子
  // 结局不确定（外发可能已成功），自动重发正是重复外发之源；卡死 PUBLISHING 需人工
  // 对照社媒后台核实后走 FAILED→重新排期，系统绝不替人做「重发」决断。
  if (post.status !== 'SCHEDULED') return { outcome: 'FAILED', error: `帖子状态 ${post.status} 不可发布` };
  const account = await repository.getSocialAccount(principal, post.accountId);
  if (!account) {
    await repository.updateSocialPost(principal, postId, {
      status: 'FAILED',
      lastError: '主页账号已删除',
      publishAttempts: post.publishAttempts + 1,
    });
    return { outcome: 'FAILED', error: '主页账号已删除' };
  }
  if (account.status !== 'ACTIVE') {
    await repository.updateSocialPost(principal, postId, {
      status: 'FAILED',
      lastError: `主页账号状态 ${account.status} 不可用`,
      publishAttempts: post.publishAttempts + 1,
    });
    return { outcome: 'FAILED', error: '账号不可用' };
  }
  // CAS 认领咽喉：读状态→置 PUBLISHING 必须原子——并发扫描（扫描互斥外的残余竞态/
  // 手动立即发布与扫描相遇）下至多一个执行者胜出，败者 SKIPPED 不构成失败也不计数。
  await assertOutboundAllowed(repository, principal);
  const claimed = await repository.updateSocialPostIfStatus(principal, postId, ['SCHEDULED'], { status: 'PUBLISHING' });
  if (!claimed) return { outcome: 'SKIPPED', error: '帖子已被并发执行者认领' };
  let token: string;
  try {
    token = decryptSocialToken(env, account.tokenEncrypted);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : '令牌解密失败';
    await repository.updateSocialPost(principal, postId, {
      status: 'FAILED',
      lastError: message,
      publishAttempts: post.publishAttempts + 1,
    });
    return { outcome: 'FAILED', error: message };
  }
  try {
    await assertOutboundAllowed(repository, principal);
  } catch (e) {
    await repository.updateSocialPostIfStatus(principal, postId, ['PUBLISHING'], { status: 'SCHEDULED' });
    throw e;
  }
  const result = await publishToAccount(fetcher, account, token, { body: post.body, linkUrl: post.linkUrl });
  if (result.ok) {
    await repository.updateSocialPost(principal, postId, {
      status: 'PUBLISHED',
      externalPostId: result.externalPostId,
      publishedAt: new Date().toISOString(),
      publishAttempts: post.publishAttempts + 1,
      lastError: '',
    });
    return { outcome: 'PUBLISHED' };
  }
  await repository.updateSocialPost(principal, postId, {
    status: 'FAILED',
    lastError: result.retryable ? `${result.error}（可重试）` : result.error,
    publishAttempts: post.publishAttempts + 1,
  });
  // 账号级健康回标：权限类失败暗示令牌失效。
  if (!result.retryable && /token|permission|expired|授权|权限/i.test(result.error)) {
    await repository.updateSocialAccount(principal, account.id, { status: 'ERROR', lastError: result.error });
  }
  return { outcome: 'FAILED', error: result.error };
}

/** 守护扫描：到期 SCHEDULED 帖逐条发布。返回处理计数供日志。 */
export async function scanDueSocialPosts(
  repository: Repository,
  tenants: string[],
  env: Record<string, string | undefined>,
  fetcher: FetchLike,
): Promise<{ due: number; published: number; failed: number }> {
  const nowIso = new Date().toISOString();
  let due = 0;
  let published = 0;
  let failed = 0;
  for (const tenantId of tenants) {
    const principal: Principal = {
      tenantId,
      userId: '00000000-0000-4000-8000-000000000000',
      email: 'social-scan@firefly.local',
      role: 'OWNER',
    };
    const posts = await repository.listDueSocialPosts(principal, nowIso);
    for (const post of posts) {
      due += 1;
      const res = await executeSocialPost(repository, principal, post.id, env, fetcher);
      if (res.outcome === 'PUBLISHED') published += 1;
      else if (res.outcome !== 'SKIPPED') failed += 1;
    }
  }
  return { due, published, failed };
}
