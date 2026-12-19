/**
 * 社媒数据/评论回流同步（BE-08 切片二）。
 *
 * 对已发布帖逐条拉取洞察快照与评论：洞察按帖周期入库；评论幂等去重（平台帖号+评论号），
 * 未认领评论不自动并户——对齐邮件中心「未归属来信认领」纪律，认领动作在路由层人工触发。
 */
import type { Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { decryptSocialToken } from './token-crypto.js';
import { fetchPostInsights, fetchPostComments, type FetchLike } from './providers.js';

export async function syncPublishedPosts(
  repository: Repository,
  principal: Principal,
  env: Record<string, string | undefined>,
  fetcher: FetchLike,
  input: { companyId?: string } = {},
): Promise<{ posts: number; metricsRecorded: number; commentsIngested: number; errors: string[] }> {
  const posts = await repository.listPublishedSocialPosts(principal, input.companyId);
  let metricsRecorded = 0;
  let commentsIngested = 0;
  const errors: string[] = [];
  for (const post of posts) {
    if (!post.externalPostId) continue;
    const account = await repository.getSocialAccount(principal, post.accountId);
    if (!account || account.status === 'REVOKED') continue;
    let token: string;
    try {
      token = decryptSocialToken(env, account.tokenEncrypted);
    } catch {
      errors.push(`帖子 ${post.id}：令牌解密失败`);
      continue;
    }
    const insights = await fetchPostInsights(fetcher, account, token, post.externalPostId);
    if (insights.ok) {
      await repository.recordSocialPostMetric(principal, {
        postId: post.id,
        impressions: insights.impressions,
        engagedUsers: insights.engagedUsers,
      });
      metricsRecorded += 1;
    } else {
      errors.push(`帖子 ${post.id} 洞察：${insights.error}`);
    }
    const comments = await fetchPostComments(fetcher, account, token, post.externalPostId);
    if (comments.ok) {
      for (const row of comments.comments) {
        const res = await repository.upsertSocialComment(principal, {
          companyId: post.companyId,
          accountId: account.id,
          postId: post.id,
          externalCommentId: row.externalCommentId,
          authorName: row.authorName,
          authorExternalId: row.authorExternalId,
          body: row.body,
          occurredAt: row.occurredAt,
        });
        if (res.created) commentsIngested += 1;
      }
    } else {
      errors.push(`帖子 ${post.id} 评论：${comments.error}`);
    }
  }
  return { posts: posts.length, metricsRecorded, commentsIngested, errors };
}
