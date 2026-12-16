import { OpportunityEvidence, ContactEvidence, CustomsEvidence, HistoricalBuyers, PurchaseEvidence } from './PurchaseEvidence';
import {
  eligibleAddresses,
  noticeAddresses,
  noticeMailbox,
  eligibleDomains,
  signalTitles,
  supplySummary,
  supplyRoles,
  supplyPaths,
  type SupplyTrace,
  procurementProviders,
  type ProcurementClue,
  describeProcurement,
  type ProcurementFinding,
  type ProcurementWatch,
} from '@firefly/shared';
import { useEffect, useRef, useState } from 'react';
import { conversationUrl } from '../WorkspaceScope';
import { Link } from 'react-router-dom';
import { apiRequest } from '../api/client';
import { countryNameZh } from '../utils/geography';

const path = '/workspace/procurement-watches';
const labels = { IDLE: '未开启', ACTIVE: '监测中', PAUSED: '已暂停', BLOCKED: '需要处理', COMPLETED: '已完成', CANCELLED: '已结束' };
const verbs = { start: '开启监测', pause: '暂停', resume: '恢复', cancel: '结束监测' };
const changeLabels = {
  SUPPLY: '供应链变化',
  NEW: '新增线索',
  UPDATED: '内容有变',
  CLOSED: '已结束',
  DEADLINE: '截止提醒',
  CONTACT: '联系线索',
};
const time = (value: string) => new Date(value).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const scope = (item: ProcurementWatch) => item.product + ' · ' + item.countries.map(countryNameZh).join('、');
type Watches = { licensedEnabled?: boolean; mailboxEnabled?: boolean; enabled: boolean; items: ProcurementWatch[] };
type Action = keyof typeof verbs;
type Preview = {
  licensedMarkets?: string[];
  action: Action;
  reportId: string;
  revision: number;
  days?: number;
  deepSearch?: boolean;
  trialHsCode?: string | null;
  directoryDomains?: string[];
  verifyEmails?: string[];
};

function Source({ url, text }: { url: string; text: string }) {
  return /^https?:\/\//i.test(url) ? (
    <a href={url} target="_blank" rel="noopener noreferrer">
      {text}
    </a>
  ) : (
    <>{text}</>
  );
}

export function ProcurementDetails({ findings }: { findings?: ProcurementFinding[] }) {
  if (!findings?.length) return null;
  return (
    <details className="watch-findings">
      <summary>采购岗位与入口 · {findings.length} 条</summary>
      {findings.map((f, index) => (
        <p key={index}>
          {describeProcurement(f)} · <Source url={f.sourceUrl} text="核对出处" />
          {f.kind === 'PORTAL' && <span className="block break-words">{f.sourceExcerpt}</span>}
        </p>
      ))}
      <small>先确认联系人职责和用途，登记支持邮箱仅用于办理准入。</small>
    </details>
  );
}

export function NoticeContext({ item }: { item: ProcurementClue }) {
  return (
    <>
      {item.provider && (
        <p>
          {procurementProviders[item.provider]}
          {item.noticeId && ' · ' + item.noticeId}
        </p>
      )}
      {item.buyerWebsite && (
        <p>
          <Source url={item.buyerWebsite} text={item.websiteChecked ? '已在官网核对买方全称' : '公告所列网站 · 归属待核实'} />
        </p>
      )}
      {noticeAddresses(item).map((person, index) => {
        const check = noticeMailbox(item, person);
        if (!check) return null;
        const label = {
          VALID: '通过技术核验，实际收件待确认',
          INVALID: '地址无效，暂停使用',
          RISKY: '存在泛收等风险，需另行核实',
          UNKNOWN: '暂时无法判断，请稍后复查',
        }[check.status];
        return (
          <p key={index}>
            {person.name} · {person.email} · {label}（Hunter {check.checkedAt.slice(0, 10)}）
          </p>
        );
      })}
      {item.reference && (
        <p>
          <Source url={item.reference.url} text="查看补充清单" /> · {item.reference.summary}
          <br />
          <small>外部补充于 {item.reference.addedAt.slice(0, 10)}，请对照最新官方标书。</small>
        </p>
      )}
      {item.qualification &&
        (item.stage === 'deadline' || item.pendingReview) &&
        (!item.reviewReasons?.length || !item.note.includes(item.qualification.next)) && (
          <p>
            <strong>{item.qualification.qualified ? '符合跟进条件' : '下一步'}</strong> · {item.qualification.next}
            {item.qualification.currentHeads > 0 && ' · 官网采购负责人 ' + item.qualification.currentHeads + ' 位'}
            {item.qualification.matchedReply && ' · 已匹配本人近期来信'}
          </p>
        )}
    </>
  );
}

