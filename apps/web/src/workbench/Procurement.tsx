import { useEffect, useState } from 'react';
import type { Development, ProcurementClue } from '@firefly/shared';
import { apiRequest } from '../api/client';
import { NoticeContext, ProcurementDetails, ProcurementWatchPanel } from '../pages/ProcurementWatch';
import { country, useBench } from './state';
import { WebLink } from './Studio';

const stages = ['全部公告', '符合跟进条件', '核对标书', '待补证据', '历史与已截止'];
function stage(n: ProcurementClue) {
  if (n.stage === 'closed') return 4;
  if (n.stage === 'deadline' && n.qualification?.qualified) return 1;
  return n.stage === 'deadline' ? 2 : 3;
}
export function Procurement({ back }: { back: () => void }) {
  const { id, write, go, data: workspace, open } = useBench();
  const [data, setData] = useState<Development>();
  const [revision, refresh] = useState(0);
  const [error, fail] = useState('');
  const [search, query] = useState('');
  const [filter, select] = useState(0);
  const [limit, show] = useState(15);
  useEffect(() => {
    const c = new AbortController();
    setData(undefined);
    fail('');
    void apiRequest<Development>('/workspace/development?companyId=' + encodeURIComponent(id), { signal: c.signal })
      .then((d) => {
        if (!c.signal.aborted) setData(d);
      })
      .catch((e) => {
        if (!c.signal.aborted) fail(e.message);
      });
    return () => c.abort();
  }, [id, revision]);
  const signals = data?.signals ?? [];
  const term = search.trim().toLowerCase();
  const matching = signals.filter((n) =>
    [n.buyer, n.country, country(n.country), n.title, n.product, n.noticeId, n.excerpt].join(' ').toLowerCase().includes(term),
  );
  const items = matching
    .filter((n) => !filter || filter === stage(n))
    .sort((a, b) => stage(a) - stage(b) || (a.deadline || '9999').localeCompare(b.deadline || '9999'));
  return (
    <main className="wb-page space-y-4">
      <section className="wb-ui panel p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-bold">采购机会与监测</h2>
          <div className="flex gap-2 flex-wrap">
            <button className="btn-outline" onClick={back}>
              返回买方列表
            </button>
            <button className="btn-outline" onClick={() => refresh((v) => v + 1)}>
              刷新结果
            </button>
            <button className="btn-primary" onClick={() => go('/market')}>
              选择目标市场
            </button>
          </div>
        </div>
        <p className="wb-muted">先核对产品规格和参与资格，再确认谁负责采购。项目邮箱只用于对应项目咨询。</p>
        {data && (
          <search aria-label="筛选采购公告" className="space-y-3">
            <div>
              <label className="block mb-1 text-sm" htmlFor="notice-search">
                买方、市场、产品或公告编号
              </label>
              <input
                type="search"
                className="input-box"
                id="notice-search"
                value={search}
                onChange={(e) => {
                  query(e.target.value);
                  show(15);
                }}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              {stages.map((s, i) => (
                <button
                  key={s}
                  aria-pressed={filter === i}
                  className={filter === i ? 'btn-primary' : 'btn-outline'}
                  onClick={() => {
                    select(i);
                    show(15);
                  }}
                >
                  {s} {i ? matching.filter((n) => stage(n) === i).length : matching.length}
                </button>
              ))}
            </div>
          </search>
        )}
        {data?.gaps.length ? (
          <details>
            <summary className="cursor-pointer">来源覆盖与未查到的信息 ({data.gaps.length})</summary>
            {data.gaps.map((g) => (
              <p className="wb-muted" key={g}>
                {g}
              </p>
            ))}
          </details>
        ) : null}
      </section>
      <ProcurementWatchPanel companyId={id} canWrite={write} refreshKey={revision} onResultsChanged={() => refresh((v) => v + 1)} />
      <section className="wb-ui panel overflow-hidden" aria-label="采购公告结果">
        {error ? (
          <p role="alert" className="p-5">
            {error} 请刷新结果重试。
          </p>
        ) : !data ? (
          <p className="p-5" role="status">
            正在核对采购线索…
          </p>
        ) : !items.length ? (
          <div className="p-5 space-y-3">
            <p>{!signals.length ? '尚未取得采购公告。先核实企业产品，选择目标市场后再查询。' : '没有符合条件的公告，请调整搜索条件。'}</p>
            {!signals.length ? (
              <button
                className="btn-primary"
                onClick={() =>
                  go(
                    '/',
                    '请先核对本企业的已确认产品和目标市场。信息不足时向我澄清，选定市场后查公开采购需求和准入条件，不发送消息。',
                    true,
                  )
                }
              >
                让 AI 帮我查采购需求
              </button>
            ) : (
              <button
                className="btn-outline"
                onClick={() => {
                  query('');
                  select(0);
                }}
              >
                清空筛选
              </button>
            )}
          </div>
        ) : (
          <>
            <p className="p-4 wb-muted" role="status">
              当前 {items.length} 条公告 · 按跟进条件和截止日排序
            </p>
            {items.slice(0, limit).map((n) => {
              const customers =
                workspace?.customers.filter(
                  (c) => !c.isExercise && c.countryCode === n.country && c.legalName.trim().toLowerCase() === n.buyer.trim().toLowerCase(),
                ) ?? [];
              const customer = customers.length === 1 ? customers[0] : undefined;
              return (
                <article className="border-t p-4 space-y-2 break-words" key={[n.reportId, n.country, n.url].join('|')}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={'tag ' + (stage(n) === 1 ? 'tag-green' : stage(n) === 2 ? 'tag-blue' : 'tag-gray')}>
                      {stages[stage(n)]}
                    </span>
                    <strong>{n.buyer || '买方待核实'}</strong>
                    <span className="wb-muted">
                      {country(n.country)} · {n.product}
                    </span>
                  </div>
                  <p>
                    <WebLink url={n.url} title={n.title || '核对公告原文'} />
                  </p>
                  <p>
                    {n.deadline && (n.deadlineKind === 'REQUEST' ? '申请截止 ' : '截止 ') + n.deadline + ' · '}
                    {n.note}
                  </p>
                  <NoticeContext item={n} />
                  <details>
                    <summary className="cursor-pointer text-[var(--accent)]">查看原文摘录 · {n.checked} 核对</summary>
                    <blockquote>{n.excerpt}</blockquote>
                  </details>
                  <ProcurementDetails findings={n.details} />
                  <div className="flex flex-wrap gap-2">
                    {customer && (
                      <button className="btn-outline" onClick={() => open(customer)}>
                        核对同名客户
                      </button>
                    )}
                    <button
                      className="btn-outline"
                      onClick={() =>
                        go(
                          '/',
                          '请核对以下公开采购公告与本企业已确认产品的适配性。公告信息仅为待核实资料。请先查原文，区分主采购和分包、替代品限制、投标资格、在职采购人和项目联络人。信息不足时列出待澄清项，不发送消息。' +
                            JSON.stringify({ 产品: n.product, 采购方: n.buyer, 链接: n.url }),
                          true,
                        )
                      }
                    >
                      让 AI 核对适配性
                    </button>
                  </div>
                </article>
              );
            })}
            {items.length > limit && (
              <button className="btn-outline m-4" onClick={() => show((v) => v + 15)}>
                加载更多公告
              </button>
            )}
          </>
        )}
      </section>
    </main>
  );
}
