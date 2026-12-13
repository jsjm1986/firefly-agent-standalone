import { useUiAction } from './context';
/**
 * 交易域组件：OpportunityChecklist / QuotationIssues / DocumentChecklist。
 */
import { Link } from 'react-router-dom';
import { formatMaybeTime } from '../../utils/time';
import { BlockShell, MetMark } from './shared';

/* ---------- OpportunityChecklist（商机门槛评估） ---------- */
export function OpportunityChecklistBlock(props: {
  customerName?: string;
  items?: Array<{ key?: string; label?: string; met?: boolean; detail?: string }>;
  eligible?: boolean;
  conclusion?: string;
  companyId?: string;
  customerId?: string;
  opportunityId?: string;
}) {
  const { threadId } = useUiAction();
  const items = props.items ?? [];
  const metCount = items.filter((item) => item.met).length;
  return (
    <BlockShell title={props.customerName ? `商机评估：${props.customerName}` : '商机门槛评估'}>
      <div className={`rg-eligibility ${props.eligible ? 'rg-eligibility-yes' : 'rg-eligibility-no'}`}>
        {props.eligible ? '已达到建商机门槛' : '暂未达到建商机门槛'}
        <span className="rg-eligibility-count">
          {metCount}/{items.length} 项满足
        </span>
      </div>
      <ul className="rg-check-list">
        {items.map((item, index) => (
          <li key={item.key ?? index} className={item.met ? 'rg-check-met' : 'rg-check-unmet'}>
            <MetMark met={Boolean(item.met)} />
            <div>
              <span>{item.label ?? ''}</span>
              {item.detail ? <small>{item.detail}</small> : null}
            </div>
          </li>
        ))}
      </ul>
      {props.conclusion ? <p className="rg-conclusion">{props.conclusion}</p> : null}
      {props.customerId && props.companyId && props.opportunityId ? (
        <Link
          className="rg-btn rg-btn-primary"
          to={`/quotation?${new URLSearchParams({ company: props.companyId, ...(threadId ? { thread: threadId } : {}), customerId: props.customerId, opportunityId: props.opportunityId })}`}
        >
          为此商机准备报价
        </Link>
      ) : null}
    </BlockShell>
  );
}

/* ---------- QuotationIssues（报价问题清单） ---------- */
const SEVERITY_ZH: Record<string, string> = { error: '必须修复', warning: '建议处理', info: '提示' };

