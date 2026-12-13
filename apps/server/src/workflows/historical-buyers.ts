import { checkMailDomains, publicSubpage, parsePurchaseImport, type SafeWebsiteSourceFetcher } from '@firefly/domain';
import type { Principal, ProcurementClue, ProcurementWatch, PurchaseRecord, SupplyCandidate, SupplyTrace } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import type { WebsiteSourceFetcherLike } from '../routes/sources.js';
import { historyOf, type PurchaseSource } from './purchase-history.js';
import { inspectCompany } from './supply-chain.js';
import type { ProcurementReader } from './procurement-evidence.js';

const key = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const ref = (r: PurchaseRecord) => [r.kind, key(r.ref), key(r.buyer)].join('|');
const recent = (r: PurchaseRecord) => Date.parse(r.date) >= Date.now() - 1096 * 86400000;
const rank = { TRADE: 0, AWARD: 1, CATEGORY: 2, SUPPLEMENT: 3 };
type Scope = ProcurementWatch & { purchaseSources?: PurchaseSource[] };
type Batch = { country: string; rows: PurchaseRecord[]; gaps: string[]; checkedAt: string };

export async function readBuyerHistory(
  repo: Repository,
  p: Principal,
  companyId: string,
  state: Scope,
  keywords: Record<string, string>,
  hsCode: string,
  trade?: ProcurementReader,
): Promise<Batch[]> {
  const round = state.historyRound ?? 0;
  const selected = new Set(
    Array.from({ length: Math.min(4, state.countries.length) }, (_, i) => state.countries[(round * 4 + i) % state.countries.length]),
  );
  const documents = await repo.listPurchaseDocuments(p, companyId);
  return Promise.all(
    state.countries.map(async (country) => {
      const scope = { country, product: state.product, keyword: keywords[country] ?? '', hsCode };
      const old = state.history?.find((t) => t.country === country && t.product === state.product);
      const gaps: string[] = [];
      const requested = state.licensedMarkets?.includes(country);
      const licensed =
        requested && trade?.inspectLicensed && trade.licensedFor?.(p.tenantId)
          ? trade
              .inspectLicensed({ ...scope, signal: AbortSignal.timeout(21000) })
              .catch(() => ({ rows: [], gaps: ['授权交易查询失败，未影响公开来源'] }))
          : undefined;
      if (requested && !licensed) gaps.push('商业交易查询未启用，需检查企业授权');
      let rows: PurchaseRecord[] = [];
      if (!selected.has(country)) gaps.push('本轮未轮到该市场');
      else if (trade?.inspectHistoricalBuyers) {
        try {
          const result = await trade.inspectHistoricalBuyers({ ...scope, signal: AbortSignal.timeout(26000) });
          rows = result.rows.filter((r) => r.origin === 'PUBLIC' && r.country === country);
          gaps.push(...result.gaps);
          // Follow official awards back to the buyer's signed contracts, never submitting uploaded names.
          if (country === 'BR' && trade.inspectBuyerTransactions) {
            const buyers = [
              ...new Map(rows.filter((r) => r.buyerId && r.kind === 'AWARD' && recent(r)).map((r) => [r.buyerId, r])).values(),
            ];
            const extra = await Promise.all(
              buyers.slice(0, 4).map(async (buyer) => {
                const result = await trade.inspectBuyerTransactions!({
                  ...scope,
                  company: buyer.buyer,
                  companyId: buyer.buyerId,
                  signal: AbortSignal.timeout(18000),
                }).catch(() => ({ rows: [], gaps: ['合同查询暂不可用'] }));
                gaps.push(...result.gaps);
                return result.rows
                  .filter(
                    (r) =>
                      r.country === country &&
                      r.origin === 'PUBLIC' &&
                      r.kind === 'CONTRACT' &&
                      key(r.buyer) === key(buyer.buyer) &&
                      (!r.buyerId || r.buyerId === buyer.buyerId),
                  )
                  .map((r) => ({ ...r, buyerId: buyer.buyerId }));
              }),
            );
            rows.push(...extra.flat());
          }
        } catch {
          gaps.push('历史买方来源暂不可用');
        }
      } else gaps.push('未启用公开历史买方查询');
      if (licensed) {
        const result = await licensed;
        const extra = result.rows.filter(
          (r) =>
            r.origin === 'LICENSED' &&
            r.kind === 'SHIPMENT' &&
            !r.period &&
            r.country === country &&
            (!r.hsCode || !hsCode || r.hsCode.startsWith(hsCode)),
        );
        rows.push(...extra.map((r) => ({ ...r, queryHs: hsCode })));
        gaps.push(...result.gaps);
        if (!extra.length) gaps.push('本次未取得可核实的授权运输记录');
      }
      const observed = new Date().toISOString();
      rows = rows.map((r) => ({ ...r, lastObserved: observed }));
      const seen = new Set(rows.map(ref));
      const retained =
        old?.candidates
          .flatMap((c) => c.purchases?.rows ?? [])
          .filter(
            (r) =>
              r.origin !== 'DOCUMENT' &&
              !seen.has(ref(r)) &&
              (r.origin === 'LICENSED' ? r.queryHs === hsCode : !r.hsCode || r.hsCode.slice(0, 6) === hsCode),
          ) ?? [];
      const checkedAt = rows.length || !retained.length ? observed : old!.checkedAt;
      if (retained.length) gaps.push('含往期交易或授标记录，本轮未重新核实，需核对原文');
      rows.push(...retained.map((r) => ({ ...r, lastObserved: r.lastObserved ?? old!.checkedAt })));
      for (const doc of documents) {
        const imported = parsePurchaseImport(doc.text, scope);
        rows.push(...imported.rows.map((r) => ({ ...r, sourceName: doc.title })));
        gaps.push(...imported.gaps.map((g) => doc.title + ' · ' + g));
      }
      for (const { companyId: buyerId, ...r } of state.purchaseSources ?? [])
        if (r.country === country && (!r.hsCode || !hsCode || r.hsCode.startsWith(hsCode)))
          rows.push({ ...r, buyerId, scope: 'CATEGORY', origin: 'DOCUMENT' });
      return { country, rows, gaps: [...new Set(gaps)], checkedAt };
    }),
  );
}

