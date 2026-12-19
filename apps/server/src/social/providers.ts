/**
 * 社媒平台 Provider 抽象——按平台封装真实 API 形态。
 *
 * 诚实边界：MANUAL_TOKEN 路径的 Facebook Graph / LinkedIn REST 调用是真实 API 实现，
 * 但无真实令牌时无法端到端验证——接入页「测试连接」即真实外呼验证，结果如实呈现。
 * ZERNIO / OFFICIAL_APP / META_IMPORT 路径在账号模型中登记占位，未经真实接入验证前
 * 不提供实现，诚实返回「该接入路径尚未开放」而非伪造成功。
 */
import type { SocialAccount } from '../db/types.js';

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

export type ConnectionTestResult = { ok: true; displayName: string; capabilities: Record<string, boolean> } | { ok: false; error: string };

export type PublishResult = { ok: true; externalPostId: string } | { ok: false; error: string; retryable: boolean };

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';

function errorMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === 'object') {
    const err = (payload as Record<string, unknown>)['error'];
    if (err && typeof err === 'object' && typeof (err as Record<string, unknown>)['message'] === 'string') {
      return String((err as Record<string, unknown>)['message']);
    }
    if (typeof (payload as Record<string, unknown>)['message'] === 'string') return String((payload as Record<string, unknown>)['message']);
  }
  return fallback;
}

