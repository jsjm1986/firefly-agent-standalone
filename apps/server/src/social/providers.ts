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