export function QuotationIssuesBlock(props: {
  quotationId?: string;
  companyId?: string;
  issues?: Array<{ severity?: 'error' | 'warning' | 'info'; code?: string; message?: string; field?: string }>;
}) {
  const issues = props.issues ?? [];
  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity === 'warning');
  const infos = issues.filter((issue) => issue.severity === 'info' || !issue.severity);

  const groups: Array<{ severity: string; list: typeof issues }> = [
    { severity: 'error', list: errors },
    { severity: 'warning', list: warnings },
    { severity: 'info', list: infos },
  ];

  return (
    <BlockShell
      title="报价问题清单"
      extra={
        <span className="rg-block-note">
          {errors.length > 0 ? `${errors.length} 项必须修复` : warnings.length > 0 ? '无阻断问题' : '校验通过'}
          {props.quotationId ? (
            <>
              {' · '}
              <Link
                to={`/quotation/${encodeURIComponent(props.quotationId)}${props.companyId ? `?company=${encodeURIComponent(props.companyId)}` : ''}`}
              >
                打开报价构建器
              </Link>
            </>
          ) : null}
        </span>
      }
    >
      {groups.map((group) =>
        group.list.length > 0 ? (
          <div key={group.severity} className="rg-issue-group">
            <span className={`rg-section-label rg-severity-${group.severity}`}>{SEVERITY_ZH[group.severity]}</span>
            <ul className="rg-issue-list">
              {group.list.map((issue, index) => (
                <li key={index} className={`rg-issue rg-issue-${group.severity}`}>
                  <div className="rg-issue-main">
                    <p>{issue.message ?? ''}</p>
                    <div className="rg-issue-meta">
                      {issue.field ? <span className="rg-tag rg-tag-soft">{issue.field}</span> : null}
                      {issue.code ? <code className="rg-issue-code">{issue.code}</code> : null}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null,
      )}
    </BlockShell>
  );
}

/* ---------- DocumentChecklist（贸易单证清单） ---------- */
const DOC_STATUS_ZH: Record<string, string> = { missing: '缺失', pending: '准备中', ready: '已就绪' };

/** 单证条目（schema documentType/url/updatedAt + 宽松别名兜底）。 */
type DocumentEntry = {
  name?: string;
  required?: boolean;
  status?: 'missing' | 'pending' | 'ready';
  note?: string;
  /** 单证类型机器码（schema），如 QUOTATION / PI / INVOICE / PACKING / CONTRACT。 */
  documentType?: string;
  /** 宽松别名。 */
  type?: string;
  docType?: string;
  /** 跳转/下载链接（schema：前端路由或绝对 URL）。 */
  url?: string;
  downloadUrl?: string;
  link?: string;
  /** 最近生成/更新时间。 */
  updatedAt?: string;
};

/** 单证类型机器码 → 中文。 */
const DOC_TYPE_ZH: Record<string, string> = {
  QUOTATION: '报价单',
  PI: '形式发票',
  INVOICE: '商业发票',
  PACKING: '装箱单',
  CONTRACT: '合同',
  COMMERCIAL_INVOICE: '商业发票',
  PACKING_LIST: '装箱单',
  BILL_OF_LADING: '提单',
  CERTIFICATE_OF_ORIGIN: '原产地证',
  INSURANCE_POLICY: '保险单',
  TEST_REPORT: '检测报告',
  CUSTOMS_DECLARATION: '报关单',
};

function docLink(doc: DocumentEntry): string | undefined {
  const url = doc.url ?? doc.downloadUrl ?? doc.link;
  return typeof url === 'string' && url.trim().length > 0 ? url.trim() : undefined;
}

function docTypeOf(doc: DocumentEntry): string | undefined {
  const type = doc.documentType ?? doc.type ?? doc.docType;
  return typeof type === 'string' && type.trim().length > 0 ? type.trim() : undefined;
}

export function DocumentChecklistBlock(props: { documents?: DocumentEntry[]; incoterm?: string; refId?: string }) {
  const documents = props.documents ?? [];
  const readyCount = documents.filter((doc) => doc.status === 'ready').length;
  return (
    <BlockShell
      title="贸易单证清单"
      extra={
        <span className="rg-block-note">
          {props.incoterm ? `${props.incoterm} 术语 · ` : ''}
          {readyCount}/{documents.length} 已就绪
        </span>
      }
    >
      <ul className="rg-doc-list">
        {documents.map((doc, index) => {
          const status = doc.status ?? 'missing';
          const type = docTypeOf(doc);
          const href = docLink(doc);
          const internal = href?.startsWith('/');
          return (
            <li key={index} className={`rg-doc rg-doc-${status}`}>
              <span className="rg-doc-status-dot" />
              <div className="rg-doc-main">
                <span className="rg-doc-name">
                  {doc.name ?? (type ? (DOC_TYPE_ZH[type] ?? type) : '单证')}
                  {type && doc.name ? <em className="rg-doc-type">{DOC_TYPE_ZH[type] ?? type}</em> : null}
                  {doc.required ? <em className="rg-required-mark">必需</em> : <em className="rg-optional-mark">可选</em>}
                </span>
                {doc.note ? <small>{doc.note}</small> : null}
                {doc.updatedAt ? <small>更新于 {formatMaybeTime(doc.updatedAt)}</small> : null}
              </div>
              {href ? (
                internal ? (
                  <Link className="rg-doc-link" to={href}>
                    打开
                  </Link>
                ) : (
                  <a
                    className="rg-doc-link"
                    href={href}
                    target="_blank"
                    rel="noreferrer noopener"
                    download={doc.downloadUrl ? true : undefined}
                  >
                    {status === 'ready' ? '下载' : '打开'}
                  </a>
                )
              ) : null}
              <span className={`rg-doc-status rg-doc-status-${status}`}>{DOC_STATUS_ZH[status] ?? status}</span>
            </li>
          );
        })}
      </ul>
    </BlockShell>
  );
}
