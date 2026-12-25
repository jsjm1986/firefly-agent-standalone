/**
 * 托管设置核心标签页集合：
 * 1. AutopilotPolicyTab — 托管开关、自治模式、发信风控与序列节拍；
 * 2. QuickProfileConfirmTab — 一屏式《企业托管档案确认单》（替代逐条点 20 次 Claim）；
 * 3. UnifiedMailTab — 通用企业邮箱 SMTP/IMAP（阿里/腾讯/网易/Gmail/Outlook）+ Zoho 企业邮箱；
 * 4. NotificationsAndDataTab — 企业微信/飞书/钉钉/ntfy/邮件推送 + 真实可用数据源。
 */
import { App, Modal } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  BUYER_SOURCE_TIER_LABELS,
  resolveAutonomyLevel,
  type AutonomyLevel,
  type AutopilotPolicy,
  type FullAutoReadiness,
  type IntelligenceDataSourceStatus,
  type NotificationChannelConfig,
  type NotificationProvider,
  type SmtpDnsReport,
  type SmtpMailboxView,
  type SmtpSenderPoolView,
} from '@firefly/shared';
import { apiRequest } from '../api/client';
import { useWorkspace } from '../WorkspaceScope';
import { asArray, asString, isRecord, pick } from '../utils/parse';
import { EmailConnectionPanel } from './EmailConnectionPanel';
import { AssessmentLinkageNote } from '../components/AssessmentLinkageNote';

/* ---------- 1. 托管策略与自治边界 ---------- */

