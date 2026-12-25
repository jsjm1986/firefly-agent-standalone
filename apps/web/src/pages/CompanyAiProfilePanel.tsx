/**
 * 企业画像 AI 作业契约 + 企业事实在线修订与锁改台账（/library?tab=profile）：
 * 1. 所见即 AI 所读：精确展示注入大模型与下游工作流的企业定位、出口能力、不做买方与禁说红线；
 * 2. 在线修订与按字段锁改：人工修订后重跑企业画像不会覆盖，支持单字段解锁；
 * 3. 单条事实在线修订：可改文字、切换「可对外引用 / 仅内部参考」、切换「锁定防覆盖」与核准/驳回。
 */
import { ProfileBuyerRoutes } from './ProfileBuyerRoutes';
import { useCallback, useEffect, useState } from 'react';
import { App } from 'antd';
import type { CompanyAiProfile } from '@firefly/shared';
import { apiRequest } from '../api/client';
import '../styles/ai-dossiers.css';

type ClaimRow = {
  id: string;
  category: string;
  product?: string;
  claimText: string;
  status: string;
  sensitive: boolean;
  locked?: boolean;
  evidenceSourceId?: string;
  evidenceExcerpt?: string;
};

type ApiPayload = {
  buyerGroups?: import('@firefly/shared').BuyerRouteGroup[];
  contract: CompanyAiProfile;
  claims: ClaimRow[];
  sourceTitles: Record<string, string>;
};

const splitLines = (text: string) =>
  text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

