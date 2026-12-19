/**
 * 社媒发布链（BE-08）数据层。
 * 契约：apps/server/src/routes/social.ts——账号脱敏视图（无令牌字段）、
 * 帖子状态机 DRAFT→REVIEWED→SCHEDULED→PUBLISHED/FAILED。
 */
import { apiRequest } from './client';
import { asArray, asBoolean, asNumber, asRecord, asString, isRecord, pick } from '../utils/parse';

export type SocialAccount = {
  id: string;
  platform: string;
  displayName: string;
  externalPageId: string;
  connectionPath: string;
  capabilities: Record<string, boolean>;
  status: string;
  lastError: string;
  lastVerifiedAt: string;
  createdAt: string;
};

export type SocialPost = {
  id: string;
  accountId: string;
  contentProjectId: string;
  body: string;
  linkUrl: string;
  scheduledAt: string;
  timezone: string;
  status: string;
  publishAttempts: number;
  lastError: string;
  externalPostId: string;
  publishedAt: string;
  createdAt: string;
  metrics: { impressions: number; engagedUsers: number; fetchedAt: string } | null;
};

function parseAccount(raw: unknown): SocialAccount | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  const caps = asRecord(raw.capabilities);
  return {
    id,
    platform: asString(raw.platform),
    displayName: asString(raw.displayName),
    externalPageId: asString(raw.externalPageId),
    connectionPath: asString(raw.connectionPath),
    capabilities: Object.fromEntries(Object.entries(caps).map(([k, v]) => [k, asBoolean(v)])),
    status: asString(raw.status),
    lastError: asString(raw.lastError),
    lastVerifiedAt: asString(raw.lastVerifiedAt),
    createdAt: asString(raw.createdAt),
  };
}

function parsePost(raw: unknown): SocialPost | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id);
  if (!id) return null;
  return {
    id,
    accountId: asString(raw.accountId),
    contentProjectId: asString(raw.contentProjectId),
    body: asString(raw.body),
    linkUrl: asString(raw.linkUrl),
    scheduledAt: asString(raw.scheduledAt),
    timezone: asString(raw.timezone),
    status: asString(raw.status),
    publishAttempts: asNumber(raw.publishAttempts),
    lastError: asString(raw.lastError),
    externalPostId: asString(raw.externalPostId),
    publishedAt: asString(raw.publishedAt),
    createdAt: asString(raw.createdAt),
    metrics: isRecord(raw.metrics)
      ? {
          impressions: asNumber(raw.metrics.impressions),
          engagedUsers: asNumber(raw.metrics.engagedUsers),
          fetchedAt: asString(raw.metrics.fetchedAt),
        }
      : null,
  };
}

export async function loadSocialAccounts(companyId: string): Promise<SocialAccount[]> {
  const res = await apiRequest(`/companies/${encodeURIComponent(companyId)}/social-accounts`);
  return asArray(pick(res, 'items'))
    .map(parseAccount)
    .filter((x): x is SocialAccount => x !== null);
}

export async function connectSocialAccount(
  companyId: string,
  input: { platform: string; displayName: string; externalPageId: string; accessToken: string },
): Promise<SocialAccount> {
  const res = await apiRequest(`/companies/${encodeURIComponent(companyId)}/social-accounts`, { method: 'POST', body: input });
  const account = parseAccount(pick(res, 'account'));
  if (!account) throw new Error('账号响应形状漂移');
  return account;
}

export async function testSocialAccount(id: string): Promise<{ ok: boolean; error: string | null }> {
  const res = await apiRequest(`/social-accounts/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} });
  return { ok: asBoolean(pick(res, 'ok')), error: asString(pick(res, 'error')) || null };
}

export async function deleteSocialAccount(id: string): Promise<void> {
  await apiRequest(`/social-accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function loadSocialPosts(companyId: string): Promise<SocialPost[]> {
  const res = await apiRequest(`/companies/${encodeURIComponent(companyId)}/social-posts`);
  return asArray(pick(res, 'items'))
    .map(parsePost)
    .filter((x): x is SocialPost => x !== null);
}

export async function composeSocialPost(
  companyId: string,
  input: { accountId: string; body: string; linkUrl: string; contentProjectId?: string | null; timezone?: string },
): Promise<SocialPost> {
  const res = await apiRequest(`/companies/${encodeURIComponent(companyId)}/social-posts`, { method: 'POST', body: input });
  const post = parsePost(pick(res, 'post'));
  if (!post) throw new Error('帖子响应形状漂移');
  return post;
}

export type SocialComment = {
  id: string;
  postId: string;
  authorName: string;
  body: string;
  occurredAt: string;
  claimedCustomerId: string;
  postBody: string;
  createdAt: string;
};

export async function syncSocial(
  companyId: string,
): Promise<{ posts: number; metricsRecorded: number; commentsIngested: number; errors: string[] }> {
  const res = await apiRequest(`/companies/${encodeURIComponent(companyId)}/social-sync`, { method: 'POST', body: {} });
  return {
    posts: asNumber(pick(res, 'posts')),
    metricsRecorded: asNumber(pick(res, 'metricsRecorded')),
    commentsIngested: asNumber(pick(res, 'commentsIngested')),
    errors: asArray(pick(res, 'errors')).filter((x): x is string => typeof x === 'string'),
  };
}

export async function loadSocialComments(companyId: string): Promise<SocialComment[]> {
  const res = await apiRequest(`/companies/${encodeURIComponent(companyId)}/social-comments`);
  return asArray(pick(res, 'items'))
    .filter(isRecord)
    .map((raw) => ({
      id: asString(raw.id),
      postId: asString(raw.postId),
      authorName: asString(raw.authorName),
      body: asString(raw.body),
      occurredAt: asString(raw.occurredAt),
      claimedCustomerId: asString(raw.claimedCustomerId),
      postBody: asString(raw.postBody),
      createdAt: asString(raw.createdAt),
    }))
    .filter((x) => x.id.length > 0);
}

export async function claimSocialComment(id: string, customerId: string): Promise<void> {
  await apiRequest(`/social-comments/${encodeURIComponent(id)}/claim`, { method: 'POST', body: { customerId } });
}

export async function postAction(
  id: string,
  action: string,
  payload?: Record<string, unknown>,
): Promise<{ post: SocialPost | null; outcome?: string; error?: string }> {
  const res = await apiRequest(`/social-posts/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: payload ?? {} });
  return {
    post: parsePost(pick(res, 'post')),
    ...(asString(pick(res, 'outcome')) ? { outcome: asString(pick(res, 'outcome')) } : {}),
    ...(asString(pick(res, 'error')) ? { error: asString(pick(res, 'error')) } : {}),
  };
}
