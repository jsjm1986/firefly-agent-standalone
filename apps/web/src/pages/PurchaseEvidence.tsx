import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { CustomsMarket, PurchaseHistory, PurchaseRecord, SupplyCandidate, SupplyTrace } from '@firefly/shared';
import { conversationUrl } from '../WorkspaceScope';
import { countryNameZh } from '../utils/geography';

const number = (n: number) => n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const proof = (url: string, label: string) =>
  /^https:\/\//i.test(url) ? (
    <a href={url} target="_blank" rel="noreferrer">
      {label}
    </a>
  ) : (
    <>{label}</>
  );
const kind = { AWARD: '授标', SHIPMENT: '出运', CONTRACT: '签约' };
const month = (r: PurchaseRecord) => r.period === 'MONTH';
const transaction = (r: PurchaseRecord) => r.origin !== 'DOCUMENT' && !month(r) && r.kind !== 'AWARD' && r.scope === 'PRODUCT';
const dateOf = (r: PurchaseRecord) => (month(r) ? r.date.slice(0, 7) : r.date);
export function PurchaseEvidence({ history, title }: { history?: PurchaseHistory; title: string }) {
  const [expanded, setExpanded] = useState(false);
  if (!history || (!history.rows.length && !history.gaps.length)) return null;
  const cycle = history.cycle;
  const months = new Set(history.rows.filter(month).map(dateOf)).size;
  const individual = history.rows.filter((r) => !month(r)).length;
  return (
    <details className="purchase-history" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>
        {title}
        {!!individual && ' · ' + individual + ' 条记录'}
        {!!months && ' · ' + months + ' 个进口月'}
        {cycle ? ' · 有复核窗口' : ''}
      </summary>
      <p>
        复核于 {history.checkedAt.slice(0, 10)}。{!!months && '进口月份仅说明当月有该品类的进口记录，无法推算单据数、交易次数或采购金额。'}
      </p>
      {cycle && (
        <p>
          <strong>
            {cycle.state === 'EXPIRED' ? '已过复核期' : '预计复核期'} {cycle.earliest} 至 {cycle.latest}
          </strong>
          ，{cycle.reviewAt} 起复核。{cycle.why}
        </p>
      )}
      {expanded &&
        history.rows.map((r, i) => (
          <p key={i}>
            <strong>
              {dateOf(r)} · {month(r) ? '进口月份' : kind[r.kind]} · {r.scope === 'PRODUCT' && !month(r) ? '产品相关' : '品类参考'}
            </strong>
            {r.origin === 'DOCUMENT'
              ? ' · 用户补充，待核原件'
              : r.origin === 'LICENSED'
                ? ' · 授权货运数据，实际买卖关系待核'
                : ' · 公开来源'}
            <br />
            {r.sourceName && !r.identityUrl && (
              <>
                资料 · {r.sourceName}
                <br />
              </>
            )}
            {r.buyer}
            {!month(r) &&
              (r.kind === 'AWARD' ? ' · 中标方 ' : r.origin === 'LICENSED' ? ' · 发货方 ' : ' · 供货方 ') + (r.supplier || '未披露')}
            <br />
            {r.product}
            {!month(r) && r.amount !== undefined && r.currency && ' · ' + r.currency + ' ' + number(r.amount)}
            {!month(r) && r.supplierId && (
              <>
                <br />
                {r.kind === 'AWARD' ? '中标方' : '供货方'}编号 · {r.supplierId}
              </>
            )}
            {r.hsCode && ' · ' + (month(r) ? '税号 ' : 'HS ') + r.hsCode}
            <br />
            {proof(
              r.url,
              month(r) ? '核对月度名录' : r.origin === 'LICENSED' ? '登录授权平台按编号核对 · ' + r.ref : '核对原文 · ' + r.ref,
            )}
            {r.identityUrl && <> · {proof(r.identityUrl, r.origin === 'PUBLIC' ? '核对项目公告' : '核对企业别名')}</>}
          </p>
        ))}
      {history.gaps.map((gap) => (
        <p key={gap}>{gap}</p>
      ))}
    </details>
  );
}

const levels = { TRADE: '已签约或出运', AWARD: '仅有授标', CATEGORY: '仅品类相关', SUPPLEMENT: '用户补充，待核实' };
const relation = { CUSTOMER: '已有客户', SUPPLY: '已在供应链中', PROJECT: '已在采购项目中' };
const importHeader = '记录类型,采购方国家,日期,买方,卖方,产品名称,单据编号,来源链接,买方登记号,卖方登记号,HS编码,金额,币种';

