/**
 * 客户域组件：LeadTable / CustomerCard / CustomerTable / CustomerDetailPanel。
 */
import { DownOutlined, GlobalOutlined, LinkOutlined, RightOutlined, UpOutlined } from '@ant-design/icons';
import { useState } from 'react';
import { useUiAction } from './context';
import { asNumber, asRecordList, asText, BlockShell, ScoreBar, StageChip } from './shared';
import { formatMaybeTime } from '../../utils/time';

/* ---------- LeadTable（获客线索，勾选导入工作台） ---------- */
type Lead = {
  leadId?: string;
  companyName?: string;
  country?: string;
  website?: string;
  matchReason?: string;
  score?: number;
  selected?: boolean;
  /** 扩展：证据条数（或证据数组，取长度）。 */
  evidenceCount?: number;
  identityPending?: boolean;
  /** 扩展：证据数组（缺 evidenceCount 时取其长度）。 */
  evidence?: Array<{ title: string; url: string; excerpt: string }>;
  verifiedContacts?: Array<{ name: string; role: string; source: string; excerpt: string }>;
  outcome?: string;
  /** schema：获客批次 id，买家复核动作回传用。 */
  jobId?: string;
  /** 扩展：筛选复核状态（OPEN / DEFERRED / COLLECTED 等）。 */
  reviewStatus?: string;
  /** 扩展：筛选复核状态别名。 */
  reviewState?: string;
  /** 扩展：暂缓原因。 */
  reviewReason?: string;
  /** 扩展：匹配/意向/可触达子分。 */
  fitScore?: number;
  intentScore?: number;
  reachabilityScore?: number;
  /** 扩展：买家类型。 */
  buyerType?: string;
  /** 扩展：已导入工作台的客户 id（渲染「打开客户」动作）。 */
  customerId?: string;
};

const LEAD_REVIEW_ZH: Record<string, string> = {
  DEFERRED: '已暂缓',
  OPEN: '待筛选',
  COLLECTED: '已入池',
  EXISTING: '客户池已有',
  REJECTED: '已暂缓',
};

function leadEvidenceCount(lead: Lead): number | undefined {
  const direct = asNumber(lead.evidenceCount);
  if (direct !== undefined) return direct;
  if (Array.isArray(lead.evidence)) return lead.evidence.length;
  return undefined;
}

const DEFER_REASONS = ['产品不匹配', '主体待核实', '已有合作方', '时机未到'] as const;

const OUTCOMES = {
  NO_FIT: '产品不匹配',
  BAD_CONTACT: '本批联系人有误',
  NOT_NOW: '时机未到',
  QUALIFIED: '已核实值得跟进',
  RFQ: '收到真实询盘',
} as const;