export function groupBuyers(batch: Batch, state: ProcurementWatch, supply: SupplyTrace[], live: ProcurementClue[]): SupplyTrace {
  const { country, checkedAt } = batch;
  const t: SupplyTrace = {
    basis: 'HISTORY',
    country,
    checkedAt,
    product: state.product,
    reportId: state.reportId,
    buyer: '',
    candidates: [],
    demands: [],
    sources: [],
    gaps: [...batch.gaps],
  };
  const local = supply.filter((s) => !s.stale && s.country === country && s.product === state.product);
  const candidates = local.flatMap((s) => s.candidates.filter((c) => !c.country || c.country === country));
  const byName = new Map<string, PurchaseRecord[]>(),
    names = new Map<string, Set<string>>();
  const official = new Set(batch.rows.filter((r) => r.origin !== 'DOCUMENT').map(ref));
  for (const row of batch.rows) {
    const name = key(row.buyer);
    if (!name || row.country !== country || (row.origin === 'DOCUMENT' && official.has(ref(row)))) continue;
    if (row.buyerId) {
      if (row.buyerId === row.supplierId) continue;
      if (!names.has(row.buyerId)) names.set(row.buyerId, new Set());
      names.get(row.buyerId)!.add(name);
    }
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name)!.push(row);
  }
  for (const [name, rows] of byName) {
    const ids = new Set(rows.flatMap((r) => (r.buyerId ? [r.buyerId] : [])));
    const id = [...ids][0],
      company = rows[0]!.buyer;
    const same = candidates.filter((c) => key(c.company) === name || (id && c.companyId === id));
    if (
      ids.size > 1 ||
      (id && names.get(id)!.size > 1) ||
      same.some((c) => key(c.company) !== name || (id && c.companyId && id !== c.companyId))
    ) {
      t.gaps.push(company + ' · 名称和登记号无法唯一对应，已暂缓归并');
      continue;
    }
    const purchases = historyOf(rows, company, country, []);
    if (!purchases.rows.length) {
      t.gaps.push(company + ' · 记录无效或有冲突');
      continue;
    }
    const verified = purchases.rows.filter((r) => r.origin !== 'DOCUMENT');
    const last = verified
      .map((r) => r.lastObserved ?? checkedAt)
      .sort()
      .at(-1);
    if (last) purchases.checkedAt = last;
    const unconfirmed = !!last && Date.now() - Date.parse(last) > 7 * 86400000;
    const product = verified.filter((r) => r.scope === 'PRODUCT' && recent(r));
    const historyStatus = product.some((r) => r.kind !== 'AWARD')
      ? 'TRADE'
      : product.length
        ? 'AWARD'
        : verified.length
          ? 'CATEGORY'
          : 'SUPPLEMENT';
    const freight = product.some((r) => r.origin === 'LICENSED') && product.every((r) => r.origin === 'LICENSED' || r.kind === 'AWARD');
    const sellers = new Set(product.map((r) => key(r.supplier)).filter(Boolean));
    const reason = {
      TRADE: freight ? '有同产品授权运输记录，收货方可能是代理' : '近三年有对应产品的签约或出运记录',
      AWARD: '近三年有对应产品授标，签约及交付待核',
      CATEGORY: verified.some(recent) ? '仅匹配品类，具体规格待核' : '仅有三年前的旧记录',
      SUPPLEMENT: '补充资料尚未核对原始单据',
    }[historyStatus];
    const next = unconfirmed
      ? '重新检查历史来源，核对企业近况'
      : historyStatus === 'AWARD'
        ? '核实是否签约、供货期限和下次招标条件'
        : sellers.size > 1
          ? '核对分包、分批供货和第二供应商准入条件'
          : sellers.size
            ? '查现有合同到期日、续约和备选供应商准入条件'
            : historyStatus === 'SUPPLEMENT'
              ? '核实原单、买卖双方和产品规格'
              : '查近期明细、产品规格和实际供应商';
    const match = same.find((c) => c.identityChecked && c.priority !== 'HOLD' && c.companyId && c.companyId === id);
    const c: SupplyCandidate = {
      country,
      company,
      companyId: id,
      purchases,
      historyStatus,
      knownVia: live.some((n) => n.country === country && key(n.buyer) === name) ? 'PROJECT' : same.length ? 'SUPPLY' : undefined,
      reason: reason + (sellers.size ? '，涉及 ' + sellers.size + (freight ? ' 家发货或中标企业' : ' 家供货方') : ''),
      next,
      priority: unconfirmed || (verified.length && !verified.some(recent)) ? 'HOLD' : product.length ? 'CHECK_FIRST' : 'CHECK',
      evidence: [],
      identityChecked: !!match,
      website: match?.website,
      findings: structuredClone(match?.findings ?? []),
      assurance: structuredClone(match?.assurance),
    };
    if (product.length && !unconfirmed) {
      const notices = live.filter(
        (n) =>
          n.country === country &&
          key(n.buyer) === name &&
          n.noticeId &&
          n.product === state.product &&
          n.stage === 'deadline' &&
          !n.pendingReview &&
          n.bidScope === 'INTERNATIONAL' &&
          n.deadline > new Date().toISOString().slice(0, 10) &&
          ['TED', 'UK', 'PNCP', 'WORLD_BANK', 'COMPRAS_BR'].includes(n.provider ?? '') &&
          /^https:\/\//.test(n.url),
      );
      if (notices.length)
        c.sourcing = {
          signals: notices.map((n) => ({
            origin: 'NOTICE',
            kind: 'RFQ',
            scope: 'PRODUCT',
            url: n.url,
            excerpt: n.title,
            checkedAt: n.checked,
            published: n.published,
            deadline: n.deadline,
          })),
          gaps: [],
          checked: notices.map((n) => n.url),
        };
    }
    t.candidates.push(c);
  }
  t.candidates.sort(
    (a, b) =>
      Number(a.priority === 'HOLD') - Number(b.priority === 'HOLD') ||
      rank[a.historyStatus!] - rank[b.historyStatus!] ||
      b.purchases!.rows[0]!.date.localeCompare(a.purchases!.rows[0]!.date),
  );
  if (t.candidates.length > 60) {
    t.candidates.length = 60;
    t.gaps.push('每个市场仅保留前 60 家，请缩小产品范围');
  }
  t.sources = t.candidates
    .flatMap((c) => c.purchases!.rows.filter((r) => r.origin === 'PUBLIC').map((r) => ({ url: r.url, title: r.ref })))
    .slice(0, 30);
  t.gaps = [...new Set(t.gaps)].slice(0, 30);
  return t;
}

