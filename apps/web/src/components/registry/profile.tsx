import { useWorkspace } from '../../WorkspaceScope';
import { Link } from 'react-router-dom';
/**
 * 企业画像域组件：CompanyProfileSummary / ClaimReviewList / EvidenceList。
 */
import { CheckOutlined, CloseOutlined, LinkOutlined } from '@ant-design/icons';
import { useEffect, useState } from 'react';
import { formatMaybeTime } from '../../utils/time';
import { useUiAction } from './context';
import { BlockShell, ConfidenceTag } from './shared';

/* ---------- CompanyProfileSummary ---------- */
export function CompanyProfileSummaryBlock(props: {
  companyName?: string;
  industry?: string;
  scale?: string;
  mainProducts?: string[];
  strengths?: string[];
  completenessScore?: number;
  summary?: string;
}) {
  const score = props.completenessScore;
  return (
    <BlockShell>
      <div className="rg-profile">
        <header className="rg-profile-head">
          <div>
            <h4 className="rg-profile-name">{props.companyName ?? '企业画像'}</h4>
            <div className="rg-profile-meta">
              {props.industry ? <span>{props.industry}</span> : null}
              {props.scale ? <span>{props.scale}</span> : null}
            </div>
          </div>
          {typeof score === 'number' ? (
            <div className="rg-profile-score" title="画像完整度">
              <svg viewBox="0 0 36 36" className="rg-ring">
                <circle cx="18" cy="18" r="15.5" fill="none" strokeWidth="3" className="rg-ring-bg" />
                <circle
                  cx="18"
                  cy="18"
                  r="15.5"
                  fill="none"
                  strokeWidth="3"
                  className="rg-ring-fill"
                  strokeDasharray={`${Math.round(score)}, 100`}
                  strokeLinecap="round"
                  transform="rotate(-90 18 18)"
                />
              </svg>
              <span>{Math.round(score)}</span>
            </div>
          ) : null}
        </header>
        {props.summary ? <p className="rg-profile-summary">{props.summary}</p> : null}
        {props.mainProducts && props.mainProducts.length > 0 ? (
          <div className="rg-profile-section">
            <span className="rg-section-label">主营产品</span>
            <div className="rg-tag-row">
              {props.mainProducts.map((product) => (
                <span className="rg-tag" key={product}>
                  {product}
                </span>
              ))}
            </div>
          </div>
        ) : null}
        {props.strengths && props.strengths.length > 0 ? (
          <div className="rg-profile-section">
            <span className="rg-section-label">核心优势</span>
            <ul className="rg-plain-list">
              {props.strengths.map((strength, index) => (
                <li key={index}>{strength}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </BlockShell>
  );
}

/* ---------- ClaimReviewList ---------- */
type Claim = {
  claimId?: string;
  field?: string;
  value?: string;
  confidence?: 'high' | 'medium' | 'low';
  status?: 'pending' | 'approved' | 'rejected' | 'superseded' | 'expired';
  source?: string;
  sourceId?: string;
  companyId?: string;
  product?: string;
  evidenceExcerpt?: string;
  evidenceOrdinal?: number;
  expiresOn?: string;
  inherited?: boolean;
  sensitive?: boolean;
  publicSearchEligible?: boolean;
  publicSearchTerm?: string;
};

function ClaimRow({ claim, interactive }: { claim: Claim; interactive: boolean }) {
  const { send, threadId } = useUiAction();
  const [busy, setBusy] = useState<'approved' | 'rejected' | null>(null);
  const [localStatus, setLocalStatus] = useState(claim.status ?? 'pending');
  const [publishedTerm, setPublishedTerm] = useState(claim.publicSearchTerm ?? '');
  const [searchTerm, setSearchTerm] = useState(claim.publicSearchTerm ?? '');
  const [savingSearchTerm, setSavingSearchTerm] = useState(false);

  useEffect(() => {
    setLocalStatus(claim.status ?? 'pending');
  }, [claim.status]);
  useEffect(() => {
    setPublishedTerm(claim.publicSearchTerm ?? '');
    setSearchTerm(claim.publicSearchTerm ?? '');
  }, [claim.publicSearchTerm]);

  const status = interactive ? localStatus : (claim.status ?? 'pending');

  const decide = async (decision: 'approved' | 'rejected') => {
    if (!claim.claimId || busy) return;
    setBusy(decision);
    const ok = await send(decision === 'approved' ? 'approve-claim' : 'reject-claim', { claimId: claim.claimId });
    if (ok) setLocalStatus(decision);
    setBusy(null);
  };

  async function saveSearchTerm(text: string) {
    if (!claim.claimId || !claim.companyId || savingSearchTerm) return;
    setSavingSearchTerm(true);
    try {
      if (await send('set-public-search-term', { companyId: claim.companyId, claimId: claim.claimId, text })) {
        setPublishedTerm(text);
        setSearchTerm(text);
      }
    } finally {
      setSavingSearchTerm(false);
    }
  }

  return (
    <li className={`rg-claim rg-claim-${status}`}>
      <div className="rg-claim-main">
        <div className="rg-claim-line">
          <span className="rg-claim-field">{claim.field ?? '画像字段'}</span>
          {claim.confidence ? <ConfidenceTag confidence={claim.confidence} /> : null}
          {claim.product ? <span className="rg-tag rg-tag-soft">{claim.product}</span> : null}
          {claim.sensitive === true && <span className="rg-tag rg-tag-soft">仅限内部</span>}
          {claim.sensitive === false && status === 'approved' && <span className="rg-tag rg-tag-soft">可用于对外草稿</span>}
          {claim.inherited ? <span className="rg-tag rg-tag-soft">沿用已复核结果</span> : null}
        </div>
        <p className="rg-claim-value">{claim.value ?? ''}</p>
        {claim.expiresOn ? <span className="rg-claim-source">有效期至 {claim.expiresOn}</span> : null}
        {claim.source || claim.evidenceExcerpt ? (
          <details className="rg-claim-fold">
            <summary>{claim.source || '来源摘录'}</summary>
            {claim.evidenceExcerpt ? <blockquote>{claim.evidenceExcerpt}</blockquote> : null}
            {claim.sourceId && claim.companyId ? (
              <Link
                to={`/library?${new URLSearchParams({ company: claim.companyId, ...(threadId ? { thread: threadId } : {}), source: claim.sourceId, ...(claim.evidenceOrdinal !== undefined ? { part: String(claim.evidenceOrdinal) } : {}) })}`}
              >
                查看原始依据
              </Link>
            ) : null}
          </details>
        ) : null}
        {status === 'approved' && (publishedTerm || (interactive && claim.publicSearchEligible)) ? (
          <details className="rg-claim-fold">
            <summary>{publishedTerm ? '已授权公开检索短语' : '添加公开检索短语'}</summary>
            {interactive && claim.publicSearchEligible ? (
              <div className="rg-material-confirm">
                <label>
                  市场和买家联网查询可使用的短语
                  <input
                    value={searchTerm}
                    maxLength={160}
                    placeholder="例如 港口起重设备配电"
                    onChange={(event) => setSearchTerm(event.target.value)}
                  />
                </label>
                <div className="rg-action-bar">
                  <button
                    type="button"
                    className="rg-btn rg-btn-sm"
                    disabled={savingSearchTerm || !searchTerm.trim() || searchTerm.trim() === publishedTerm}
                    onClick={() => void saveSearchTerm(searchTerm.trim())}
                  >
                    允许公开检索
                  </button>
                  {publishedTerm ? (
                    <button type="button" className="rg-btn rg-btn-sm" disabled={savingSearchTerm} onClick={() => void saveSearchTerm('')}>
                      撤回授权
                    </button>
                  ) : null}
                </div>
              </div>
            ) : (
              <p>{publishedTerm}</p>
            )}
          </details>
        ) : null}
      </div>
      {interactive && status === 'pending' ? (
        <div className="rg-claim-actions">
          <button
            type="button"
            className="rg-btn rg-btn-sm rg-btn-primary"
            disabled={busy !== null}
            onClick={() => void decide('approved')}
          >
            <CheckOutlined /> 批准
          </button>
          <button type="button" className="rg-btn rg-btn-sm" disabled={busy !== null} onClick={() => void decide('rejected')}>
            <CloseOutlined /> 退回
          </button>
        </div>
      ) : (
        <span className={`rg-claim-state rg-claim-state-${status}`}>
          {{ approved: '已批准', rejected: '已退回', pending: '待确认', superseded: '已替代', expired: '已过期' }[status]}
        </span>
      )}
    </li>
  );
}

export function ClaimReviewListBlock(props: { claims?: Claim[]; readOnly?: boolean }) {
  const { role } = useWorkspace();
  const interactive = !props.readOnly && !['OPERATOR', 'VIEWER'].includes(role);
  const claims = props.claims ?? [];
  const pending = claims.filter((claim) => (claim.status ?? 'pending') === 'pending');
  const approved = claims.filter((claim) => claim.status === 'approved');
  const rejected = claims.filter((claim) => claim.status === 'rejected');
  const inactive = claims.filter((claim) => claim.status === 'superseded' || claim.status === 'expired');

  return (
    <BlockShell title="核对企业画像" extra={<span className="rg-block-note">请对照原文批准或退回，拿不准的可稍后再看。</span>}>
      {pending.length > 0 ? (
        <div className="rg-claim-section">
          <span className="rg-section-label">待确认（{pending.length}）</span>
          <ul className="rg-claim-list">
            {pending.map((claim, index) => (
              <ClaimRow key={claim.claimId ?? index} claim={claim} interactive={interactive} />
            ))}
          </ul>
        </div>
      ) : (
        <div className="rg-empty">本次提取的信息已全部复核。</div>
      )}
      {approved.length > 0 ? (
        <details className="rg-claim-section rg-claim-fold">
          <summary>已批准（{approved.length}）</summary>
          <ul className="rg-claim-list">
            {approved.map((claim, index) => (
              <ClaimRow key={claim.claimId ?? index} claim={claim} interactive={interactive} />
            ))}
          </ul>
        </details>
      ) : null}
      {rejected.length > 0 ? (
        <details className="rg-claim-section rg-claim-fold">
          <summary>已退回（{rejected.length}）</summary>
          <ul className="rg-claim-list">
            {rejected.map((claim, index) => (
              <ClaimRow key={claim.claimId ?? index} claim={claim} interactive={false} />
            ))}
          </ul>
        </details>
      ) : null}
      {inactive.length > 0 ? (
        <details className="rg-claim-section rg-claim-fold">
          <summary>已失效（{inactive.length}）</summary>
          <ul className="rg-claim-list">
            {inactive.map((claim, index) => (
              <ClaimRow key={claim.claimId ?? index} claim={claim} interactive={false} />
            ))}
          </ul>
        </details>
      ) : null}
    </BlockShell>
  );
}

/* ---------- EvidenceList ---------- */
const SOURCE_TYPE_ZH: Record<string, string> = {
  website: '网站',
  document: '文档',
  screenshot: '截图',
  text: '文本',
  file: '文件',
  supplier_entry: '供应商准入',
  SUPPLIER_ENTRY: '供应商准入',
  business_context: '业务背景',
  BUSINESS_CONTEXT: '业务背景',
  company_profile: '企业画像',
  COMPANY_PROFILE: '企业画像',
};

/**
 * 机器格式摘录探测（与服务端 ui-blocks.machineishExcerpt 同逻辑）。
 * 历史证据卡的 props 在装配时冻结——JSON 验证锚碎片（"netWgt":…）已入流，
 * 服务端修复只及新卡；读侧拦截是历史卡的唯一补救：
 * 标题、来源链接、「已对照原文」徽标照常，垃圾引文不上纸面。
 */
function machineishExcerpt(value: string): boolean {
  const t = value.trim();
  if (/^[{\[]/.test(t)) return true;
  return (t.match(/"[^"\n]{1,40}"\s*:/g)?.length ?? 0) >= 2;
}

export function EvidenceListBlock(props: {
  evidence?: Array<{ title?: string; url?: string; excerpt?: string; sourceType?: string; capturedAt?: string }>;
}) {
  const evidence = props.evidence ?? [];
  return (
    <BlockShell title="证据摘录">
      <ul className="rg-evidence-list">
        {evidence.map((item, index) => (
          <li key={index} className="rg-evidence">
            <div className="rg-evidence-head">
              {item.sourceType ? <span className="rg-tag rg-tag-soft">{SOURCE_TYPE_ZH[item.sourceType] ?? item.sourceType}</span> : null}
              <strong>{item.title ?? '证据'}</strong>
              {item.url ? (
                <a href={item.url} target="_blank" rel="noreferrer noopener" className="rg-evidence-link">
                  <LinkOutlined /> 来源
                </a>
              ) : null}
            </div>
            {item.excerpt && machineishExcerpt(item.excerpt) ? (
              <span className="rg-evidence-machine">结构化数据已对照原文，数值明细见来源链接</span>
            ) : (
              <blockquote className="rg-evidence-excerpt">{item.excerpt ?? ''}</blockquote>
            )}
            {item.capturedAt ? <span className="rg-evidence-time">采集于 {formatMaybeTime(item.capturedAt)}</span> : null}
          </li>
        ))}
      </ul>
    </BlockShell>
  );
}
