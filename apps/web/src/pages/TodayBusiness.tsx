import { RelationshipCare } from './RelationshipCare';
import { BuyerFiles } from './BuyerFiles';
import { HistoricalBuyers } from './PurchaseEvidence';
import { SupplyResults, NoticeContext, ProcurementDetails, ProcurementWatchPanel } from './ProcurementWatch';
import type { BuyerPlan, Development, EnterpriseBrief, ProcurementFinding } from '@firefly/shared';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useWorkspace, conversationUrl } from '../WorkspaceScope';
import { apiRequest } from '../api/client';
import { useBrief } from '../conversation/ContextPanel';
import { countryNameZh } from '../utils/geography';

const labels = { ACTIVE: '执行中', BLOCKED: '需要处理', PAUSED: '已暂停', CANCELLED: '已结束', COMPLETED: '已完成' };
const verbs = { start: '开启', resume: '恢复', pause: '暂停', cancel: '结束' };
type Action = keyof typeof verbs;
type Preview = { action: Action; data: BuyerPlan & { basis: string } };
type Batch = {
  leads: {
    id: string;
    legalName: string;
    buyerType: string;
    status: string;
    reason: string;
    source: string;
    checked: boolean;
    findings?: ProcurementFinding[];
  }[];
};

function Candidates({ companyId, job }: { companyId: string; job: EnterpriseBrief['leads'][number] }) {
  const [batch, setBatch] = useState<Batch>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open || batch) return;
    const ctrl = new AbortController();
    setError('');
    void apiRequest<Batch>('/workspace/buyer-batches/' + job.jobId + '?companyId=' + companyId, { signal: ctrl.signal })
      .then((res) => {
        if (!ctrl.signal.aborted) setBatch(res);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setError(err.message);
      });
    return () => ctrl.abort();
  }, [open, batch, companyId, job.jobId]);
  return (
    <details className="daily-result" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {job.date.slice(0, 10)} · {job.product} · {job.country} · {job.count} 家候选{job.simulated && '（模拟）'}
      </summary>
      {error && <p role="alert">{error}，收起后可重试。</p>}
      {!batch && !error && <p role="status">读取候选中…</p>}
      {batch?.leads.length === 0 && <p>这批没有符合范围的新企业。</p>}
      {batch?.leads.map((lead) => (
        <div key={lead.id} className="daily-row">
          <div>
            <strong>{lead.legalName}</strong> · {lead.buyerType}
            <p>{lead.status}</p>
            <p>
              {lead.reason || '采购依据待核对'}{' '}
              {/^https?:\/\//i.test(lead.source) && !job.simulated && (
                <a href={lead.source} target="_blank" rel="noreferrer">
                  {lead.checked ? '查看原文' : '查看待核对来源'}
                </a>
              )}
            </p>
            {!job.simulated && <ProcurementDetails findings={lead.findings} />}
          </div>
          <Link
            className="rg-btn rg-btn-sm"
            to={conversationUrl(companyId)}
            state={{
              prefill:
                '请在已有客户和历史候选中查找「' +
                lead.legalName +
                '」，核对企业主体、具体采购依据及来源日期。待核实的内容请单列，不联系客户。',
            }}
          >
            核对客户
          </Link>
        </div>
      ))}
    </details>
  );
}