export async function checkBuyerSites(
  repo: Repository,
  p: Principal,
  companyId: string,
  traces: SupplyTrace[],
  reader?: WebsiteSourceFetcherLike,
) {
  if (!reader) return;
  const sites = new Map();
  const tasks = traces.flatMap((t) =>
    t.candidates
      .filter(
        (c) =>
          !c.identityChecked &&
          c.priority === 'CHECK_FIRST' &&
          c.purchases?.rows.some((r) => r.origin === 'PUBLIC' && r.scope === 'PRODUCT'),
      )
      .map((c) => ({ t, c })),
  );
  await Promise.all(
    tasks.slice(0, 4).map(async ({ t, c }) => {
      const next = c.next;
      await Promise.all([
        inspectCompany(repo, p, companyId, t, c, reader, sites).catch(() => t.gaps.push(c.company + ' · 官网未能核实')),
        supplierPages(c, reader)
          .then((pages) => {
            if (pages.length) c.supplierPages = pages;
          })
          .catch(() => undefined),
      ]);
      if (c.priority !== 'HOLD') c.next = next + (c.supplierPages?.length ? '，核对公告所列网站的准入要求' : '');
    }),
  );
}

export function historyDiff(before: SupplyTrace[], after: SupplyTrace[]): ProcurementWatch['changes'] {
  const changes: ProcurementWatch['changes'] = [];
  for (const t of after)
    for (const c of t.candidates) {
      if (c.priority === 'HOLD') continue;
      const old = before
        .find((s) => s.country === t.country)
        ?.candidates.find((o) => key(o.company) === key(c.company) && o.companyId === c.companyId);
      const fingerprint = (r: PurchaseRecord) =>
        [ref(r), key(r.supplier), r.date, r.amount, r.currency, r.origin, r.scope, key(r.product)].join('|');
      const seen = new Set(old?.purchases?.rows.map(fingerprint));
      const added = c.purchases?.rows.find((r) => recent(r) && !seen.has(fingerprint(r)));
      if (!added) {
        const help = c.supplierPages?.find(
          (page) =>
            page.contact && !old?.supplierPages?.some((prior) => prior.url === page.url && prior.contact?.email === page.contact?.email),
        );
        if (help)
          changes.push({
            kind: 'CONTACT',
            country: t.country,
            title: c.company,
            date: t.checkedAt.slice(0, 10),
            url: help.url,
            note: '新发现' + help.label + '咨询入口，仅供核实准入要求，不代表具备采购决定权。',
          });
        continue;
      }
      changes.push({
        kind: 'SUPPLY',
        country: t.country,
        title: c.company,
        date: t.checkedAt.slice(0, 10),
        url: added.url,
        note: (old ? '历史采购有更新。' : '发现历史买方线索。') + c.reason + '。请先核实当前需求。',
      });
    }
  return changes.slice(0, 8);
}