function BuyerEvidence({ lead }: { lead: Lead }) {
  const { send } = useUiAction();
  const [outcome, setOutcome] = useState(lead.outcome ?? '');
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [started, setStarted] = useState(false);
  const links = lead.evidence?.filter((item) => /^https?:\/\//i.test(item.url)) ?? [];
  const contacts = lead.verifiedContacts?.filter((item) => /^https?:\/\//i.test(item.source)) ?? [];
  const params = { jobId: lead.jobId, leadId: lead.leadId };
  const record = async (value: string) => {
    setBusy(true);
    if (await send('record-buyer-outcome', { ...params, outcome: value })) setOutcome(value);
    setBusy(false);
  };
  const check = async (only = false) => {
    setChecking(true);
    setStarted(await send('enrich-buyer', { ...params, ...(only ? { recheckSourcesOnly: true } : {}) }));
    setChecking(false);
  };
  return (
    <>
      {links.length ? (
        <details className="rg-claim-fold">
          <summary>查看采购与主体证据</summary>
          <ul className="rg-plain-list">
            {links.map((item, index) => (
              <li key={index}>
                <a href={item.url} target="_blank" rel="noreferrer">
                  {item.title}
                </a>
                <p>{item.excerpt}</p>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {contacts.length ? (
        <details className="rg-claim-fold">
          <summary>查看联系人出处</summary>
          <ul className="rg-plain-list">
            {contacts.map((contact, index) => (
              <li key={index}>
                <a href={contact.source} target="_blank" rel="noreferrer">
                  {[contact.name, contact.role].filter(Boolean).join(' · ')}
                </a>
                <blockquote>{contact.excerpt}</blockquote>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {lead.jobId && lead.leadId ? (
        <div className="rg-action-bar">
          <button type="button" className="rg-btn rg-btn-sm" disabled={checking || started} onClick={() => void check()}>
            {started ? '补查已启动' : checking ? '正在启动…' : '补查买家与联系人'}
          </button>
          {links.some((link) => /^https:\/\//i.test(link.url) && !/\.(invalid|example)(\/|$)/i.test(link.url)) && !started ? (
            <button type="button" className="rg-btn rg-btn-sm" disabled={checking} onClick={() => void check(true)}>
              仅复查已有原文
            </button>
          ) : null}
          <details className="rg-claim-fold">
            <summary>记录客户结果</summary>
            <div className="rg-action-bar">
              {Object.entries(OUTCOMES).map(([value, label]) => (
                <button
                  type="button"
                  className="rg-btn rg-btn-sm"
                  key={value}
                  disabled={busy}
                  aria-pressed={outcome === value}
                  onClick={() => void record(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </details>
        </div>
      ) : null}
    </>
  );
}

/** 行内暂缓/恢复（schema：upsert-buyer-review，payload { jobId, leadId, status, reason? }）。 */
function BuyerReviewActions({ lead, deferred }: { lead: Lead; deferred: boolean }) {
  const { send } = useUiAction();
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!lead.jobId || !lead.leadId) return null;

  const fire = async (status: 'DEFERRED' | 'OPEN', reason?: string) => {
    if (busy) return;
    setBusy(true);
    const ok = await send('upsert-buyer-review', { jobId: lead.jobId, leadId: lead.leadId, status, ...(reason ? { reason } : {}) });
    setBusy(false);
    if (ok) setPicking(false);
  };

  if (deferred) {
    return (
      <button type="button" className="rg-btn rg-btn-sm" disabled={busy} onClick={() => void fire('OPEN')}>
        {busy ? '处理中…' : '恢复筛选'}
      </button>
    );
  }
  if (!picking) {
    return (
      <button type="button" className="rg-btn rg-btn-sm" disabled={busy} onClick={() => setPicking(true)}>
        暂缓此候选
      </button>
    );
  }
  return (
    <span className="rg-defer-picker">
      <span className="rg-defer-picker-label">暂缓原因：</span>
      {DEFER_REASONS.map((reason) => (
        <button key={reason} type="button" className="rg-btn rg-btn-sm" disabled={busy} onClick={() => void fire('DEFERRED', reason)}>
          {reason}
        </button>
      ))}
      <button type="button" className="rg-btn rg-btn-sm" disabled={busy} onClick={() => setPicking(false)}>
        取消
      </button>
    </span>
  );
}

/** 子分三元组（schema 扩展：fitScore/intentScore/reachabilityScore）。 */
function leadSubScores(lead: Lead): Array<{ label: string; value: number }> {
  const rows: Array<{ label: string; value: number }> = [];
  const fit = asNumber(lead.fitScore);
  const intent = asNumber(lead.intentScore);
  const reach = asNumber(lead.reachabilityScore);
  if (fit !== undefined) rows.push({ label: '匹配', value: fit });
  if (intent !== undefined) rows.push({ label: '意向', value: intent });
  if (reach !== undefined) rows.push({ label: '可触达', value: reach });
  return rows;
}

function LeadRow({
  lead,
  checked,
  selectionDisabled,
  onToggle,
}: {
  lead: Lead;
  checked: boolean;
  selectionDisabled: boolean;
  onToggle: () => void;
}) {
  const { send } = useUiAction();
  const [expanded, setExpanded] = useState(false);
  const [opening, setOpening] = useState(false);
  const reviewStatus = asText(lead.reviewStatus) ?? asText(lead.reviewState);
  const deferred = reviewStatus === 'DEFERRED' || reviewStatus === 'REJECTED';
  const evidenceCount = leadEvidenceCount(lead);
  const subScores = leadSubScores(lead);
  const buyerType = asText(lead.buyerType);
  // 综合评分缺失时回落匹配子分（schema 契约 score 即匹配度，fitScore 为其子分形态）。
  const displayScore = typeof lead.score === 'number' ? lead.score : asNumber(lead.fitScore);
  const hasDetail = Boolean(
    lead.matchReason || evidenceCount !== undefined || reviewStatus || lead.customerId || lead.jobId || subScores.length > 0 || buyerType,
  );
  const disabled = selectionDisabled || deferred || lead.identityPending;

  const openCustomer = async () => {
    if (!lead.customerId || opening) return;
    setOpening(true);
    await send('open-customer', { customerId: lead.customerId });
    setOpening(false);
  };

  return (
    <>
      <tr
        className={`${checked ? 'rg-row-selected' : ''}${deferred ? ' rg-lead-deferred' : ''}${hasDetail ? ' rg-row-clickable' : ''}`}
        onClick={hasDetail ? () => setExpanded((value) => !value) : undefined}
      >
        <td className="rg-check-col">
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            title={deferred ? '已暂缓的候选需先恢复筛选' : lead.identityPending ? '企业主体待核实，展开详情补查后可导入' : undefined}
            onChange={onToggle}
            onClick={(event) => event.stopPropagation()}
            aria-label={`选择 ${lead.companyName ?? '线索'}`}
          />
        </td>
        <td>
          <span className="rg-lead-company">
            <strong>{lead.companyName ?? '—'}</strong>
            {lead.website ? (
              <a
                href={/^https?:\/\//.test(lead.website) ? lead.website : `https://${lead.website}`}
                target="_blank"
                rel="noreferrer noopener"
                className="rg-lead-site"
                onClick={(event) => event.stopPropagation()}
              >
                <GlobalOutlined />
              </a>
            ) : null}
            {buyerType ? (
              <em className="rg-lead-buyer-type" title={buyerType}>
                {buyerType}
              </em>
            ) : null}
            {reviewStatus ? (
              <em className={`rg-lead-review rg-lead-review-${reviewStatus.toLowerCase()}`}>
                {LEAD_REVIEW_ZH[reviewStatus] ?? reviewStatus}
                {deferred && asText(lead.reviewReason) ? ` · ${asText(lead.reviewReason)}` : ''}
              </em>
            ) : null}
          </span>
        </td>
        <td>{lead.country ?? <span className="rg-null">—</span>}</td>
        <td className="rg-lead-reason">
          <span className="rg-lead-reason-clamp">{lead.matchReason ?? ''}</span>
          {!lead.matchReason ? <span className="rg-null">—</span> : null}
        </td>
        <td className="rg-score-col">
          <span className="rg-lead-score-cell">
            {displayScore !== undefined ? <ScoreBar score={displayScore} /> : <span className="rg-null">—</span>}
            {hasDetail ? (
              <button
                className="rg-btn rg-btn-sm"
                type="button"
                aria-label={`查看 ${lead.companyName ?? '买家'} 的详情`}
                aria-expanded={expanded}
                onClick={(event) => {
                  event.stopPropagation();
                  setExpanded(!expanded);
                }}
              >
                {expanded ? <UpOutlined className="rg-lead-caret" /> : <DownOutlined className="rg-lead-caret" />}
              </button>
            ) : null}
          </span>
        </td>
      </tr>
      {expanded ? (
        <tr className="rg-lead-detail-row">
          <td colSpan={5}>
            <div className="rg-lead-detail">
              {lead.matchReason ? (
                <p className="rg-lead-detail-reason">
                  <span className="rg-section-label">匹配理由</span>
                  {lead.matchReason}
                </p>
              ) : null}
              <div className="rg-lead-detail-meta">
                {typeof lead.score === 'number' ? (
                  <span>
                    综合评分 <ScoreBar score={lead.score} />
                  </span>
                ) : null}
                {subScores.map((entry) => (
                  <span key={entry.label} className="rg-lead-subscore">
                    {entry.label} <ScoreBar score={entry.value} />
                  </span>
                ))}
                {evidenceCount !== undefined ? <span className="rg-lead-evidence">证据 {evidenceCount} 条</span> : null}
              </div>
              <BuyerEvidence lead={lead} />
              <span className="rg-lead-detail-actions">
                {lead.customerId ? (
                  <button type="button" className="rg-btn rg-btn-sm" disabled={opening} onClick={() => void openCustomer()}>
                    <LinkOutlined /> {opening ? '正在打开…' : '打开客户详情'}
                  </button>
                ) : null}
                <BuyerReviewActions lead={lead} deferred={deferred} />
              </span>
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}

export function LeadTableBlock(props: { leads?: Lead[]; title?: string }) {
  const { send } = useUiAction();
  const leads = props.leads ?? [];
  const isDeferred = (lead: Lead) => {
    const status = asText(lead.reviewStatus) ?? asText(lead.reviewState);
    return status === 'DEFERRED' || status === 'REJECTED';
  };
  const [selected, setSelected] = useState<Set<string>>(
    () =>
      new Set(
        leads
          .filter((lead) => lead.selected && !lead.identityPending && !isDeferred(lead))
          .map((lead) => lead.leadId ?? '')
          .filter(Boolean),
      ),
  );
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  const keyOf = (lead: Lead, index: number) => lead.leadId ?? `lead-${index}`;
  const selectedLeads = leads.filter((lead) => lead.leadId && selected.has(lead.leadId) && !lead.identityPending && !isDeferred(lead));

  const importSelected = async () => {
    if (busy || selectedLeads.length === 0) return;
    setBusy(true);
    const jobs = new Set(selectedLeads.map((lead) => lead.jobId));
    const jobId = jobs.size === 1 ? [...jobs][0] : undefined;
    const ok = await send('import-leads', { leadIds: selectedLeads.map((lead) => lead.leadId), ...(jobId ? { jobId } : {}) });
    setBusy(false);
    if (ok) setDone(true);
  };

  return (
    <BlockShell title={props.title ?? '获客线索'} extra={<span className="rg-block-note">点击行展开详情；勾选后导入客户工作台</span>}>
      <div className="rg-table-wrap">
        <table className="rg-table">
          <thead>
            <tr>
              <th className="rg-check-col" />
              <th>公司</th>
              <th>国家/地区</th>
              <th>匹配理由</th>
              <th className="rg-score-col">评分</th>
            </tr>
          </thead>
          <tbody>
            {leads.map((lead, index) => {
              const id = keyOf(lead, index);
              return (
                <LeadRow
                  key={id}
                  lead={lead}
                  checked={selected.has(id) && !lead.identityPending && !isDeferred(lead)}
                  selectionDisabled={done}
                  onToggle={() =>
                    setSelected((previous) => {
                      const next = new Set(previous);
                      if (next.has(id)) next.delete(id);
                      else next.add(id);
                      return next;
                    })
                  }
                />
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="rg-action-bar">
        <button
          type="button"
          className="rg-btn rg-btn-primary"
          disabled={busy || selectedLeads.length === 0 || done}
          onClick={() => void importSelected()}
        >
          {done ? '已导入工作台' : busy ? '正在导入…' : `导入 ${selectedLeads.length} 条线索到工作台`}
        </button>
      </div>
    </BlockShell>
  );
}

/* ---------- CustomerCard ---------- */
export function CustomerCardBlock(props: {
  customerId?: string;
  companyName?: string;
  country?: string;
  stage?: string;
  lastActivity?: string;
  nextAction?: string;
}) {
  return (
    <div className="rg-customer-card">
      <div className="rg-customer-card-head">
        <strong>{props.companyName ?? '客户'}</strong>
        {props.stage ? <StageChip stage={props.stage} /> : null}
      </div>
      <div className="rg-customer-card-meta">{props.country ?? ''}</div>
      {props.lastActivity ? (
        <p className="rg-customer-card-line">
          <span className="rg-section-label">最近动态</span>
          {props.lastActivity}
        </p>
      ) : null}
      {props.nextAction ? (
        <p className="rg-customer-card-next">
          <span className="rg-section-label">下一步</span>
          {props.nextAction}
        </p>
      ) : null}
    </div>
  );
}

/* ---------- CustomerTable（队列，行点击发 open-customer） ---------- */
type CustomerRow = {
  customerId?: string;
  companyName?: string;
  country?: string;
  stage?: string;
  priority?: number;
  lastActivity?: string;
  nextAction?: string;
};

export function CustomerTableBlock(props: { customers?: CustomerRow[]; title?: string }) {
  const { send } = useUiAction();
  const customers = props.customers ?? [];
  const [opening, setOpening] = useState<string | null>(null);

  const open = async (customer: CustomerRow) => {
    if (!customer.customerId || opening) return;
    setOpening(customer.customerId);
    await send('open-customer', { customerId: customer.customerId });
    setOpening(null);
  };

  return (
    <BlockShell title={props.title ?? '客户队列'}>
      <div className="rg-table-wrap">
        <table className="rg-table rg-customer-table">
          <thead>
            <tr>
              <th>公司</th>
              <th>阶段</th>
              <th className="rg-priority-col">优先级</th>
              <th>下一步动作</th>
              <th className="rg-open-col" />
            </tr>
          </thead>
          <tbody>
            {customers.map((customer, index) => (
              <tr key={customer.customerId ?? index} className="rg-row-clickable" onClick={() => void open(customer)}>
                <td>
                  <span className="rg-customer-cell">
                    <strong>{customer.companyName ?? '—'}</strong>
                    {customer.country ? <small>{customer.country}</small> : null}
                  </span>
                </td>
                <td>{customer.stage ? <StageChip stage={customer.stage} /> : <span className="rg-null">—</span>}</td>
                <td className="rg-priority-col">
                  {typeof customer.priority === 'number' ? (
                    <span className="rg-priority">{customer.priority}</span>
                  ) : (
                    <span className="rg-null">—</span>
                  )}
                </td>
                <td>
                  <span className="rg-next-action">
                    <span className="rg-next-action-text">
                      {customer.nextAction ?? customer.lastActivity ?? <span className="rg-null">—</span>}
                      {customer.nextAction && customer.lastActivity ? (
                        <small className="rg-last-activity">最近：{customer.lastActivity}</small>
                      ) : null}
                    </span>
                    {opening === customer.customerId ? <em className="rg-opening">正在打开…</em> : null}
                  </span>
                </td>
                <td className="rg-open-col">
                  <RightOutlined />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </BlockShell>
  );
}

/* ---------- CustomerDetailPanel ---------- */

/** 客户记忆类别 → 中文（历史数据多为中文原值，机器码兜底映射）。 */
const MEMORY_KIND_ZH: Record<string, string> = {
  need: '需求',
  objection: '异议',
  purchase_cycle: '采购周期',
  decision_chain: '决策链',
  our_commitment: '我方承诺',
  customer_commitment: '客户承诺',
  pending: '待确认',
  NEED: '需求',
  OBJECTION: '异议',
  PURCHASE_CYCLE: '采购周期',
  DECISION_CHAIN: '决策链',
  OUR_COMMITMENT: '我方承诺',
  CUSTOMER_COMMITMENT: '客户承诺',
  PENDING: '待确认',
};

/** 记忆条目（扩展 memoryEntries，宽松形状）。 */
type MemoryEntry = {
  kind?: string;
  key?: string;
  content?: string;
  text?: string;
  /** schema：来源消息或证据摘录。 */
  source?: string;
  createdAt?: string;
  at?: string;
  author?: string;
  dueAt?: string;
};

function MemoryEntryRow({ entry }: { entry: MemoryEntry }) {
  const kind = asText(entry.kind);
  const body = asText(entry.content) ?? asText(entry.text);
  const time = formatMaybeTime(asText(entry.createdAt) ?? asText(entry.at));
  if (!body) return null;
  return (
    <li className="rg-memory">
      <div className="rg-memory-line">
        {kind ? <span className="rg-memory-kind">{MEMORY_KIND_ZH[kind] ?? kind}</span> : null}
        {time ? <time className="rg-memory-time">{time}</time> : null}
      </div>
      <p className="rg-memory-body">{body}</p>
      {asText(entry.source) ? <small className="rg-memory-source">依据 · {asText(entry.source)}</small> : null}
      {asText(entry.dueAt) ? <small className="rg-memory-due">到期 {formatMaybeTime(asText(entry.dueAt))}</small> : null}
      {asText(entry.author) ? <small className="rg-memory-author">记录人：{asText(entry.author)}</small> : null}
    </li>
  );
}

/** 客户渠道类型 → 中文。 */
const CHANNEL_TYPE_ZH: Record<string, string> = {
  EMAIL: '邮箱',
  email: '邮箱',
  LINKEDIN: 'LinkedIn',
  linkedin: 'LinkedIn',
  FACEBOOK: 'Facebook',
  facebook: 'Facebook',
  WHATSAPP: 'WhatsApp',
  whatsapp: 'WhatsApp',
  WEBSITE: '官网',
  website: '官网',
};

const CHANNEL_VERIFY_ZH: Record<string, { zh: string; tone: 'ok' | 'mid' | 'off' }> = {
  VERIFIED: { zh: '已验证', tone: 'ok' },
  OPERATOR_CONFIRMED: { zh: '已确认', tone: 'mid' },
  UNVERIFIED: { zh: '未验证', tone: 'off' },
};

/** 渠道条目（扩展 channels，宽松形状：type/value/验证状态/确认人）。 */
type ChannelEntry = {
  type?: string;
  value?: string;
  address?: string;
  displayName?: string;
  verified?: boolean;
  verificationStatus?: string;
  status?: string;
  scope?: string;
  /** 扩展：确认人（运营人工确认渠道的经手人）。 */
  confirmedBy?: string;
  confirmedByName?: string;
  operatorName?: string;
  verifiedBy?: string;
  verifier?: string;
  /** 扩展：确认/验证时间。 */
  confirmedAt?: string;
  verifiedAt?: string;
};

/** 渠道确认人：宽松读取常见别名字段。 */
function channelConfirmer(channel: ChannelEntry): string | undefined {
  return (
    asText(channel.confirmedBy) ??
    asText(channel.confirmedByName) ??
    asText(channel.operatorName) ??
    asText(channel.verifiedBy) ??
    asText(channel.verifier)
  );
}

function channelDisplayValue(value: string | undefined): string | undefined {
  if (!value) return value;
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const url = new URL(value);
    return (url.host.replace(/^www\./, '') + url.pathname).replace(/\/$/, '') || url.host;
  } catch {
    return value.replace(/^https?:\/\//i, '');
  }
}

function ChannelRow({ channel }: { channel: ChannelEntry }) {
  const type = asText(channel.type);
  const value = asText(channel.value) ?? asText(channel.address);
  const displayValue = channelDisplayValue(value);
  const rawStatus = asText(channel.verificationStatus) ?? asText(channel.status);
  const verify = rawStatus
    ? (CHANNEL_VERIFY_ZH[rawStatus] ?? { zh: rawStatus, tone: 'off' as const })
    : channel.verified === true
      ? CHANNEL_VERIFY_ZH['VERIFIED']
      : channel.verified === false
        ? CHANNEL_VERIFY_ZH['UNVERIFIED']
        : null;
  const confirmer = channelConfirmer(channel);
  const confirmedAt = formatMaybeTime(asText(channel.confirmedAt) ?? asText(channel.verifiedAt));
  const isEmail = (type ?? '').toLowerCase() === 'email' && value?.includes('@');
  return (
    <li className="rg-channel">
      {type ? <span className="rg-tag rg-tag-soft">{CHANNEL_TYPE_ZH[type] ?? type}</span> : null}
      <span className="rg-channel-value" title={value ?? asText(channel.displayName)}>
        {isEmail ? (
          <a href={`mailto:${value}`}>{displayValue}</a>
        ) : value && /^https?:\/\//i.test(value) ? (
          <a href={value} target="_blank" rel="noreferrer noopener">
            {displayValue}
          </a>
        ) : (
          (displayValue ?? asText(channel.displayName) ?? <span className="rg-null">—</span>)
        )}
      </span>
      {asText(channel.displayName) && value ? <small className="rg-channel-name">{asText(channel.displayName)}</small> : null}
      {confirmer ? (
        <small className="rg-channel-confirmer">
          确认人 {confirmer}
          {confirmedAt ? ` · ${confirmedAt}` : ''}
        </small>
      ) : null}
      {verify ? <span className={`rg-channel-verify rg-channel-verify-${verify.tone}`}>{verify.zh}</span> : null}
    </li>
  );
}

/** 互动渠道机器码 → 中文（对齐会话时间线渠道文案）。 */
const INTERACTION_CHANNEL_ZH: Record<string, string> = {
  email: '邮件',
  EMAIL: '邮件',
  whatsapp: 'WhatsApp',
  WHATSAPP: 'WhatsApp',
  linkedin: 'LinkedIn',
  LINKEDIN: 'LinkedIn',
  facebook: 'Facebook',
  FACEBOOK: 'Facebook',
  website: '官网',
  WEBSITE: '官网',
  manual: '人工录入',
  screenshot: '截图导入',
};

/** 互动条目：字符串原样展示；对象形状提取方向/渠道/时间/摘要（schema 扩展契约）。 */
function interactionParts(item: unknown): { text: string; at?: string; who?: string; channel?: string } {
  if (typeof item === 'string') return { text: item };
  if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
    const row = item as Record<string, unknown>;
    const direction = asText(row['direction']) ?? asText(row['dir']);
    const inbound = direction !== undefined && ['INBOUND', 'IN', 'INCOMING', 'RECEIVED'].includes(direction.toUpperCase());
    const rawChannel = asText(row['channel']) ?? asText(row['channelType']);
    return {
      text:
        asText(row['summary']) ??
        asText(row['content']) ??
        asText(row['text']) ??
        asText(row['chineseText']) ??
        asText(row['body']) ??
        asText(row['excerpt']) ??
        '',
      at: asText(row['at']) ?? asText(row['time']) ?? asText(row['occurredAt']) ?? asText(row['createdAt']) ?? asText(row['date']),
      who: direction ? (inbound ? '客户' : '我方') : asText(row['who']),
      channel: rawChannel ? (INTERACTION_CHANNEL_ZH[rawChannel] ?? rawChannel) : undefined,
    };
  }
  return { text: '' };
}

const INTERACTION_ALWAYS_VISIBLE = 6;

function InteractionList({ items }: { items: unknown[] }) {
  const [expanded, setExpanded] = useState(false);
  const rows = items.map(interactionParts).filter((row) => row.text.length > 0);
  const collapsible = rows.length > INTERACTION_ALWAYS_VISIBLE + 1;
  const visible = collapsible && !expanded ? rows.slice(0, INTERACTION_ALWAYS_VISIBLE) : rows;
  const renderRow = (row: ReturnType<typeof interactionParts>, index: number) => (
    <li key={index}>
      {(row.at || row.who || row.channel) && (
        <span className="rg-interaction-meta">
          {row.at ? <time>{formatMaybeTime(row.at)}</time> : null}
          {row.who ? <em>{row.who}</em> : null}
          {row.channel ? <em>{row.channel}</em> : null}
        </span>
      )}
      {row.text}
    </li>
  );
  return (
    <>
      <ul className="rg-interaction-list">{visible.map(renderRow)}</ul>
      {collapsible ? (
        <button type="button" className="rg-fold-toggle" onClick={() => setExpanded((value) => !value)}>
          {expanded ? (
            <>
              收起互动记录 <UpOutlined />
            </>
          ) : (
            <>
              展开其余 {rows.length - INTERACTION_ALWAYS_VISIBLE} 条互动 <DownOutlined />
            </>
          )}
        </button>
      ) : null}
    </>
  );
}

export function CustomerDetailPanelBlock(props: {
  customerId?: string;
  companyName?: string;
  country?: string;
  website?: string;
  stage?: string;
  contacts?: Array<{ name?: string; role?: string; email?: string }>;
  memoryNotes?: string[];
  interactions?: unknown[];
  /** 扩展：结构化记忆条目列表（kind/key/content/时间）。 */
  memoryEntries?: unknown[];
  /** 扩展：记忆条目别名（宽松兼容）。 */
  memories?: unknown[];
  /** 扩展：触达渠道列表（类型/值/验证状态）。 */
  channels?: unknown[];
}) {
  const memoryEntries = (
    asRecordList(props.memories).length > 0 ? asRecordList(props.memories) : asRecordList(props.memoryEntries)
  ) as MemoryEntry[];
  const channels = asRecordList(props.channels) as ChannelEntry[];
  const interactions = Array.isArray(props.interactions) ? props.interactions : [];
  return (
    <BlockShell>
      <div className="rg-customer-detail">
        <header className="rg-customer-detail-head">
          <div>
            <h4>{props.companyName ?? '客户详情'}</h4>
            <div className="rg-customer-card-meta">
              {props.country ? <span>{props.country}</span> : null}
              {props.website ? (
                <a
                  href={/^https?:\/\//.test(props.website) ? props.website : `https://${props.website}`}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  <GlobalOutlined /> {props.website.replace(/^https?:\/\//, '')}
                </a>
              ) : null}
            </div>
          </div>
          {props.stage ? <StageChip stage={props.stage} /> : null}
        </header>

        {props.contacts && props.contacts.length > 0 ? (
          <section className="rg-profile-section">
            <span className="rg-section-label">联系人</span>
            <ul className="rg-contact-list">
              {props.contacts.map((contact, index) => (
                <li key={contact.email ?? contact.name ?? index}>
                  <strong>{contact.name ?? <span className="rg-null">未署名</span>}</strong>
                  {contact.role ? <span>{contact.role}</span> : null}
                  {contact.email ? <a href={`mailto:${contact.email}`}>{contact.email}</a> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {channels.length > 0 ? (
          <section className="rg-profile-section">
            <span className="rg-section-label">触达渠道</span>
            <ul className="rg-channel-list">
              {channels.map((channel, index) => (
                <ChannelRow key={index} channel={channel} />
              ))}
            </ul>
          </section>
        ) : null}

        {memoryEntries.length > 0 ? (
          <section className="rg-profile-section">
            <span className="rg-section-label">客户记忆</span>
            <ul className="rg-memory-list">
              {memoryEntries.map((entry, index) => (
                <MemoryEntryRow key={asText(entry.key) ?? index} entry={entry} />
              ))}
            </ul>
          </section>
        ) : props.memoryNotes && props.memoryNotes.length > 0 ? (
          <section className="rg-profile-section">
            <span className="rg-section-label">客户记忆</span>
            <ul className="rg-plain-list">
              {props.memoryNotes.map((note, index) => (
                <li key={index}>{note}</li>
              ))}
            </ul>
          </section>
        ) : null}

        {interactions.length > 0 ? (
          <section className="rg-profile-section">
            <span className="rg-section-label">历史互动（{interactions.length}）</span>
            <InteractionList items={interactions} />
          </section>
        ) : null}
      </div>
    </BlockShell>
  );
}