function BuyerLearningBrief({ learning }: Pick<Development, 'learning'>) {
  if (!learning?.length) return null;
  const priority = { PREFER: '优先查找', NEUTRAL: '正常排序', EXCLUDED: '已按设置排除' };
  const preferred = learning.filter((row) => row.priority === 'PREFER').length;
  const reasons = [
    ['won', '成交'],
    ['opportunities', '商机'],
    ['rfqs', '询价'],
    ['qualified', '确认合适'],
    ['replies', '回复'],
    ['noFit', '不匹配'],
  ] as const;
  return (
    <details className="daily-result">
      <summary>客户反馈如何影响获客 · {preferred ? preferred + ' 类优先查找' : '查看排序依据'}</summary>
      <p>同一产品和市场内，每家客户只计一项最有价值的反馈。人工设置优先，系统只调整查找顺序，不会自动联系。</p>
      {learning.map((row, i) => (
        <div className="daily-row" key={i}>
          <div>
            <strong>
              {row.product} · {countryNameZh(row.countryCode)} · {row.buyerType}
            </strong>
            <p>
              {reasons
                .filter(([key]) => row[key] > 0)
                .map(([key, label]) => label + ' ' + row[key] + ' 家')
                .join(' · ')}
            </p>
          </div>
          <strong>{priority[row.priority]}</strong>
        </div>
      ))}
    </details>
  );
}

