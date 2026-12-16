import type { BuyerArchetype, BuyerEvent, BuyerFile, BuyerFilePage, BuyerReviewRequest, OpportunityStage } from '@firefly/shared';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { conversationUrl } from '../WorkspaceScope';
import { apiRequest } from '../api/client';
import { countryNameZh } from '../utils/geography';

const path = '/workspace/buyer-files';
const limit = 8;
const states = { DUE: '待复核', WATCH: '持续观察', DEFERRED: '已推迟', HOLD: '暂缓开发' };
const stageLabels: Record<OpportunityStage, string> = {
  QUALIFIED_REVIEW: '可提交评审',
  ACTIONABLE_OUTREACH: '可审批首联',
  ACTIVE_INVESTIGATION: '深度调查中',
  WATCH_ONLY: '持续观察',
};
const archetypeLabels: Record<BuyerArchetype, string> = {
  TENDER_OWNER: '公开招标业主',
  TIER1_BIDDER_WINNER: '一线参标/历史中标方',
  COMPONENT_IMPORTER: '核心部件进口/贸易商',
  LOCAL_INTEGRATOR: '本地成套/集成商',
  DIRECT_BUYER: '终端直采/准入企业',
};
const events: Record<BuyerEvent['kind'], string> = {
  FIRST: '首次发现',
  TRADE: '交易',
  AWARD: '授标',
  SOURCE: '来源',
  ACCESS: '准入',
  CONTACT: '联系线索',
  DEMAND: '需求',
  REVIEW: '内部复核',
  FEEDBACK: '客户反馈',
};
const day = (s: string) => s.slice(0, 10);
const tomorrow = () => day(new Date(Date.now() + 86400000).toISOString());