export function AutopilotPolicyTab({ companyId, isAdmin }: { companyId: string; isAdmin: boolean }) {
  const { message, modal } = App.useApp();
  const [policy, setPolicy] = useState<AutopilotPolicy | null>(null);
  const [readiness, setReadiness] = useState<FullAutoReadiness | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const [policyRes, readinessRes] = await Promise.all([
        apiRequest<{ policy: AutopilotPolicy }>(`/companies/${encodeURIComponent(companyId)}/autopilot/policy`),
        apiRequest<{ readiness: FullAutoReadiness }>(`/companies/${encodeURIComponent(companyId)}/autonomy-readiness`).catch(() => ({
          readiness: null,
        })),
      ]);
      setPolicy(policyRes.policy);
      setReadiness(readinessRes.readiness);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '读取托管策略失败';
      setLoadError(msg);
      message.error(msg);
    }
  }, [companyId, message]);

  useEffect(() => {
    void load();
  }, [load]);

  const currentLevel = policy ? resolveAutonomyLevel(policy) : 'L1_DRAFT_REVIEW';
  const selectMode = (nextLevel: AutonomyLevel) => {
    if (!policy || !isAdmin || busy) return;
    if (nextLevel === 'L3_FULL_AUTO' && readiness && !readiness.eligibleForFullAuto) {
      message.warning(readiness.headline);
      return;
    }
    setPolicy({ ...policy, autonomyLevel: nextLevel });
  };

  const performSave = async (authorizeFullAuto: boolean) => {
    if (!policy || busy) return;
    setBusy(true);
    try {
      const res = await apiRequest<{ policy: AutopilotPolicy }>(`/companies/${encodeURIComponent(companyId)}/autopilot/policy`, {
        method: 'PUT',
        body: { ...policy, authorizeFullAuto },
      });
      setPolicy(res.policy);
      message.success(res.policy.enabled ? '托管策略已保存并启用自动巡检' : '托管策略已保存');
      const nextReadiness = await apiRequest<{ readiness: FullAutoReadiness }>(
        `/companies/${encodeURIComponent(companyId)}/autonomy-readiness`,
      ).catch(() => null);
      if (nextReadiness) setReadiness(nextReadiness.readiness);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存托管策略失败');
    } finally {
      setBusy(false);
    }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!policy || busy) return;
    if (policy.enabled && resolveAutonomyLevel(policy) === 'L3_FULL_AUTO' && readiness && !readiness.eligibleForFullAuto) {
      message.warning(readiness.headline);
      return;
    }
    const authorizeFullAuto = resolveAutonomyLevel(policy) === 'L3_FULL_AUTO' && !policy.fullAutoAuthorizedAt;
    if (authorizeFullAuto) {
      modal.confirm({
        title: '授权全自动',
        content: '授权后，启用巡检时常规开发信与跟进可不经批示自动发出（询盘/报价/VIP 红线仍拦截）。确认授权并保存？',
        okText: '授权并保存',
        cancelText: '再想想',
        onOk: () => void performSave(true),
      });
      return;
    }
    void performSave(false);
  };

  if (loadError && !policy) {
    return (
      <div className="page-error">
        <p>{loadError}</p>
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void load()}>
          重试
        </button>
      </div>
    );
  }

  if (!policy) {
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
      </div>
    );
  }

  return (
    <form className="hs-grid" onSubmit={(e) => void save(e)}>
      <AssessmentLinkageNote companyId={companyId} target="autopilotHint" />
      <section className="hs-block">
        <div className="hs-block-head">
          <div>
            <h2>自动托管总控</h2>
            <p>开启后，系统按设定周期自动同步来信、核验入池新买家、推进多步开发序列并整理批示包。</p>
          </div>
        </div>

        <div className="hs-checks">
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.enabled}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, enabled: e.target.checked })}
            />
            <span>
              <strong>启用后台定时托管巡检</strong>
              <small>按巡检周期持续接力执行，关闭后立即停止后台自动任务。</small>
            </span>
          </label>
        </div>

        <div
          className="hs-mode-cards"
          role="radiogroup"
          aria-label="自治程度选择（只提建议 L0 / 我批了才发 L1 / 信任国家自动发 L2 / 全自动 L3）"
        >
          {[
            {
              level: 'L0_ADVISORY' as AutonomyLevel,
              title: '只提建议',
              tag: '最保守',
              desc: '收信并分析已有线索，不自动入池、拟稿或补发。旧待发邮件需重新确认。',
            },
            {
              level: 'L1_DRAFT_REVIEW' as AutonomyLevel,
              title: '我批了才发',
              tag: '默认推荐',
              desc:
                readiness?.modeComparison.semiAutoSummary ??
                'AI 后台自动找买家、补邮箱、收信分诊并拟好开发信与报价草稿，汇总到「今日批示包」等你一键确认后发出。',
            },
            {
              level: 'L2_WHITELIST_AUTO' as AutonomyLevel,
              title: '信任国家自动发',
              tag: '进阶',
              desc: '命中下方信任国家名单的常规开发信与跟进自动发出，越出名单的动作一律转人工批示。名单为空时等同「我批了才发」——安全的默认。',
            },
            {
              level: 'L3_FULL_AUTO' as AutonomyLevel,
              title: '全自动',
              tag: readiness?.eligibleForFullAuto ? `已就绪 ${readiness.score}%` : `待解锁 · ${readiness?.score ?? 0}%`,
              desc:
                readiness?.modeComparison.fullAutoSummary ??
                '资料齐备后，AI 按买家当地工作时段自动发出常规开发信与多步跟进；高意向询盘、正式报价与 VIP 客户始终由您拍板。启用须管理员单独授权。',
              locked: readiness ? !readiness.eligibleForFullAuto : false,
            },
          ].map((card) => (
            <button
              key={card.level}
              type="button"
              role="radio"
              aria-checked={currentLevel === card.level}
              className={`hs-mode-card${currentLevel === card.level ? ' selected' : ''}${card.locked ? ' locked' : ''}`}
              disabled={!isAdmin || busy}
              onClick={() => selectMode(card.level)}
            >
              <div className="hs-mode-card-head">
                <strong>{card.title}</strong>
                <span className={currentLevel === card.level ? 'ap-tag ap-tag-ok' : 'ap-tag'}>
                  {currentLevel === card.level ? '当前已选' : card.tag}
                </span>
              </div>
              <p>{card.desc}</p>
            </button>
          ))}
        </div>

        {currentLevel === 'L2_WHITELIST_AUTO' ? (
          <div className="hs-field">
            <label htmlFor="hs-whitelist">信任国家名单（两位国家代码，逗号分隔——名单内常规动作自动执行）</label>
            <input
              id="hs-whitelist"
              type="text"
              value={(policy.whitelistCountries ?? []).join(',')}
              disabled={!isAdmin || busy}
              placeholder="例如：SA,AE,KZ"
              onChange={(e) =>
                setPolicy({
                  ...policy,
                  whitelistCountries: e.target.value
                    .split(/[,，\s]+/)
                    .map((c) => c.trim().toUpperCase())
                    .filter((c) => /^[A-Z]{2}$/.test(c)),
                })
              }
            />
            <small>留空等同 L1 全部人工批示。当前生效 {policy.whitelistCountries?.length ?? 0} 国。</small>
          </div>
        ) : null}

        {readiness ? (
          <div className="hs-readiness-box">
            <div className="hs-readiness-head">
              <strong>全自动就绪度体检（{readiness.score}%）</strong>
              <span>{readiness.headline}</span>
            </div>
            <ul className="ap-check-grid">
              {readiness.checks.map((item) => (
                <li key={item.key} className="ap-check-item">
                  <span
                    className={`ap-dot ${item.passed ? 'ap-dot-on' : item.requiredForFullAuto ? 'ap-dot-warn' : ''}`}
                    aria-hidden="true"
                  />
                  <div className="ap-check-body">
                    <div className="ap-check-title">
                      <strong>{item.label}</strong>
                      <span className="ap-tag">{item.passed ? '已就绪' : item.requiredForFullAuto ? '全自动必需' : '建议补齐'}</span>
                    </div>
                    <p>{item.summary}</p>
                  </div>
                  {!item.passed ? (
                    <Link className="rg-btn rg-btn-sm" to={item.fixRoute}>
                      {item.fixLabel}
                    </Link>
                  ) : null}
                </li>
              ))}
            </ul>
            {readiness.conflicts.length > 0 ? (
              <div className="ap-conflict-block">
                <div className="ap-conflict-head">
                  <strong>跨档案口径冲突（{readiness.conflicts.length} 项）</strong>
                  <span>处理高危冲突后即可解锁全自动，避免 AI 引用到互相矛盾的口径。</span>
                </div>
                <ul className="ap-conflict-list">
                  {readiness.conflicts.map((conflict) => (
                    <li key={conflict.id} className={`ap-conflict-row severity-${conflict.severity.toLowerCase()}`}>
                      <div className="ap-conflict-body">
                        <div className="ap-conflict-title">
                          <span className={conflict.severity === 'HIGH' ? 'ap-tag ap-tag-redline' : 'ap-tag'}>
                            {conflict.severity === 'HIGH' ? '高危阻断' : '口径提示'}
                          </span>
                          <strong>{conflict.title}</strong>
                        </div>
                        <p>{conflict.detail}</p>
                      </div>
                      <Link className="rg-btn rg-btn-sm" to={conflict.fixRoute}>
                        去核对
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="ap-guardrail-strip">
              <strong>永远由人拍板的 3 条底线：</strong>
              <ul>
                {readiness.modeComparison.alwaysHumanGuardrails.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
            {readiness.capacityCap && readiness.capacityCap < policy.dailySendCap ? (
              <p className="hs-cap-note">
                当前外贸能力评估产能护栏已生效：每日实际发信量会自动限速在 <strong>{readiness.capacityCap} 封/天</strong>
                （低于上方设定的 {policy.dailySendCap} 封/天），如需调整请前往{' '}
                <Link to={`/assessment?company=${encodeURIComponent(companyId)}`}>外贸能力评估</Link>。
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="hs-form-grid">
          <label className="hs-field">
            <span>巡检间隔（分钟）</span>
            <input
              type="number"
              min={15}
              max={1440}
              value={policy.cycleIntervalMinutes}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, cycleIntervalMinutes: Number(e.target.value) || 60 })}
            />
          </label>
          <label className="hs-field">
            <span>每日战报推送时刻（0–23 时）</span>
            <input
              type="number"
              min={0}
              max={23}
              value={policy.digestHour}
              disabled={!isAdmin || busy}
              onChange={(e) => {
                const raw = e.target.value;
                const parsed = raw === '' ? 0 : Number(raw);
                setPolicy({ ...policy, digestHour: Number.isFinite(parsed) ? Math.min(23, Math.max(0, Math.trunc(parsed))) : 9 });
              }}
            />
          </label>
        </div>

        <div className="hs-checks">
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.autoEnrichAndImport}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, autoEnrichAndImport: e.target.checked })}
            />
            <span>
              自动补全决策人邮箱并核验入库
              <small>命中有效邮箱且主体清晰的候选买家自动完成核验并进入待开发名单。</small>
            </span>
          </label>
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.allowRoleEmailFallback}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, allowRoleEmailFallback: e.target.checked })}
            />
            <span>
              找不到个人邮箱时，允许通过采购 / 商务角色邮箱（如 purchasing@）礼貌请求转交
              <small>东南亚、拉美、中东等制造厂采购部常使用公共邮箱，开启后可显著提高触达覆盖率。</small>
            </span>
          </label>
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.autoCaptureColdRfq}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, autoCaptureColdRfq: e.target.checked })}
            />
            <span>
              自动抓取陌生买家主动来信询盘并建档预警
              <small>同步收件箱时自动识别非系统群发的真实求购或索样邮件，自动建立客户档案并推送给您拍板。</small>
            </span>
          </label>
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.autoFollowUpSequence}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, autoFollowUpSequence: e.target.checked })}
            />
            <span>
              自动按节奏多步开发跟进（首封后第 4 天、第 10 天、第 21 天）
              <small>收到客户回复、退订或退信时自动立即停止后续跟进，不打扰客户。</small>
            </span>
          </label>
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.autoFollowUpPostQuote}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, autoFollowUpPostQuote: e.target.checked })}
            />
            <span>
              发出正式报价单后自动开启 D+3 / D+7 / D+14 礼貌跟进
              <small>买家收到报价单未回复时按节奏确认规格、交期与备选方案，收到买家回信自动立即终止。</small>
            </span>
          </label>
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.autoHandleOooAndReferral}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, autoHandleOooAndReferral: e.target.checked })}
            />
            <span>
              自动处理休假回复与转介新联系人
              <small>客户休假时自动推迟到返工后再联系；转介同事时自动把新邮箱记入档案。</small>
            </span>
          </label>
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.autoReplyRoutineInquiry}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, autoReplyRoutineInquiry: e.target.checked })}
            />
            <span>
              全自动模式下自动回复常规资料索取（目录 / 规格书 / 起订量）
              <small>客户明确询盘、要求报价或商务谈判时，始终拦截并交由您亲自拍板。</small>
            </span>
          </label>
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.autoRefreshCustomerIntel ?? true}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, autoRefreshCustomerIntel: e.target.checked })}
            />
            <span>
              按分层周期自动刷新潜在客户权威情报档案（T1 法人/招采 + T2 官网/邮局体检 + T4 公开新闻）
              <small>新客入池与首封外发前自动快检；检出企业注销、域名无 MX 或新招标动态时主动预警并拦截风险直发。</small>
            </span>
          </label>
        </div>

        {(policy.autoRefreshCustomerIntel ?? true) ? (
          <div className="hs-form-grid" style={{ marginTop: 10 }}>
            <label className="hs-field">
              <span>VIP / 跟进中客户保鲜周期（天）</span>
              <input
                type="number"
                min={1}
                max={30}
                value={policy.intelCadenceDays?.vip ?? 7}
                disabled={!isAdmin || busy}
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    intelCadenceDays: {
                      vip: Math.max(1, Number(e.target.value) || 7),
                      active: policy.intelCadenceDays?.active ?? 14,
                      dormant: policy.intelCadenceDays?.dormant ?? 30,
                    },
                  })
                }
              />
            </label>
            <label className="hs-field">
              <span>待开发客户保鲜周期（天）</span>
              <input
                type="number"
                min={1}
                max={60}
                value={policy.intelCadenceDays?.active ?? 14}
                disabled={!isAdmin || busy}
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    intelCadenceDays: {
                      vip: policy.intelCadenceDays?.vip ?? 7,
                      active: Math.max(1, Number(e.target.value) || 14),
                      dormant: policy.intelCadenceDays?.dormant ?? 30,
                    },
                  })
                }
              />
            </label>
            <label className="hs-field">
              <span>休眠客户保鲜周期（天）</span>
              <input
                type="number"
                min={7}
                max={180}
                value={policy.intelCadenceDays?.dormant ?? 30}
                disabled={!isAdmin || busy}
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    intelCadenceDays: {
                      vip: policy.intelCadenceDays?.vip ?? 7,
                      active: policy.intelCadenceDays?.active ?? 14,
                      dormant: Math.max(7, Number(e.target.value) || 30),
                    },
                  })
                }
              />
            </label>
            <label className="hs-field">
              <span>每日自动刷新上限（家）</span>
              <input
                type="number"
                min={0}
                max={50}
                value={policy.dailyIntelRefreshCap ?? 10}
                disabled={!isAdmin || busy}
                onChange={(e) => setPolicy({ ...policy, dailyIntelRefreshCap: Math.max(0, Number(e.target.value) || 0) })}
              />
            </label>
          </div>
        ) : null}
      </section>

      <section className="hs-block">
        <div className="hs-block-head">
          <div>
            <h2>发信风控与域名信誉护栏</h2>
            <p>控制每日外发节奏，保护企业邮箱信誉：新邮箱前两周逐步加量、退信偏多时自动预警或暂停发信，防止进入海外垃圾箱。</p>
          </div>
        </div>
        <div className="hs-form-grid">
          <label className="hs-field">
            <span>每日最大发信上限（封）</span>
            <input
              type="number"
              min={1}
              max={300}
              value={policy.dailySendCap}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, dailySendCap: Number(e.target.value) || 30 })}
            />
          </label>
          <label className="hs-field">
            <span>退信率达到多少自动停发（%）</span>
            <input
              type="number"
              min={2}
              max={30}
              value={policy.bounceCircuitThresholdPct}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, bounceCircuitThresholdPct: Number(e.target.value) || 8 })}
            />
          </label>
          <label className="hs-field">
            <span>每日商业找人预算上限（家）</span>
            <input
              type="number"
              min={0}
              max={200}
              value={policy.dailyEnrichCap}
              disabled={!isAdmin || busy}
              onChange={(e) => {
                const raw = e.target.value;
                const parsed = raw === '' ? 0 : Number(raw);
                setPolicy({ ...policy, dailyEnrichCap: Number.isFinite(parsed) ? Math.min(200, Math.max(0, Math.trunc(parsed))) : 20 });
              }}
            />
          </label>
          <label className="hs-field">
            <span>每封发信最小安全间隔（秒）</span>
            <input
              type="number"
              min={0}
              max={900}
              value={policy.minSendIntervalSec}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, minSendIntervalSec: Math.max(0, Number(e.target.value) || 0) })}
            />
          </label>
        </div>
        <div className="hs-checks">
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.warmupEnabled}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, warmupEnabled: e.target.checked })}
            />
            <span>启用新邮箱渐进预热（第 1–4 天每天最多 5 封 → 第 5–9 天 15 封 → 第 10–13 天 30 封 → 第 14 天起满额）</span>
          </label>
          <label className="hs-check-row">
            <input
              type="checkbox"
              checked={policy.respectBuyerWorkHours}
              disabled={!isAdmin || busy}
              onChange={(e) => setPolicy({ ...policy, respectBuyerWorkHours: e.target.checked })}
            />
            <span>仅在目标买家当地时间工作日 09:00–17:00 自动外发</span>
          </label>
        </div>
        {isAdmin ? (
          <div className="hs-footer hs-footer-sticky">
            <button type="submit" className="rg-btn rg-btn-primary" disabled={busy}>
              {busy ? '正在保存…' : '保存托管策略'}
            </button>
          </div>
        ) : (
          <p className="settings-note">仅工作区负责人或管理员可修改托管策略。</p>
        )}
      </section>
      <EmergencyStopZone isAdmin={isAdmin} />
    </form>
  );
}