/** 瞬态错误（限流/5xx/网络）可重试；权限/参数类 4xx 重试无意义。 */
function retryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export async function testFacebookConnection(fetcher: FetchLike, token: string, pageId: string): Promise<ConnectionTestResult> {
  try {
    const res = await fetcher(`${GRAPH_BASE}/${encodeURIComponent(pageId)}?fields=name&access_token=${encodeURIComponent(token)}`);
    const payload = await res.json();
    if (!res.ok) return { ok: false, error: errorMessage(payload, `Facebook 返回 ${res.status}`) };
    const name = (payload as Record<string, unknown>)['name'];
    return {
      ok: true,
      displayName: typeof name === 'string' && name ? name : pageId,
      // 手动 Token 路径能力矩阵如实登记：可发布可读洞察；排期由本系统侧实现。
      capabilities: { publish: true, schedule: true, insights: true, comments: true },
    };
  } catch (cause) {
    return { ok: false, error: `网络不可达：${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

export async function publishFacebookPost(
  fetcher: FetchLike,
  token: string,
  pageId: string,
  input: { body: string; linkUrl: string },
): Promise<PublishResult> {
  try {
    const params = new URLSearchParams({ message: input.body, access_token: token });
    if (input.linkUrl) params.set('link', input.linkUrl);
    const res = await fetcher(`${GRAPH_BASE}/${encodeURIComponent(pageId)}/feed`, { method: 'POST', body: params.toString() });
    const payload = await res.json();
    if (!res.ok) return { ok: false, error: errorMessage(payload, `Facebook 返回 ${res.status}`), retryable: retryableStatus(res.status) };
    const id = (payload as Record<string, unknown>)['id'];
    if (typeof id !== 'string' || !id) return { ok: false, error: 'Facebook 未返回帖子标识', retryable: false };
    return { ok: true, externalPostId: id };
  } catch (cause) {
    return { ok: false, error: `网络不可达：${cause instanceof Error ? cause.message : String(cause)}`, retryable: true };
  }
}

export async function testLinkedinConnection(fetcher: FetchLike, token: string, organizationId: string): Promise<ConnectionTestResult> {
  try {
    const res = await fetcher(`https://api.linkedin.com/rest/organizations/${encodeURIComponent(organizationId)}`, {
      headers: { Authorization: `Bearer ${token}`, 'Linkedin-Version': '202401', 'X-Restli-Protocol-Version': '2.0.0' },
    });
    const payload = await res.json();
    if (!res.ok) return { ok: false, error: errorMessage(payload, `LinkedIn 返回 ${res.status}`) };
    const name = (payload as Record<string, unknown>)['localizedName'];
    return {
      ok: true,
      displayName: typeof name === 'string' && name ? name : organizationId,
      capabilities: { publish: true, schedule: true, insights: false, comments: false },
    };
  } catch (cause) {
    return { ok: false, error: `网络不可达：${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

export async function publishLinkedinPost(
  fetcher: FetchLike,
  token: string,
  organizationId: string,
  input: { body: string; linkUrl: string },
): Promise<PublishResult> {
  try {
    const commentary = input.linkUrl ? `${input.body}\n\n${input.linkUrl}` : input.body;
    const res = await fetcher('https://api.linkedin.com/rest/posts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Linkedin-Version': '202401',
        'X-Restli-Protocol-Version': '2.0.0',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        author: `urn:li:organization:${organizationId}`,
        commentary,
        visibility: 'PUBLIC',
        distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: 'PUBLISHED',
        isReshareDisabledByAuthor: false,
      }),
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      return { ok: false, error: errorMessage(payload, `LinkedIn 返回 ${res.status}`), retryable: retryableStatus(res.status) };
    }
    // LinkedIn 发帖成功返回 201 + x-restli-id 头；fetch 抽象无法读头时以 organizations 实体回退标注。
    const payload = await res.json().catch(() => null);
    const id = payload && typeof payload === 'object' ? String((payload as Record<string, unknown>)['id'] ?? '') : '';
    return { ok: true, externalPostId: id || `urn:li:organization:${organizationId}:posted` };
  } catch (cause) {
    return { ok: false, error: `网络不可达：${cause instanceof Error ? cause.message : String(cause)}`, retryable: true };
  }
}

/** 平台分发：未实现的接入路径诚实拒绝，不伪造成功。 */
export async function testAccountConnection(
  fetcher: FetchLike,
  account: Pick<SocialAccount, 'platform' | 'connectionPath' | 'externalPageId'>,
  token: string,
): Promise<ConnectionTestResult> {
  if (account.connectionPath !== 'MANUAL_TOKEN') {
    return { ok: false, error: '该接入路径（聚合/官方应用）尚未开放接入，当前支持手动 Token 路径' };
  }
  if (account.platform === 'FACEBOOK') return testFacebookConnection(fetcher, token, account.externalPageId);
  if (account.platform === 'LINKEDIN') return testLinkedinConnection(fetcher, token, account.externalPageId);
  return { ok: false, error: `未知平台 ${account.platform}` };
}

export async function publishToAccount(
  fetcher: FetchLike,
  account: Pick<SocialAccount, 'platform' | 'connectionPath' | 'externalPageId'>,
  token: string,
  input: { body: string; linkUrl: string },
): Promise<PublishResult> {
  if (account.connectionPath !== 'MANUAL_TOKEN') {
    return { ok: false, error: '该接入路径尚未开放，无法发布', retryable: false };
  }
  if (account.platform === 'FACEBOOK') return publishFacebookPost(fetcher, token, account.externalPageId, input);
  if (account.platform === 'LINKEDIN') return publishLinkedinPost(fetcher, token, account.externalPageId, input);
  return { ok: false, error: `未知平台 ${account.platform}`, retryable: false };
}
/* ---------- 数据回流（切片二）：Facebook 真实 API 形态；LinkedIn 能力如实标注不支持 ---------- */

export type PostInsights = { ok: true; impressions: number; engagedUsers: number } | { ok: false; error: string };

export type FetchedComment = {
  externalCommentId: string;
  authorName: string;
  authorExternalId: string;
  body: string;
  occurredAt: string | null;
};

export type CommentsResult = { ok: true; comments: FetchedComment[] } | { ok: false; error: string };

/** Facebook 帖洞察：post_impressions / post_engaged_users。 */
export async function fetchFacebookInsights(fetcher: FetchLike, token: string, externalPostId: string): Promise<PostInsights> {
  try {
    const res = await fetcher(
      `${GRAPH_BASE}/${encodeURIComponent(externalPostId)}/insights?metric=post_impressions,post_engaged_users&access_token=${encodeURIComponent(token)}`,
    );
    const payload = await res.json();
    if (!res.ok) return { ok: false, error: errorMessage(payload, `Facebook 返回 ${res.status}`) };
    const rows = Array.isArray((payload as Record<string, unknown>)['data'])
      ? ((payload as Record<string, unknown>)['data'] as unknown[])
      : [];
    let impressions = 0;
    let engagedUsers = 0;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const name = String((row as Record<string, unknown>)['name'] ?? '');
      const values = Array.isArray((row as Record<string, unknown>)['values'])
        ? ((row as Record<string, unknown>)['values'] as unknown[])
        : [];
      const value = values[0] && typeof values[0] === 'object' ? Number((values[0] as Record<string, unknown>)['value'] ?? 0) : 0;
      if (name === 'post_impressions') impressions = Number.isFinite(value) ? value : 0;
      if (name === 'post_engaged_users') engagedUsers = Number.isFinite(value) ? value : 0;
    }
    return { ok: true, impressions, engagedUsers };
  } catch (cause) {
    return { ok: false, error: `网络不可达：${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

/** Facebook 帖评论：id/message/from/created_time。 */
export async function fetchFacebookComments(fetcher: FetchLike, token: string, externalPostId: string): Promise<CommentsResult> {
  try {
    const res = await fetcher(
      `${GRAPH_BASE}/${encodeURIComponent(externalPostId)}/comments?fields=id,message,from,created_time&limit=100&access_token=${encodeURIComponent(token)}`,
    );
    const payload = await res.json();
    if (!res.ok) return { ok: false, error: errorMessage(payload, `Facebook 返回 ${res.status}`) };
    const rows = Array.isArray((payload as Record<string, unknown>)['data'])
      ? ((payload as Record<string, unknown>)['data'] as unknown[])
      : [];
    const comments: FetchedComment[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const rec = row as Record<string, unknown>;
      const from = rec['from'] && typeof rec['from'] === 'object' ? (rec['from'] as Record<string, unknown>) : {};
      const id = typeof rec['id'] === 'string' ? rec['id'] : '';
      if (!id) continue;
      comments.push({
        externalCommentId: id,
        authorName: typeof from['name'] === 'string' ? from['name'] : '',
        authorExternalId: typeof from['id'] === 'string' ? from['id'] : '',
        body: typeof rec['message'] === 'string' ? rec['message'] : '',
        occurredAt: typeof rec['created_time'] === 'string' ? rec['created_time'] : null,
      });
    }
    return { ok: true, comments };
  } catch (cause) {
    return { ok: false, error: `网络不可达：${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

/** 平台分发：LinkedIn 组织页洞察/评论 API 需额外权限申请，能力矩阵如实标注 false，此处诚实拒绝。 */
export async function fetchPostInsights(
  fetcher: FetchLike,
  account: Pick<SocialAccount, 'platform' | 'connectionPath' | 'externalPageId'>,
  token: string,
  externalPostId: string,
): Promise<PostInsights> {
  if (account.platform === 'FACEBOOK' && account.connectionPath === 'MANUAL_TOKEN')
    return fetchFacebookInsights(fetcher, token, externalPostId);
  return { ok: false, error: '该平台/接入路径暂不支持数据回流' };
}

export async function fetchPostComments(
  fetcher: FetchLike,
  account: Pick<SocialAccount, 'platform' | 'connectionPath' | 'externalPageId'>,
  token: string,
  externalPostId: string,
): Promise<CommentsResult> {
  if (account.platform === 'FACEBOOK' && account.connectionPath === 'MANUAL_TOKEN')
    return fetchFacebookComments(fetcher, token, externalPostId);
  return { ok: false, error: '该平台/接入路径暂不支持评论回流' };
}