function Source({ url, title }: { url: string; title: string }) {
  if (!/^https:\/\//i.test(url)) return <span>{title}</span>;
  return (
    <a href={url} target="_blank" rel="noreferrer">
      {title}
    </a>
  );
}

function FileEvidence({ item }: { item: BuyerFile }) {
  const timeline = [...item.events].sort((a, b) => b.at.localeCompare(a.at));
  return (
    <>
      <p>
        首次发现 {day(item.firstSeen)} · 最近记录 {day(item.lastSeen)}
        {item.registration && ' · 登记号 ' + item.registration}
      </p>
      {!!item.sources.length && <p>资料来源 · {item.sources.join('、')}</p>}
      {!!item.suppliers.length && <p>记录中的供货方或发货方 · {item.suppliers.join('、')}</p>}
      {item.status !== 'HOLD' && !!item.contacts.length && <p>联系线索 · {item.contacts.join('、')}</p>}
      {!!item.evidence.length && (
        <ul>
          {item.evidence.map((e, i) => (
            <li key={i}>
              <Source url={e.url} title={e.title || '核对原文'} />
            </li>
          ))}
        </ul>
      )}
      {!!timeline.length && (
        <details className="buyer-events">
          <summary>历史变化与复核记录 · {timeline.length} 条</summary>
          <ol>
            {timeline.map((e) => (
              <li key={e.id}>
                <time dateTime={e.at}>{day(e.at)}</time> · {events[e.kind]}
                {e.product && ' · ' + e.product}
                <p>
                  {e.text} {e.url && <Source url={e.url} title="查看依据" />}
                </p>
              </li>
            ))}
          </ol>
        </details>
      )}
    </>
  );
}

type Review = (request: BuyerReviewRequest) => void;
function FileRow({
  item,
  companyId,
  saving,
  review,
  error,
  reload,
  min = tomorrow(),
}: {
  min?: string;
  item: BuyerFile;
  companyId: string;
  saving: boolean;
  review?: Review;
  error?: string;
  reload: () => void;
}) {
  const [opened, setOpened] = useState(false);
  const [note, setNote] = useState('');
  const [date, setDate] = useState('');
  const held = item.status === 'HOLD';
  const save = (action: BuyerReviewRequest['action']) => {
    if (held || saving || (date && date < min) || (!date && action === 'DEFER')) return;
    review?.({
      id: item.id,
      revision: item.revision,
      basis: item.basis,
      action,
      ...(note.trim() ? { note: note.trim() } : {}),
      ...(date ? { reviewAt: date } : {}),
    });
  };
  return (
    <details
      className="buyer-file"
      onToggle={(e) => {
        if (e.currentTarget.open) setOpened(true);
      }}
    >
      <summary>
        <strong>{item.name}</strong> · {countryNameZh(item.country)}
        {!held && item.checks?.[0]?.priorityTier && (
          <>
            {' · '}
            <strong>{item.checks[0].priorityTier}级</strong>
            {item.checks[0].opportunityStage && '（' + stageLabels[item.checks[0].opportunityStage] + '）'}
          </>
        )}
        {item.customerId && ' · 已有客户'}
        <span className={item.status === 'DUE' ? 'buyer-due' : ''}>
          {states[item.status]}
          {!held && item.reviewAt && ' · ' + day(item.reviewAt)}
        </span>
        <small>
          {item.products.join('、')}
          {item.products.length > 0 && item.why && ' · '}
          {item.why}
        </small>
      </summary>
      {opened && (
        <>
          {item.value && <p>{item.value}</p>}
          {!!item.missing.length && (
            <p>
              <strong>待核实</strong> · {item.missing.slice(0, 2).join('、')}
            </p>
          )}
          {item.missing.length > 2 && (
            <details>
              <summary>其余 {item.missing.length - 2} 项待核实</summary>
              <ul>
                {item.missing.slice(2).map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            </details>
          )}
          <p>
            <strong>{held ? '暂缓说明' : '下一步'}</strong> · {item.next}
          </p>
          {!held &&
            item.checks?.map((check) => (
              <details key={check.product}>
                <summary>
                  {check.product}
                  {check.priorityTier ? ' · ' + check.priorityTier + '级优先' : ''}
                  {check.opportunityStage
                    ? ' · ' + stageLabels[check.opportunityStage]
                    : check.status === 'REVIEW'
                      ? ' · 提交人工评审'
                      : ' · 换供与采购权限待核'}
                </summary>
                {check.buyerArchetype && (
                  <p>
                    <strong>企业角色</strong> · {archetypeLabels[check.buyerArchetype]}
                    {check.priorityScore !== undefined ? '（证据分 ' + check.priorityScore + '/100）' : ''}
                  </p>
                )}
                <p>
                  <strong>采购身份</strong> · {check.sourcing}
                </p>
                {check.demandSummary && (
                  <p>
                    <strong>需求窗口</strong> · 同市场在期项目 {check.demandSummary.openTenderCount} 个
                    {check.demandSummary.nearestDeadline ? '（最近截止 ' + check.demandSummary.nearestDeadline + '）' : ''}
                    {check.demandSummary.estimatedVolume ? ' · 折合用量：' + check.demandSummary.estimatedVolume : ''}
                    {check.demandSummary.bundledPackage ? ' · 含配套/成套标包' : ''}
                  </p>
                )}
                <p>
                  <strong>换供条件</strong> · {check.access}
                </p>
                <p>
                  <strong>决策权限</strong> · {check.authority}
                </p>
                <p>
                  <strong>联系范围</strong> · {check.contact}
                </p>
                <p>
                  <strong>采购节奏</strong> · {check.timing}
                </p>
                {!!check.decisionMakers?.length && (
                  <div>
                    <p>
                      <strong>已定位负责人与岗位</strong>
                    </p>
                    <ul>
                      {check.decisionMakers.map((dm, idx) => (
                        <li key={idx}>
                          {dm.name}（{dm.role}）{dm.contact ? ' · ' + dm.contact : ''} · {dm.authorityStatus}{' '}
                          <Source url={dm.sourceUrl} title="来源" />
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {!!check.verifiedChannels?.length && (
                  <div>
                    <p>
                      <strong>已核验联系渠道</strong>
                    </p>
                    <ul>
                      {check.verifiedChannels.map((ch, idx) => (
                        <li key={idx}>
                          {ch.value}
                          {ch.mx === 'FOUND' ? ' · MX正常' : ''} · {ch.permittedForOutreach ? '可审批首联' : '不可营销'} · {ch.note}{' '}
                          <Source url={ch.sourceUrl} title="来源" />
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {check.outreachStrategy && (
                  <div>
                    <p>
                      <strong>针对性开发切入</strong> · {check.outreachStrategy.entryAngle}
                    </p>
                    <p>
                      <strong>首联必核</strong> · {check.outreachStrategy.verifyFirst.join('；')}
                    </p>
                    <p>
                      <strong>推荐渠道</strong> · {check.outreachStrategy.recommendedChannel}
                    </p>
                    {!!check.outreachStrategy.avoidChannels.length && (
                      <p>
                        <strong>禁用渠道</strong> · {check.outreachStrategy.avoidChannels.join('；')}
                      </p>
                    )}
                    <p>
                      <strong>首联话术提纲</strong> · {check.outreachStrategy.firstTouchOutline}
                    </p>
                    {!!check.outreachStrategy.followUpMilestones.length && (
                      <ul>
                        {check.outreachStrategy.followUpMilestones.map((m, idx) => (
                          <li key={idx}>
                            {m.when} · {m.stage}：{m.objective}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                <p>{check.next}</p>
                {check.sources.map((s) => (
                  <p key={s.url + s.note}>
                    {s.note}{' '}
                    <a href={s.url} target="_blank" rel="noreferrer">
                      核对原文
                    </a>
                  </p>
                ))}
              </details>
            ))}
          <FileEvidence item={item} />
          {!held && (
            <div className="buyer-file-actions">
              {item.customerId && (
                <Link to={'/inbox?' + new URLSearchParams({ company: companyId, customerId: item.customerId })}>查看客户往来</Link>
              )}
              <Link
                to={conversationUrl(companyId)}
                state={{
                  prefill:
                    '查看买家「' +
                    item.name +
                    '」的长期商机档案，国家 ' +
                    item.country +
                    '，档案编号 ' +
                    item.id +
                    '。请梳理最新变化、待核依据和下一步，只查档案，不发信。',
                }}
              >
                请助手核对档案
              </Link>
              {review && (
                <>
                  <label>
                    内部记录
                    <textarea
                      rows={2}
                      maxLength={500}
                      disabled={saving}
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      placeholder="选填，记录已核实的情况和下次要确认的问题"
                    />
                  </label>
                  <div className="rg-action-bar">
                    <label>
                      下次复核 <input type="date" min={min} disabled={saving} value={date} onChange={(e) => setDate(e.target.value)} />
                    </label>
                    <button
                      type="button"
                      className="rg-btn rg-btn-sm rg-btn-primary"
                      disabled={saving || (!!date && date < min)}
                      onClick={() => save('REVIEWED')}
                    >
                      标记已复核
                    </button>
                    <button type="button" className="rg-btn rg-btn-sm" disabled={saving || date < min} onClick={() => save('DEFER')}>
                      推迟复核
                    </button>
                  </div>
                  <small>
                    {date && date < min
                      ? '请选择明天或之后的日期。'
                      : (date ? '下次复核 ' + date : '标记后默认于 ' + (item.suggestedReviewAt ?? '30 天后') + ' 复核') +
                        '。有新依据可提前提醒。推迟需选日期。只记录，不发信。'}
                  </small>
                  {error && (
                    <p className="daily-error" role="alert">
                      {error}{' '}
                      <button className="rg-btn rg-btn-sm" onClick={reload}>
                        重新读取
                      </button>
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
    </details>
  );
}

export function BuyerFiles({
  companyId,
  canWrite,
  refreshKey,
  due,
}: {
  companyId: string;
  canWrite: boolean;
  refreshKey: number;
  due?: number;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [filter, setFilter] = useState({ query: '', dueOnly: false, offset: 0 });
  const [page, setPage] = useState<BuyerFilePage>();
  const [error, setError] = useState('');
  const [failure, setFailure] = useState<{ id: string; message: string }>();
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const reload = () => {
    setFailure(undefined);
    setFilter((f) => ({ ...f }));
  };
  useEffect(() => () => pending.current?.abort(), [companyId, canWrite]);
  useEffect(() => {
    if (!open || saving || failure) return;
    const ctrl = new AbortController();
    const params = new URLSearchParams({ companyId, query: filter.query, offset: String(filter.offset), limit: String(limit) });
    if (filter.dueOnly) params.set('dueOnly', 'true');
    setError('');
    setPage(undefined);
    void apiRequest<BuyerFilePage>(path + '?' + params, { signal: ctrl.signal })
      .then((result) => {
        if (ctrl.signal.aborted) return;
        if (!result.items.length && filter.offset > 0) setFilter({ ...filter, offset: 0 });
        else setPage(result);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : '读取档案失败，请重试。');
      });
    return () => ctrl.abort();
  }, [companyId, open, filter, refreshKey, saving, failure]);

  const save = async (request: BuyerReviewRequest) => {
    const row = page?.items.find((i) => i.id === request.id);
    if (!canWrite || !row || row.status === 'HOLD' || pending.current) return;
    const ctrl = new AbortController();
    pending.current = ctrl;
    setSaving(true);
    setNotice('');
    setFailure(undefined);
    try {
      const { item } = await apiRequest<{ item: BuyerFile }>(path + '/review', {
        method: 'POST',
        signal: ctrl.signal,
        body: { companyId, ...request },
      });
      if (ctrl.signal.aborted) return;
      setNotice(
        item.name +
          ' · ' +
          (request.action === 'DEFER' ? '已推迟复核' : '已标记复核') +
          (item.reviewAt ? '，下次复核 ' + day(item.reviewAt) : ''),
      );
    } catch (e) {
      if (!ctrl.signal.aborted) setFailure({ id: request.id, message: e instanceof Error ? e.message : '保存失败，请稍后重试。' });
    } finally {
      if (!ctrl.signal.aborted) {
        pending.current = null;
        setSaving(false);
      }
    }
  };

  const count = page?.totalDue ?? (page && !filter.query ? page.due : due);
  return (
    <details className="daily-result buyer-files" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>长期商机档案{count !== undefined && ' · ' + count + ' 家待复核'}</summary>
      {open && (
        <>
          <p>查看同一买家历次采购和沟通变化。历史交易不能证明当前有采购需求。</p>
          <form
            className="buyer-files-filter"
            onSubmit={(e) => {
              e.preventDefault();
              setNotice('');
              setFailure(undefined);
              setFilter({ ...filter, query: text.trim(), offset: 0 });
            }}
          >
            <input
              type="search"
              aria-label="搜索买家档案"
              maxLength={200}
              placeholder="买家、登记号或产品"
              disabled={saving}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (!e.target.value && filter.query) {
                  setFailure(undefined);
                  setFilter({ ...filter, query: '', offset: 0 });
                }
              }}
            />
            <button className="rg-btn rg-btn-sm" disabled={saving}>
              搜索
            </button>
            <label>
              <input
                type="checkbox"
                checked={filter.dueOnly}
                disabled={saving}
                onChange={(e) => {
                  setNotice('');
                  setFailure(undefined);
                  setFilter({ query: text.trim(), dueOnly: e.target.checked, offset: 0 });
                }}
              />{' '}
              只看待复核
            </label>
          </form>
          {error && (
            <p role="alert" className="daily-error">
              {error}{' '}
              <button className="rg-btn rg-btn-sm" onClick={reload}>
                重试
              </button>
            </p>
          )}
          {(saving || notice) && <p role="status">{saving ? '正在保存…' : notice}</p>}
          {!page && !error && <p role="status">正在读取档案…</p>}
          {page && (
            <>
              <p aria-live="polite">
                {page.total
                  ? '共 ' +
                    page.total +
                    ' 家' +
                    (filter.dueOnly ? '待复核' : '，' + page.due + ' 家待复核，' + page.held + ' 家暂缓') +
                    (page.funnel && page.funnel.tierA + page.funnel.tierB + page.funnel.tierC > 0
                      ? ' · 商机漏斗：可评审 ' +
                        page.funnel.qualifiedReview +
                        ' 家 / 可审批首联 ' +
                        page.funnel.actionableOutreach +
                        ' 家（A级 ' +
                        page.funnel.tierA +
                        ' 家、B级 ' +
                        page.funnel.tierB +
                        ' 家）'
                      : '')
                  : filter.dueOnly
                    ? '暂无到期待复核的档案。'
                    : filter.query
                      ? '未找到匹配的档案，请修改关键词。'
                      : '暂无档案。可先在采购监测里复查市场报告。'}
              </p>
              {page.items.map((item) => (
                <FileRow
                  key={item.id}
                  min={page.tomorrow}
                  companyId={companyId}
                  item={item}
                  saving={saving}
                  review={canWrite ? save : undefined}
                  error={failure?.id === item.id ? failure.message : undefined}
                  reload={reload}
                />
              ))}
              {(page.offset > 0 || page.nextOffset !== null) && (
                <div className="rg-action-bar buyer-pages">
                  <button
                    className="rg-btn rg-btn-sm"
                    disabled={saving || !page.offset}
                    onClick={() => {
                      setFailure(undefined);
                      setFilter({ ...filter, offset: Math.max(0, page.offset - limit) });
                    }}
                  >
                    上一页
                  </button>
                  <span>
                    {page.offset + 1}–{page.offset + page.items.length} / {page.total}
                  </span>
                  <button
                    className="rg-btn rg-btn-sm"
                    disabled={saving || page.nextOffset === null}
                    onClick={() => {
                      setFailure(undefined);
                      setFilter({ ...filter, offset: page.nextOffset ?? 0 });
                    }}
                  >
                    下一页
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </details>
  );
}