export function SupplyResults({ traces, companyId }: { traces?: SupplyTrace[]; companyId: string }) {
  if (!traces?.length) return null;
  const totals = supplySummary(traces);
  return (
    <details className="supply-results daily-result">
      <summary>
        供应链追查 · {totals.companies} 家关联企业，{totals.first} 家优先核查
      </summary>
      <p>
        关联企业中，有当期外采依据的 {totals.current} 家，仅查到历史外采的 {totals.historical} 家。与我方条件初步匹配 {totals.potential}{' '}
        家，负责人近期向我方询价并符合条件 {totals.requested} 家。
      </p>
      <p>
        官网列出采购负责人的有 {totals.withHead} 家，公开邮箱域名有收件服务器的有 {totals.withMx} 家，匹配负责人近期来信的有{' '}
        {totals.withReply} 家。
      </p>
      <p>
        同产品交易记录 {totals.trading} 家，进入预计复购复核期 {totals.cycles} 家。采购岗位经官网多页印证 {totals.corroborated}{' '}
        家，邮箱通过第三方核验 {totals.deliverable} 家，具名地址有可信来信 {totals.verifiedMail} 家。
      </p>
      <small>投标或中标可说明业务关联。需另查企业是否外采、具体谁负责及邮箱能否收到邮件。</small>
      {traces.map((t, i) => (
        <section key={i}>
          <strong>
            {countryNameZh(t.country)} · {t.product} · {t.buyer}
          </strong>
          <p>
            {t.stale ? '上次记录，已停止推荐' : '对应需求'}　
            {t.demands.map((d) => (
              <span key={d.url}>
                <Source url={d.url} text={d.noticeId} />　
              </span>
            ))}
          </p>
          <PurchaseEvidence history={t.buyerPurchases} title="项目买方的历史采购" />
          {t.gaps.map((g) => (
            <p key={g}>{g}</p>
          ))}
          {t.sources.length > 0 && (
            <details>
              <summary>查看相关公告及复核入口</summary>
              {t.sources.map((s, j) => (
                <p key={j}>
                  <Source url={s.url} text={s.title} />
                </p>
              ))}
            </details>
          )}
          {!t.candidates.length && <p>尚未查到有关联依据的企业。可在复查时开启联网补查，或通过对话提供公开结果。</p>}
          {t.candidates.map((c, j) => (
            <details key={j}>
              <summary>
                <strong>
                  {c.priority === 'HOLD'
                    ? '暂缓'
                    : c.review?.fit === 'REPLIED'
                      ? '已询价'
                      : c.review?.fit === 'POTENTIAL'
                        ? '初步匹配'
                        : c.priority === 'CHECK_FIRST'
                          ? '优先核查'
                          : '待核实'}
                </strong>
                　{c.company}
                <span>
                  {c.reason} · {c.evidence.length} 条依据{c.identityChecked ? ' · 官网已核对' : ''}
                </span>
              </summary>
              {c.review && (
                <p>
                  <strong>
                    {
                      { CURRENT: '有当期外采依据', HISTORY: '有历史外采记录', UNKNOWN: '尚未证实外采', CONFLICT: '存在暂停采购的说明' }[
                        c.review.demand
                      ]
                    }
                  </strong>
                  {c.review.reasons.map((reason) => (
                    <span key={reason}> · {reason}</span>
                  ))}
                </p>
              )}
              <p>下一步 · {c.next}</p>
              {c.review && (
                <details>
                  <summary>查看外采依据和待核事项</summary>
                  {c.sourcing?.signals.map((s, k) => (
                    <p key={k}>
                      <Source url={s.url} text={signalTitles[s.kind]} /> · {s.scope === 'PRODUCT' ? '产品相关' : '企业层面'}
                      {s.published && ' · 发布于 ' + s.published}
                      {s.deadline && ' · 截止 ' + s.deadline}
                      <br />
                      {s.excerpt}
                    </p>
                  ))}
                  {!!c.sourcing?.checked.length && (
                    <p>
                      已查官网 {c.sourcing.checked.length} 页　
                      {c.sourcing.checked.map((url, k) => (
                        <span key={url}>
                          <Source url={url} text={'页面 ' + (k + 1)} />　
                        </span>
                      ))}
                    </p>
                  )}
                  {c.sourcing?.gaps.map((gap, k) => <p key={k}>{gap}</p>)}
                  {c.review.missing.map((gap) => (
                    <p key={gap}>待核 · {gap}</p>
                  ))}
                  <small>核查于 {time(t.checkedAt)}。原料采购、供货经历和邮箱域名均不足以证明本次采购意愿。</small>
                </details>
              )}
              {c.priority !== 'HOLD' && (
                <Link
                  className="rg-btn rg-btn-sm"
                  to={conversationUrl(companyId)}
                  state={{
                    prefill:
                      '请查供应链记录里的「' +
                      c.company +
                      '」，从 ' +
                      t.demands.map((d) => d.noticeId).join('、') +
                      ' 出发，说明其采购角色、是否有外采证据、能向谁核实和仍缺什么。只研究，不发信。',
                  }}
                >
                  请助手核对这家企业
                </Link>
              )}
              <OpportunityEvidence row={c} />
              <PurchaseEvidence history={c.purchases} title="这家企业作为买方的记录" />
              <ContactEvidence row={c} />
              {c.companyId && <p>登记编号 {c.companyId}</p>}
              {c.website && <Source url={c.website} text="核对企业官网" />}
              {c.findings
                .filter(
                  (f) =>
                    f.kind !== 'PERSON' ||
                    !c.findings.some(
                      (other) =>
                        other.kind === 'PERSON_EMAIL' && other.sourceUrl === f.sourceUrl && other.name === f.name && other.role === f.role,
                    ),
                )
                .map((f, k) => (
                  <p key={k}>
                    {describeProcurement(f)} · <Source url={f.sourceUrl} text="联系依据" />
                  </p>
                ))}
              {!c.findings.length && <p>尚无可用的采购岗位或联络依据。</p>}
              <ol>
                {c.evidence.map((e, k) => (
                  <li key={k}>
                    <strong>
                      {supplyPaths[e.path]} · {supplyRoles[e.role]}
                    </strong>{' '}
                    · {e.date} · {e.match === 'PRODUCT' ? '产品相关' : '品类相近，规格待核'}
                    <p>
                      {e.buyer} · <Source url={e.url} text={e.title} />
                    </p>
                    <small>
                      {e.origin === 'PUBLIC'
                        ? '公开接口'
                        : e.origin === 'DOCUMENT'
                          ? '企业资料库原文，待复核'
                          : e.origin === 'SEARCH'
                            ? '联网检索，关系待核实'
                            : '外部补充，关系待核实'}{' '}
                      · {e.noticeId}
                    </small>
                    {e.registry && (
                      <>
                        {' '}
                        · <Source url={e.registry.url} text="企业登记" />
                      </>
                    )}
                  </li>
                ))}
              </ol>
            </details>
          ))}
        </section>
      ))}
    </details>
  );
}