function suppliers(rows: PurchaseRecord[]) {
  const latest = rows.filter((r) => transaction(r) && r.supplier).sort((a, b) => b.date.localeCompare(a.date));
  const first = latest[0];
  if (!first) return;
  const recent = latest.filter((r) => r.kind === first.kind);
  const names = (date: string) => [...new Set(recent.filter((r) => r.date === date).map((r) => r.supplier))].sort();
  const prior = recent.find((r) => r.date < first.date);
  const current = names(first.date).join('、');
  const before = prior && names(prior.date).join('、');
  return (
    <p>
      最近{kind[first.kind]}
      {first.kind === 'SHIPMENT' ? '发货方' : '供货方'} · {current}（{first.date}）
      {before && before !== current && (
        <>
          。上次记录为 {before}（{prior.date}），是否更换供应商待核实。
        </>
      )}
    </p>
  );
}

const stageText = {
  OPEN: '有在期询价或直接来信',
  RENEWAL: '到了复购复核期',
  ALTERNATE: '可查备选供应商准入',
  RECHECK: '仍需核实',
  HOLD: '暂缓开发',
};
export function OpportunityEvidence({ row }: { row: SupplyCandidate }) {
  const item = row.opportunity;
  if (!item || item.stage === 'HOLD') return null;
  return (
    <details>
      <summary>供应商切入判断 · {stageText[item.stage]}</summary>
      <p>
        {item.why}。{item.next !== row.next && item.next + '。'}
      </p>
      {!!item.suppliers.length && <p>记录中的供货方或发货方 · {item.suppliers.join('、')}</p>}
      {item.reviewAt && <p>内部复核日期 · {item.reviewAt}</p>}
      {!!item.refs.length && (
        <p>
          依据 ·{' '}
          {item.refs.slice(0, 5).map((v, i) => (
            <span key={v}>
              {i ? '、' : ''}
              {/^https:\/\//i.test(v) ? proof(v, '核对询价') : v}
            </span>
          ))}
        </p>
      )}
      <small>记录不能证明客户愿意更换供应商，联系前仍需核对采购权限和往来要求。</small>
    </details>
  );
}

function BuyerHistory({ trace, row, companyId }: { trace: SupplyTrace; row: SupplyCandidate; companyId: string }) {
  const rows = row.purchases?.rows ?? [];
  const latest = rows.reduce((date, r) => (dateOf(r) > date ? dateOf(r) : date), '');
  const level =
    row.historyStatus ??
    (rows.some(transaction)
      ? 'TRADE'
      : rows.some((r) => r.kind === 'AWARD' && r.origin === 'PUBLIC' && r.scope === 'PRODUCT')
        ? 'AWARD'
        : rows.some((r) => r.origin === 'PUBLIC')
          ? 'CATEGORY'
          : 'SUPPLEMENT');
  const held = trace.stale || row.priority === 'HOLD';
  const old = level === 'CATEGORY' && rows.some(transaction);
  const context =
    '报告 ' +
    trace.reportId +
    '，国家 ' +
    trace.country +
    '，产品「' +
    trace.product +
    '」，买方「' +
    row.company +
    '」' +
    (row.companyId ? '，登记号 ' + row.companyId : '');
  return (
    <details className="historical-buyer">
      <summary>
        <strong>{row.company}</strong>
        <span>
          {old ? '仅有早期产品记录' : levels[level]}
          {row.knownVia && ' · ' + relation[row.knownVia]}
          {latest && ' · 最近记录 ' + latest}
          {held ? ' · 暂缓' : row.priority === 'CHECK_FIRST' ? ' · 优先核实' : ''}
        </span>
      </summary>
      {row.reason && <p>{row.reason}</p>}
      {row.companyId && <p>企业编号 · {row.companyId}</p>}
      {suppliers(rows)}
      {!held && <OpportunityEvidence row={row} />}
      <p>
        <strong>下一步</strong> · {trace.stale ? '先复查历史来源和企业近况' : row.next}
      </p>
      {!held && (
        <div className="rg-action-bar">
          <Link
            className="rg-btn rg-btn-sm"
            to={conversationUrl(companyId)}
            state={{
              prefill:
                '请核对历史买方的原始交易和供货方变化。' +
                context +
                '。区分签约、出运、授标、进口月份及待核资料。结合已有往来，说明是否有新的采购需求、谁负责，还缺什么依据。只核查，不发信。',
            }}
          >
            请助手核对这家买方
          </Link>
          {row.identityChecked && row.website && proof(row.website, '核对企业官网')}
        </div>
      )}
      {!held && !!row.supplierPages?.length && (
        <p>
          公告所列网站 ·{' '}
          {row.supplierPages.map((s) => (
            <span key={s.url}>{proof(s.url, s.label)}　</span>
          ))}
          <br />
          需核对适用主体、产品范围和境外供应商资格。
        </p>
      )}
      {!held &&
        row.supplierPages?.map((s) => (
          <div key={s.url}>
            {s.listUrl && <p>{proof(s.listUrl, '核对已通过资格预审的供应商名单')}</p>}
            {s.contact && (
              <p>
                仅限{s.label}咨询 · {s.contact.email}
                <br />
                {s.contact.mx === 'FOUND' ? '域名有收件服务器，具体地址待核' : '邮箱收件能力待核'}。未确认采购决策权。
              </p>
            )}
          </div>
        ))}
      <PurchaseEvidence history={row.purchases} title="采购记录与来源" />
      {!held && <ContactEvidence row={row} />}
      {!!row.review?.missing.length && <p>待核实 · {row.review.missing.join('、')}</p>}
    </details>
  );
}

export function HistoricalBuyers({ traces, companyId }: { traces?: SupplyTrace[]; companyId: string }) {
  const [expanded, setExpanded] = useState(false);
  if (!traces?.length) return null;
  const active = traces
    .filter((t) => !t.stale)
    .flatMap((t) =>
      t.candidates.map((c) => ({
        key: (c.country ?? t.country) + '|' + (c.companyId || c.company.normalize('NFKC').trim().toLowerCase()),
        c,
      })),
    );
  const relevant = new Set(
    active.filter(({ c }) => c.opportunity && ['OPEN', 'RENEWAL', 'ALTERNATE'].includes(c.opportunity.stage)).map((r) => r.key),
  );
  const total = new Set(active.map((r) => r.key)).size;
  const trading = new Set(active.filter((r) => r.c.historyStatus === 'TRADE' && r.c.purchases?.rows.some(transaction)).map((r) => r.key))
    .size;
  return (
    <details className="historical-buyers daily-result" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>历史买方 · {total ? total + ' 家，其中 ' + trading + ' 家近三年有同产品签约或出运记录' : '查看查找范围和资料缺口'}</summary>
      {relevant.size > 0 && <p>{relevant.size} 家值得先核实询价、复购时间或备选供应商准入条件。展开公司查看依据。</p>}
      <p>历史记录用于了解谁买过、向谁买。当前需求、采购权限和联系意愿需另行确认。</p>
      {expanded &&
        traces.map((trace, i) => (
          <section key={trace.reportId + trace.country + i}>
            <div className="history-scope">
              <strong>
                {countryNameZh(trace.country)} · {trace.product}
              </strong>
              <span>
                {trace.stale ? '旧记录，待复查' : '核对于'} {trace.checkedAt.slice(0, 10)}
              </span>
            </div>
            {!trace.candidates.length && <p>在已查来源中还没找到匹配的买方。</p>}
            {trace.candidates.slice(0, 5).map((c) => (
              <BuyerHistory key={c.companyId || c.company} trace={trace} row={c} companyId={companyId} />
            ))}
            {trace.candidates.length > 5 && (
              <details>
                <summary>查看其余 {trace.candidates.length - 5} 家历史买方</summary>
                {trace.candidates.slice(5).map((c) => (
                  <BuyerHistory key={c.companyId || c.company} trace={trace} row={c} companyId={companyId} />
                ))}
              </details>
            )}
            {(trace.gaps.length > 0 || trace.sources.length > 0) && (
              <details>
                <summary>查看来源和未查全的项目</summary>
                {trace.gaps.map((g, k) => (
                  <p key={k}>{g}</p>
                ))}
                {trace.sources.map((s, k) => (
                  <p key={k}>{proof(s.url, s.title)}</p>
                ))}
              </details>
            )}
          </section>
        ))}
      <details className="history-import">
        <summary>如何补充自己的采购记录？</summary>
        <p>
          <a href={'data:text/csv;charset=utf-8,' + encodeURIComponent('\uFEFF' + importHeader + '\r\n')} download="采购历史.csv">
            下载空白表格
          </a>
          ，填入获授权的记录。在<Link to={'/library?' + new URLSearchParams({ company: companyId })}>资料库</Link>
          上传「采购历史.csv」，再复查对应市场报告。每轮读取最近 10 份符合条件的文件。
        </p>
        <p>每行一条，前八列必填。类型填合同或货运，日期用 YYYY-MM-DD，来源填公开 HTTPS 明细链接。金额和币种一起填或一起留空。</p>
      </details>
    </details>
  );
}

export function ContactEvidence({ row }: { row: SupplyCandidate }) {
  if (!row.assurance?.length && !row.directory?.length) return null;
  return (
    <>
      {!!row.directory?.length && (
        <details>
          <summary>Hunter 提供的待核采购人员 · {row.directory.length} 人</summary>
          <p>需另行确认在职情况、采购权限、邮箱归属和可投递性。</p>
          {row.directory.map((a) => {
            const check = row.directoryReviews?.find((r) => r.email === a.email);
            return (
              <p key={a.email}>
                {a.name} · {a.role}
                <br />
                {check?.status !== 'CONFLICT' && a.email + ' · '}
                {proof(a.source, '目录出处')} · 最近见于 {a.lastSeen}
                {check?.verification && (
                  <>
                    <br />
                    邮箱核验 ·{' '}
                    {
                      { VALID: '可投递性通过，未确认本人收信', INVALID: '地址无效，暂停使用', UNKNOWN: '尚无结论', RISKY: '存在风险' }[
                        check.verification.status
                      ]
                    }
                  </>
                )}
                {check && (
                  <>
                    <br />
                    {{ MATCH: '官网资料吻合', CONFLICT: '信息冲突，暂停使用', UNCONFIRMED: '官网未证实' }[check.status]} · {check.reason}
                    {check.urls.map((url, i) => (
                      <span key={url}>　{proof(url, '核对出处 ' + (i + 1))}</span>
                    ))}
                  </>
                )}
              </p>
            );
          })}
        </details>
      )}
      {row.assurance?.map((a, i) => (
        <p key={i}>
          <strong>
            {a.name} · {{ LISTED: '官网列名', CORROBORATED: '官网多页印证', CONFLICT: '任职信息冲突', UNVERIFIED: '在职待核' }[a.job]}
          </strong>
          {' · ' + a.role}
          <br />
          {a.email && a.email + ' · '}
          {{ UNKNOWN: '邮箱待核', DOMAIN: '仅域名可收信', REPLIED: '近期有可信来信', BOUNCED: '存在退信' }[a.mail]}
          <br />
          {a.verification && (
            <>
              Hunter · {a.verification.checkedAt.slice(0, 10)} ·{' '}
              {
                {
                  VALID: '可投递性核验通过，不保证送达',
                  INVALID: '地址无效',
                  UNKNOWN: '未得到明确结论',
                  RISKY: '接收所有地址或存在其他风险',
                }[a.verification.status]
              }
              <br />
            </>
          )}
          {a.reasons.join(' ')}{' '}
          {a.urls.map((url, k) => (
            <span key={url}>{proof(url, '任职依据 ' + (k + 1))}　</span>
          ))}
        </p>
      ))}
    </>
  );
}

export function CustomsEvidence({ markets, trial }: { markets?: CustomsMarket[]; trial?: string }) {
  if (!markets?.length) return null;
  const current = new Date();
  return (
    <details className="customs-evidence">
      <summary>
        月度进口与海关统计 · HS {markets[0]?.hsCode}
        {trial ? '（试查）' : ''}
      </summary>
      <p>用于了解市场规模和近期变化。国家进口量不能证明某家企业有采购意愿。出口镜像与进口分开看，缺失月份不按零计算。</p>
      {markets.map((m) => (
        <section key={m.country}>
          <strong>{countryNameZh(m.country)}</strong> · 核对于 {m.checkedAt.slice(0, 10)}
          {m.series.map((s, i) => {
            const latest = s.months.at(-1);
            if (!latest) return null;
            const age =
              (current.getUTCFullYear() - Number(latest.month.slice(0, 4))) * 12 +
              current.getUTCMonth() +
              1 -
              Number(latest.month.slice(5));
            const lastYear = s.months.find((r) => r.month === String(Number(latest.month.slice(0, 4)) - 1) + latest.month.slice(4));
            return (
              <div key={i}>
                <p>
                  {proof(s.url, s.source)}
                  {age > 6 && ' · 仅作历史参考'}
                </p>
                <strong>
                  {latest.month} · {number(latest.usd)} 美元
                </strong>
                {latest.kg !== undefined && ' · ' + number(latest.kg) + ' 千克'}
                {lastYear && lastYear.usd > 0 && ' · 金额同比 ' + number((latest.usd / lastYear.usd - 1) * 100) + '%'}
                <details>
                  <summary>查看 {s.months.length} 个月的数据</summary>
                  {[...s.months].reverse().map((r) => (
                    <p key={r.month}>
                      {r.month}　{number(r.usd)} 美元{r.kg !== undefined && ' · ' + number(r.kg) + ' 千克'}
                    </p>
                  ))}
                </details>
              </div>
            );
          })}
          {m.gaps.map((g) => (
            <p key={g}>{g}</p>
          ))}
        </section>
      ))}
    </details>
  );
}
