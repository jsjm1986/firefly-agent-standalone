import { ReloadOutlined } from '@ant-design/icons';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AutopilotDashboard, EnterpriseBrief } from '@firefly/shared';
import { useWorkspace } from '../WorkspaceScope';
import { apiRequest } from '../api/client';
import { CompanyCreateForm } from './CompanyCreateForm';

export function useBrief(companyId: string | undefined, refreshKey: number) {
  const [result, setResult] = useState<{ id: string; data?: EnterpriseBrief; error?: string }>();
  useEffect(() => {
    if (!companyId) return;
    const controller = new AbortController();
    void apiRequest<EnterpriseBrief>('/workspace/brief?companyId=' + encodeURIComponent(companyId), { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) setResult({ id: companyId, data });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setResult({ id: companyId, error: e.message || '读取失败，请重试' });
      });
    return () => controller.abort();
  }, [companyId, refreshKey]);
  return companyId === result?.id ? result : undefined;
}

type BriefMarket = EnterpriseBrief['markets'][number];

function latestMarketsByDestination(markets: BriefMarket[]): BriefMarket[] {
  const latest = new Map<string, BriefMarket>();
  for (const market of markets) {
    const key = `${market.product}:${market.code}`;
    const existing = latest.get(key);
    if (!existing || market.date > existing.date) latest.set(key, market);
  }
  return [...latest.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
}

export function ContextPanel({
  companyId,
  threadId,
  refreshKey,
  briefResult,
  autopilot,
  canWrite,
  onPrompt,
  onRefresh,
  onClose,
}: {
  companyId?: string | undefined;
  threadId?: string | undefined;
  refreshKey: number;
  briefResult?: { id: string; data?: EnterpriseBrief; error?: string };
  autopilot?: AutopilotDashboard | null;
  canWrite?: boolean;
  onPrompt?: (text: string, autoSend?: boolean) => void;
  onRefresh?: () => void;
  onClose: () => void;
}) {
  const { role, companies } = useWorkspace();
  const [version, refresh] = useState(0);
  const internalResult = useBrief(briefResult ? undefined : companyId, refreshKey + version);
  const result = briefResult ?? internalResult;
  const brief = result?.data;
  const visibleProducts = brief?.products.slice(0, 6) ?? [];
  const allProductsPending = Boolean(brief?.products.length) && brief?.products.every((row) => !row.ready && !row.confirmed);
  const marketRows = latestMarketsByDestination(brief?.markets ?? []).slice(0, 5);
  const sharedMarketReason =
    marketRows.length > 1 && marketRows[0]?.reason && marketRows.every((row) => row.reason === marketRows[0]?.reason)
      ? marketRows[0].reason
      : undefined;

  const profileReady = Boolean(brief?.products.some((p) => p.ready));
  const portfolioActiveCount = brief?.marketPortfolio?.activeCount ?? 0;
  const portfolioGlobalAuto = brief?.marketPortfolio?.rolloutMode === 'GLOBAL_AUTO';
  const hasSelectedMarkets = Boolean(brief?.markets.some((m) => m.selected) || portfolioActiveCount > 0 || portfolioGlobalAuto);
  const hasOnlyStaleMarkets =
    Boolean(brief?.markets.length) && !hasSelectedMarkets && Boolean(brief?.markets.every((m) => Boolean(m.reason)));
  const autopilotEnabled = Boolean(autopilot?.policy.enabled);
  const hasCustomers = (brief?.counts.customers ?? 0) > 0;
  const outreachProgressed =
    (autopilot?.sequences.active ?? 0) > 0 ||
    (autopilot?.sequences.replied ?? 0) > 0 ||
    (profileReady && hasSelectedMarkets && hasCustomers);

  const link = (path: string, extra: Record<string, string> = {}) =>
    path +
    '?' +
    new URLSearchParams({
      ...(companyId ? { company: companyId } : {}),
      ...(threadId ? { thread: threadId } : {}),
      ...extra,
    });

  const handleRefresh = () => {
    refresh((v) => v + 1);
    onRefresh?.();
  };

  return (
    <div className="context-panel">
      <header className="context-head">
        <h3>外贸进度本</h3>
        <div className="context-head-actions">
          <button type="button" className="context-icon-btn" title="刷新进度" aria-label="刷新进度" onClick={handleRefresh}>
            <ReloadOutlined />
          </button>
          <button type="button" className="context-close" onClick={onClose} aria-label="收起外贸进度本">
            ×
          </button>
        </div>
      </header>
      {!companyId ? (
        <section className="context-section">
          {companies.length > 1 ? (
            '请先选择本方企业'
          ) : ['VIEWER', 'REVIEWER'].includes(role) ? (
            '等待团队建立企业档案'
          ) : (
            <CompanyCreateForm variant="panel" />
          )}
        </section>
      ) : result?.error ? (
        <div className="context-error">
          <p>{result.error}</p>
          <button className="rg-btn" onClick={handleRefresh}>
            重试
          </button>
        </div>
      ) : !brief ? (
        <div className="context-skeleton">
          <span />
          <span />
        </div>
      ) : (
        <div className="context-body">
          <section className="context-section">
            <strong className="context-company">{brief.company.name}</strong>
            <p className="context-subcopy">
              {brief.company.industry || '外贸企业'} ·{' '}
              {brief.sourceCount
                ? `已上传 ${brief.sourceCount} 份资料，核准 ${brief.confirmedCount} 条信息`
                : '上传产品手册或简介后，对话即可全自动运转'}
            </p>
            <ol className="context-progress-list" aria-label="托管准备进度">
              <li className={profileReady ? 'done' : undefined}>
                <div className="context-step-row">
                  <span>1. 企业画像与产品</span>
                  {profileReady ? (
                    <span className="context-step-hint context-step-hint-ok">已确认</span>
                  ) : canWrite && onPrompt && brief.pendingCount > 0 ? (
                    <button type="button" className="context-inline-act" onClick={() => onPrompt('帮我一键确认企业资料', true)}>
                      一键确认
                    </button>
                  ) : canWrite && onPrompt && brief.sourceCount > 0 ? (
                    <button
                      type="button"
                      className="context-inline-act"
                      onClick={() => onPrompt('请检查企业资料还缺少什么产品或应用场景，我一句话补充给你', true)}
                    >
                      补充用途
                    </button>
                  ) : (
                    <span className="context-step-hint">待上传资料</span>
                  )}
                </div>
              </li>
              <li className={hasSelectedMarkets ? 'done' : undefined}>
                <div className="context-step-row">
                  <span>2. 选定出口国家</span>
                  {!profileReady ? (
                    <span className="context-step-hint" title="需先完成第 1 步确认主营产品与用途，再由助手推荐并选定出口国家">
                      需先完成第 1 步
                    </span>
                  ) : canWrite && onPrompt ? (
                    <button
                      type="button"
                      className="context-inline-act"
                      onClick={() =>
                        onPrompt(
                          hasSelectedMarkets
                            ? '查看当前目标市场，帮我调整或补充出口国家'
                            : hasOnlyStaleMarkets
                              ? '企业资料已确认，请按最新企业画像更新市场研究报告，帮我重新推荐出口国家'
                              : '帮我分析最适合卖到哪些国家',
                          true,
                        )
                      }
                    >
                      {hasSelectedMarkets ? '调整国家' : hasOnlyStaleMarkets ? '刷新报告' : '对话选市场'}
                    </button>
                  ) : hasSelectedMarkets ? (
                    <span className="context-step-hint context-step-hint-ok">已选定</span>
                  ) : null}
                </div>
              </li>
              <li className={autopilotEnabled ? 'done' : undefined}>
                <div className="context-step-row">
                  <span>3. 开启自动托管</span>
                  {canWrite && onPrompt ? (
                    <button
                      type="button"
                      className="context-inline-act"
                      onClick={() =>
                        onPrompt(
                          autopilotEnabled ? '查看今日托管进展和待拍板邮件' : '帮我开启自动托管，采用稳健批示模式，每天最多发 20 封',
                          true,
                        )
                      }
                    >
                      {autopilotEnabled ? '看进展' : '对话开启'}
                    </button>
                  ) : autopilotEnabled ? (
                    <span className="context-step-hint context-step-hint-ok">运行中</span>
                  ) : null}
                </div>
              </li>
              <li className={outreachProgressed ? 'done' : undefined}>
                <div className="context-step-row">
                  <span>4. 买家跟进与报价</span>
                  {canWrite && onPrompt ? (
                    <button
                      type="button"
                      className="context-inline-act"
                      onClick={() =>
                        onPrompt(
                          (autopilot?.priceCatalogCount ?? 0) > 0
                            ? '查看基础出厂价目表'
                            : '帮我录入底价：产品名 出厂价 12 美元，起订量 500 件，毛利 20%',
                          (autopilot?.priceCatalogCount ?? 0) > 0,
                        )
                      }
                    >
                      {(autopilot?.priceCatalogCount ?? 0) > 0 ? '看底价' : '录底价'}
                    </button>
                  ) : null}
                </div>
              </li>
            </ol>
          </section>

          <section className="context-section">
            <div className="context-section-head">
              <h4>外贸能力评估</h4>
              <Link to={link('/assessment')}>{brief.assessment ? `V${brief.assessment.version} 详情` : '评估页'}</Link>
            </div>
            {brief.assessment ? (
              <div className="context-assess-card">
                <div className="context-assess-top">
                  <strong className={`context-assess-score${brief.assessment.redlineTriggered ? ' context-assess-score-red' : ''}`}>
                    {brief.assessment.totalScore} 分
                  </strong>
                  <span className={brief.assessment.redlineTriggered ? 'ap-tag ap-tag-redline' : 'ap-tag'}>
                    {brief.assessment.gradeLabel}
                  </span>
                </div>
                <p className="context-subcopy" style={{ margin: 0 }}>
                  {brief.assessment.industryLabel} · {brief.assessment.cultivationTierLabel} · 覆盖 {brief.assessment.dataCoveragePct}%
                </p>
                {brief.assessment.topBottlenecks.length > 0 ? (
                  <div className="context-assess-tags">
                    {brief.assessment.topBottlenecks.map((b) => (
                      <span key={b.code} className="ap-tag">
                        {b.code} {b.label}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="context-step-row">
                <span className="context-subcopy" style={{ margin: 0 }}>
                  按六力模型诊断出口潜力与堵点
                </span>
                {canWrite && onPrompt ? (
                  <button type="button" className="context-inline-act" onClick={() => onPrompt('帮我做一次企业外贸能力评估', true)}>
                    对话评估
                  </button>
                ) : null}
              </div>
            )}
          </section>

          <section className="context-section">
            <div className="context-section-head">
              <h4>主营产品</h4>
              <Link to={link('/library')}>AI 说明书{brief.pendingCount ? ` · ${brief.pendingCount} 待核对` : ''}</Link>
            </div>
            {!brief.products.length && <p>上传产品介绍或直接告诉我你卖什么。</p>}
            {visibleProducts.map((row) => (
              <div className="brief-line brief-product-line" key={row.name}>
                <Link
                  to={
                    '/library?' +
                    new URLSearchParams({
                      company: companyId,
                      tab: 'specs',
                      product: row.name,
                      ...(threadId ? { thread: threadId } : {}),
                    })
                  }
                >
                  <strong>{row.name}</strong>
                </Link>
                {row.ready ? (
                  <p>{row.uses[0] || '产品及用途已核对'}</p>
                ) : row.confirmed ? (
                  <p>用途待补充</p>
                ) : !allProductsPending ? (
                  <p>待核对</p>
                ) : null}
              </div>
            ))}
            {allProductsPending ? (
              <p className="context-note">共 {brief.products.length} 项产品，可在对话里说“一键确认企业资料”。</p>
            ) : null}
            {brief.questions.slice(0, 2).map((q) => (
              <div className="brief-line" key={q.runId}>
                <strong>
                  {q.status === 'DEFERRED'
                    ? '稍后补充 · ' + q.revisitAt.slice(0, 10)
                    : q.status === 'REVIEW_REQUIRED'
                      ? '待核对'
                      : '需要你确认'}
                </strong>
                <p>{q.question}</p>
                {q.threadId && q.threadId !== threadId && <Link to={link('/', { thread: q.threadId, guide: '1' })}>回到原对话</Link>}
              </div>
            ))}
            {brief.factSamples.length > 0 && (
              <details>
                <summary>查看原文出处</summary>
                {brief.factSamples.map((fact) => (
                  <div key={fact.id} className="brief-line">
                    <strong>
                      {fact.product || '企业信息'}
                      {fact.sensitive && ' · 仅限内部'}
                    </strong>
                    <p>{fact.excerpt}</p>
                    <Link to={link('/library', { source: fact.sourceId, part: String(fact.ordinal ?? 0) })}>{fact.source}</Link>
                  </div>
                ))}
              </details>
            )}
          </section>

          <section className="context-section">
            <div className="context-section-head">
              <h4>目标国家</h4>
              <Link to={link('/market', { view: 'explorer' })}>管理全球国家</Link>
            </div>
            {brief.marketPortfolio && (brief.marketPortfolio.activeCount > 0 || brief.marketPortfolio.rolloutMode === 'GLOBAL_AUTO') ? (
              <div className="brief-line brief-market-line">
                <Link to={link('/market', { view: 'explorer' })}>
                  {brief.marketPortfolio.rolloutMode === 'GLOBAL_AUTO'
                    ? `全球自动滚动拓展 · 当前 ${brief.marketPortfolio.activeCount} 国`
                    : `已选定主攻市场 · ${brief.marketPortfolio.activeCount} 国`}
                </Link>
                <p>
                  {brief.marketPortfolio.activeCountries.length
                    ? brief.marketPortfolio.activeCountries
                        .slice(0, 6)
                        .map((c) => `${c.name}${c.priority === 'HIGH' ? '（高优）' : ''}`)
                        .join('、') + (brief.marketPortfolio.activeCount > 6 ? ` 等 ${brief.marketPortfolio.activeCount} 国` : '')
                    : brief.marketPortfolio.focusRegions.length
                      ? `滚动范围：${brief.marketPortfolio.focusRegions.join('、')}`
                      : '面向全球 248 国自动拓展'}
                </p>
              </div>
            ) : !brief.markets.length ? (
              <p>支持全球 248 国自由自选、一键采纳 AI 推荐或开启全球自动滚动拓展。</p>
            ) : null}
            {marketRows.map((m) => (
              <div key={m.reportId + m.code} className="brief-line brief-market-line">
                <Link to={link('/market', { report: m.reportId })}>{[m.product, m.country].filter(Boolean).join(' · ')}</Link>
                <p>
                  {[
                    m.mode === 'simulated' ? '演练' : '',
                    sharedMarketReason ? (m.selected ? '已选定' : '') : m.reason || (m.selected ? '已选定' : '待选择'),
                    m.date.slice(0, 10),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </div>
            ))}
            {sharedMarketReason ? <p className="context-note">{sharedMarketReason}</p> : null}
          </section>

          <section className="context-section">
            <div className="context-section-head">
              <h4>买家与商机</h4>
              <Link to={link('/inbox')}>收件箱</Link>
            </div>
            <ul className="context-metrics">
              <li>
                <Link to={link('/inbox')}>跟进中买家</Link>
                <strong>{brief.counts.customers}</strong>
              </li>
              <li>
                <Link to={link('/inbox')}>待回复来信</Link>
                <strong>{brief.counts.replies}</strong>
              </li>
              <li>
                <span>待跟进提醒</span>
                <strong>{brief.counts.followUps}</strong>
              </li>
              <li>
                <Link to={link('/quotation')}>商机与报价</Link>
                <strong>{brief.counts.opportunities}</strong>
              </li>
            </ul>
            {brief.opportunities.slice(0, 3).map((o) => (
              <div className="brief-line" key={o.id}>
                <Link to={link('/inbox', { customerId: o.customerId, opportunityId: o.id })}>
                  {o.customer} · {o.title}
                </Link>
                <p>
                  {o.due.slice(0, 10)} · {o.next || '核对下一步'}
                </p>
              </div>
            ))}
            <div className="context-footer-links">
              <Link to={link('/quotation', { view: 'catalog' })}>基础底价表</Link>
              <Link to={link('/settings', { tab: 'mail' })}>发信邮箱</Link>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