function Results({ item, companyId }: { item: ProcurementWatch; companyId: string }) {
  const changes = item.changes.map((change, i) => (
    <p className="watch-change" key={i}>
      <strong>{changeLabels[change.kind]}</strong> · {countryNameZh(change.country)} · {change.date.slice(0, 10)} ·{' '}
      <Source url={change.url} text={change.title || '查看原文'} />
      {change.note && <span>{change.note}</span>}
    </p>
  ));
  return (
    <>
      <CustomsEvidence markets={item.customs} trial={item.trialHsCode} />
      <HistoricalBuyers traces={item.history} companyId={companyId} />
      <SupplyResults traces={item.supply} companyId={companyId} />
      {changes.slice(0, 3)}
      {changes.length > 3 && (
        <details>
          <summary>查看其余 {changes.length - 3} 条变化记录</summary>
          {changes.slice(3)}
        </details>
      )}
      {item.gaps.length > 0 && (
        <details>
          <summary>有 {item.gaps.length} 项未查全，请核对来源</summary>
          {item.gaps.map((gap, i) => (
            <p key={i}>{gap}</p>
          ))}
        </details>
      )}
      {item.signals.length > 0 && (
        <details>
          <summary>查看监测依据 · {item.signals.length} 条</summary>
          {item.signals.map((signal, i) => (
            <div key={i} className="watch-signal">
              <Source url={signal.url} text={countryNameZh(signal.country) + ' · ' + (signal.buyer || signal.title)} />
              <p>
                {signal.deadline && '截止 ' + signal.deadline + ' · '}
                {signal.note}
              </p>
              <p>{signal.excerpt}</p>
              <NoticeContext item={signal} />
              <ProcurementDetails findings={signal.details} />
            </div>
          ))}
        </details>
      )}
    </>
  );
}

