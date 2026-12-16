import { CommercialEvidence } from '../components/CommercialEvidence';
import { DecisionChainEvidence } from '../components/DecisionChainEvidence';
import { buyerStage, buyerStages, buyerNext, type BuyerStage } from '@firefly/shared';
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
const annual = (r: PurchaseRecord) => r.period === 'YEAR';
const transaction = (r: PurchaseRecord) => r.origin !== 'DOCUMENT' && !r.period && r.kind !== 'AWARD' && r.scope === 'PRODUCT';
const dateOf = (r: PurchaseRecord) => (month(r) ? r.date.slice(0, 7) : r.date);
export function PurchaseEvidence({ history, title }: { history?: PurchaseHistory; title: string }) {
  const [expanded, setExpanded] = useState(false);
  if (!history || (!history.rows.length && !history.gaps.length)) return null;
  const cycle = history.cycle;
  const months = new Set(history.rows.filter(month).map(dateOf)).size;
  const years = new Set(history.rows.filter(annual).map(dateOf)).size;
  const orders = history.rows.filter((r) => r.orderLine && r.origin === 'PUBLIC');
  const poKey = (r: PurchaseRecord) => JSON.stringify([r.country, r.buyerId, r.orderLine?.unitCode, r.orderLine?.number]);
  const parties = new Map<string, Set<string>>();
  for (const order of orders) {
    const ids = parties.get(order.supplier) ?? new Set<string>();
    ids.add(poKey(order));
    parties.set(order.supplier, ids);
  }
  const individual = history.rows.filter((r) => !r.period).length;
  return (
    <details className="purchase-history" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>
        {title}
        {!!individual && ' · ' + individual + ' 条记录'}
        {!!years && ' · 年度进口商名录 ' + years + ' 年'}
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
      {expanded && orders.length > 0 && (
        <p>
          公开采购单共 {new Set(orders.map(poKey)).size} 单、{orders.length} 行。按订单数优先核实供货渠道{' '}
          {Array.from(parties)
            .sort((a, b) => b[1].size - a[1].size)
            .slice(0, 3)
            .map(([name, ids]) => name + '（' + ids.size + ' 单）')
            .join('、')}
          。明细可能包含配件或服务，先核规格，再查渠道是否对外采购。
        </p>
      )}
      {expanded &&
        history.rows.map((r, i) => (
          <p key={i}>
            <strong>
              {dateOf(r)} ·{' '}
              {r.orderLine
                ? '公开采购单行 · ' + r.orderLine.number + ' / ' + r.orderLine.line
                : annual(r)
                  ? '年度进口商名录'
                  : month(r)
                    ? '进口月份'
                    : r.contractBasis
                      ? '企业采购协议 · 下单及履约待核'
                      : kind[r.kind]}{' '}
              · {r.scope === 'PRODUCT' && !r.period ? '产品相关' : '品类参考'}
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
            {!r.period &&
              (r.kind === 'AWARD' ? ' · 中标方 ' : r.origin === 'LICENSED' ? ' · 发货方 ' : ' · 供货方 ') + (r.supplier || '未披露')}
            <br />
            {r.product}
            {r.orderLine && (
              <span>
                <br />
                {r.orderLine.department} {r.orderLine.unitCode} · 登记日期，金额按行披露，非合同总额或实付。
                {r.orderLine.unitPrice !== undefined ? '单价 USD ' + r.orderLine.unitPrice : ''}
                {r.orderLine.reportedCount !== undefined ? ' 披露数量 ' + r.orderLine.reportedCount + '（单位未列）' : ''}
              </span>
            )}
            {r.laterDisclosure && (
              <span> · {proof(r.laterDisclosure.url, r.laterDisclosure.filed + ' 双方后续变更披露')}，需核对协议现状</span>
            )}
            {r.projectContact && (
              <span>
                <br />
                原合同项目经办 · {r.projectContact.name} {r.projectContact.email} · 仅核对项目，域名有 MX，非在职或营销授权依据
              </span>
            )}
            {r.contractEnd && <span> · 公告合同到期日 {r.contractEnd}，续约情况待核</span>}
            {!r.period && r.quantity !== undefined && r.unit && ' · ' + r.quantity + ' ' + r.unit}
            {!r.period && r.amount !== undefined && r.currency && ' · ' + r.currency + ' ' + number(r.amount)}
            {!r.period && r.supplierId && (
              <>
                <br />
                {r.kind === 'AWARD' ? '中标方' : '供货方'}编号 · {r.supplierId}
              </>
            )}
            {r.hsCode && ' · ' + (month(r) ? '税号 ' : 'HS ') + r.hsCode}
            <br />
            {proof(
              r.url,
              annual(r)
                ? '核对年度名录'
                : month(r)
                  ? '核对月度名录'
                  : r.origin === 'LICENSED'
                    ? '登录授权平台按编号核对 · ' + r.ref
                    : '核对原文 · ' + r.ref,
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

const levels = {
  WEBSITE: '官网采购线索',
  TRADE: '已签约或出运',
  AWARD: '仅有授标',
  CATEGORY: '仅品类相关',
  SUPPLEMENT: '用户补充，待核实',
};
const relation = { CUSTOMER: '已有客户', SUPPLY: '已在供应链中', PROJECT: '已在采购项目中' };
const importHeader = '记录类型,采购方国家,日期,买方,卖方,产品名称,单据编号,来源链接,买方登记号,卖方登记号,HS编码,金额,币种,数量,单位';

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
  if (row.priority === 'HOLD' || item?.stage === 'HOLD') return null;
  const entry = <CommercialEvidence entry={row.commercialEntry} />;
  if (!item) return entry;
  return (
    <>
      {entry}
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
    </>
  );
}

function ReviewEvidence({ r }: { r: NonNullable<SupplyCandidate['sourcingReview']> }) {
  const e = r.evidence;
  return (
    <div>
      {' '}
      {!r.sellerReady && (
        <p>
          <strong>仅作研究</strong> · 企业画像缺少该产品或用途依据，暂缓开发。
        </p>
      )}
      <p>
        <strong>{{ PAUSE: '暂缓', INQUIRY: '核对询价', RENEWAL: '复查续采', ENTRY: '核对准入', RESEARCH: '继续调查' }[r.route]}</strong> ·{' '}
        {r.reason} {r.source && proof(r.source, '依据')}
      </p>
      <p>
        {r.question}
        {r.reviewAt && ' · 内部复核日 ' + r.reviewAt}
      </p>
      {r.route !== 'PAUSE' && (
        <details>
          <summary>
            决策和收件证据 · {e.listed} 人列名，{e.replied} 个地址有同址回复
          </summary>
          <p>
            具名地址 {e.namedEmails} 个，技术核验通过 {e.technical} 个。本次需求{e.current ? '已发现' : '待核'}，本次签批权
            {e.approval ? '有依据' : '待核'}。
          </p>
          {!!r.missing.length && <p>待补依据 · {r.missing.join('、')}</p>}
          {r.website && proof(r.website, '核对同名企业官网')}
        </details>
      )}
    </div>
  );
}
function ImportEvidence({ review: r }: { review: NonNullable<SupplyTrace['importReviews']>[number] }) {
  return (
    <>
      <p>
        {r.shipments} 条提单 · {r.dates.length} 个到港日{r.previous ? ' · 其中 ' + r.previous + ' 条仅见于往期' : ''}
      </p>
      {r.lanes
        .filter((l) => l.gapDays)
        .map((l) => (
          <p key={l.shipper + l.description}>
            {l.shipper} · {l.description} · 最近两次相隔 {l.gapDays} 天。
            {l.intervalDays ? '观察间隔约 ' + l.intervalDays + ' 天，仅供内部复核。' : '尚不足以预测复购。'}
          </p>
        ))}
      <ReviewEvidence r={r} />
    </>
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
          {' · ' + buyerStages[buyerStage(row, !!trace.stale)]}
          {held ? ' · 暂缓' : row.priority === 'CHECK_FIRST' ? ' · 优先核实' : ''}
        </span>
      </summary>
      <p>
        <strong>{buyerStages[buyerStage(row, !!trace.stale)]}</strong> · {buyerNext(row, !!trace.stale)}
      </p>
      {row.reason && <p>{row.reason}</p>}
      {!held && row.identityChecked && row.website && row.siteSource && (
        <p>
          {proof(row.website, '核对企业官网')} · 发现来源为{row.siteSource}
          {row.siteCheckedAt && ' · 官网核于 ' + row.siteCheckedAt.slice(0, 10)}
        </p>
      )}
      {!held && row.buyerLink && (
        <div>
          <p>
            <strong>
              {
                {
                  INQUIRY: '本人询价',
                  RFQ: '在期采购',
                  TRADE: '历史交易',
                  IMPORT_LIST: '进口品类匹配',
                  SOURCING: '官网外采说明',
                  ENTRY: '供应商准入',
                  NONE: '尚无采购依据',
                }[row.buyerLink.evidence]
              }
            </strong>
            {row.buyerLink.evidenceUrl && <> · {proof(row.buyerLink.evidenceUrl, '查看原始依据')}</>} · {row.buyerLink.note}
          </p>
          {!!row.buyerLink.team?.length && (
            <details>
              <summary>采购团队 · {row.buyerLink.team.length} 个具名渠道，职责及项目权限待核</summary>
              {row.buyerLink.team.map((m) => (
                <p key={m.email}>
                  {proof(m.sourceUrl, m.name)} · {m.role} ·{' '}
                  {m.verification && ['RISKY', 'INVALID'].includes(m.verification.status) ? (
                    '地址风险，暂停使用'
                  ) : (
                    <>
                      {m.email} ·{' '}
                      {m.verification?.status === 'VALID'
                        ? '通过技术核验，尚未确认本人收件'
                        : m.verification?.status === 'UNKNOWN'
                          ? '可达性待核'
                          : '仅域名有 MX'}
                    </>
                  )}
                </p>
              ))}
            </details>
          )}
          {row.buyerLink.people.map((person, i) => (
            <p key={i}>
              {proof(person.sourceUrl, person.name)} · {person.role} · {person.email && person.email + ' · '}
              {
                {
                  NO_ADDRESS: '缺少具名邮箱',
                  DOMAIN: '仅确认收件域名',
                  CHECKED: '通过技术检查，尚无本人来信',
                  REPLIED: '收到可信来信',
                  RISK: '渠道有冲突或风险',
                }[person.mail]
              }
            </p>
          ))}
        </div>
      )}
      {!held &&
        row.sourcing?.signals.slice(0, 4).map((s, i) => (
          <p key={i}>
            {proof(s.url, '核对采购原文')} · {s.excerpt}
          </p>
        ))}
      {row.companyId && <p>企业编号 · {row.companyId}</p>}
      {suppliers(rows)}
      {!held && !!row.upstream?.length && (
        <details>
          <summary>
            沿供货商查上游 · {row.upstream.length} 家供货原名，{row.upstream.filter((s) => s.research.length).length} 家有待核资料
          </summary>
          <p>先核对下游买了什么，再查供货企业是否自己采购。收货可能由代理完成，无法据此确认成交、新订单或更换供方。</p>
          {row.upstream.map((s) => (
            <details key={s.supplier}>
              <summary>
                {s.supplier} · {s.orders} 单 / {s.lines} 行 · {s.lastDate}
                {s.research.length ? ' · 有待核资料' : ''}
              </summary>
              <p>
                {proof(s.example.url, '下游单据 ' + s.example.ref)} · {s.example.product}
              </p>
              {s.research.map((a) => (
                <div key={a.source}>
                  <p>
                    {proof(a.source, a.subject)} · {a.match === 'NAME_ONLY' ? '仅同名，核对登记号' : '与供货原名不同，核对法人关系'} · 查于{' '}
                    {a.checkedAt.slice(0, 10)}
                  </p>
                  {a.bills?.map((b) => (
                    <p key={b.master + '/' + b.house}>
                      {b.arrival} 到港 · {b.commodity} · 发货方 {b.shipper || '未披露'} · 主单 {b.master}
                      {b.house ? ' / 分单 ' + b.house : ''}
                    </p>
                  ))}
                  {a.staff?.map((r) => (
                    <p key={r.name}>
                      {r.name} · {r.role} · 页面列名，需核实在职及品类权限
                      {r.email
                        ? ' · ' +
                          r.email +
                          (r.receiptAt
                            ? '（' + r.receiptAt.slice(0, 10) + ' 有同址同线程回复，需核实本人）'
                            : '（仅域名有收件路由，邮箱待核）')
                        : ''}
                    </p>
                  ))}
                </div>
              ))}
              <Link
                className="rg-btn rg-btn-sm"
                to={conversationUrl(companyId)}
                state={{
                  prefill:
                    context +
                    '。请沿供货商「' +
                    s.supplier +
                    '」复核其自己的采购、准入渠道、品类负责人和收件证据。先核对法人，列出公开原文及缺口，未经确认不启动监测、不联系客户。',
                }}
              >
                请助手查这家供货商
              </Link>
            </details>
          ))}
        </details>
      )}
      {!held && <OpportunityEvidence row={row} />}
      {!held && row.sourcingReview && <ReviewEvidence r={row.sourcingReview} />}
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
                '请核对该买方的原始交易、现供关系、准入要求、采购周期和选型、评审、签批职责。' +
                context +
                '。区分签约、出运、授标、进口月份及待核资料。结合已有往来，说明是否有新的采购需求、谁负责，还缺什么依据。只核查，不发信。',
            }}
          >
            请助手核对这家买方
          </Link>
          {row.identityChecked && row.website && proof(row.website, '核对企业官网')}
        </div>
      )}
      {!held && <DecisionChainEvidence chain={row.decisionChain} />}
      {!held && !!row.supplierPages?.length && (
        <p>
          采购与供应商资料 ·{' '}
          {row.supplierPages.map((s) => (
            <span key={s.url}>
              {s.origin === 'WEBSITE' ? '官网' : '公告所列网站'} · {proof(s.url, s.label)}　
            </span>
          ))}
          <br />
          需核对适用主体、产品范围和境外供应商资格。采购条款本身不能证明当前有订单。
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
  const [stage, choose] = useState<BuyerStage | ''>('');
  if (!traces?.length) return null;
  const counts = new Map<BuyerStage, number>();
  const filtered = traces
    .map((t) => ({
      ...t,
      candidates: t.candidates.filter((c) => {
        const k = buyerStage(c, !!t.stale);
        counts.set(k, (counts.get(k) ?? 0) + 1);
        return !stage || stage === k;
      }),
    }))
    .filter((t) => !stage || t.candidates.length);
  const active = traces
    .filter((t) => !t.stale)
    .flatMap((t) =>
      t.candidates.map((c) => ({
        key: (c.country ?? t.country) + '|' + (c.companyId || c.company.normalize('NFKC').trim().toLowerCase()),
        c,
      })),
    );
  const qualified = new Set(active.filter(({ c }) => c.priority !== 'HOLD' && c.commercialEntry?.qualified).map((r) => r.key)).size;
  const windows = new Set(active.flatMap(({ c }) => c.commercialEntry?.windows?.map((v) => v.noticeId) ?? [])).size;
  const relevant = new Set(
    active
      .filter(
        ({ c }) =>
          c.sourcingReview?.sellerReady !== false &&
          c.sourcingReview?.route !== 'PAUSE' &&
          c.opportunity &&
          ['OPEN', 'RENEWAL', 'ALTERNATE'].includes(c.opportunity.stage),
      )
      .map((r) => r.key),
  );
  const total = new Set(active.map((r) => r.key)).size;
  const linked = active.filter(({ c }) => c.priority !== 'HOLD' && c.buyerLink);
  const people = new Set(linked.filter(({ c }) => c.buyerLink?.people.length).map((r) => r.key)).size;
  const emails = new Set(linked.flatMap(({ c }) => c.buyerLink?.people.flatMap((p) => (p.email ? [p.email] : [])) ?? [])).size;
  const matched = new Set(linked.filter(({ c }) => c.decisionChain?.audit?.matched).map((r) => r.key)).size;
  const ready = new Set(linked.filter(({ c }) => c.buyerLink?.contactable).map((r) => r.key)).size;
  const imports = new Set(traces.flatMap((t) => (t.stale ? [] : (t.importLeads ?? []).map((a) => a.subject)))).size;
  const trading = new Set(active.filter((r) => r.c.historyStatus === 'TRADE' && r.c.purchases?.rows.some(transaction)).map((r) => r.key))
    .size;
  return (
    <details className="historical-buyers daily-result" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>
        历史买方 · {total ? total + ' 家，其中 ' + trading + ' 家近三年有同产品签约或出运记录' : '查看查找范围和资料缺口'}
        {imports ? ' · 另有 ' + imports + ' 个进口收货原名待核' : ''}
      </summary>
      {active.some(({ c }) => c.commercialEntry) && (
        <p>
          通过选品、市场、需求和联络核对的买方 {qualified} 家。
          {windows > 0 && '另有 ' + windows + ' 个同一采购方的在期项目，尚未确认历史企业参与本期。'}
        </p>
      )}
      {linked.length > 0 && (
        <p>
          官网列出采购负责人的有 {people} 家，找到 {emails} 个具名工作邮箱。当前需求、负责人和本人来信均匹配的有 {ready}{' '}
          家，其中本次询价、签批授权及原收件人回复均匹配的有 {matched} 家。联系前仍需确认授权。
        </p>
      )}
      {relevant.size > 0 && <p>{relevant.size} 家值得先核实询价、复购时间或备选供应商准入条件。展开公司查看依据。</p>}
      <p>
        历史记录用于了解谁买过、向谁买。进口名录只说明品类，官网准入不代表在采。可在对话中指定买方全名和官网，让助手持续核对采购需求与负责人。
      </p>
      <label>
        按推进阶段筛选{' '}
        <select value={stage} onChange={(e) => choose(e.target.value as BuyerStage | '')}>
          <option value="">全部记录</option>
          {Object.entries(buyerStages).map(([k, v]) => (
            <option key={k} value={k}>
              {v}（{counts.get(k as BuyerStage) ?? 0}）
            </option>
          ))}
        </select>
      </label>
      <p>阶段按产品和市场分别判断。首联需核对项目权限和授权，技术核验无法证明本人收件。</p>
      {!filtered.length && <p>此阶段暂无记录。</p>}
      {expanded &&
        filtered.map((trace, i) => (
          <section key={trace.reportId + trace.country + i}>
            <div className="history-scope">
              <strong>
                {countryNameZh(trace.country)} · {trace.product}
              </strong>
              <span>
                {trace.stale ? '旧记录，待复查' : '核对于'} {trace.checkedAt.slice(0, 10)}
              </span>
            </div>
            {!trace.stale && !!trace.siteProgress?.total && (
              <p>
                官网轮查已尝试 {trace.siteProgress.attempted} / {trace.siteProgress.total} 家，本轮选中 {trace.siteProgress.selected}{' '}
                家、核实 {trace.siteProgress.verified} 家。
                {trace.siteProgress.total > trace.siteProgress.attempted ? '下轮优先查未处理的企业。' : '下一轮将重新检查较早的结果。'}
              </p>
            )}
            {!stage && !trace.stale && !!trace.importLeads?.length && (
              <details>
                <summary>独立进口线索 · {new Set(trace.importLeads.map((a) => a.subject)).size} 个收货原名</summary>
                <p>仅货物描述与品类相符。单独核对规格、收货主体和新需求，不与下列采购单合并。</p>
                {trace.importLeads.map((a, i) => (
                  <div key={a.subject + a.source}>
                    <strong>{a.subject}</strong> · {proof(a.source, '查提单来源')} · {a.retained ? '本轮未重现，往期核于' : '查于'}{' '}
                    {a.checkedAt.slice(0, 10)}
                    {trace.importLeads?.findIndex((b) => b.subject === a.subject) === i &&
                      trace.importReviews?.filter((r) => r.subject === a.subject).map((r) => <ImportEvidence key={r.subject} review={r} />)}
                    {a.bills.map((b) => (
                      <p key={b.master + '/' + b.house}>
                        {b.arrival} · {b.commodity}{' '}
                        {b.observedAt && b.observedAt !== a.checkedAt && '（往期核于 ' + b.observedAt.slice(0, 10) + '）'} · 发货方{' '}
                        {b.shipper || '未披露'} · 主单 {b.master} {b.house ? ' / 分单 ' + b.house : ''}
                      </p>
                    ))}
                    <Link
                      className="rg-btn rg-btn-sm"
                      to={conversationUrl(companyId)}
                      state={{
                        prefill:
                          '报告 ' +
                          trace.reportId +
                          '，独立收货线索「' +
                          a.subject +
                          '」。请核对其是否有「' +
                          trace.product +
                          '」外采需求、在职品类负责人、在用供应商和准入方式。只核查，不联系。',
                      }}
                    >
                      核对这家收货企业
                    </Link>
                  </div>
                ))}
              </details>
            )}
            {!trace.candidates.length && <p>已查采购单中还没找到匹配的买方。</p>}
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