const splitComma = (text: string) =>
  text
    .split(/[,，、\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const CLAIM_CATEGORY_ZH: Record<string, string> = {
  CORE_PRODUCT: '主营产品',
  PRODUCT: '产品规格',
  APPLICATION: '应用场景',
  CERTIFICATION: '认证资质',
  CAPACITY: '产能交付',
  EXPORT: '出口经验',
  EXPORT_EXPERIENCE: '出口经验',
  COMPANY: '企业概况',
  COMPANY_INFO: '企业概况',
  TRADE_TERMS: '贸易条款',
  TARGET_MARKET: '目标市场',
  DIFFERENTIATOR: '核心优势',
  CONTACT: '联系方式',
  PRICING: '价格底线',
};

const FIELD_LABELS: Record<string, string> = {
  aiIdentity: 'AI 企业定位',
  exportCapabilitySummary: '出口与交付能力',
  coreAdvantages: '核心可引用优势',
  preferredBuyerSegments: '优先目标买方',
  excludedBuyerSegments: '明确不做买方',
  communicationBoundaries: '对外沟通边界',
  forbiddenClaims: '严禁承诺红线',
  publicSearchTerms: '公开检索词',
};

export function CompanyAiProfilePanel({ companyId, canWrite }: { companyId: string; canWrite: boolean }) {
  const { message } = App.useApp();
  const [data, setData] = useState<ApiPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [showPrompt, setShowPrompt] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  const [aiIdentity, setAiIdentity] = useState('');
  const [exportCap, setExportCap] = useState('');
  const [advantages, setAdvantages] = useState('');
  const [prefBuyers, setPrefBuyers] = useState('');
  const [exclBuyers, setExclBuyers] = useState('');
  const [boundaries, setBoundaries] = useState('');
  const [redlines, setRedlines] = useState('');
  const [searchTerms, setSearchTerms] = useState('');

  const [editingClaimId, setEditingClaimId] = useState('');
  const [claimTextDraft, setClaimTextDraft] = useState('');
  const [claimSavingId, setClaimSavingId] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await apiRequest<ApiPayload>(`/companies/${encodeURIComponent(companyId)}/profile/ai-contract`);
      setData(res);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '加载企业画像 AI 契约失败';
      setLoadError(msg);
      message.error(msg);
    } finally {
      setLoading(false);
    }
  }, [companyId, message]);

  useEffect(() => {
    void load();
  }, [load]);

  const startEdit = () => {
    if (!data) return;
    const c = data.contract;
    setAiIdentity(c.aiIdentity);
    setExportCap(c.exportCapabilitySummary);
    setAdvantages(c.coreAdvantages.join('\n'));
    setPrefBuyers(c.preferredBuyerSegments.join('、'));
    setExclBuyers(c.excludedBuyerSegments.join('、'));
    setBoundaries(c.communicationBoundaries.join('\n'));
    setRedlines(c.forbiddenClaims.join('\n'));
    setSearchTerms(c.publicSearchTerms.join('、'));
    setEditing(true);
  };

  const handleSaveContract = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data || !canWrite || saving) return;
    const c = data.contract;
    const patch: Record<string, unknown> = {};
    if (aiIdentity.trim() !== c.aiIdentity) patch.aiIdentity = aiIdentity.trim();
    if (exportCap.trim() !== c.exportCapabilitySummary) patch.exportCapabilitySummary = exportCap.trim();
    const nextAdv = splitLines(advantages);
    if (JSON.stringify(nextAdv) !== JSON.stringify(c.coreAdvantages)) patch.coreAdvantages = nextAdv;
    const nextPref = splitComma(prefBuyers);
    if (JSON.stringify(nextPref) !== JSON.stringify(c.preferredBuyerSegments)) patch.preferredBuyerSegments = nextPref;
    const nextExcl = splitComma(exclBuyers);
    if (JSON.stringify(nextExcl) !== JSON.stringify(c.excludedBuyerSegments)) patch.excludedBuyerSegments = nextExcl;
    const nextBound = splitLines(boundaries);
    if (JSON.stringify(nextBound) !== JSON.stringify(c.communicationBoundaries)) patch.communicationBoundaries = nextBound;
    const nextRed = splitLines(redlines);
    if (JSON.stringify(nextRed) !== JSON.stringify(c.forbiddenClaims)) patch.forbiddenClaims = nextRed;
    const nextTerms = splitComma(searchTerms);
    if (JSON.stringify(nextTerms) !== JSON.stringify(c.publicSearchTerms)) patch.publicSearchTerms = nextTerms;

    if (!Object.keys(patch).length) {
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      const res = await apiRequest<{ contract: CompanyAiProfile; message?: string }>(
        `/companies/${encodeURIComponent(companyId)}/profile/ai-contract`,
        { method: 'PUT', body: patch },
      );
      await load();
      setEditing(false);
      message.success(res.message || '已保存并锁定企业画像 AI 契约');
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleUnlock = async (field: string) => {
    if (!canWrite) return;
    try {
      await apiRequest<{ contract: CompanyAiProfile }>(`/companies/${encodeURIComponent(companyId)}/profile/ai-contract`, {
        method: 'PUT',
        body: { unlockFields: [field] },
      });
      await load();
      message.success(`已解锁「${FIELD_LABELS[field] ?? field}」，恢复随资料事实自动同步`);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '解锁失败');
    }
  };

  const patchClaim = async (claimId: string, body: Record<string, unknown>, okText: string) => {
    if (!canWrite || claimSavingId) return;
    setClaimSavingId(claimId);
    try {
      const res = await apiRequest<{ claim: ClaimRow }>(
        `/companies/${encodeURIComponent(companyId)}/claims/${encodeURIComponent(claimId)}`,
        { method: 'PATCH', body },
      );
      setData((prev) => (prev ? { ...prev, claims: prev.claims.map((c) => (c.id === claimId ? res.claim : c)) } : prev));
      setEditingClaimId('');
      message.success(okText);
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : '更新事实失败');
    } finally {
      setClaimSavingId('');
    }
  };

  if (loading) {
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
        <span />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="page-error">
        <p>{loadError || '无法加载企业画像 AI 契约'}</p>
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
          重试
        </button>
      </div>
    );
  }

  const { contract, claims, sourceTitles } = data;
  const approvedCount = claims.filter((c) => c.status === 'APPROVED').length;
  const lockedCount = claims.filter((c) => c.locked).length;

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <section className="aid-panel">
        <div className="aid-head">
          <div className="aid-title-group">
            <div className="aid-title-row">
              <h2>企业画像 AI 作业契约</h2>
              <span className="aid-badge aid-badge-indigo">V{contract.version}</span>
              <span className="aid-badge">已锁定 {contract.userEditedFields.length} 项</span>
            </div>
            <p className="aid-subtitle">
              优先给下游外贸 AI（主对话、选国调研、开发信、询盘回复与托管引擎）消费的企业级边界契约；手工修订项自动锁定，重跑画像不覆盖。
            </p>
          </div>
          <div className="aid-actions">
            <button type="button" className="rg-btn rg-btn-sm" onClick={() => setShowPrompt((v) => !v)}>
              {showPrompt ? '收起 AI 原文视图' : '查看 AI 读取原文'}
            </button>
            {canWrite && !editing ? (
              <button type="button" className="rg-btn rg-btn-sm rg-btn-primary" onClick={startEdit}>
                编辑修订并锁定
              </button>
            ) : null}
          </div>
        </div>

        {showPrompt && contract.aiPromptPreview ? (
          <div className="aid-prompt-box">
            <div className="aid-prompt-head">
              <span>所见即 AI 所读（画像确认单原文，逐字提供给 AI 使用）</span>
              <button
                type="button"
                className="rg-btn rg-btn-sm"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(contract.aiPromptPreview ?? '');
                    message.success('已复制 AI 读取原文');
                  } catch {
                    message.warning('复制失败，请手动选中文本复制');
                  }
                }}
              >
                复制全文
              </button>
            </div>
            <pre className="aid-prompt-pre">{contract.aiPromptPreview}</pre>
          </div>
        ) : null}

        {contract.userEditedFields.length > 0 ? (
          <div className="aid-tags">
            {contract.userEditedFields.map((field) => (
              <span key={field} className="aid-badge aid-badge-indigo">
                已锁定：{FIELD_LABELS[field] ?? field}
                {canWrite ? (
                  <button type="button" className="aid-unlock-btn" onClick={() => void handleUnlock(field)}>
                    解锁
                  </button>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}

        {editing ? (
          <form className="aid-form" onSubmit={(e) => void handleSaveContract(e)}>
            <label className="aid-field">
              AI 企业定位（无营销辞藻，直接说明企业做什么、怎么交付）
              <textarea value={aiIdentity} onChange={(e) => setAiIdentity(e.target.value)} />
            </label>
            <label className="aid-field">
              出口与交付能力摘要
              <textarea value={exportCap} onChange={(e) => setExportCap(e.target.value)} />
            </label>
            <div className="aid-grid-2">
              <label className="aid-field">
                优先目标买方（逗号或顿号分隔）
                <input value={prefBuyers} onChange={(e) => setPrefBuyers(e.target.value)} />
              </label>
              <label className="aid-field">
                明确不做的买方（逗号或顿号分隔，AI 筛客直接剔除）
                <input
                  value={exclBuyers}
                  onChange={(e) => setExclBuyers(e.target.value)}
                  placeholder="如：纯零售贸易商、要求 OA 90 天账期买家"
                />
              </label>
            </div>
            <div className="aid-grid-2">
              <label className="aid-field">
                可对外引用的核心优势（每行一条）
                <textarea value={advantages} onChange={(e) => setAdvantages(e.target.value)} />
              </label>
              <label className="aid-field">
                已核准公开检索词（逗号分隔）
                <textarea value={searchTerms} onChange={(e) => setSearchTerms(e.target.value)} />
              </label>
            </div>
            <div className="aid-grid-2">
              <label className="aid-field">
                对外沟通边界（每行一条）
                <textarea value={boundaries} onChange={(e) => setBoundaries(e.target.value)} />
              </label>
              <label className="aid-field">
                严禁对外承诺的红线（每行一条）
                <textarea value={redlines} onChange={(e) => setRedlines(e.target.value)} />
              </label>
            </div>
            <div className="aid-actions aid-sticky-actions">
              <button type="submit" className="rg-btn rg-btn-sm rg-btn-primary" disabled={saving}>
                {saving ? '保存中…' : '保存并锁定改动区块'}
              </button>
              <button type="button" className="rg-btn rg-btn-sm" onClick={() => setEditing(false)}>
                取消
              </button>
            </div>
          </form>
        ) : (
          <div className="aid-grid-2">
            <div className="aid-block">
              <h4>1. AI 企业定位与出口能力</h4>
              <p>{contract.aiIdentity}</p>
              <p style={{ color: 'var(--muted)', fontSize: 12.5 }}>{contract.exportCapabilitySummary}</p>
            </div>
            <div className="aid-block">
              <h4>2. 买方筛选与不做范围</h4>
              <div className="aid-tags">
                {contract.preferredBuyerSegments.length ? (
                  contract.preferredBuyerSegments.map((s) => (
                    <span key={s} className="aid-tag">
                      优先：{s}
                    </span>
                  ))
                ) : (
                  <span className="aid-subtitle">尚未指定优先买方</span>
                )}
                {contract.excludedBuyerSegments.map((s) => (
                  <span key={s} className="aid-tag aid-tag-danger">
                    不做：{s}
                  </span>
                ))}
              </div>
              {contract.publicSearchTerms.length ? (
                <div className="aid-tags">
                  {contract.publicSearchTerms.map((t) => (
                    <span key={t} className="aid-badge aid-tag-mono">
                      检索词：{t}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="aid-block">
              <h4>3. 可对外引用优势与沟通边界</h4>
              <ul className="aid-list">
                {contract.coreAdvantages.slice(0, 5).map((v, i) => (
                  <li key={`adv-${i}`}>{v}</li>
                ))}
                {contract.communicationBoundaries.slice(0, 4).map((b, i) => (
                  <li key={`bnd-${i}`}>[边界] {b}</li>
                ))}
                {!contract.coreAdvantages.length && !contract.communicationBoundaries.length ? (
                  <li>暂无可对外引用优势，请在下方事实台账核准或点击上方编辑补充。</li>
                ) : null}
              </ul>
            </div>
            <div className="aid-block aid-block-redline">
              <h4>4. 企业级严禁承诺红线</h4>
              <ul className="aid-list aid-list-danger">
                {contract.forbiddenClaims.length ? (
                  contract.forbiddenClaims.map((r, i) => <li key={`red-${i}`}>{r}</li>)
                ) : (
                  <li>未经企业资料核准的认证、产能、账期与案例严禁对外承诺。</li>
                )}
              </ul>
            </div>
          </div>
        )}
      </section>
      <ProfileBuyerRoutes companyId={companyId} groups={data.buyerGroups ?? []} />

      <section className="aid-panel">
        <div className="aid-head">
          <div className="aid-title-group">
            <div className="aid-title-row">
              <h3>企业事实核准与锁改台账（{claims.length} 条）</h3>
              <span className="aid-badge aid-badge-ok">已核准 {approvedCount} 条</span>
              <span className="aid-badge aid-badge-indigo">已锁定 {lockedCount} 条</span>
            </div>
            <p className="aid-subtitle">
              可直接修订事实表述、切换「可对外引用 / 仅内部参考」（释放安全技术参数给开发信使用），并锁定防重跑画像覆盖。
            </p>
          </div>
        </div>

        <div className="aid-table-wrap">
          <table className="aid-table">
            <thead>
              <tr>
                <th>类别 / 产品</th>
                <th>事实内容与来源</th>
                <th>AI 权限</th>
                <th>状态</th>
                {canWrite ? <th>操作</th> : null}
              </tr>
            </thead>
            <tbody>
              {claims.length === 0 ? (
                <tr>
                  <td colSpan={canWrite ? 5 : 4} style={{ color: 'var(--muted)' }}>
                    当前尚未提取到企业事实，请先在「原始资料库」上传企业资料并生成画像。
                  </td>
                </tr>
              ) : (
                claims.map((claim) => {
                  const isEditingThis = editingClaimId === claim.id;
                  const srcTitle = claim.evidenceSourceId ? sourceTitles[claim.evidenceSourceId] : '';
                  return (
                    <tr key={claim.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <div style={{ fontWeight: 600 }}>{CLAIM_CATEGORY_ZH[claim.category.toUpperCase()] ?? claim.category}</div>
                        {claim.product ? <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{claim.product}</div> : null}
                      </td>
                      <td>
                        {isEditingThis ? (
                          <div style={{ display: 'grid', gap: 6 }}>
                            <textarea
                              style={{ width: '100%', minHeight: 56, padding: 6, fontSize: 12.5 }}
                              value={claimTextDraft}
                              onChange={(e) => setClaimTextDraft(e.target.value)}
                            />
                            <div className="aid-actions">
                              <button
                                type="button"
                                className="rg-btn rg-btn-sm rg-btn-primary"
                                disabled={claimSavingId === claim.id}
                                onClick={() =>
                                  void patchClaim(claim.id, { claimText: claimTextDraft, locked: true }, '已修订并锁定该条事实')
                                }
                              >
                                保存并锁定
                              </button>
                              <button type="button" className="rg-btn rg-btn-sm" onClick={() => setEditingClaimId('')}>
                                取消
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div>
                            <div>{claim.claimText}</div>
                            {srcTitle ? <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>来源：{srcTitle}</div> : null}
                          </div>
                        )}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className={`aid-badge ${claim.sensitive ? 'aid-badge-danger' : 'aid-badge-ok'}`}>
                          {claim.sensitive ? '仅内部参考' : '可对外引用'}
                        </span>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          <span
                            className={`aid-badge ${
                              claim.status === 'APPROVED'
                                ? 'aid-badge-ok'
                                : claim.status === 'REJECTED'
                                  ? 'aid-badge-danger'
                                  : 'aid-badge-warn'
                            }`}
                          >
                            {claim.status === 'APPROVED' ? '已核准' : claim.status === 'REJECTED' ? '已驳回' : '待核准'}
                          </span>
                          {claim.locked ? <span className="aid-badge aid-badge-indigo">已锁</span> : null}
                        </div>
                      </td>
                      {canWrite ? (
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <div className="aid-actions">
                            <button
                              type="button"
                              className="rg-btn rg-btn-sm"
                              disabled={claimSavingId === claim.id}
                              onClick={() => {
                                setEditingClaimId(claim.id);
                                setClaimTextDraft(claim.claimText);
                              }}
                            >
                              修订
                            </button>
                            <button
                              type="button"
                              className="rg-btn rg-btn-sm"
                              disabled={claimSavingId === claim.id}
                              onClick={() =>
                                void patchClaim(
                                  claim.id,
                                  { sensitive: !claim.sensitive, locked: true },
                                  claim.sensitive ? '已开放对外引用并锁定' : '已设为仅内部参考并锁定',
                                )
                              }
                            >
                              {claim.sensitive ? '允许对外' : '转内部'}
                            </button>
                            <button
                              type="button"
                              className="rg-btn rg-btn-sm"
                              disabled={claimSavingId === claim.id}
                              onClick={() =>
                                void patchClaim(claim.id, { locked: !claim.locked }, claim.locked ? '已解锁该事实' : '已锁定防重跑覆盖')
                              }
                            >
                              {claim.locked ? '解锁' : '锁定'}
                            </button>
                            {claim.status !== 'APPROVED' ? (
                              <button
                                type="button"
                                className="rg-btn rg-btn-sm rg-btn-primary"
                                disabled={claimSavingId === claim.id}
                                onClick={() => void patchClaim(claim.id, { status: 'APPROVED' }, '已核准该条事实')}
                              >
                                核准
                              </button>
                            ) : null}
                          </div>
                        </td>
                      ) : null}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
