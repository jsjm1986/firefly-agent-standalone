/**
 * 社媒发布链面板（BE-08）——嵌入内容工坊。
 *
 * 账号接入：手动 Token 路径填入即测（真实外呼验证通过才落库）；
 * 发布链：拟稿 → 审核（发前必审）→ 排期 → 守护发布 → 回执/失败重试，
 * 状态机各步动作按当前状态如实用。
 */
import { App, Input, Select, Tag } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { ApiError, apiRequest } from '../api/client';
import { asArray, asString, isRecord } from '../utils/parse';
import {
  claimSocialComment,
  connectSocialAccount,
  composeSocialPost,
  deleteSocialAccount,
  loadSocialAccounts,
  loadSocialComments,
  loadSocialPosts,
  postAction,
  syncSocial,
  testSocialAccount,
  type SocialAccount,
  type SocialComment,
  type SocialPost,
} from '../api/social';
import { formatFullTime } from '../utils/time';

const PLATFORM_ZH: Record<string, string> = { FACEBOOK: 'Facebook', LINKEDIN: 'LinkedIn' };
const STATUS_ZH: Record<string, string> = {
  DRAFT: '草稿',
  REVIEWED: '已审核',
  SCHEDULED: '已排期',
  PUBLISHING: '发布中',
  PUBLISHED: '已发布',
  FAILED: '失败',
  CANCELLED: '已取消',
};
const STATUS_TONE: Record<string, string> = {
  DRAFT: 'default',
  REVIEWED: '#4a7c59',
  SCHEDULED: '#5b6b8c',
  PUBLISHING: '#96621c',
  PUBLISHED: '#2e6b3f',
  FAILED: '#b7392f',
  CANCELLED: '#999',
};