// A public tender may point to a parent company's supplier site. Keep this route separate from identity and email verification.
export async function supplierPages(c: SupplyCandidate, reader: Pick<SafeWebsiteSourceFetcher, 'fetch'>) {
  const urls = new Set(
    c.purchases?.rows.flatMap((r) => (r.origin === 'PUBLIC' && r.website && r.scope === 'PRODUCT' && recent(r) ? [r.website] : [])),
  );
  if (urls.size !== 1) return [];
  const root = URL.parse([...urls][0]!);
  if (!root || !publicSubpage(root.href, root)) return [];
  const signal = AbortSignal.timeout(11000);
  const home = await reader.fetch(root.href, signal, { allowPdf: true });
  if (!publicSubpage(home.canonicalUrl, root)) return [];
  const classify = (text: string) => {
    const s = key(text.normalize('NFKD').replace(/\p{M}/gu, ''));
    if (/pre qualificacao de fornecedores|(?:supplier|vendor) pre ?qualification|供应商预审|供应商资格/.test(s)) return '资格预审';
    if (
      /cadastro de fornecedores|(?:supplier|vendor) (?:registration|onboarding)|become a supplier|dang ky nha cung cap|供应商注册|供应商准入|供应商登记/.test(
        s,
      )
    )
      return '供应商登记';
  };
  const links = new Map<string, URL>();
  for (const link of home.links ?? []) {
    const label = classify(link.label),
      url = publicSubpage(link.url, root);
    if (label && url && !links.has(label) && !/\.(zip|pdf|xlsx?|docx?)$/i.test(url.pathname)) links.set(label, url);
  }
  const pages = await Promise.all(
    [...links].map(async ([label, url]) => {
      try {
        const page = await reader.fetch(url.href, signal, { publicParent: root.href, supplierHelp: true });
        const checked = publicSubpage(page.canonicalUrl, root);
        if (!checked || classify(page.title) !== label || page.text.length < 100) return [];
        const checkedAt = new Date().toISOString();
        const item: NonNullable<SupplyCandidate['supplierPages']>[number] = { url: checked.href, label, checkedAt };
        const help = page.supplierHelp?.length === 1 ? page.supplierHelp[0] : undefined;
        if (help && help.email.split('@')[1] === checked.hostname.replace(/^www\./, '')) {
          item.contact = {
            kind: 'PUBLIC_INBOX',
            role: label + '咨询',
            purpose: 'PROJECT_ONLY',
            email: help.email,
            sourceUrl: checked.href,
            sourceExcerpt: help.excerpt,
            anchorUrl: root.href,
            countryCode: c.country ?? '',
            checkedAt,
          };
          await checkMailDomains([item.contact]);
        }
        for (const link of page.links ?? []) {
          const doc = publicSubpage(link.url, root);
          if (
            doc &&
            /\.pdf$/i.test(doc.pathname) &&
            /lista de fornecedores (?:pr[eé][ -])?qualificados|approved (?:supplier|vendor) list|合格供应商名录/iu.test(link.label)
          ) {
            item.listUrl = doc.href;
            break;
          }
        }
        return [item];
      } catch {
        return [];
      }
    }),
  );
  return pages.flat();
}