export function ProcurementWatchPanel({
  companyId,
  canWrite,
  refreshKey,
  onResultsChanged,
}: {
  companyId: string;
  canWrite: boolean;
  refreshKey: number;
  onResultsChanged?: () => void;
}) {
  const [data, setData] = useState<Watches>();
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [preview, setPreview] = useState<Preview>();
  const [saving, setSaving] = useState(false);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => () => pending.current?.abort(), [companyId, canWrite]);
  useEffect(() => {
    if (saving) return;
    const ctrl = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      try {
        const result = await apiRequest<Watches>(path + '?companyId=' + companyId, { signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        setData(result);
        setPreview((prev) => (prev && result.items.some((item) => item.reportId === prev.reportId) ? prev : undefined));
        setLoadError('');
        const active = result.items.filter((item) => item.status === 'ACTIVE');
        if (active.length) {
          const due = Math.min(...active.map((item) => Date.parse(item.nextAt ?? '') || 0));
          timer = window.setTimeout(load, Math.max(5000, Math.min(60_000, due - Date.now())));
        }
      } catch (e) {
        if (ctrl.signal.aborted) return;
        setLoadError(e instanceof Error ? e.message : '监测记录读取失败');
        timer = window.setTimeout(load, 30_000);
      }
    };
    void load();
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [companyId, refreshKey, refresh, saving]);

  const version = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!data) return;
    const value = JSON.stringify(data.items.map((i) => [i.reportId, i.revision, i.checkedAt]));
    if (version.current !== undefined && version.current !== value) onResultsChanged?.();
    version.current = value;
  }, [data, onResultsChanged]);
  const confirm = async (input: Preview) => {
    if (!canWrite || pending.current) return;
    const ctrl = new AbortController();
    pending.current = ctrl;
    setSaving(true);
    setError('');
    try {
      const { plan } = await apiRequest<{ plan: ProcurementWatch }>(path, {
        method: 'POST',
        signal: ctrl.signal,
        body: { companyId, ...input },
      });
      if (!ctrl.signal.aborted)
        setData(
          (prev) =>
            prev && {
              ...prev,
              items: prev.items.map((row) => (row.reportId === plan.reportId && row.revision <= plan.revision ? plan : row)),
            },
        );
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : '操作未完成，请重试');
    } finally {
      if (!ctrl.signal.aborted) {
        pending.current = null;
        setPreview(undefined);
        setSaving(false);
        setRefresh((value) => value + 1);
      }
    }
  };

  if (loadError)
    return (
      <p className="daily-error" role="alert">
        采购监测暂时无法更新。{loadError}{' '}
        <button className="rg-btn rg-btn-sm" onClick={() => setRefresh((v) => v + 1)}>
          重试
        </button>
      </p>
    );
  if (!data?.items.length) return null;
  const active = data.items.filter((item) => item.status === 'ACTIVE').length;
  const blocked = data.items.filter((item) => item.status === 'BLOCKED').length;
  const paused = data.items.filter((item) => item.status === 'PAUSED').length;
  const changes = data.items.reduce((n, item) => n + item.changes.length, 0);

  return (
    <details className="daily-result procurement-watch">
      <summary>
        采购监测 ·{' '}
        {active || changes || blocked || paused
          ? [
              active && active + ' 份跟踪中',
              changes && changes + ' 条变化记录',
              blocked && blocked + ' 份需处理',
              paused && paused + ' 份已暂停',
            ]
              .filter(Boolean)
              .join('，')
          : canWrite
            ? data.enabled
              ? '复查原文或按天跟踪'
              : '复查已有原文'
            : '查看跟踪记录'}
      </summary>
      <p>按报告检查公开采购来源，不会收录或联系客户。{!data.enabled && '当前未启用定时任务服务。'}</p>
      {error && (
        <p className="daily-error" role="alert">
          {error}
        </p>
      )}
      {data.items.map((item) => {
        const { reportId, revision, status } = item;
        const edit = preview?.reportId === reportId ? preview : undefined;
        const propose = (action: Action, days?: number) => {
          setError('');
          setPreview({
            reportId,
            revision,
            action,
            days,
            ...(action === 'start' ? { trialHsCode: preview?.trialHsCode === undefined ? item.trialHsCode : preview.trialHsCode } : {}),
            ...(action === 'start' && preview?.deepSearch ? { deepSearch: true } : {}),
          });
        };
        const domains = [...eligibleDomains([...(item.supply ?? []), ...(item.history ?? [])])];
        const emails = [...eligibleAddresses([...(item.supply ?? []), ...(item.history ?? [])], item.signals)];
        const canStart = status === 'IDLE' || status === 'COMPLETED' || status === 'CANCELLED';
        const canResume = data.enabled || item.days === 1;
        const unavailable = edit?.action === 'start' ? !data.enabled && edit.days !== 1 : edit?.action === 'resume' && !canResume;
        const stale = edit && (edit.revision !== revision || unavailable);
        return (
          <section key={reportId} className="watch-item">
            <div className="daily-row">
              <div>
                <strong>{scope(item)}</strong> ·{' '}
                <Link to={'/market?' + new URLSearchParams({ company: companyId, report: reportId })}>报告 V{item.version}</Link>
                <p aria-live="polite">
                  {labels[status]}
                  {status !== 'IDLE' && ' · 已查 ' + item.completed + '/' + item.days + ' 轮'}
                  {item.checkedAt && ' · 上次 ' + time(item.checkedAt)}
                  {status === 'ACTIVE' && item.nextAt && ' · 下次 ' + time(item.nextAt)}
                </p>
                {item.message && <p>{item.message}</p>}
              </div>
              {canWrite && !preview && (
                <div className="rg-action-bar">
                  {canStart && (
                    <>
                      <button className="rg-btn rg-btn-sm" onClick={() => propose('start', 1)}>
                        复查一次
                      </button>
                      {data.enabled && (
                        <button className="rg-btn rg-btn-sm" onClick={() => propose('start', 7)}>
                          按天跟踪
                        </button>
                      )}
                    </>
                  )}
                  {!canStart && (
                    <>
                      {status === 'ACTIVE' ? (
                        <button className="rg-btn rg-btn-sm" onClick={() => propose('pause')}>
                          暂停
                        </button>
                      ) : (
                        canResume && (
                          <button className="rg-btn rg-btn-sm" onClick={() => propose('resume')}>
                            恢复
                          </button>
                        )
                      )}
                      <button className="rg-btn rg-btn-sm" onClick={() => propose('cancel')}>
                        结束监测
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
            {canWrite && edit && (
              <form
                className="daily-row plan-preview"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!stale) void confirm(edit);
                }}
              >
                <div>
                  <strong>
                    {scope(item)} · 报告 V{item.version}
                  </strong>
                  {stale ? (
                    <p role="alert">监测状态已更新，请返回后重新选择。</p>
                  ) : edit.action === 'start' ? (
                    <>
                      {edit.days === 1 ? (
                        <p>现在检查一次，完成后停止。</p>
                      ) : (
                        <label className="watch-days">
                          每天检查一次，持续
                          <select value={edit.days} disabled={saving} onChange={(e) => propose('start', Number(e.target.value))}>
                            {[...Array.from({ length: 29 }, (_, i) => i + 2), 60, 90, 180, 365].map((days) => (
                              <option key={days} value={days}>
                                {days} 天
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <p>按产品查历史买方和公开官网。合同到期前 90、30、7 天提醒核实续采，监测期间不外发消息。</p>
                      {!item.history?.length && <small>可先在资料库上传获授权的「采购历史.csv」，再一并复查。</small>}
                      {!item.reportHsCode && (
                        <label>
                          可选的海关试查编码　
                          <input
                            aria-label="海关试查编码"
                            size={8}
                            inputMode="numeric"
                            pattern="[0-9]{6}"
                            maxLength={6}
                            placeholder="六位 HS"
                            disabled={saving}
                            value={edit.trialHsCode ?? ''}
                            onChange={(e) => setPreview({ ...edit, trialHsCode: e.target.value || null })}
                          />
                          <small> 按市场核查进口及公开买方名录，不改企业画像。服务类可留空。</small>
                        </label>
                      )}
                      {item.reportHsCode && <p>按报告 HS {item.reportHsCode} 复核月度进口。</p>}
                      {edit.days === 1 && data.licensedEnabled && (
                        <details>
                          <summary>查询企业货运记录，可选</summary>
                          <p>仅本次向 Panjiva 提交勾选的市场、产品、查询词和适用税号，最多 3 个市场，可能消耗配额。收发货关系仍需核实。</p>
                          {item.countries.map((country) => (
                            <p key={country}>
                              <label>
                                <input
                                  type="checkbox"
                                  checked={edit.licensedMarkets?.includes(country) ?? false}
                                  disabled={saving || (edit.licensedMarkets?.length === 3 && !edit.licensedMarkets.includes(country))}
                                  onChange={(e) => {
                                    const selected = e.target.checked
                                      ? [...(edit.licensedMarkets ?? []), country]
                                      : edit.licensedMarkets?.filter((d) => d !== country);
                                    setPreview({ ...edit, licensedMarkets: selected?.length ? selected : undefined });
                                  }}
                                />
                                {countryNameZh(country)}
                              </label>
                            </p>
                          ))}
                        </details>
                      )}
                      {edit.days === 1 && domains.length > 0 && data.mailboxEnabled && (
                        <details>
                          <summary>查找采购人员，可选</summary>
                          <p>本次只将勾选的企业域名提交给 Hunter，最多 3 家，可能消耗查询额度。返回人员仍需核实任职和联系方式。</p>
                          {domains.map((domain) => (
                            <p key={domain}>
                              <label>
                                <input
                                  type="checkbox"
                                  checked={edit.directoryDomains?.includes(domain) ?? false}
                                  disabled={saving || (edit.directoryDomains?.length === 3 && !edit.directoryDomains.includes(domain))}
                                  onChange={(e) => {
                                    const selected = e.target.checked
                                      ? [...(edit.directoryDomains ?? []), domain]
                                      : edit.directoryDomains?.filter((d) => d !== domain);
                                    setPreview({ ...edit, directoryDomains: selected?.length ? selected : undefined });
                                  }}
                                />
                                {domain}
                              </label>
                            </p>
                          ))}
                        </details>
                      )}
                      {edit.days === 1 &&
                        emails.length > 0 &&
                        (data.mailboxEnabled ? (
                          <details>
                            <summary>可选的邮箱核验</summary>
                            <p>勾选后，本轮会将选中的公开地址提交给 Hunter 评估可投递性，最多 5 个，可能消耗核验额度。</p>
                            {emails.map((address) => (
                              <p key={address}>
                                <label>
                                  <input
                                    type="checkbox"
                                    checked={edit.verifyEmails?.includes(address) ?? false}
                                    disabled={saving || (edit.verifyEmails?.length === 5 && !edit.verifyEmails.includes(address))}
                                    onChange={(e) => {
                                      const selected = e.target.checked
                                        ? [...(edit.verifyEmails ?? []), address]
                                        : edit.verifyEmails?.filter((a) => a !== address);
                                      setPreview({ ...edit, verifyEmails: selected?.length ? selected : undefined });
                                    }}
                                  />
                                  {address}
                                </label>
                              </p>
                            ))}
                          </details>
                        ) : (
                          <p>未配置第三方邮箱核验，仍会核对官网、收件域名和已同步来信。</p>
                        ))}
                      <label>
                        <input
                          type="checkbox"
                          disabled={saving}
                          checked={!!edit.deepSearch}
                          onChange={(e) => setPreview({ ...edit, deepSearch: e.target.checked })}
                        />{' '}
                        每轮使用联网模型补查企业官网和供应关系，另计模型用量
                      </label>
                    </>
                  ) : (
                    <p>
                      {edit.action === 'resume'
                        ? '继续检查剩余 ' + (item.days - item.completed) + ' 轮，不联系客户。'
                        : edit.action === 'pause'
                          ? '暂停后可随时恢复，已有结果保留。'
                          : '结束后停止跟踪，保留已有结果。'}
                    </p>
                  )}
                </div>
                <div className="rg-action-bar">
                  {!stale && (
                    <button className="rg-btn rg-btn-sm rg-btn-primary" type="submit" disabled={saving}>
                      {saving ? '提交中…' : '确认' + (edit.days === 1 ? '复查' : verbs[edit.action])}
                    </button>
                  )}
                  <button type="button" className="rg-btn rg-btn-sm" disabled={saving} onClick={() => setPreview(undefined)}>
                    返回
                  </button>
                </div>
              </form>
            )}
            <Results item={item} companyId={companyId} />
          </section>
        );
      })}
    </details>
  );
}