export function SocialPublishPanel({
  companyId,
  prefill,
}: {
  companyId: string;
  prefill?: { body: string; contentProjectId: string } | null;
}) {
  const { message } = App.useApp();
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [posts, setPosts] = useState<SocialPost[]>([]);
  const [comments, setComments] = useState<SocialComment[]>([]);
  const [claimInputs, setClaimInputs] = useState<Record<string, string>>({});
  const [claimOptions, setClaimOptions] = useState<Record<string, Array<{ value: string; label: string }>>>({});
  const [claimSelections, setClaimSelections] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  // 接入表单
  const [platform, setPlatform] = useState('FACEBOOK');
  const [pageId, setPageId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [connectOpen, setConnectOpen] = useState(false);
  // 拟稿表单
  const [draftAccount, setDraftAccount] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [draftLink, setDraftLink] = useState('');
  const [draftProjectId, setDraftProjectId] = useState<string | null>(null);
  // 排期输入（逐帖）
  const [scheduleInputs, setScheduleInputs] = useState<Record<string, string>>({});

  const reload = useCallback(async () => {
    try {
      const [accs, pts, cmts] = await Promise.all([
        loadSocialAccounts(companyId),
        loadSocialPosts(companyId),
        loadSocialComments(companyId),
      ]);
      setAccounts(accs);
      setPosts(pts);
      setComments(cmts);
      if (!draftAccount && accs.length > 0) setDraftAccount(accs[0]!.id);
    } catch {
      /* 首次加载失败保持空态 */
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 内容项目「排期发布」预填
  useEffect(() => {
    if (prefill) {
      setDraftBody(prefill.body);
      setDraftProjectId(prefill.contentProjectId);
    }
  }, [prefill]);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (cause) {
      message.error(cause instanceof ApiError ? cause.message : '操作失败，请重试');
    } finally {
      setBusy(null);
    }
  };

  const connect = () =>
    run('connect', async () => {
      await connectSocialAccount(companyId, {
        platform,
        displayName: displayName || pageId,
        externalPageId: pageId.trim(),
        accessToken: accessToken.trim(),
      });
      message.success('主页接入成功——连接测试已通过');
      setAccessToken('');
      setPageId('');
      setDisplayName('');
      setConnectOpen(false);
      await reload();
    });

  const compose = () =>
    run('compose', async () => {
      if (!draftAccount || !draftBody.trim()) return;
      await composeSocialPost(companyId, {
        accountId: draftAccount,
        body: draftBody.trim(),
        linkUrl: draftLink.trim(),
        contentProjectId: draftProjectId,
      });
      message.success('草稿已创建——审核通过后方可排期发布');
      setDraftBody('');
      setDraftLink('');
      setDraftProjectId(null);
      await reload();
    });

  const act = (postId: string, action: string, payload?: Record<string, unknown>, successText?: string) =>
    run(`${action}:${postId}`, async () => {
      const res = await postAction(postId, action, payload);
      if (res.outcome === 'FAILED') {
        message.error(`发布失败：${res.error ?? '原因未知'}——可修正后重试`);
      } else if (successText) {
        message.success(successText);
      }
      await reload();
    });

  const searchCustomers = async (commentId: string, term: string) => {
    if (!term.trim()) return;
    try {
      const res = await apiRequest(
        `/companies/${encodeURIComponent(companyId)}/customer-portfolio?search=${encodeURIComponent(term.trim())}&pageSize=10`,
      );
      const options = asArray((res as Record<string, unknown>)['items'])
        .filter(isRecord)
        .map((row) => {
          const customer = isRecord(row['customer']) ? row['customer'] : {};
          const id = asString(customer['id']);
          const name = asString(customer['legalName']);
          return id ? { value: id, label: name || id } : null;
        })
        .filter((x): x is { value: string; label: string } => x !== null);
      setClaimOptions((prev) => ({ ...prev, [commentId]: options }));
    } catch {
      /* 搜索失败保持原选项 */
    }
  };

  const accountOf = (post: SocialPost) => accounts.find((a) => a.id === post.accountId);

  return (
    <section className="ct-section" data-testid="social-publish-panel">
      <header className="ct-section-head">
        <h2>社媒发布链</h2>
        <span className="ct-section-note">主页接入 → 拟稿 → 审核 → 排期 → 发布全链；失败原因可见可重试</span>
      </header>

      {/* 主页账号区 */}
      <div className="sp-block">
        <div className="sp-block-head">
          <h3>已接入主页</h3>
          <button type="button" className="rg-btn rg-btn-sm" onClick={() => setConnectOpen((v) => !v)}>
            {connectOpen ? '收起' : '接入主页'}
          </button>
        </div>
        {connectOpen ? (
          <div className="sp-connect-form">
            <Select
              aria-label="平台"
              value={platform}
              onChange={setPlatform}
              options={[
                { value: 'FACEBOOK', label: 'Facebook 主页' },
                { value: 'LINKEDIN', label: 'LinkedIn 组织页' },
              ]}
            />
            <Input
              aria-label="主页标识"
              placeholder={platform === 'FACEBOOK' ? '主页 ID（数字）' : '组织 ID（数字）'}
              value={pageId}
              onChange={(e) => setPageId(e.target.value)}
            />
            <Input
              aria-label="显示名称"
              placeholder="显示名称（可选）"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
            <Input.Password
              aria-label="访问令牌"
              placeholder="访问令牌（填入即测，通过才保存）"
              value={accessToken}
              onChange={(e) => setAccessToken(e.target.value)}
            />
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              disabled={busy === 'connect' || !pageId.trim() || accessToken.trim().length < 8}
              onClick={() => void connect()}
            >
              {busy === 'connect' ? '正在测试连接…' : '测试并接入'}
            </button>
            <small className="sp-note">当前开放手动 Token 路径；聚合接入与官方应用直连尚未开放。</small>
          </div>
        ) : null}
        {accounts.length === 0 && !loading ? <p className="sp-empty">尚未接入主页——接入后即可把工坊内容排期发布到社媒。</p> : null}
        {accounts.length > 0 ? (
          <ul className="sp-account-list">
            {accounts.map((account) => (
              <li key={account.id} className="sp-account-item">
                <span className="sp-account-name">
                  <strong>{account.displayName}</strong>
                  <small>
                    {PLATFORM_ZH[account.platform] ?? account.platform} · {account.externalPageId}
                  </small>
                </span>
                <Tag color={account.status === 'ACTIVE' ? '#2e6b3f' : '#b7392f'}>
                  {account.status === 'ACTIVE' ? '授权正常' : '授权异常'}
                </Tag>
                {account.lastError ? <small className="sp-error">{account.lastError}</small> : null}
                <span className="sp-account-actions">
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm"
                    disabled={busy === `test:${account.id}`}
                    onClick={() =>
                      void run(`test:${account.id}`, async () => {
                        const res = await testSocialAccount(account.id);
                        if (res.ok) message.success('连接测试通过');
                        else message.error(`连接测试失败：${res.error ?? '未知原因'}`);
                        await reload();
                      })
                    }
                  >
                    测试连接
                  </button>
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm rg-btn-danger"
                    disabled={busy === `del:${account.id}`}
                    onClick={() =>
                      void run(`del:${account.id}`, async () => {
                        await deleteSocialAccount(account.id);
                        message.success('主页已断开');
                        await reload();
                      })
                    }
                  >
                    断开
                  </button>
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {/* 拟稿区 */}
      {accounts.length > 0 ? (
        <div className="sp-block">
          <div className="sp-block-head">
            <h3>拟稿</h3>
            {draftProjectId ? <Tag color="#5b6b8c">来自内容项目</Tag> : null}
          </div>
          <div className="sp-compose-form">
            <Select
              aria-label="发布账号"
              value={draftAccount || undefined}
              onChange={setDraftAccount}
              options={accounts.map((a) => ({ value: a.id, label: `${a.displayName}（${PLATFORM_ZH[a.platform] ?? a.platform}）` }))}
            />
            <Input.TextArea
              aria-label="帖子正文"
              rows={3}
              placeholder="帖子正文——发布前必须经过审核"
              value={draftBody}
              onChange={(e) => setDraftBody(e.target.value)}
            />
            <Input aria-label="链接" placeholder="附带链接（可选）" value={draftLink} onChange={(e) => setDraftLink(e.target.value)} />
            <button
              type="button"
              className="rg-btn rg-btn-sm"
              disabled={busy === 'compose' || !draftBody.trim() || !draftAccount}
              onClick={() => void compose()}
            >
              创建草稿
            </button>
          </div>
        </div>
      ) : null}

      {/* 帖子队列 */}
      {posts.length > 0 ? (
        <div className="sp-block">
          <div className="sp-block-head">
            <h3>发布队列</h3>
            <span className="ct-section-note">
              共 {posts.length} 帖
              <button
                type="button"
                className="rg-btn rg-btn-sm"
                style={{ marginLeft: 8 }}
                disabled={busy === 'sync'}
                onClick={() =>
                  void run('sync', async () => {
                    const res = await syncSocial(companyId);
                    if (res.errors.length > 0) message.warning(`同步完成但有 ${res.errors.length} 条失败：${res.errors[0]}`);
                    else message.success(`回流同步完成：${res.metricsRecorded} 帖指标、新增 ${res.commentsIngested} 条评论`);
                    await reload();
                  })
                }
              >
                {busy === 'sync' ? '同步中…' : '同步数据与评论'}
              </button>
            </span>
          </div>
          <ul className="sp-post-list">
            {posts.map((post) => {
              const account = accountOf(post);
              return (
                <li key={post.id} className={`sp-post-item sp-status-${post.status.toLowerCase()}`}>
                  <div className="sp-post-main">
                    <span className="sp-post-meta">
                      <Tag color={STATUS_TONE[post.status] ?? 'default'}>{STATUS_ZH[post.status] ?? post.status}</Tag>
                      <small>
                        {account?.displayName ?? '未知主页'} · {formatFullTime(post.createdAt)}
                      </small>
                    </span>
                    <p className="sp-post-body">{post.body.length > 140 ? `${post.body.slice(0, 140)}…` : post.body}</p>
                    {post.scheduledAt && post.status === 'SCHEDULED' ? (
                      <small className="sp-note">
                        排期 {formatFullTime(post.scheduledAt)}（{post.timezone}）
                      </small>
                    ) : null}
                    {post.status === 'PUBLISHED' ? (
                      <small className="sp-published-note">
                        已发布 {post.publishedAt ? formatFullTime(post.publishedAt) : ''} · 平台帖号 {post.externalPostId || '—'}
                        {post.metrics ? ` · 曝光 ${post.metrics.impressions} · 互动 ${post.metrics.engagedUsers}` : ''}
                      </small>
                    ) : null}
                    {post.status === 'FAILED' ? (
                      <small className="sp-error">
                        失败原因：{post.lastError || '未知'}（已尝试 {post.publishAttempts} 次）
                      </small>
                    ) : null}
                  </div>
                  <div className="sp-post-actions">
                    {post.status === 'DRAFT' ? (
                      <button
                        type="button"
                        className="rg-btn rg-btn-sm"
                        disabled={busy === `review:${post.id}`}
                        onClick={() => void act(post.id, 'review', {}, '审核通过——可排期发布')}
                      >
                        审核通过
                      </button>
                    ) : null}
                    {post.status === 'REVIEWED' ? (
                      <>
                        <input
                          type="datetime-local"
                          aria-label="排期时间"
                          className="sp-schedule-input"
                          value={scheduleInputs[post.id] ?? ''}
                          onChange={(e) => setScheduleInputs((prev) => ({ ...prev, [post.id]: e.target.value }))}
                        />
                        <button
                          type="button"
                          className="rg-btn rg-btn-sm"
                          disabled={busy === `schedule:${post.id}` || !scheduleInputs[post.id]}
                          onClick={() => {
                            const local = scheduleInputs[post.id];
                            if (!local) return;
                            const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
                            void act(
                              post.id,
                              'schedule',
                              { scheduledAt: new Date(local).toISOString(), timezone: tz },
                              '已排期——到点由发布守护自动执行',
                            );
                          }}
                        >
                          排期
                        </button>
                        <button
                          type="button"
                          className="rg-btn rg-btn-sm"
                          disabled={busy === `publish-now:${post.id}`}
                          onClick={() => void act(post.id, 'publish-now')}
                        >
                          立即发布
                        </button>
                      </>
                    ) : null}
                    {post.status === 'SCHEDULED' ? (
                      <button
                        type="button"
                        className="rg-btn rg-btn-sm"
                        disabled={busy === `publish-now:${post.id}`}
                        onClick={() => void act(post.id, 'publish-now')}
                      >
                        立即发布
                      </button>
                    ) : null}
                    {post.status === 'FAILED' ? (
                      <button
                        type="button"
                        className="rg-btn rg-btn-sm"
                        disabled={busy === `retry:${post.id}`}
                        onClick={() => void act(post.id, 'retry', {}, '已重新排期，约 1 分钟内自动重试')}
                      >
                        重试发布
                      </button>
                    ) : null}
                    {['DRAFT', 'REVIEWED', 'SCHEDULED', 'FAILED'].includes(post.status) ? (
                      <button
                        type="button"
                        className="rg-btn rg-btn-sm rg-btn-danger"
                        disabled={busy === `cancel:${post.id}`}
                        onClick={() => void act(post.id, 'cancel')}
                      >
                        取消
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {/* 评论回流通道——未认领评论不自动并户，人工认领后进客户会话 */}
      {comments.length > 0 ? (
        <div className="sp-block">
          <div className="sp-block-head">
            <h3>评论回流</h3>
            <span className="ct-section-note">认领后评论进入该客户会话，可在沟通中心跟进</span>
          </div>
          <ul className="sp-post-list">
            {comments.map((comment) => (
              <li key={comment.id} className="sp-post-item">
                <div className="sp-post-main">
                  <span className="sp-post-meta">
                    <strong>{comment.authorName || '未知用户'}</strong>
                    <small>{comment.occurredAt ? formatFullTime(comment.occurredAt) : formatFullTime(comment.createdAt)}</small>
                    {comment.claimedCustomerId ? <Tag color="#2e6b3f">已认领</Tag> : <Tag>待认领</Tag>}
                  </span>
                  <p className="sp-post-body">{comment.body}</p>
                  <small className="sp-note">评论于帖子：{comment.postBody || '—'}</small>
                </div>
                {!comment.claimedCustomerId ? (
                  <div className="sp-post-actions">
                    <Select
                      showSearch
                      filterOption={false}
                      style={{ width: 220 }}
                      placeholder="搜索客户名称…"
                      aria-label="认领客户"
                      value={claimSelections[comment.id] || undefined}
                      options={claimOptions[comment.id] ?? []}
                      onSearch={(term) => void searchCustomers(comment.id, term)}
                      onChange={(value) => {
                        setClaimSelections((prev) => ({ ...prev, [comment.id]: value }));
                        setClaimInputs((prev) => ({ ...prev, [comment.id]: value }));
                      }}
                    />
                    <button
                      type="button"
                      className="rg-btn rg-btn-sm"
                      disabled={busy === `claim:${comment.id}` || !(claimInputs[comment.id] ?? '').trim()}
                      onClick={() =>
                        void run(`claim:${comment.id}`, async () => {
                          await claimSocialComment(comment.id, (claimInputs[comment.id] ?? '').trim());
                          message.success('已认领——评论已进入该客户会话');
                          await reload();
                        })
                      }
                    >
                      认领给客户
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