/** 全租户急停区（BE-06）：操作员可触发急停（安全优先），解除须管理员。急停期间全部外发硬阻断。 */
function EmergencyStopZone({ isAdmin }: { isAdmin: boolean }) {
  const { message, modal } = App.useApp();
  const { role } = useWorkspace();
  // 服务端 POST /emergency-stop 闸为写角色（OWNER/ADMIN/OPERATOR）——只读渲染可用按钮必吃 403，
  // 与死信处置同一缺陷族，触发键按角色消隐并给出人话说明。
  const canEngage = ['OWNER', 'ADMIN', 'OPERATOR'].includes(role ?? '');
  const [engaged, setEngaged] = useState<{ engagedAt: string; reason: string | null } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiRequest<{ engaged: boolean; stop: { engagedAt: string; reason: string | null } | null }>('/emergency-stop')
      .then((res) => setEngaged(res.engaged && res.stop ? res.stop : null))
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, []);

  const [engageOpen, setEngageOpen] = useState(false);
  const [engageReason, setEngageReason] = useState('');

  const engage = async () => {
    const reason = engageReason;
    setBusy(true);
    try {
      const res = await apiRequest<{ engaged: boolean; stop: { engagedAt: string; reason: string | null }; receipt: { note: string } }>(
        '/emergency-stop',
        {
          method: 'POST',
          body: reason.trim() ? { reason: reason.trim() } : {},
        },
      );
      setEngaged(res.stop);
      setEngageOpen(false);
      setEngageReason('');
      message.warning(res.receipt.note);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '急停触发失败');
    } finally {
      setBusy(false);
    }
  };

  const lift = async () => {
    setBusy(true);
    try {
      await apiRequest('/emergency-stop', { method: 'DELETE' });
      setEngaged(null);
      message.success('急停已解除，巡检与外发已恢复。');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '解除失败');
    } finally {
      setBusy(false);
    }
  };

  const confirmLift = () => {
    modal.confirm({
      title: '解除全租户急停',
      content: '解除后巡检恢复、已暂停的外发按策略重新放行。确认解除？',
      okText: '确认解除',
      cancelText: '再想想',
      onOk: () => void lift(),
    });
  };

  if (!loaded) return null;
  return (
    <section className={`hs-estop-zone${engaged ? ' engaged' : ''}`} aria-label="全租户急停">
      {engaged ? (
        <div className="hs-estop-row">
          <span className="hs-estop-status">
            <strong>急停生效中</strong>（{engaged.engagedAt.slice(0, 16).replace('T', ' ')}）{engaged.reason ? `：${engaged.reason}` : ''}
            ——全部外发已阻断，巡检不再启动新动作。
          </span>
          {isAdmin ? (
            <button type="button" className="rg-btn rg-btn-sm" disabled={busy} onClick={confirmLift}>
              {busy ? '处理中…' : '解除急停'}
            </button>
          ) : (
            <span className="settings-note">解除须管理员操作</span>
          )}
        </div>
      ) : (
        <div className="hs-estop-row">
          <span className="hs-estop-desc">全租户急停：在途任务全部取消并出具回执，一切外发（含已批草稿）立即阻断，解除须管理员。</span>
          {canEngage ? (
            <button type="button" className="rg-btn rg-btn-sm hs-estop-btn" disabled={busy} onClick={() => setEngageOpen(true)}>
              {busy ? '处理中…' : '全租户急停'}
            </button>
          ) : (
            <span className="settings-note">触发须运营及以上权限</span>
          )}
        </div>
      )}
      <Modal
        open={engageOpen}
        title="确认全租户急停"
        okText="确认急停"
        cancelText="取消"
        okButtonProps={{ danger: true, loading: busy }}
        onOk={() => void engage()}
        onCancel={() => {
          if (!busy) setEngageOpen(false);
        }}
      >
        <p>急停生效期间：</p>
        <ul style={{ paddingLeft: 18, margin: '4px 0 10px' }}>
          <li>全部在途任务立即取消并出具回执</li>
          <li>一切外发（含已批准待发的草稿）立即阻断</li>
          <li>解除须管理员操作</li>
        </ul>
        <p style={{ marginBottom: 6 }}>急停原因（选填，将记录在回执中）：</p>
        <textarea
          aria-label="急停原因（选填）"
          rows={2}
          style={{ width: '100%', padding: 8, fontSize: 13, border: '1px solid var(--line)', borderRadius: 2 }}
          placeholder="例：发现报价口径有误，先全部停下核查"
          value={engageReason}
          onChange={(e) => setEngageReason(e.target.value)}
        />
      </Modal>
    </section>
  );
}

/* ---------- 2. 一屏式《企业托管档案确认单》 ---------- */

type ClaimRow = {
  id: string;
  category: string;
  product: string;
  claimText: string;
  status: string;
  sensitive: boolean;
  excerpt: string;
};

const CLAIM_CATEGORY_ZH: Record<string, string> = {
  CORE_PRODUCT: '核心产品',
  PRODUCT: '产品信息',
  PRODUCT_SCOPE: '产品范围',
  PRODUCT_SPEC: '技术规格',
  SPECIFICATION: '技术规格',
  APPLICATION: '应用场景',
  PRODUCT_APPLICATION: '应用场景',
  SERVICE_APPLICATION: '服务场景',
  SUPPORT_SCOPE: '售后与服务范围',
  CERTIFICATION: '认证资质',
  CERTIFICATE: '认证资质',
  TEST_EVIDENCE: '试验与检测',
  TEST_ASSETS: '试验与认证资料',
  MANUFACTURING_CAPACITY: '产能与制造',
  PRODUCTION_CAPACITY: '产能与制造',
  CAPACITY: '产能与制造',
  FACILITY: '生产基地与设施',
  FACTORY_SCALE: '工厂规模',
  COMMERCIAL_TERMS: '商务条款',
  COMMERCIAL_BOUNDARY: '商务与对外边界',
  DELIVERY_TERMS: '交付周期',
  EXPORT_EXPERIENCE: '出口业绩',
  EXPORT_CAPABILITY: '出口能力',
  BUYER_SEGMENT: '目标买方',
  MARKET_TARGET: '目标市场规划',
  TARGET_MARKET: '目标市场规划',
  COMPANY_IDENTITY: '企业身份',
  COMPANY_FACT: '企业概况',
  COMPANY_INFO: '企业概况',
  QUALITY_SYSTEM: '质量体系',
  PRODUCT_LIMITATION: '适用边界',
  LIMITATION: '适用边界',
  CUSTOMER_REQUIREMENT: '客户要求边界',
  BOUNDARY: '对外口径边界',
};

function claimCategoryZh(raw: string): string {
  const key = raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  return CLAIM_CATEGORY_ZH[key] ?? raw;
}