function DevelopmentBrief({ companyId, refreshKey, canWrite }: { companyId: string; refreshKey: number; canWrite: boolean }) {
  const [data, setData] = useState<Development>();
  const [error, setError] = useState('');
  useEffect(() => {
    const ctrl = new AbortController();
    void apiRequest<Development>('/workspace/development?companyId=' + companyId, { signal: ctrl.signal })
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setData(res);
          setError('');
        }
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(e.message);
      });
    return () => ctrl.abort();
  }, [companyId, refreshKey]);
  const files = (
    <BuyerFiles
      key={'files' + companyId + canWrite}
      companyId={companyId}
      canWrite={canWrite}
      refreshKey={refreshKey}
      due={data?.buyerFileDue}
    />
  );
  if (error)
    return (
      <>
        <p role="alert">客户和采购资料加载失败，请刷新重试。{error}</p>
        {files}
      </>
    );
  if (!data) return null;
  const { total, signals, gaps, accounts } = data;
  const examples = accounts.filter((a) => a.example).length;
  const real = accounts.filter((a) => !a.example);
  const count = (...actions: string[]) => real.filter((a) => actions.includes(a.action)).length;
  const summary = data.procurementSummary;
  const pending = signals.filter((n) => n.pendingReview).length;
  const deadlines = signals.filter((n) => n.stage === 'deadline').length;
  const ask = (prefill: string, label: string) => (
    <Link className="rg-btn rg-btn-sm" to={conversationUrl(companyId)} state={{ prefill }}>
      {label}
    </Link>
  );
  return (
    <>
      {total > 0 && (
        <details className="daily-result">
          <summary>
            客户跟进 ·{' '}
            {real.length > 0 && (
              <>
                {count('reply', 'follow', 'receipt')} 家优先处理，{count('check', 'introduce')} 家待核对，{count('wait', 'blocked')}{' '}
                家暂不联系
              </>
            )}
            {examples > 0 && (real.length ? '，另有 ' : '') + examples + ' 家演示客户'}
          </summary>
          <div className="daily-row">
            <div>按上次沟通、计划日期和联系要求排序。营销邮件只准备草稿。</div>
            {ask(
              '查看客户经营清单，根据已有往来、客户角色和计划日期给我本周的建议。标明已有草稿、演示客户和不宜联系的客户，不发信。',
              '整理本周清单',
            )}
          </div>
          {accounts.slice(0, 12).map((a) => (
            <div className="daily-row" key={a.id}>
              <div>
                <strong>
                  {a.name}
                  {a.example && '（演示）'}
                </strong>{' '}
                · {a.why}
                <p>
                  {a.due && new Date(a.due).toLocaleDateString('zh-CN') + ' · '}
                  {a.next}
                </p>
                {a.last && (
                  <p>
                    {a.last.inbound ? '客户来信' : '上次发出'} · {new Date(a.last.at).toLocaleDateString('zh-CN')} · {a.last.text}
                  </p>
                )}
                {a.research.signal && (
                  <p>
                    资料线索{a.research.observed && ' · ' + a.research.observed} · {a.research.signal}
                  </p>
                )}
                {!!a.roles.length && <p>已记录岗位 · {a.roles.join('、')}</p>}
                {!!a.drafts.length && <p>已有 {a.drafts.length} 份草稿，请先查看原稿</p>}
                {a.notices.map((url) => (
                  <a href={url} key={url} target="_blank" rel="noreferrer">
                    核对同名买家的公告
                  </a>
                ))}
              </div>
              <div className="rg-action-bar">
                <Link className="rg-btn rg-btn-sm" to={'/inbox?' + new URLSearchParams({ company: companyId, customerId: a.id })}>
                  查看往来
                </Link>
                {!['blocked', 'receipt'].includes(a.action) &&
                  ask(
                    '查看客户「' +
                      a.name +
                      '」的资料、上次往来、已有草稿和约定。' +
                      (a.action === 'wait'
                        ? '仅整理内部准备清单和下一次复查的条件，不提前联系。'
                        : '按客户职责建议一项有帮助的资料或需要澄清的问题，检查证据，保留原稿，不联系客户。'),
                    '请助手核对',
                  )}
              </div>
            </div>
          ))}
          {total > 12 && <p>已列出优先级最高的 12 家。全部客户可在下方列表查看。</p>}
        </details>
      )}
      <BuyerLearningBrief learning={data.learning} />
      <HistoricalBuyers traces={data.history} companyId={companyId} />
      <SupplyResults traces={data.supply} companyId={companyId} />
      {(signals.length > 0 || gaps.length > 0) && (
        <details className="daily-result">
          <summary>
            采购线索 · {summary?.qualified ?? 0} 条符合跟进条件，{pending + deadlines - (summary?.qualified ?? 0)} 条待核实
          </summary>
          {summary && (
            <p>
              产品词匹配且截止日在未来 {summary.open} 条，其中有项目邮箱 {summary.withProjectEmail} 条，有官网采购负责人 {summary.withHead}{' '}
              条，匹配负责人近期来信 {summary.withHeadReply} 条。
            </p>
          )}
          {summary && <small>仅已选市场、公告近期复查有效、负责人及其邮箱有实际往来依据的项目计入。项目授权与投标资格仍需确认。</small>}
          <div className="daily-row">
            <div>来自市场报告和买家研究。先核对原始公告，再判断是否值得联系。</div>
            {ask(
              '查阅客户经营清单和市场报告中的采购原文，区分当前公告、历史采购和可能的运维需求。说明适合联系的岗位、要准备的资料、什么变化值得跟进。不选市场、不发信。',
              '分析采购机会',
            )}
          </div>
          {gaps.slice(0, 5).map((g) => (
            <p key={g}>{g}</p>
          ))}
          {signals.slice(0, 12).map((n, i) => (
            <div key={n.url + i} className="daily-row">
              <div>
                <strong>
                  {countryNameZh(n.country)} · {n.buyer || n.title}
                </strong>{' '}
                · {n.product}
                <p>
                  {n.deadline && '截止 ' + n.deadline + ' · '}
                  {n.note}
                </p>
                <p>{n.excerpt}</p>
                <NoticeContext item={n} />
                <ProcurementDetails findings={n.details} />
                <p>
                  {n.published && '发布 ' + n.published + ' · '}原文核对 {n.checked}
                </p>
              </div>
              <div className="rg-action-bar">
                <a href={n.url} target="_blank" rel="noreferrer">
                  原文
                </a>
                <Link to={'/market?' + new URLSearchParams({ company: companyId, report: n.reportId })}>市场报告</Link>
              </div>
            </div>
          ))}
          {signals.length > 12 && <p>已列出前 12 条，完整依据见各期研究结果。</p>}
        </details>
      )}
      {files}
    </>
  );
}