export function QuickProfileConfirmTab({
  companyId,
  canReview,
  canEditRegistry = false,
}: {
  companyId: string;
  canReview: boolean;
  canEditRegistry?: boolean;
}) {
  const { message } = App.useApp();
  const [registry, setRegistry] = useState<{ legalName: string; foreignTradeName: string } | null>(null);
  const [registryLoadFailed, setRegistryLoadFailed] = useState(false);
  const [foreignInput, setForeignInput] = useState('');
  const [registrySaving, setRegistrySaving] = useState(false);
  const [claims, setClaims] = useState<ClaimRow[]>([]);
  const [conflicts, setConflicts] = useState<
    Array<{ product: string; factKey: string; kind: string; values: Array<{ claimId: string; text: string; status: string }> }>
  >([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [terms, setTerms] = useState<Record<string, string>>({});
  const [confirmOutcome, setConfirmOutcome] = useState<{ profileReady: boolean; staleMarkets: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const ws = await apiRequest('/workspace/open', { method: 'POST', body: { companyId } });
      const nestedClaims = asArray(pick(pick(ws, 'profile'), 'claims'));
      const rawClaims = nestedClaims.length ? nestedClaims : asArray(pick(ws, 'claims'));
      const list: ClaimRow[] = rawClaims
        .filter(isRecord)
        .map((c) => ({
          id: asString(c.id),
          category: asString(c.category),
          product: asString(c.product),
          claimText: asString(c.claimText),
          status: asString(c.status),
          sensitive: Boolean(c.sensitive),
          excerpt: asString(c.evidenceExcerpt),
        }))
        .filter((c) => c.id && c.status !== 'SUPERSEDED')
        .sort((a, b) => {
          const rank = (s: string) => (['DRAFT', 'PENDING'].includes(s) ? 0 : s === 'APPROVED' ? 1 : 2);
          return rank(a.status) - rank(b.status);
        });
      setClaims(list);
      void apiRequest<{ company: { legalName?: string; foreignTradeName?: string | null } }>(
        `/companies/${encodeURIComponent(companyId)}/workspace/summary`,
      )
        .then((summary) => {
          const company = summary.company ?? {};
          setRegistry({ legalName: company.legalName ?? '', foreignTradeName: company.foreignTradeName ?? '' });
          setForeignInput(company.foreignTradeName ?? '');
        })
        .catch(() => setRegistryLoadFailed(true));
      setConflicts(
        asArray(pick(ws, 'factConflicts'))
          .filter(isRecord)
          .map((row) => ({
            product: asString(row.product),
            factKey: asString(row.factKey),
            kind: asString(row.kind),
            values: asArray(row.values)
              .filter(isRecord)
              .map((v) => ({ claimId: asString(v.claimId), text: asString(v.text), status: asString(v.status) })),
          })),
      );
      const eligible = new Set(asArray(pick(ws, 'batchReviewIds')).map((id) => asString(id)));
      setSelectedIds(new Set(list.filter((c) => eligible.has(c.id)).map((c) => c.id)));
    } catch {
      setClaims([]);
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    void load();
  }, [load]);

  const pending = claims.filter((c) => ['DRAFT', 'PENDING'].includes(c.status));
  const approved = claims.filter((c) => c.status === 'APPROVED');

  const submitQuickConfirm = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const approveClaimIds = [...selectedIds];
      const publicSearchTerms = Object.entries(terms)
        .map(([claimId, term]) => ({ claimId, term: term.trim() }))
        .filter((t) => t.term.length > 0);
      const res = await apiRequest<{ approved: number; termsSaved: number; profileReady?: boolean; staleMarkets?: number }>(
        `/companies/${encodeURIComponent(companyId)}/profile/quick-confirm`,
        {
          method: 'POST',
          body: { approveClaimIds, rejectClaimIds: [], publicSearchTerms },
        },
      );
      const ready = Boolean(res.profileReady);
      const stale = Number(res.staleMarkets ?? 0);
      setConfirmOutcome({ profileReady: ready, staleMarkets: stale });
      if (!ready) {
        message.warning(`已确认 ${res.approved} 条事实，但仍缺少已核实的产品应用场景，请回首页对话一句话补齐`);
      } else if (stale > 0) {
        message.success(`已确认 ${res.approved} 条企业事实（画像已就绪），建议刷新 ${stale} 份旧版市场报告后再选国家`);
      } else {
        message.success(`已确认 ${res.approved} 条企业事实，授权 ${res.termsSaved} 条公开检索词，企业画像已就绪`);
      }
      setTerms({});
      await load();
    } catch (err) {
      message.error(err instanceof Error ? err.message : '档案确认失败');
    } finally {
      setBusy(false);
    }
  };

  const saveRegistry = async () => {
    if (registrySaving) return;
    setRegistrySaving(true);
    try {
      const trimmed = foreignInput.trim();
      const res = await apiRequest<{ company: { foreignTradeName?: string | null } }>(
        `/companies/${encodeURIComponent(companyId)}/registry`,
        { method: 'PATCH', body: { foreignTradeName: trimmed || null } },
      );
      setRegistry((current) => (current ? { ...current, foreignTradeName: res.company.foreignTradeName ?? '' } : current));
      setForeignInput(res.company.foreignTradeName ?? '');
      message.success(
        trimmed ? '对外贸易外文注册名已更新，后续单证与拟稿署名将使用新名' : '已清除外文注册名——署名将保留中文原名，系统绝不音译杜撰',
      );
    } catch (err) {
      message.error(err instanceof Error ? err.message : '注册信息保存失败');
    } finally {
      setRegistrySaving(false);
    }
  };

  return (
    <div className="hs-grid">
      <section className="hs-block">
        <div className="hs-block-head">
          <div>
            <h2>对外贸易注册信息</h2>
            <p>外文注册名用于外贸单证与拟稿署名，须与注册文件一致。未填写时署名保留中文原名——系统绝不音译杜撰。</p>
          </div>
        </div>
        {registry ? (
          <div className="hs-registry-grid">
            <div className="hs-registry-row">
              <span className="hs-registry-label">中文注册名</span>
              <span>{registry.legalName || '—'}</span>
            </div>
            <div className="hs-registry-row">
              <span className="hs-registry-label">外文注册名</span>
              {canEditRegistry ? (
                <span className="hs-registry-edit">
                  <input
                    className="hs-inline-input"
                    value={foreignInput}
                    placeholder="如 Sichuan Anbo Electric Power Technology Co., Ltd."
                    aria-label="对外贸易外文注册名"
                    onChange={(event) => setForeignInput(event.target.value)}
                  />
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm rg-btn-primary"
                    disabled={registrySaving || foreignInput.trim() === (registry.foreignTradeName || '').trim()}
                    onClick={() => void saveRegistry()}
                  >
                    {registrySaving ? '保存中…' : '保存'}
                  </button>
                </span>
              ) : (
                <span>{registry.foreignTradeName || '未填写——署名保留中文原名'}</span>
              )}
            </div>
          </div>
        ) : (
          <p className="settings-note">{registryLoadFailed ? '注册信息读取失败——请刷新重试。' : '正在读取注册信息…'}</p>
        )}
      </section>
      <section className="hs-block">
        <div className="hs-block-head">
          <div>
            <h2>企业资料一键确认单</h2>
            <p>
              已核准 {approved.length} 条，待确认 {pending.length}{' '}
              条。已预选有原文依据且无冲突的有效公开项。请核对后确认，其他条目可稍后处理。
            </p>
          </div>
          <div className="ap-actions">
            <Link className="rg-btn rg-btn-sm" to={`/library?company=${encodeURIComponent(companyId)}`}>
              打开完整资料库
            </Link>
            <Link className="rg-btn rg-btn-sm" to={`/market?company=${encodeURIComponent(companyId)}`}>
              查看目标市场
            </Link>
          </div>
        </div>

        {confirmOutcome && !confirmOutcome.profileReady ? (
          <div className="hs-alert-circuit" style={{ marginBottom: 12 }}>
            <span>企业资料尚缺少明确的产品用途/应用场景，补充后即可选定出口国家与开启获客。</span>
            <Link className="rg-btn rg-btn-sm" to={`/?company=${encodeURIComponent(companyId)}`}>
              回首页对话一句话补齐
            </Link>
          </div>
        ) : confirmOutcome && confirmOutcome.staleMarkets > 0 ? (
          <div className="ta-linkage-note" style={{ marginBottom: 12 }}>
            <span>企业画像已更新就绪，当前有 {confirmOutcome.staleMarkets} 份历史市场报告，建议刷新后再勾选出口国家。</span>
            <Link to={`/market?company=${encodeURIComponent(companyId)}`}>查看市场报告</Link>
          </div>
        ) : null}

        {!loading && conflicts.length > 0 ? (
          <div className="hs-alert-circuit" style={{ marginBottom: 12, display: 'block' }}>
            <strong>⚠ 检出 {conflicts.length} 组跨资料事实冲突——核准前请人工裁决，冲突值不会自动对外引用：</strong>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {conflicts.slice(0, 8).map((conflict, idx) => (
                <li key={idx} style={{ marginBottom: 4 }}>
                  <strong>
                    {conflict.product || '企业整体'} · {conflict.factKey}
                  </strong>
                  {conflict.kind === 'APPROVED_DIVERGED' ? <span style={{ color: '#b42318' }}>（与已核准事实冲突）</span> : null}：
                  {conflict.values.map((v) => `「${v.text.slice(0, 60)}」${v.status === 'APPROVED' ? '[已核准]' : '[待审]'}`).join(' vs ')}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {loading ? (
          <div className="context-skeleton page-skeleton">
            <span />
            <span />
          </div>
        ) : claims.length === 0 ? (
          <p className="settings-note">尚未提取企业事实。请先在对话中上传产品目录、规格书或公司简介 ZIP 包。</p>
        ) : (
          <div className="hs-table-wrap">
            <table className="hs-table">
              <thead>
                <tr>
                  <th style={{ width: 42 }}>选</th>
                  <th>产品 / 类别</th>
                  <th>事实内容与原文摘录</th>
                  <th>状态</th>
                  <th style={{ width: 200 }}>海外英文检索词（选填）</th>
                </tr>
              </thead>
              <tbody>
                {claims.map((c) => {
                  const isPending = ['DRAFT', 'PENDING'].includes(c.status);
                  return (
                    <tr key={c.id}>
                      <td>
                        {isPending && canReview ? (
                          <input
                            type="checkbox"
                            checked={selectedIds.has(c.id)}
                            onChange={(e) => {
                              const next = new Set(selectedIds);
                              if (e.target.checked) next.add(c.id);
                              else next.delete(c.id);
                              setSelectedIds(next);
                            }}
                          />
                        ) : null}
                      </td>
                      <td>
                        <strong>{c.product || '企业通用'}</strong>
                        <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                          {claimCategoryZh(c.category)}
                          {c.sensitive ? ' · 仅限内部' : ''}
                        </div>
                      </td>
                      <td>
                        <div>{c.claimText}</div>
                        {c.excerpt ? <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>{c.excerpt}</div> : null}
                      </td>
                      <td>
                        <span
                          className={
                            c.status === 'APPROVED' ? 'ap-tag ap-tag-ok' : c.status === 'REJECTED' ? 'ap-tag ap-tag-redline' : 'ap-tag'
                          }
                        >
                          {c.status === 'APPROVED' ? '已核准' : c.status === 'REJECTED' ? '已驳回' : '待复核'}
                        </span>
                      </td>
                      <td>
                        {canReview && !c.sensitive && (c.status === 'APPROVED' || selectedIds.has(c.id)) ? (
                          <input
                            className="hs-inline-input"
                            placeholder="如 tempered glass insulator"
                            value={terms[c.id] ?? ''}
                            onChange={(e) => setTerms({ ...terms, [c.id]: e.target.value })}
                          />
                        ) : (
                          <span style={{ color: 'var(--muted)', fontSize: 12 }}>—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {canReview && (selectedIds.size > 0 || Object.values(terms).some((v) => v.trim())) ? (
          <div className="hs-footer hs-footer-sticky">
            <button type="button" className="ap-seal-btn" disabled={busy} onClick={() => void submitQuickConfirm()}>
              {busy ? '正在确认…' : `一键确认企业档案（批核 ${selectedIds.size} 条）`}
            </button>
          </div>
        ) : null}
      </section>
    </div>
  );
}

/* ---------- 3. 通用企业邮箱（SMTP/IMAP）与 Zoho 连接 ---------- */

type MailProviderPreset = {
  id: string;
  label: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  tip: string;
};

const MAIL_PRESETS: MailProviderPreset[] = [
  {
    id: 'aliyun',
    label: '阿里企业邮',
    smtpHost: 'smtp.qiye.aliyun.com',
    smtpPort: 465,
    smtpSecure: true,
    imapHost: 'imap.qiye.aliyun.com',
    imapPort: 993,
    imapSecure: true,
    tip: '请使用阿里企业邮账号和邮箱密码（若开启安全登录，请在网页邮箱生成第三方客户端密码）。',
  },
  {
    id: 'qq',
    label: '腾讯企业邮',
    smtpHost: 'smtp.exmail.qq.com',
    smtpPort: 465,
    smtpSecure: true,
    imapHost: 'imap.exmail.qq.com',
    imapPort: 993,
    imapSecure: true,
    tip: '请在腾讯企业邮网页端「设置 → 客户端设置」开启 IMAP/SMTP 并生成专用密码。',
  },
  {
    id: 'netease',
    label: '网易企业邮',
    smtpHost: 'smtphz.qiye.163.com',
    smtpPort: 465,
    smtpSecure: true,
    imapHost: 'imaphz.qiye.163.com',
    imapPort: 993,
    imapSecure: true,
    tip: '如账号为华北区，可按网易后台提示改用 smtphz / smtp.qiye.163.com，密码填客户端授权码。',
  },
  {
    id: 'gmail',
    label: 'Gmail / Google',
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecure: true,
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    imapSecure: true,
    tip: '请在 Google 账号开启两步验证后，创建 16 位「应用专用密码」填入下方密码栏。',
  },
  {
    id: 'outlook',
    label: 'Outlook / M365',
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    smtpSecure: false,
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    imapSecure: true,
    tip: 'Microsoft 365 使用 587 端口（STARTTLS）发信；请确认管理员已为该账号开启 SMTP AUTH。',
  },
];

/** 邮箱配置失败的大白话解读——技术错误翻译成工厂老板能行动的下一步。 */
export function interpretMailFailure(raw: string): { diagnosis: string; nextStep: string } {
  const text = raw.toLowerCase();
  if (/535|auth|密码|credential|login failed|authentication/.test(text)) {
    return {
      diagnosis: '邮箱账号或密码不对。注意：多数企业邮箱要填「客户端专用密码/授权码」，不是网页登录密码。',
      nextStep: '回到您邮箱的网页版，在「设置 → 客户端设置/安全设置」里开启 IMAP/SMTP 并生成专用密码，复制到密码栏重试。',
    };
  }
  if (/timeout|timed out|etimedout|超时/.test(text)) {
    return {
      diagnosis: '连不上邮箱服务器（超时）。通常是主机地址填错、端口不对，或公司网络拦住了邮件端口。',
      nextStep:
        '核对主机地址和端口是否与上方预置提示一致；换 465/587 端口各试一次；仍不行请换手机热点网络再试，能通则说明公司网络拦了端口。',
    };
  }
  if (/econnrefused|enotfound|getaddrinfo| refused|未找到/.test(text)) {
    return {
      diagnosis: '找不到邮箱服务器——主机地址很可能拼错了。',
      nextStep: '逐字母核对主机地址（注意 smtp 开头、有没有 qiye/exmail 等中段），或直接点上方对应的邮箱品牌预置自动填好。',
    };
  }
  if (/certificate|ssl|tls|证书/.test(text)) {
    return {
      diagnosis: '安全加密设置与服务器不匹配。',
      nextStep: '465 端口要开 SSL，587 端口要关 SSL（用 STARTTLS）——按预置提示切换「SSL 加密」开关重试。',
    };
  }
  if (/imap/.test(text) && /folder|mailbox|select/.test(text)) {
    return {
      diagnosis: '收信服务器连上了，但打不开收件箱目录。',
      nextStep: '在网页邮箱确认 IMAP 服务已开启；部分邮箱要在设置里单独允许「客户端收信」。',
    };
  }
  return {
    diagnosis: '邮箱服务器拒绝了连接，原因不在常见清单里。',
    nextStep: '复制下方诊断信息发给实施顾问，通常一眼能定位。',
  };
}

/** 组装脱敏诊断包（绝不含密码）供老板一键复制发给实施顾问。 */
function buildDiagnosticBundle(
  failure: { stage: string; when: string; raw: string },
  form: { smtpHost: string; smtpPort: number; senderEmail: string },
): string {
  return [
    '【萤火邮箱配置诊断】',
    `环节：${failure.stage}`,
    `时间：${failure.when}`,
    `邮箱：${form.senderEmail || '（未填）'}`,
    `SMTP 主机：${form.smtpHost || '（未填）'} 端口：${form.smtpPort}`,
    `错误原文：${failure.raw}`,
    '（此信息不含密码，可安全转发）',
  ].join('\n');
}

export function UnifiedMailTab({ companyId, isAdmin }: { companyId: string; isAdmin: boolean }) {
  const { message } = App.useApp();
  const [view, setView] = useState<SmtpMailboxView | null>(null);
  const [activePreset, setActivePreset] = useState<string>('');
  const [dnsReport, setDnsReport] = useState<SmtpDnsReport | null>(null);
  const [pool, setPool] = useState<SmtpSenderPoolView[]>([]);
  const [showPoolForm, setShowPoolForm] = useState(false);
  const [poolForm, setPoolForm] = useState({
    displayName: '外贸业务二组',
    senderEmail: '',
    smtpHost: '',
    smtpPort: 465,
    smtpSecure: true,
    smtpUser: '',
    smtpPassword: '',
    dailyLimit: 30,
    enabled: true,
  });
  const [form, setForm] = useState({
    displayName: '外贸业务部',
    senderEmail: '',
    replyToEmail: '',
    smtpHost: '',
    smtpPort: 465,
    smtpSecure: true,
    smtpUser: '',
    smtpPassword: '',
    imapHost: '',
    imapPort: 993,
    imapSecure: true,
    imapUser: '',
    imapPassword: '',
    enabled: true,
  });
  const [busy, setBusy] = useState<'save' | 'test' | 'sync' | 'reset' | 'dns' | 'pool' | null>(null);
  // 邮箱配置协助出口（试点生死墙）：失败不只是一句 toast——持久化失败状态，
  // 给大白话诊断+可复制的脱敏诊断包，让工厂老板能把问题完整交给实施顾问。
  const [lastFailure, setLastFailure] = useState<{ stage: string; when: string; raw: string } | null>(null);

  const applyPreset = (preset: MailProviderPreset) => {
    setActivePreset(preset.id);
    setForm((prev) => ({
      ...prev,
      smtpHost: preset.smtpHost,
      smtpPort: preset.smtpPort,
      smtpSecure: preset.smtpSecure,
      imapHost: preset.imapHost,
      imapPort: preset.imapPort,
      imapSecure: preset.imapSecure,
      smtpUser: prev.smtpUser || prev.senderEmail,
      imapUser: prev.imapUser || prev.senderEmail,
    }));
  };
  const currentPresetTip = MAIL_PRESETS.find((p) => p.id === activePreset)?.tip;

  const load = useCallback(async () => {
    try {
      const [res, poolRes] = await Promise.all([
        apiRequest<{ mailbox: SmtpMailboxView }>(`/companies/${encodeURIComponent(companyId)}/smtp-mailbox`),
        apiRequest<{ items: SmtpSenderPoolView[] }>(`/companies/${encodeURIComponent(companyId)}/smtp-mailbox/pool`).catch(() => ({
          items: [],
        })),
      ]);
      setView(res.mailbox);
      setPool(poolRes.items);
      if (res.mailbox.configured) {
        setForm((prev) => ({
          ...prev,
          displayName: res.mailbox.displayName,
          senderEmail: res.mailbox.senderEmail,
          replyToEmail: res.mailbox.replyToEmail,
          smtpHost: res.mailbox.smtpHost,
          smtpPort: res.mailbox.smtpPort,
          smtpSecure: res.mailbox.smtpSecure,
          smtpUser: res.mailbox.smtpUser,
          imapHost: res.mailbox.imapHost,
          imapPort: res.mailbox.imapPort,
          imapSecure: res.mailbox.imapSecure,
          imapUser: res.mailbox.imapUser,
          enabled: res.mailbox.enabled,
          smtpPassword: '',
          imapPassword: '',
        }));
      }
    } catch {
      /* 忽略读取异常 */
    }
  }, [companyId]);

  useEffect(() => {
    void load();
  }, [load]);

  const saveSmtp = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy('save');
    try {
      const body: Record<string, unknown> = { ...form };
      if (!form.smtpPassword) delete body['smtpPassword'];
      if (!form.imapPassword) delete body['imapPassword'];
      const res = await apiRequest<{ mailbox: SmtpMailboxView }>(`/companies/${encodeURIComponent(companyId)}/smtp-mailbox`, {
        method: 'PUT',
        body,
      });
      setView(res.mailbox);
      setForm((prev) => ({ ...prev, smtpPassword: '', imapPassword: '' }));
      setLastFailure(null);
      message.success('通用企业邮箱配置已加密保存');
    } catch (err) {
      const raw = err instanceof Error ? err.message : '保存失败';
      // 保存阶段的服务端校验失败（如主机不可达即拒存）同样给协助出口
      setLastFailure({ stage: '保存邮箱配置', when: new Date().toLocaleString('zh-CN'), raw });
      message.error(raw);
    } finally {
      setBusy(null);
    }
  };

  const testSmtp = async () => {
    setBusy('test');
    try {
      // 填入即测（BE-05）：表单已填主机+账号+密码时直测未保存配置——不必先保存再验证，
      // 密码错误的试错循环不再污染已存配置状态；未填齐则回退测已存配置。
      const canInlineTest = Boolean(form.smtpHost.trim() && form.smtpUser.trim() && form.smtpPassword);
      const body = canInlineTest
        ? {
            smtpHost: form.smtpHost.trim(),
            smtpPort: form.smtpPort,
            smtpSecure: form.smtpSecure,
            smtpUser: form.smtpUser.trim(),
            smtpPassword: form.smtpPassword,
          }
        : {};
      const res = await apiRequest<{ detail: string; mailbox: SmtpMailboxView | null; inlineTested?: boolean }>(
        `/companies/${encodeURIComponent(companyId)}/smtp-mailbox/test`,
        { method: 'POST', body },
      );
      if (res.mailbox) setView(res.mailbox);
      setLastFailure(null);
      message.success(res.detail);
    } catch (err) {
      const raw = err instanceof Error ? err.message : '连接测试失败';
      setLastFailure({ stage: 'SMTP 发信连接测试', when: new Date().toLocaleString('zh-CN'), raw });
      message.error(raw);
      void load();
    } finally {
      setBusy(null);
    }
  };

  const syncImap = async () => {
    setBusy('sync');
    try {
      const res = await apiRequest<{ imported: number; skipped: number; coldCaptured?: number }>(
        `/companies/${encodeURIComponent(companyId)}/smtp-mailbox/sync`,
        {
          method: 'POST',
          body: {},
        },
      );
      const coldPart = res.coldCaptured && res.coldCaptured > 0 ? `（含陌生冷询盘自动建档 ${res.coldCaptured} 条）` : '';
      setLastFailure(null);
      message.success(`收件箱同步完成：新导入 ${res.imported} 封${coldPart}，忽略 ${res.skipped} 封`);
      void load();
    } catch (err) {
      const raw = err instanceof Error ? err.message : '收信同步失败';
      setLastFailure({ stage: 'IMAP 收件箱同步', when: new Date().toLocaleString('zh-CN'), raw });
      message.error(raw);
    } finally {
      setBusy(null);
    }
  };

  const checkDns = async () => {
    const emailCandidate = (form.senderEmail || view?.senderEmail || '').trim();
    const domain = emailCandidate.includes('@') ? emailCandidate.split('@')[1] : '';
    if (!domain) {
      message.warning('请先填写企业发件邮箱，再检测域名送达健康');
      return;
    }
    setBusy('dns');
    try {
      const res = await apiRequest<{ report: SmtpDnsReport }>(`/companies/${encodeURIComponent(companyId)}/smtp-mailbox/dns-check`, {
        method: 'POST',
        body: { domain },
      });
      setDnsReport(res.report);
      if (res.report.score === 'GOOD') message.success(res.report.summary);
      else message.warning(res.report.summary);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '域名体检失败');
    } finally {
      setBusy(null);
    }
  };

  const addPoolSender = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy('pool');
    try {
      const res = await apiRequest<{ items: SmtpSenderPoolView[] }>(`/companies/${encodeURIComponent(companyId)}/smtp-mailbox/pool`, {
        method: 'POST',
        body: {
          ...poolForm,
          smtpUser: poolForm.smtpUser || poolForm.senderEmail,
        },
      });
      setPool(res.items);
      setPoolForm({
        displayName: `外贸业务${res.items.length + 2}组`,
        senderEmail: '',
        smtpHost: form.smtpHost || '',
        smtpPort: form.smtpPort || 465,
        smtpSecure: form.smtpSecure,
        smtpUser: '',
        smtpPassword: '',
        dailyLimit: 30,
        enabled: true,
      });
      setShowPoolForm(false);
      message.success('备用发信箱已加入轮询防封池');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存备用发信箱失败');
    } finally {
      setBusy(null);
    }
  };

  const removePoolSender = async (senderId: string) => {
    if (busy) return;
    setBusy('pool');
    try {
      const res = await apiRequest<{ items: SmtpSenderPoolView[] }>(
        `/companies/${encodeURIComponent(companyId)}/smtp-mailbox/pool/${encodeURIComponent(senderId)}`,
        { method: 'DELETE' },
      );
      setPool(res.items);
      message.success('已从发信轮询池移除');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '移除失败');
    } finally {
      setBusy(null);
    }
  };

  const resetCircuit = async () => {
    setBusy('reset');
    try {
      const res = await apiRequest<{ mailbox: SmtpMailboxView }>(`/companies/${encodeURIComponent(companyId)}/smtp-mailbox/reset-circuit`, {
        method: 'POST',
        body: {},
      });
      setView(res.mailbox);
      message.success('发信保护已重置，可继续安全外发');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '重置失败');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="hs-grid">
      <section className="hs-block">
        <div className="hs-block-head">
          <div>
            <h2>绑定企业发信邮箱</h2>
            <p>先点下方您的邮箱服务商自动填好服务器参数，再填入发件邮箱和客户端授权码即可开启自动收发。</p>
          </div>
          {view?.configured ? (
            <span className="ap-tag">
              今日已发 {view.sentToday} 封 · 近期退信 {view.recentBounceCount}/{view.recentSentCount}
            </span>
          ) : null}
        </div>

        <div className="hs-presets" role="group" aria-label="一键选择常用企业邮箱服务商">
          <span className="hs-presets-label">快捷填充服务商</span>
          <div className="hs-presets-list">
            {MAIL_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={!isAdmin || busy !== null}
                className={`hs-preset-btn${activePreset === preset.id || form.smtpHost === preset.smtpHost ? ' active' : ''}`}
                onClick={() => applyPreset(preset)}
              >
                {preset.label}
              </button>
            ))}
          </div>
          {currentPresetTip ? <p className="hs-presets-tip">{currentPresetTip}</p> : null}
        </div>

        {!view?.circuitOpen && view?.circuitWarnReason ? (
          <div className="hs-circuit-banner hs-circuit-warn">
            <span>{view.circuitWarnReason}</span>
          </div>
        ) : null}
        {view?.circuitOpen ? (
          <div className="hs-alert-circuit">
            <span>{view.circuitReason || '发信保护已触发，系统已自动暂停外发。'}</span>
            {isAdmin ? (
              <button type="button" className="rg-btn rg-btn-sm" disabled={busy !== null} onClick={() => void resetCircuit()}>
                核查完毕并恢复发信
              </button>
            ) : null}
          </div>
        ) : null}

        <form onSubmit={(e) => void saveSmtp(e)}>
          <div className="hs-form-grid">
            <label className="hs-field">
              <span>发件人署名（买家看到的称呼）</span>
              <input
                value={form.displayName}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setForm({ ...form, displayName: e.target.value })}
                required
              />
            </label>
            <label className="hs-field">
              <span>企业发件邮箱</span>
              <input
                type="email"
                placeholder="sales@yourfactory.com"
                value={form.senderEmail}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => {
                  const nextEmail = e.target.value;
                  setForm((prev) => ({
                    ...prev,
                    senderEmail: nextEmail,
                    smtpUser: !prev.smtpUser || prev.smtpUser === prev.senderEmail ? nextEmail : prev.smtpUser,
                    imapUser: !prev.imapUser || prev.imapUser === prev.senderEmail ? nextEmail : prev.imapUser,
                  }));
                }}
                required
              />
            </label>
            <label className="hs-field">
              <span>发信服务器（SMTP）</span>
              <input
                placeholder="选上方服务商自动填入"
                value={form.smtpHost}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setForm({ ...form, smtpHost: e.target.value })}
                required
              />
            </label>
            <label className="hs-field">
              <span>发信端口</span>
              <input
                type="number"
                value={form.smtpPort}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setForm({ ...form, smtpPort: Number(e.target.value) || 465 })}
                required
              />
            </label>
            <label className="hs-field">
              <span>邮箱登录账号</span>
              <input
                value={form.smtpUser}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setForm({ ...form, smtpUser: e.target.value })}
                required
              />
            </label>
            <label className="hs-field">
              <span>邮箱密码或专用授权码 {view?.hasSmtpPassword ? '（留空保持不变）' : ''}</span>
              <input
                type="password"
                autoComplete="new-password"
                value={form.smtpPassword}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setForm({ ...form, smtpPassword: e.target.value })}
                required={!view?.hasSmtpPassword}
              />
            </label>
            <label className="hs-field">
              <span>收信服务器（IMAP，选填）</span>
              <input
                placeholder="选上方服务商自动填入"
                value={form.imapHost}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setForm({ ...form, imapHost: e.target.value })}
              />
            </label>
            <label className="hs-field">
              <span>收信端口</span>
              <input
                type="number"
                value={form.imapPort}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setForm({ ...form, imapPort: Number(e.target.value) || 993 })}
              />
            </label>
          </div>

          <div className="hs-checks">
            <label className="hs-check-row">
              <input
                type="checkbox"
                checked={form.smtpSecure}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setForm({ ...form, smtpSecure: e.target.checked })}
              />
              <span>使用 SSL/TLS 加密直连（465 端口勾选；587 STARTTLS 可取消勾选）</span>
            </label>
            <label className="hs-check-row">
              <input
                type="checkbox"
                checked={form.enabled}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
              />
              <span>启用此邮箱承担外贸托管自动收发</span>
            </label>
          </div>

          <div className="hs-footer">
            {isAdmin ? (
              <button type="submit" className="rg-btn rg-btn-primary" disabled={busy !== null}>
                {busy === 'save' ? '保存中…' : '保存通用邮箱'}
              </button>
            ) : null}
            {view?.configured && isAdmin ? (
              <button type="button" className="rg-btn" disabled={busy !== null} onClick={() => void testSmtp()}>
                {busy === 'test' ? '测试中…' : form.smtpHost && form.smtpPassword ? '填入即测 SMTP 连通' : '测试已存 SMTP 连通'}
              </button>
            ) : null}
            {view?.configured && view.imapHost ? (
              <button type="button" className="rg-btn" disabled={busy !== null} onClick={() => void syncImap()}>
                {busy === 'sync' ? '同步中…' : '立即同步收件箱'}
              </button>
            ) : null}
            {form.senderEmail.includes('@') || view?.configured ? (
              <button type="button" className="rg-btn" disabled={busy !== null} onClick={() => void checkDns()}>
                {busy === 'dns' ? '体检中…' : '检测域名送达健康（防进垃圾箱）'}
              </button>
            ) : null}
          </div>
        </form>

        {lastFailure
          ? (() => {
              const reading = interpretMailFailure(lastFailure.raw);
              return (
                <div className="hs-assist-box" role="alert" aria-label="邮箱配置协助">
                  <strong>配置没成功——别急，这一步几乎所有企业都要试几次</strong>
                  <p className="hs-assist-diagnosis">{reading.diagnosis}</p>
                  <p className="hs-assist-next">
                    <b>下一步：</b>
                    {reading.nextStep}
                  </p>
                  <div className="hs-assist-actions">
                    <button
                      type="button"
                      className="rg-btn"
                      onClick={() => {
                        const bundle = buildDiagnosticBundle(lastFailure, {
                          smtpHost: form.smtpHost,
                          smtpPort: form.smtpPort,
                          senderEmail: form.senderEmail,
                        });
                        void navigator.clipboard
                          .writeText(bundle)
                          .then(() => message.success('诊断信息已复制——直接粘贴发给实施顾问即可'))
                          .catch(() => message.warning('复制失败，请手动截图本区域'));
                      }}
                    >
                      一键复制诊断信息（不含密码）
                    </button>
                    <button type="button" className="rg-btn rg-btn-text" onClick={() => setLastFailure(null)}>
                      我已解决，收起
                    </button>
                  </div>
                  <p className="hs-assist-guide">
                    还是不行？把复制的诊断信息（或本区域截图）发给为您部署萤火的实施顾问，附带说明用的是哪家邮箱。
                  </p>
                  <span className="hs-assist-meta">
                    {lastFailure.stage} · {lastFailure.when}
                  </span>
                </div>
              );
            })()
          : null}

        {dnsReport ? (
          <div className="hs-dns-box" role="region" aria-label="发信域名防进垃圾箱体检结果">
            <div className="hs-dns-head">
              <strong>{dnsReport.domain} · 发信域名送达体检</strong>
              <span className={`hs-dns-badge hs-dns-${dnsReport.score.toLowerCase()}`}>
                {dnsReport.score === 'GOOD' ? '送达健康良好' : dnsReport.score === 'WARN' ? '建议补齐防护' : '高进垃圾箱风险'}
              </span>
            </div>
            <p className="hs-dns-summary">{dnsReport.summary}</p>
            <ul className="hs-dns-list">
              {dnsReport.checks.map((item) => (
                <li key={item.code} className="hs-dns-row">
                  <span className={`hs-dns-badge hs-dns-${item.status === 'PASS' ? 'good' : item.status === 'WARN' ? 'warn' : 'risk'}`}>
                    {item.code} · {item.status === 'PASS' ? '通过' : item.status === 'WARN' ? '提醒' : '缺失'}
                  </span>
                  <div className="hs-dns-detail">
                    <strong>{item.label}</strong>
                    <span>{item.detail}</span>
                    {item.value ? <code>{item.value}</code> : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <section className="hs-block">
        <div className="hs-block-head">
          <div>
            <h2>多发件箱轮询池（防封号扩容）</h2>
            <p>单箱建议日发 20–50 封；配置多个企业或子域名发件箱后，外发时自动按今日已发量最低的邮箱负载均衡分流，降低退信与封号风险。</p>
          </div>
          {isAdmin ? (
            <button
              type="button"
              className="rg-btn"
              disabled={busy !== null}
              onClick={() => {
                setShowPoolForm((open) => !open);
                if (!showPoolForm && !poolForm.smtpHost && form.smtpHost) {
                  setPoolForm((prev) => ({
                    ...prev,
                    smtpHost: form.smtpHost,
                    smtpPort: form.smtpPort,
                    smtpSecure: form.smtpSecure,
                  }));
                }
              }}
            >
              {showPoolForm ? '收起表单' : '添加备用发件箱'}
            </button>
          ) : null}
        </div>

        {pool.length > 0 ? (
          <div className="hs-table-wrap">
            <table className="hs-table">
              <thead>
                <tr>
                  <th>发件邮箱与署名</th>
                  <th>SMTP 服务器</th>
                  <th className="hs-num">今日已发 / 上限</th>
                  <th>状态</th>
                  {isAdmin ? <th>操作</th> : null}
                </tr>
              </thead>
              <tbody>
                {pool.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.senderEmail}</strong>
                      <div className="hs-sub-cell">{item.displayName}</div>
                    </td>
                    <td>
                      <code>
                        {item.smtpHost}:{item.smtpPort}
                      </code>
                    </td>
                    <td className="hs-num">
                      {item.sentToday} / {item.dailyLimit}
                    </td>
                    <td>
                      {item.circuitOpen ? (
                        <span className="ap-tag ap-tag-redline">已停发</span>
                      ) : item.enabled ? (
                        <span className="ap-tag">轮询中</span>
                      ) : (
                        <span className="ap-tag">已停用</span>
                      )}
                    </td>
                    {isAdmin ? (
                      <td>
                        <button
                          type="button"
                          className="rg-btn rg-btn-sm"
                          disabled={busy !== null}
                          onClick={() => void removePoolSender(item.id)}
                        >
                          移除
                        </button>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="settings-note">当前仅使用上方主邮箱外发；日发量超过 40 封或开发多国市场时，建议增加 1–3 个备用发件箱分流。</p>
        )}

        {showPoolForm && isAdmin ? (
          <form className="hs-pool-form" onSubmit={(e) => void addPoolSender(e)}>
            <div className="hs-form-grid">
              <label className="hs-field">
                <span>备用发件署名</span>
                <input
                  value={poolForm.displayName}
                  disabled={busy !== null}
                  onChange={(e) => setPoolForm({ ...poolForm, displayName: e.target.value })}
                  required
                />
              </label>
              <label className="hs-field">
                <span>备用企业发件邮箱</span>
                <input
                  type="email"
                  placeholder="sales2@yourfactory.com"
                  value={poolForm.senderEmail}
                  disabled={busy !== null}
                  onChange={(e) => {
                    const nextEmail = e.target.value;
                    setPoolForm((prev) => ({
                      ...prev,
                      senderEmail: nextEmail,
                      smtpUser: !prev.smtpUser || prev.smtpUser === prev.senderEmail ? nextEmail : prev.smtpUser,
                    }));
                  }}
                  required
                />
              </label>
              <label className="hs-field">
                <span>SMTP 发信服务器</span>
                <input
                  placeholder="可复用主邮箱服务器地址"
                  value={poolForm.smtpHost}
                  disabled={busy !== null}
                  onChange={(e) => setPoolForm({ ...poolForm, smtpHost: e.target.value })}
                  required
                />
              </label>
              <label className="hs-field">
                <span>发信端口</span>
                <input
                  type="number"
                  value={poolForm.smtpPort}
                  disabled={busy !== null}
                  onChange={(e) => setPoolForm({ ...poolForm, smtpPort: Number(e.target.value) || 465 })}
                  required
                />
              </label>
              <label className="hs-field">
                <span>邮箱登录账号</span>
                <input
                  value={poolForm.smtpUser}
                  disabled={busy !== null}
                  onChange={(e) => setPoolForm({ ...poolForm, smtpUser: e.target.value })}
                  required
                />
              </label>
              <label className="hs-field">
                <span>密码或客户端授权码</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={poolForm.smtpPassword}
                  disabled={busy !== null}
                  onChange={(e) => setPoolForm({ ...poolForm, smtpPassword: e.target.value })}
                  required
                />
              </label>
              <label className="hs-field">
                <span>该箱每日最大上限（封）</span>
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={poolForm.dailyLimit}
                  disabled={busy !== null}
                  onChange={(e) => setPoolForm({ ...poolForm, dailyLimit: Number(e.target.value) || 30 })}
                />
              </label>
            </div>
            <div className="hs-checks">
              <label className="hs-check-row">
                <input
                  type="checkbox"
                  checked={poolForm.smtpSecure}
                  disabled={busy !== null}
                  onChange={(e) => setPoolForm({ ...poolForm, smtpSecure: e.target.checked })}
                />
                <span>使用 SSL/TLS 加密直连（465 端口勾选；587 STARTTLS 取消勾选）</span>
              </label>
            </div>
            <div className="hs-footer">
              <button type="submit" className="rg-btn rg-btn-primary" disabled={busy !== null}>
                {busy === 'pool' ? '保存中…' : '加入轮询池'}
              </button>
              <button type="button" className="rg-btn" disabled={busy !== null} onClick={() => setShowPoolForm(false)}>
                取消
              </button>
            </div>
          </form>
        ) : null}
      </section>

      <details className="hs-details">
        <summary>Zoho 企业邮箱 OAuth 连接（可选）</summary>
        <div style={{ marginTop: 12 }}>
          <EmailConnectionPanel companyId={companyId} />
        </div>
      </details>
    </div>
  );
}

/* ---------- 4. 离屏主动推送与真实可用数据源 ---------- */

const PROVIDER_LABELS: Record<NotificationProvider, string> = {
  WECOM: '企业微信群机器人',
  FEISHU: '飞书群机器人',
  DINGTALK: '钉钉群机器人',
  NTFY: 'ntfy 手机推送',
  WEBHOOK: '通用 JSON Webhook',
  EMAIL: '汇总邮件通知',
};

const PROVIDER_PLACEHOLDERS: Record<NotificationProvider, string> = {
  WECOM: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
  FEISHU: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
  DINGTALK: 'https://oapi.dingtalk.com/robot/send?access_token=...',
  NTFY: 'https://ntfy.sh/your-firefly-topic',
  WEBHOOK: 'https://your-server.example.com/webhooks/firefly',
  EMAIL: 'boss@yourfactory.com',
};

export function NotificationsAndDataTab({ companyId, isAdmin }: { companyId: string; isAdmin: boolean }) {
  const { message } = App.useApp();
  const [config, setConfig] = useState<NotificationChannelConfig | null>(null);
  const [intelSources, setIntelSources] = useState<IntelligenceDataSourceStatus[]>([]);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [probingKey, setProbingKey] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    setLoadError('');
    try {
      const [notifRes, srcRes] = await Promise.all([
        apiRequest<{ config: NotificationChannelConfig }>(`/companies/${encodeURIComponent(companyId)}/notifications`),
        apiRequest<{ sources: IntelligenceDataSourceStatus[] }>(`/companies/${encodeURIComponent(companyId)}/intelligence/sources`).catch(
          () => ({ sources: [] }),
        ),
      ]);
      setConfig(notifRes.config);
      setIntelSources(srcRes.sources ?? []);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '读取推送通知配置失败');
    }
  }, [companyId]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!config || busy) return;
    setBusy('save');
    try {
      const res = await apiRequest<{ config: NotificationChannelConfig }>(`/companies/${encodeURIComponent(companyId)}/notifications`, {
        method: 'PUT',
        body: config,
      });
      setConfig(res.config);
      message.success('推送通知设置已保存');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy('test');
    try {
      const res = await apiRequest<{ delivered: boolean; detail: string }>(
        `/companies/${encodeURIComponent(companyId)}/notifications/test`,
        { method: 'POST', body: {} },
      );
      if (res.delivered) message.success(res.detail);
      else message.warning(res.detail);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '测试发送失败');
    } finally {
      setBusy(null);
    }
  };

  const probeSource = async (key: string) => {
    if (probingKey) return;
    setProbingKey(key);
    try {
      const res = await apiRequest<{ outcome: { ok: boolean; detail: string; consumesQuota: boolean } }>(
        `/companies/${encodeURIComponent(companyId)}/intelligence/sources/${encodeURIComponent(key)}/probe`,
        { method: 'POST', body: {} },
      );
      if (res.outcome.ok) message.success(`连通实测通过：${res.outcome.detail}`);
      else message.warning(`实测未通过：${res.outcome.detail}`);
      const srcRes = await apiRequest<{ sources: IntelligenceDataSourceStatus[] }>(
        `/companies/${encodeURIComponent(companyId)}/intelligence/sources`,
      ).catch(() => null);
      if (srcRes) setIntelSources(srcRes.sources ?? []);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '连通测试发起失败');
    } finally {
      setProbingKey(null);
    }
  };

  if (loadError && !config) {
    return (
      <div className="page-error">
        <p>{loadError}</p>
        <button type="button" className="rg-btn rg-btn-sm" onClick={() => void loadConfig()}>
          重试
        </button>
      </div>
    );
  }

  if (!config) {
    return (
      <div className="context-skeleton page-skeleton">
        <span />
        <span />
      </div>
    );
  }

  return (
    <div className="hs-grid">
      <section className="hs-block">
        <div className="hs-block-head">
          <div>
            <h2>手机与群机器人主动推送</h2>
            <p>托管期间收到高意向询盘、自动停发告警或每日战报时主动推送到老板和业务员手机。</p>
          </div>
          <Link className="rg-btn rg-btn-sm" to={`/integrations?company=${encodeURIComponent(companyId)}`}>
            查看已接入数据源状态
          </Link>
        </div>

        <form onSubmit={(e) => void save(e)}>
          <div className="hs-checks">
            <label className="hs-check-row">
              <input
                type="checkbox"
                checked={config.enabled}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setConfig({ ...config, enabled: e.target.checked })}
              />
              <span>
                <strong>启用离屏主动推送</strong>
              </span>
            </label>
          </div>

          <div className="hs-form-grid">
            <label className="hs-field">
              <span>推送通道</span>
              <select
                value={config.provider}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setConfig({ ...config, provider: e.target.value as NotificationProvider })}
              >
                {(Object.keys(PROVIDER_LABELS) as NotificationProvider[]).map((key) => (
                  <option key={key} value={key}>
                    {PROVIDER_LABELS[key]}
                  </option>
                ))}
              </select>
            </label>

            {config.provider === 'EMAIL' ? (
              <label className="hs-field">
                <span>接收战报邮箱</span>
                <input
                  type="email"
                  placeholder="boss@yourfactory.com"
                  value={config.emailRecipient}
                  disabled={!isAdmin || busy !== null}
                  onChange={(e) => setConfig({ ...config, emailRecipient: e.target.value })}
                />
              </label>
            ) : (
              <label className="hs-field">
                <span>Webhook 地址（HTTPS）</span>
                <input
                  type="url"
                  placeholder={PROVIDER_PLACEHOLDERS[config.provider]}
                  value={config.webhookUrl}
                  disabled={!isAdmin || busy !== null}
                  onChange={(e) => setConfig({ ...config, webhookUrl: e.target.value })}
                />
              </label>
            )}
          </div>

          <div className="hs-checks">
            <label className="hs-check-row">
              <input
                type="checkbox"
                checked={config.notifyOnRfq}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setConfig({ ...config, notifyOnRfq: e.target.checked })}
              />
              <span>收到明确询盘（RFQ）时秒级推送摘要与预填报价试算</span>
            </label>
            <label className="hs-check-row">
              <input
                type="checkbox"
                checked={config.notifyOnCircuitBreak}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setConfig({ ...config, notifyOnCircuitBreak: e.target.checked })}
              />
              <span>退信率异常触发自动停发时立即告警</span>
            </label>
            <label className="hs-check-row">
              <input
                type="checkbox"
                checked={config.notifyDailyDigest}
                disabled={!isAdmin || busy !== null}
                onChange={(e) => setConfig({ ...config, notifyDailyDigest: e.target.checked })}
              />
              <span>每日定时推送托管战报与待拍板清单</span>
            </label>
          </div>

          {isAdmin ? (
            <div className="hs-footer">
              <button type="submit" className="rg-btn rg-btn-primary" disabled={busy !== null}>
                {busy === 'save' ? '保存中…' : '保存推送配置'}
              </button>
              <button type="button" className="rg-btn" disabled={busy !== null} onClick={() => void test()}>
                {busy === 'test' ? '发送中…' : '发送测试通知'}
              </button>
            </div>
          ) : null}
        </form>
      </section>

      {intelSources.length > 0 ? (
        <section className="hs-block">
          <div className="hs-block-head">
            <div>
              <h2>潜在客户权威数据源矩阵（T1–T4）</h2>
              <p>
                内置 {intelSources.filter((s) => !s.requiresKey).length} 项免 Key 全球权威官方与一手数据源开箱即用；另有{' '}
                {intelSources.filter((s) => s.requiresKey).length} 项可插拔商业/专业官方数据源，配置对应环境变量后自动生效。
                「测试连通」对数据源发起零成本实测——只有实测通过的源才能确认为真实可用。
              </p>
            </div>
          </div>
          <div className="aid-table-wrap">
            <table className="aid-table">
              <thead>
                <tr>
                  <th>权威等级</th>
                  <th>数据源名称</th>
                  <th>覆盖范围与核验能力</th>
                  <th>当前状态</th>
                </tr>
              </thead>
              <tbody>
                {intelSources.map((src) => (
                  <tr key={src.key}>
                    <td>
                      <span
                        className={`aid-badge ${src.tier === 'T1_OFFICIAL' ? 'aid-badge-indigo' : src.tier === 'T2_FIRST_PARTY' ? 'aid-badge-ok' : ''}`}
                      >
                        {BUYER_SOURCE_TIER_LABELS[src.tier]}
                      </span>
                    </td>
                    <td>
                      <strong>{src.name}</strong>
                      {src.requiresKey && !src.configured ? <div className="hs-sub-cell">需由系统管理员在服务端接入授权密钥</div> : null}
                    </td>
                    <td>
                      <div>{src.coverage}</div>
                      <div className="hs-sub-cell">{src.description}</div>
                      {src.rateLimit ? <div className="hs-sub-cell">限频：{src.rateLimit}</div> : null}
                    </td>
                    <td>
                      <span
                        className={`aid-badge ${
                          src.accessState === 'VERIFIED' ? 'aid-badge-ok' : src.accessState === 'CONFIGURED' ? 'aid-badge-indigo' : ''
                        }`}
                      >
                        {src.accessState === 'VERIFIED'
                          ? '连通实测通过'
                          : src.accessState === 'CONFIGURED'
                            ? src.lastErrorAt
                              ? '最近实测失败'
                              : '已配置 · 未实测'
                            : '可插槽扩展'}
                      </span>
                      {src.probeSupported !== false && src.accessState !== 'KEY_MISSING' ? (
                        <button
                          type="button"
                          className="rg-btn rg-btn-sm"
                          style={{ marginLeft: 8 }}
                          disabled={probingKey !== null}
                          onClick={() => void probeSource(src.key)}
                        >
                          {probingKey === src.key ? '测试中…' : '测试连通'}
                        </button>
                      ) : null}
                      {src.lastSuccessAt ? (
                        <div className="hs-sub-cell">最近通过：{new Date(src.lastSuccessAt).toLocaleString('zh-CN')}</div>
                      ) : null}
                      {src.lastErrorAt && (!src.lastSuccessAt || new Date(src.lastErrorAt) > new Date(src.lastSuccessAt)) ? (
                        <div className="hs-sub-cell" style={{ color: 'var(--rg-danger, #b42318)' }}>
                          最近失败：{new Date(src.lastErrorAt).toLocaleString('zh-CN')}
                          {src.lastError ? ` · ${src.lastError}` : ''}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}