export function TodayBusiness({ companyId, refreshKey, onRefresh }: { companyId: string; refreshKey: number; onRefresh: () => void }) {
  const { role } = useWorkspace();
  const canWrite = ['OWNER', 'ADMIN', 'OPERATOR'].includes(role);
  const [refresh, setRefresh] = useState(0);
  const result = useBrief(companyId, refreshKey + refresh);
  const brief = result?.data;
  const [plans, setPlans] = useState<BuyerPlan[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState(false);
  const eligible = (brief?.markets ?? []).filter(
    (m) => m.selected && m.targetId && !plans.some((p) => p.targetId === m.targetId && !['COMPLETED', 'CANCELLED'].includes(p.status)),
  );
  useEffect(() => {
    const ctrl = new AbortController();
    let timer: number | undefined;
    void apiRequest<{ enabled: boolean; plans: BuyerPlan[] }>('/workspace/buyer-plans?companyId=' + companyId, { signal: ctrl.signal })
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setPlans(res.plans);
        setEnabled(res.enabled);
        setLoadError('');
        if (res.plans.some((p) => p.status === 'ACTIVE' && Date.parse(p.nextAt ?? '') <= Date.now()))
          timer = window.setTimeout(() => setRefresh((v) => v + 1), 4000);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setLoadError(e.message);
      });
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [companyId, refresh, refreshKey]);
  const change = async (action: Action, targetId: string, params: Record<string, unknown>, confirm = false) => {
    setBusy(true);
    setError('');
    try {
      const response = await apiRequest<{ preview: Preview['data'] }>('/workspace/buyer-plans', {
        method: 'POST',
        body: { companyId, action, targetId, confirm, ...params },
      });
      if (!confirm) setPreview({ action, data: response.preview });
      else {
        setEditing(false);
        setPreview(undefined);
        onRefresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '请刷新计划后重试');
      setPreview(undefined);
      setRefresh((v) => v + 1);
    } finally {
      setBusy(false);
    }
  };
  const plan = preview?.data;
  return (
    <section className="today-business" aria-label="今日业务简报">
      {result?.error && <p role="alert">{result.error}</p>}
      {brief && (
        <div className="daily-row daily-overview">
          <div>
            <h2>需要你处理</h2>
            <p>
              {brief.counts.replies} 家客户等回复，{brief.counts.dueDeals} 个商机到期，{brief.pendingCount} 条企业信息待核对。
            </p>
          </div>
          <Link className="rg-btn" to={conversationUrl(companyId)} state={{ prefill: '查看待办，按紧急程度列出今天需要我决定的事。' }}>
            让助手整理待办
          </Link>
        </div>
      )}
      {brief?.opportunities
        .filter((o) => Date.parse(o.due) <= Date.now())
        .map((o) => (
          <div key={o.id} className="daily-row">
            <div>
              <strong>
                {o.customer} · {o.title}
              </strong>
              <p>
                {o.due.slice(0, 10)} · {o.next}
              </p>
            </div>
            <Link to={'/inbox?' + new URLSearchParams({ company: companyId, customerId: o.customerId, opportunityId: o.id })}>
              处理商机
            </Link>
          </div>
        ))}
      <DevelopmentBrief
        key={'development' + companyId + role}
        companyId={companyId}
        refreshKey={refreshKey + refresh}
        canWrite={canWrite}
      />
      <details className="hs-details">
        <summary>后台采购监测、长期关怀与每日寻客计划明细</summary>
        <div style={{ marginTop: 12 }}>
          <RelationshipCare key={'care' + companyId + role} companyId={companyId} canWrite={canWrite} refresh={refreshKey + refresh} />
          <ProcurementWatchPanel key={companyId + role} companyId={companyId} refreshKey={refreshKey + refresh} canWrite={canWrite} />
          <div className="daily-row">
            <div>
              <h2>每日获客计划</h2>
              <p>根据已选市场寻找新买家，过滤已有客户和历史候选。仅供筛选，不会自动联系客户。</p>
            </div>
            {enabled && canWrite && !!eligible.length && !editing && !preview && (
              <button
                className="rg-btn"
                onClick={() => {
                  setEditing(true);
                  setError('');
                }}
              >
                设置计划
              </button>
            )}
          </div>
          {(error || loadError) && (
            <p className="daily-error" role="alert">
              {error || loadError}
            </p>
          )}
          {!plans.length && brief && !eligible.length && <p>核对产品和用途，再从有依据的报告中选择开发市场，即可设置每日计划。</p>}
          {plans.map((p) => (
            <div key={p.targetId} className="daily-row">
              <div>
                <strong>
                  {p.product} · {countryNameZh(p.country)} · {labels[p.status]}
                  {p.simulated && '（模拟）'}
                </strong>
                <p>
                  {p.message}。已完成 {p.completed}/{p.days} 轮，累计 {p.total} 家候选。
                  {p.status === 'ACTIVE' && p.nextAt && ' 下次研究 ' + new Date(p.nextAt).toLocaleString('zh-CN')}
                </p>
              </div>
              {canWrite && !preview && !editing && !['COMPLETED', 'CANCELLED'].includes(p.status) && (
                <div className="rg-action-bar">
                  {(p.status === 'ACTIVE' ? (['pause', 'cancel'] as const) : (['resume', 'cancel'] as const)).map((action) => (
                    <button
                      key={action}
                      className="rg-btn rg-btn-sm"
                      disabled={busy}
                      onClick={() => void change(action, p.targetId, { revision: p.revision })}
                    >
                      {verbs[action]}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
          {editing && !preview && (
            <form
              className="plan-fields"
              onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                void change('start', String(form.get('targetId')), {
                  dailyLimit: Number(form.get('limit')),
                  days: Number(form.get('days')),
                });
              }}
            >
              <label>
                已确认的开发市场
                <select name="targetId" required>
                  {eligible.map((m) => (
                    <option key={m.targetId} value={m.targetId}>
                      {m.product} · {m.country}
                      {m.mode === 'simulated' && '（模拟）'}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                每日上限（家）
                <input type="number" name="limit" required min="1" max="30" defaultValue="10" />
              </label>
              <label>
                持续天数
                <input type="number" name="days" required min="1" max="30" defaultValue="7" />
              </label>
              <button className="rg-btn" disabled={busy}>
                预览计划
              </button>
              <button type="button" className="rg-btn" disabled={busy} onClick={() => setEditing(false)}>
                取消
              </button>
            </form>
          )}
          {preview && plan && (
            <div className="daily-row plan-preview">
              <div>
                <strong>
                  {verbs[preview.action]} · {plan.product} · {countryNameZh(plan.country)}
                </strong>
                <p>
                  {plan.status === 'ACTIVE'
                    ? '每天最多 ' +
                      plan.dailyLimit +
                      ' 家，剩余 ' +
                      (plan.days - plan.completed) +
                      ' 轮。每轮将使用研究额度，实际数量取决于证据。'
                    : '停止后续研究，已经生成的结果会保留。'}
                </p>
              </div>
              <div className="rg-action-bar">
                <button
                  className="rg-btn rg-btn-primary"
                  disabled={busy}
                  onClick={() =>
                    void change(
                      preview.action,
                      plan.targetId,
                      { dailyLimit: plan.dailyLimit, days: plan.days, revision: plan.revision, basis: plan.basis },
                      true,
                    )
                  }
                >
                  确认{verbs[preview.action]}
                </button>
                <button className="rg-btn" disabled={busy} onClick={() => setPreview(undefined)}>
                  返回
                </button>
              </div>
            </div>
          )}
          {!!brief?.leads.length && (
            <div className="daily-batches">
              <h2>最近的研究结果</h2>
              {brief.leads.map((job) => (
                <Candidates key={job.jobId} companyId={companyId} job={job} />
              ))}
            </div>
          )}
        </div>
      </details>
    </section>
  );
}
