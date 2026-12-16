import { researchStaff } from './procurement-directory.js';
import { inspectDisclosures } from './procurement-audit.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  vietnamArchiveLinks,
  registrationWarning,
  inspectSourcing,
  checkMailDomains,
  publicSubpage,
  parsePurchaseImport,
  type SafeWebsiteSourceFetcher,
} from '@firefly/domain';
import type { Principal, ProcurementClue, ProcurementWatch, PurchaseRecord, SupplyCandidate, SupplyTrace } from '@firefly/shared';
import { domainKey } from '../db/customer-intake.js';
import type { Repository } from '../db/types.js';
import type { WebsiteSourceFetcherLike } from '../routes/sources.js';
import { contractWindows, historyOf, type PurchaseSource } from './purchase-history.js';
import { researchRoutes, relatedCodes } from './buyer-decision-chain.js';
import { inspectCompany, routeSuppliers } from './supply-chain.js';
import type { ProcurementReader } from './procurement-evidence.js';

const key = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const ref = (r: PurchaseRecord) => [r.kind, key(r.ref), key(r.buyer)].join('|');
const recent = (r: PurchaseRecord) => Date.parse(r.date) >= Date.now() - 1096 * 86400000;
// Keep a small, rotating cohort of directory-addressable institutions alongside
// recurring commercial importers. Never let a name pattern establish affiliation.
const directoryCandidate = (c: SupplyCandidate) =>
  c.purchases?.rows.some((r) => r.origin === 'PUBLIC' && r.period) &&
  /\b(?:university|universit[äey]|college|hospital|institute|institut|universidad|universidade|academy|research centre|laboratory)\b|大学|医院|研究院/iu.test(
    c.company,
  );
const rank = { WEBSITE: 4, TRADE: 0, AWARD: 1, CATEGORY: 2, SUPPLEMENT: 3 };
const previewText = z
  .string()
  .trim()
  .min(2)
  .max(200)
  .regex(/^[^<>@\r\n]+$/u);
const sourcePage = z
  .url({ protocol: /^https$/ })
  .max(540)
  .refine((raw) => {
    const u = URL.parse(raw);
    return (
      !!u &&
      !!publicSubpage(raw, u) &&
      u.pathname !== '/' &&
      !u.hash &&
      /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) &&
      !/\.(?:invalid|internal|local|test|example|localhost)$/i.test(u.hostname)
    );
  });
const tradePreview = z
  .object({
    supplier: previewText,
    product: previewText,
    source: sourcePage,
    corroboration: sourcePage.optional(),
    originCountry: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    quantity: z.number().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    unit: z
      .string()
      .regex(/^[\p{L}][\p{L}\d ./·²³-]{0,29}$/u)
      .optional(),
    observedOn: z.iso.date().refine((s) => s <= new Date().toISOString().slice(0, 10)),
  })
  .strict()
  .refine(
    (r) => !!r.quantity === !!r.unit && (!r.corroboration || domainKey(r.corroboration) !== domainKey(r.source)),
    '数量与单位必须成对，交叉来源需不同网站',
  );
export const buyerSiteInput = z
  .object({
    country: z.string().regex(/^[A-Z]{2}$/),
    company: z
      .string()
      .trim()
      .min(3)
      .max(240)
      .regex(/^[^<>@\r\n]+$/)
      .refine((s) => key(s).length >= 3),
    website: z
      .url({ protocol: /^https$/ })
      .max(540)
      .refine((s) => {
        const u = URL.parse(s);
        return (
          !!u &&
          !u.hash &&
          !!publicSubpage(s, u) &&
          /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) &&
          !/\.(invalid|internal|local|test|example|localhost)$/i.test(u.hostname)
        );
      }),
    proofPages: z
      .array(sourcePage)
      .max(3)
      .optional()
      .describe('仅采购方官网公开的合同、出运或采购授权原文，最多三页。系统回读正文，不能填推断的姓名或授权。'),
    receiptSamples: z
      .array(
        z
          .object({
            consignee: previewText,
            date: z.iso.date(),
            hsCode: z.string().regex(/^\d{6,12}$/),
            observedOn: z.iso.date(),
            source: sourcePage,
          })
          .strict()
          .refine((s) => s.date <= s.observedOn && s.observedOn <= new Date().toISOString().slice(0, 10)),
      )
      .max(8)
      .optional()
      .describe('公开贸易数据中的具名收货样本，必须含收货方、原始日期、税号和公开出处，不据此补全订单'),
    tradePreview: tradePreview
      .optional()
      .describe('仅限已回读的公开进口预览。observedOn 是查阅日，不是成交日。只供核实供货关系，不进入交易与预测。'),
    ukCompanyNumber: z
      .string()
      .regex(/^(?:\d{8}|[A-Z]{2}\d{6})$/)
      .optional(),
    ukTraderId: z
      .string()
      .regex(/^[1-9]\d{0,11}$/)
      .optional(),
  })
  .strict()
  .refine(
    (s) =>
      s.receiptSamples?.every((r) => key(r.consignee).replace(/\blimited$/, 'ltd') === key(s.company).replace(/\blimited$/, 'ltd')) ?? true,
    '收货方名称不一致',
  )
  .refine((s) => s.proofPages?.every((url) => !!publicSubpage(url, new URL(s.website))) ?? true, '原文需在买方官网')
  .refine((s) => !s.tradePreview || key(s.tradePreview.supplier) !== key(s.company), '买卖双方不能相同')
  .refine((s) => !s.ukCompanyNumber || s.country === 'GB', 'Companies House 编号仅适用于英国企业')
  .refine((s) => !s.ukTraderId || s.country === 'GB', 'HMRC 编号仅适用于英国企业');
type BuyerSite = z.infer<typeof buyerSiteInput>;
type Scope = ProcurementWatch & { buyerSites?: BuyerSite[]; purchaseSources?: PurchaseSource[] };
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
      const traders =
        state.buyerSites?.flatMap((s) =>
          s.country === country && s.ukTraderId ? [{ company: s.company, ukTraderId: s.ukTraderId }] : [],
        ) ?? [];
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
          const result = await trade.inspectHistoricalBuyers({
            ...scope,
            ...(traders.length ? { traders } : {}),
            signal: AbortSignal.timeout(26000),
          });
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

export function groupBuyers(batch: Batch, state: Scope, supply: SupplyTrace[], live: ProcurementClue[], deferLimit = false): SupplyTrace {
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
  const local = supply.filter((s) => !s.stale && s.reportId === state.reportId && s.country === country && s.product === state.product);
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
      TRADE: product.every((r) => r.contractBasis)
        ? '有双方签署的企业采购协议，实际订单、交付与现行条款待核'
        : freight
          ? '有同产品授权运输记录，收货方可能是代理'
          : '近三年有对应产品的签约或出运记录',
      AWARD: '近三年有对应产品授标，签约及交付待核',
      CATEGORY: verified.some((r) => r.orderLine)
        ? '官方公开采购单有 ' + verified.filter((r) => r.orderLine).length + ' 条品类相关明细，具体规格与当前需求待核'
        : verified.some((r) => r.period === 'YEAR')
          ? '官方年度进口商名录有该品类记录，未披露单笔交易'
          : verified.some((r) => r.period === 'MONTH')
            ? '该品类有 ' +
              new Set(verified.filter((r) => r.period === 'MONTH').map((r) => r.date)).size +
              ' 个进口月份，规格及当前需求待核'
            : verified.some(recent)
              ? '仅匹配品类，具体规格待核'
              : '仅有三年前的旧记录',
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
          n.reportId === state.reportId &&
          (!match?.website || !n.buyerWebsite || domainKey(match.website) === domainKey(n.buyerWebsite)) &&
          n.stage === 'deadline' &&
          !n.pendingReview &&
          !n.reviewReasons?.length &&
          n.bidScope === 'INTERNATIONAL' &&
          n.deadline > new Date().toISOString().slice(0, 10) &&
          ['TED', 'UK', 'PNCP', 'WORLD_BANK', 'COMPRAS_BR'].includes(n.provider ?? '') &&
          /^https:\/\//.test(n.url),
      );
      if (notices.length)
        c.sourcing = {
          signals: notices.map((n) => ({
            origin: 'NOTICE',
            buyerWebsite: n.websiteChecked ? n.buyerWebsite : undefined,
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
  const targeted = new Set(state.buyerSites?.filter((s) => s.country === country).map((s) => key(s.company)));
  t.candidates.sort(
    (a, b) =>
      Number(targeted.has(key(b.company))) - Number(targeted.has(key(a.company))) ||
      Number(a.priority === 'HOLD') - Number(b.priority === 'HOLD') ||
      rank[a.historyStatus!] - rank[b.historyStatus!] ||
      (b.purchases?.rows.length ?? 0) - (a.purchases?.rows.length ?? 0) ||
      b.purchases!.rows[0]!.date.localeCompare(a.purchases!.rows[0]!.date),
  );
  if (deferLimit && t.candidates.length > 60) {
    const extra = t.candidates.filter((c) => c.priority === 'CHECK' && directoryCandidate(c)).slice(0, 4);
    const index = t.candidates.findIndex((c) => c.priority === 'CHECK' && !targeted.has(key(c.company)));
    if (index >= 0)
      t.candidates.splice(
        index,
        t.candidates.length - index,
        ...extra.filter((c) => !targeted.has(key(c.company))),
        ...t.candidates.slice(index).filter((c) => !extra.includes(c)),
      );
  }
  if (!deferLimit) limitBuyers(t);
  return t;
}

// Apply the cap after looking up saved domains, so a known importer late in the
// alphabetical directory does not become an unrelated website-only result.
function limitBuyers(t: SupplyTrace) {
  if (t.candidates.length > 60) {
    t.candidates.length = 60;
    t.gaps.push('当前展示最多 60 家历史买方，官网轮查覆盖完整候选名单');
  }
  t.sources = t.candidates
    .flatMap((c) => (c.purchases?.rows ?? []).filter((r) => r.origin === 'PUBLIC').map((r) => ({ url: r.url, title: r.ref })))
    .slice(0, 30);
  t.gaps = [...new Set(t.gaps)].slice(0, 30);
}

// A Canadian annual listing has no registry ID. Carry only the same
// official row (legal name, year, HS and normalized address fingerprint).
function sameListing(c: SupplyCandidate, old: SupplyCandidate) {
  if (c.companyId || old.companyId) return !!c.companyId && c.companyId === old.companyId;
  const listing = (v: SupplyCandidate) =>
    v.purchases?.rows.filter((r) => r.origin === 'PUBLIC' && r.country === 'CA' && r.period === 'YEAR') ?? [];
  const a = listing(c),
    b = listing(old);
  return (
    a.length === 1 &&
    b.length === 1 &&
    !!a[0]!.sourceName?.startsWith('ISED · ') &&
    a[0]!.ref === b[0]!.ref &&
    a[0]!.sourceName === b[0]!.sourceName &&
    a[0]!.buyer === b[0]!.buyer
  );
}
// The public market feed is capped per commodity. Only expand a verified buyer
// with an identifier already returned by HMRC, never an address or an uploaded name.
export async function expandTrader(
  c: SupplyCandidate,
  t: SupplyTrace,
  evidence: PurchaseRecord[],
  hsCode?: string,
  read?: ProcurementReader['inspectTraderHistory'],
) {
  if (
    !read ||
    !hsCode ||
    !/^\d{6}$/.test(hsCode) ||
    t.stale ||
    t.country !== 'GB' ||
    c.country !== 'GB' ||
    c.priority === 'HOLD' ||
    !c.identityChecked ||
    !c.website ||
    !c.purchases ||
    !/^HMRC-[1-9]\d{0,11}$/.test(c.companyId ?? '')
  )
    return;
  const id = c.companyId!;
  const valid = (r: PurchaseRecord) =>
    r.origin === 'PUBLIC' &&
    r.period === 'MONTH' &&
    r.kind === 'SHIPMENT' &&
    r.scope === 'CATEGORY' &&
    r.country === 'GB' &&
    r.buyerId === id &&
    key(r.buyer) === key(c.company) &&
    r.hsCode?.length === 8 &&
    r.hsCode.startsWith(hsCode) &&
    r.ref === [id, r.hsCode, r.date.replace('-', '')].join('-') &&
    r.url.startsWith('https://api.uktradeinfo.com/Import?') &&
    !r.supplier &&
    !r.supplierId &&
    r.amount === undefined &&
    !r.currency;
  if (
    !evidence.some(valid) ||
    evidence.some(
      (r) => valid(r) && (!r.lastObserved || r.lastObserved === t.checkedAt) && r.url.includes('TraderId%20eq%20' + id.slice(5) + '%20'),
    )
  )
    return;
  const detail = await read({
    country: 'GB',
    hsCode,
    company: c.company,
    ukTraderId: id.slice(5),
    signal: AbortSignal.timeout(17000),
  }).catch(() => ({ rows: [], gaps: ['定向名录暂不可用'] }));
  const observed = new Date().toISOString();
  const extra = detail.rows
    .filter((r) => valid(r) && /^20\d\d-(?:0[1-9]|1[0-2])$/.test(r.date) && r.date < observed.slice(0, 7))
    .map((r) => ({ ...r, lastObserved: observed }));
  const prior = c.purchases;
  const gaps = [...prior.gaps, ...detail.gaps];
  if (!extra.length) {
    prior.gaps = [...new Set([...gaps, '本轮未取得定向明细，保留原始名录'])];
    return;
  }
  c.purchases = historyOf([...prior.rows, ...extra], c.company, 'GB', gaps);
  if (c.historyStatus === 'CATEGORY') {
    const count = new Set(c.purchases.rows.filter(valid).map((r) => r.date)).size;
    c.reason = '该品类有 ' + count + ' 个进口月份，规格及当前需求待核';
  }
}
export type SiteQueue = Record<string, number>;
export async function checkBuyerSites(
  repo: Repository,
  p: Principal,
  companyId: string,
  traces: SupplyTrace[],
  reader?: WebsiteSourceFetcherLike,
  options: {
    previous?: SupplyTrace[];
    queue?: SiteQueue;
    hsCode?: string;
    preferred?: string[];
    traderHistory?: ProcurementReader['inspectTraderHistory'];
    lookup?: ProcurementReader['discoverSites'];
    deep?: boolean;
    sites: BuyerSite[];
    keywords: Record<string, string>;
    round: number;
    live: ProcurementClue[];
  } = {
    sites: [],
    keywords: {},
    round: 0,
    live: [],
  },
) {
  if (!reader || !traces.length) return;
  const sites = new Map();
  const conflicts = new Set<SupplyCandidate>();
  const customers = (await repo.listCustomers(p, companyId)).filter(
    (c) =>
      c.tenantId === p.tenantId &&
      c.companyId === companyId &&
      c.domain &&
      ['ACTIVE', 'READY_FOR_OUTREACH'].includes(c.status) &&
      c.profile['dataStatus'] !== 'CURATED_DEMO' &&
      c.profile['sourceType'] !== 'EXERCISE',
  );
  const researchOnly = new Set<SupplyCandidate>();
  const tasks: { t: SupplyTrace; c: SupplyCandidate; urls: string[]; pinned: boolean; standalone: boolean }[] = [];
  for (const t of traces) {
    if (t.stale) continue;
    const sources = options.sites.filter((s) => s.country === t.country);
    const targets = new Set(sources.map((s) => key(s.company)));
    // A named importer is a research target. No fabricated purchase row, registration or identity.
    const imports = new Set(t.importLeads?.map((a) => key(a.subject)));
    for (const a of t.importLeads ?? []) {
      if (t.candidates.some((c) => key(c.company) === key(a.subject))) continue;
      const research: SupplyCandidate = {
        company: a.subject,
        country: t.country,
        priority: 'CHECK',
        historyStatus: 'WEBSITE',
        identityChecked: false,
        evidence: [],
        findings: [],
        reason: '公开收货样本，待核实实际采购主体和用途',
        next: '核对收货方、签约买方和采购职责',
      };
      researchOnly.add(research);
      t.candidates.push(research);
    }
    const publicNames = new Set(
      t.candidates.filter((b) => b.purchases?.rows.some((r) => r.origin === 'PUBLIC')).map((b) => key(b.company)),
    );
    for (const c of customers) {
      if (c.countryCode !== t.country || (!publicNames.has(key(c.legalName)) && !imports.has(key(c.legalName)))) continue;
      const pinned = sources.find((s) => key(s.company) === key(c.legalName));
      if (pinned && domainKey(pinned.website) === domainKey(c.domain)) continue;
      const candidate = buyerSiteInput.safeParse({
        country: c.countryCode,
        company: c.legalName,
        website: 'https://' + domainKey(c.domain) + '/',
      });
      if (candidate.success) sources.push(candidate.data);
    }
    const selected = await repo
      .searchDiscoveryLeads(p, companyId, {
        countryCode: t.country,
        product: t.product,
        reportId: t.reportId,
        limit: 60,
        activeWithTotal: true,
      })
      .catch(() => []);
    for (const { lead, modelMode } of selected) {
      if (
        modelMode !== 'live' ||
        lead.tenantId !== p.tenantId ||
        lead.countryCode !== t.country ||
        !lead.domain ||
        lead.status === 'REJECTED' ||
        lead.profile['dataStatus'] === 'CURATED_DEMO'
      )
        continue;
      for (const e of lead.evidence) {
        if (!e.verifiedAt || e.evidenceType !== 'ENTITY_IDENTITY' || domainKey(e.sourceUrl) !== domainKey(lead.domain)) continue;
        const entry = buyerSiteInput.safeParse({ country: t.country, company: lead.legalName, website: e.sourceUrl });
        if (entry.success) sources.push(entry.data);
      }
    }
    for (const n of options.live) {
      if (
        n.country === t.country &&
        n.product === t.product &&
        n.reportId === t.reportId &&
        n.websiteChecked &&
        n.buyerWebsite &&
        n.stage === 'deadline' &&
        !n.reviewReasons?.length &&
        !n.pendingReview &&
        n.bidScope !== 'DOMESTIC' &&
        !!n.noticeId &&
        ['UK', 'TED', 'PNCP', 'WORLD_BANK', 'COMPRAS_BR'].includes(n.provider ?? '') &&
        n.deadline > new Date().toISOString().slice(0, 10) &&
        !!key(n.buyer)
      )
        sources.push({ country: n.country, company: n.buyer, website: n.buyerWebsite });
    }

    const named = new Map<string, BuyerSite[]>();
    for (const source of sources) {
      const name = key(source.company);
      if (!named.has(name)) named.set(name, []);
      named.get(name)!.push(source);
    }
    const subjects = new Map(t.candidates.map((c) => [key(c.company), c]));
    for (const [name, links] of named) {
      const known = subjects.get(name);
      const c = known ?? {
        company: links[0]!.company,
        country: t.country,
        priority: 'CHECK' as const,
        historyStatus: 'WEBSITE' as const,
        identityChecked: false,
        evidence: [],
        findings: [],
        reason: '公开采购官网，交易和当前需求待核',
        next: '核实名录、采购品类与供应商准入',
      };
      if (c.priority === 'HOLD') continue;
      const hosts = new Set(links.map((s) => domainKey(s.website)));
      const ids = new Set(links.flatMap((s) => (s.ukTraderId ? ['HMRC-' + s.ukTraderId] : [])));
      if (known?.companyId) ids.add(known.companyId);
      if (known?.website) hosts.add(domainKey(known.website));
      const locations = new Set(known?.purchases?.rows.filter((r) => r.period === 'YEAR').map((r) => r.sourceName));
      if (
        hosts.size !== 1 ||
        ids.size > 1 ||
        locations.size > 1 ||
        t.gaps.some((g) => g.includes('名称和登记号') && key(g.split(' · ')[0] ?? '') === name)
      ) {
        if (known) {
          conflicts.add(known);
          known.priority = 'HOLD';
          known.next = '核对同名企业登记号、地址和官网';
        }
        t.gaps.push(c.company + ' · 官网或进口商编号冲突，暂不关联');
        continue;
      }
      tasks.push({ t, c, urls: [...new Set(links.map((l) => l.website))], pinned: targets.has(name), standalone: !known });
    }
    for (const c of t.candidates) {
      if (c.priority === 'HOLD' || c.identityChecked || named.has(key(c.company))) continue;
      if (
        imports.has(key(c.company)) ||
        c.purchases?.rows.some((r) => r.origin === 'PUBLIC' && (r.scope === 'PRODUCT' || r.period || r.orderLine) && recent(r))
      )
        tasks.push({ t, c, urls: [], pinned: false, standalone: false });
    }
  }
  // 仅决定同等条件下先看哪家官网，名称重合不能升级采购证据。
  const weights = new Map<SupplyCandidate, number>();
  for (const { t, c } of tasks) {
    const words = options.keywords[t.country] || t.product;
    // 具体品类描述优先于单纯企业名命中，不向买方添加产品级采购证明。
    const matches = Math.max(
      0,
      ...(c.purchases?.rows ?? []).map((r) =>
        r.origin === 'PUBLIC' && r.scope === 'CATEGORY' && r.period === 'MONTH'
          ? buyerNameRelevance(r.product.split(/\b(?:excl|excluding|except)\b/i)[0]!, words)
          : 0,
      ),
    );
    weights.set(c, 2 * matches + buyerNameRelevance(c.company, words));
  }
  const relevance = ({ c }: (typeof tasks)[number]) => weights.get(c) ?? 0;
  const pinned = tasks.filter((s) => s.pinned);
  const queue = tasks
    .filter((s) => !s.pinned)
    .sort(
      (a, b) =>
        Number(!!b.urls.length) - Number(!!a.urls.length) ||
        Number(b.c.priority === 'CHECK_FIRST') - Number(a.c.priority === 'CHECK_FIRST') ||
        Number(!!b.c.purchases?.rows.some((r) => r.website)) - Number(!!a.c.purchases?.rows.some((r) => r.website)) ||
        relevance(b) - relevance(a) ||
        (b.c.purchases?.rows.length ?? 0) - (a.c.purchases?.rows.length ?? 0),
    );
  if (options.lookup) {
    const mix = queue.filter((v) => !v.urls.length && v.c.priority === 'CHECK' && directoryCandidate(v.c));
    let insert = queue.findIndex((v) => !v.urls.length && v.c.priority === 'CHECK');
    for (const item of mix) {
      queue.splice(queue.indexOf(item), 1);
      queue.splice(Math.min(insert, queue.length), 0, item);
      insert += 4;
    }
  }

  // The UI window is not the research queue. Persist only scoped hashes and
  // round numbers. A changed registration, market or product is a new target.
  const ledger = options.queue ?? {};
  const hashes = new Map(
    tasks.map((v) => [
      v.c,
      createHash('sha256')
        .update(
          JSON.stringify([
            p.tenantId,
            companyId,
            v.t.reportId,
            v.t.country,
            v.t.product,
            options.hsCode ?? '',
            key(v.c.company),
            v.c.companyId ?? v.c.purchases?.rows.find((r) => r.period === 'YEAR')?.ref ?? '',
          ]),
        )
        .digest('hex')
        .slice(0, 32),
    ]),
  );
  const last = (c: SupplyCandidate) => ledger[hashes.get(c)!] ?? 0;
  const preferred = new Set(
    options.previous?.flatMap((t) =>
      t.candidates
        .filter((c) => c.findings.some((f) => f.email && options.preferred?.includes(f.email.toLowerCase())))
        .map((c) => [t.reportId, t.country, key(c.company), c.companyId].join('|')),
    ),
  );
  const order = (v: (typeof tasks)[number]) =>
    Number(preferred.has([v.t.reportId, v.t.country, key(v.c.company), v.c.companyId].join('|')));
  const byAge = (a: (typeof tasks)[number], b: (typeof tasks)[number]) => last(a.c) - last(b.c);
  pinned.sort(byAge);
  queue.sort(byAge);
  if (!options.queue && queue.length) queue.push(...queue.splice(0, (options.round * Math.max(1, 4 - pinned.length)) % queue.length));
  // Reserve a slot for unvisited buyers even with all four pinned.
  const slots = queue.length && pinned.length >= 4 ? 3 : 4;
  const ordered = [...pinned.slice(0, slots), ...queue, ...pinned.slice(slots)].sort((a, b) => order(b) - order(a));
  const picked = ordered.slice(0, 4);
  for (const v of picked) ledger[hashes.get(v.c)!] = options.round + 1;
  const pickedSet = new Set(picked.map((v) => v.c));
  const namedSet = new Set(tasks.filter((v) => v.urls.length).map((v) => v.c));
  for (const t of traces) {
    if (t.stale) continue;
    const batch = tasks.filter((v) => v.t === t);
    t.siteProgress = {
      total: batch.length,
      attempted: batch.filter((v) => last(v.c) > 0).length,
      selected: batch.filter((v) => pickedSet.has(v.c)).length,
      verified: 0,
    };
    const previous = options.previous?.find((v) => v.country === t.country && v.product === t.product && v.reportId === t.reportId);
    const good = new Set(
      previous?.candidates
        .filter((c) => c.identityChecked && c.siteCheckedAt && Date.now() - Date.parse(c.siteCheckedAt) < 7 * 86400000)
        .map((c) => key(c.company)),
    );
    const priority = (c: SupplyCandidate) =>
      conflicts.has(c) && conflicts.size <= 56
        ? 0
        : pickedSet.has(c)
          ? 1
          : c.priority === 'HOLD'
            ? 7
            : good.has(key(c.company))
              ? 2
              : c.priority === 'CHECK_FIRST'
                ? 3
                : namedSet.has(c)
                  ? 4
                  : last(c)
                    ? 6
                    : 5;
    if (t.candidates.length > 60) t.candidates.sort((a, b) => priority(a) - priority(b));
    if (t.candidates.every((c) => c.purchases) || t.importLeads?.length) limitBuyers(t);
  }
  if (tasks.length > picked.length)
    for (const t of traces)
      if (tasks.some((x) => x.t === t && !picked.includes(x))) t.gaps.push('每轮最多核实四家企业的采购官网，优先核对指定企业');
  await Promise.all(
    picked.map(async ({ t, c, urls, standalone }) => {
      const next = c.next;
      const evidence =
        c.purchases?.rows.filter(
          (r) =>
            r.origin === 'PUBLIC' &&
            r.country === t.country &&
            key(r.buyer) === key(c.company) &&
            recent(r) &&
            (!r.lastObserved || Date.now() - Date.parse(r.lastObserved) <= 7 * 86400000),
        ) ?? [];
      const locations = new Set(evidence.filter((r) => r.period === 'YEAR').map((r) => r.sourceName));
      if (locations.size > 1) {
        c.priority = 'HOLD';
        c.next = '年度名录同名多地，先核实主体';
        return;
      }
      const verifiedAnnouncement = options.live.find(
        (n) =>
          n.websiteChecked &&
          n.reportId === t.reportId &&
          n.buyerWebsite &&
          urls.includes(n.buyerWebsite) &&
          n.country === t.country &&
          n.product === t.product &&
          key(n.buyer) === key(c.company) &&
          n.stage === 'deadline' &&
          !n.pendingReview &&
          !n.reviewReasons?.length &&
          n.bidScope !== 'DOMESTIC',
      );
      const importer = t.importLeads?.find((a) => a.subject === c.company);
      if (((!urls.length && (evidence.length || importer)) || (verifiedAnnouncement && options.deep)) && options.lookup) {
        const found = await options
          .lookup({
            company: verifiedAnnouncement?.buyer ?? importer?.subject ?? evidence[0]!.buyer,
            country: t.country,
            official: verifiedAnnouncement?.buyerWebsite ?? evidence.find((r) => r.website)?.website,
            deep: !!options.deep,
            signal: AbortSignal.timeout(12000),
          })
          .catch(() => ({ urls: [], source: undefined, gap: '公开官网检索不可用' }));
        for (const website of found.urls.slice(0, 3)) {
          if (buyerSiteInput.safeParse({ company: c.company, country: t.country, website }).success) urls.push(website);
        }
        if (!urls.length && found.gap) t.gaps.push(c.company + ' · ' + found.gap);
        if (urls.length) c.siteSource = verifiedAnnouncement ? '采购公告' : found.source;
      }
      await inspectCompany(repo, p, companyId, t, c, reader, sites, urls).catch(() => t.gaps.push(c.company + ' · 官网未能核实'));
      if (c.priority === 'HOLD') return;
      // 先核对名录买方的官网，再查供应商入口。另保留正式公告所列集团网站的独立通道。
      const numbers = options.sites
        .filter((s) => s.country === t.country && key(s.company) === key(c.company) && domainKey(s.website) === domainKey(c.website))
        .flatMap((s) => (s.ukCompanyNumber ? [s.ukCompanyNumber] : []));
      const pinned = options.sites.filter(
        (s) =>
          s.country === t.country &&
          key(s.company) === key(c.company) &&
          domainKey(s.website) === domainKey(c.website) &&
          (!s.ukTraderId || c.companyId === 'HMRC-' + s.ukTraderId),
      );
      delete c.buyerDisclosures;
      const disclosures = inspectDisclosures(c, t.product, reader, pinned.length === 1 ? (pinned[0]?.proofPages ?? []) : [], t.gaps).catch(
        () => undefined,
      );
      const access = supplierPages(c, reader, true, numbers, pinned[0]?.proofPages?.length ? undefined : t).catch(() => []);
      const detail = expandTrader(c, t, evidence, options.hsCode, options.traderHistory);
      if (c.identityChecked && c.website) {
        c.siteCheckedAt = new Date().toISOString();
        const project = evidence
          .filter(
            (row) =>
              row.projectContact &&
              row.kind === 'CONTRACT' &&
              row.website &&
              domainKey(row.website) === domainKey(c.website) &&
              row.projectContact.email.split('@')[1] === domainKey(c.website),
          )
          .map((row) => ({
            kind: 'ROLE_EMAIL' as const,
            purpose: 'PROJECT_ONLY' as const,
            authority: 'PROJECT_CONTACT' as const,
            checkedAt: t.checkedAt,
            sourceUrl: row.url,
            anchorUrl: row.url,
            countryCode: t.country,
            sourceExcerpt: row.product,
            email: row.projectContact!.email,
          }));
        if (project.length) {
          const checks: import('@firefly/shared').ProcurementFinding[] = project;
          await checkMailDomains(checks);
          for (const row of evidence)
            if (row.projectContact)
              row.projectContact.mx = checks.find((f) => f.sourceUrl === row.url && f.email === row.projectContact?.email)?.mx;
        }
        if (c.sourcing)
          c.sourcing.signals = c.sourcing.signals.filter(
            (s) => s.origin !== 'NOTICE' || !s.buyerWebsite || domainKey(s.buyerWebsite) === domainKey(c.website!),
          );
        const found = await inspectSourcing(reader, {
          hints: urls,
          website: c.website,
          company: c.company,
          country: t.country,
          product: t.product,
          keyword: options.keywords[t.country] ?? '',
          signal: AbortSignal.timeout(13000),
        }).catch(() => null);
        if (found) c.sourcing = { ...found, signals: [...(c.sourcing?.signals ?? []), ...found.signals] };
        const notice = options.live.find(
          (n) =>
            n.country === t.country &&
            n.product === t.product &&
            n.reportId === t.reportId &&
            n.noticeId &&
            ['TED', 'UK', 'WORLD_BANK', 'COMPRAS_BR', 'PNCP'].includes(n.provider ?? '') &&
            /^https:\/\//.test(n.url) &&
            key(n.buyer) === key(c.company) &&
            n.stage === 'deadline' &&
            !n.pendingReview &&
            !n.reviewReasons?.length &&
            n.bidScope !== 'DOMESTIC' &&
            n.websiteChecked &&
            n.buyerWebsite &&
            domainKey(n.buyerWebsite) === domainKey(c.website) &&
            n.deadline > new Date().toISOString().slice(0, 10),
        );
        if (notice) {
          if (standalone) c.reason = '采购公告与官网主体一致，采购范围与投标资格仍需复核';
          const s = (c.sourcing ??= { signals: [], checked: [], gaps: [] });
          if (!s.signals.some((x) => x.url === notice.url))
            s.signals.push({
              origin: 'NOTICE',
              buyerWebsite: notice.buyerWebsite,
              kind: 'RFQ',
              scope: 'PRODUCT',
              url: notice.url,
              excerpt: notice.title,
              checkedAt: notice.checked,
              published: notice.published,
              deadline: notice.deadline,
            });
        }
        if (
          standalone &&
          (c.assurance?.length || c.sourcing?.signals.length || (await access).length || c.findings.some((f) => f.kind === 'PORTAL'))
        ) {
          t.candidates.push(c);
          t.sources.push({ url: c.website, title: c.company });
        }
      }
      await Promise.all([detail, disclosures]);
      if (c.identityChecked) c.relatedCodes = relatedCodes(c, options.keywords[t.country] ?? '');
      const pages: NonNullable<SupplyCandidate['supplierPages']> = await access;
      await researchStaff(c, reader).catch(() => t.gaps.push(c.company + ' · 采购岗位名录暂未核实'));
      for (const signal of c.sourcing?.signals ?? []) {
        if (
          signal.origin !== 'WEBSITE' ||
          signal.kind !== 'SUPPLIER_ENTRY' ||
          !c.identityChecked ||
          !c.website ||
          domainKey(signal.url) !== domainKey(c.website) ||
          pages.some((p) => p.url === signal.url)
        )
          continue;
        pages.push({
          origin: 'WEBSITE',
          label: signal.registrationWarning ? '供应商入口（页面有暂停或限制提示，需核实开放状态）' : '供应商入口',
          url: signal.url,
          checkedAt: signal.checkedAt,
        });
      }
      if (pages.length) c.supplierPages = pages;
      c.next = next + (pages.length ? '，核对采购条款与准入范围' : '');
    }),
  );
  // Rotation must not lose independently verified directories on the very next day.
  // Never carry a contact after a failed refresh, a changed registration or a hold.
  for (const t of traces)
    if (t.siteProgress) t.siteProgress.verified = picked.filter((v) => v.t === t && v.c.identityChecked && v.c.priority !== 'HOLD').length;
  const visited = new Set(picked.map((item) => item.c));
  for (const t of traces) {
    const prev = options.previous?.find((s) => s.reportId === t.reportId && s.country === t.country && s.product === t.product && !s.stale);
    if (!prev || t.stale) continue;
    for (const c of t.candidates) {
      if (c.identityChecked || visited.has(c) || c.priority === 'HOLD') continue;
      const original = t.importLeads?.some(
        (a) =>
          a.subject === c.company &&
          prev.importLeads?.some((b) => b.subject === a.subject && b.source === a.source && b.keyword === a.keyword),
      );
      const old = prev.candidates.find(
        (o) =>
          key(o.company) === key(c.company) &&
          (sameListing(c, o) ||
            (original &&
              o.company === c.company &&
              o.historyStatus === 'WEBSITE' &&
              c.historyStatus === 'WEBSITE' &&
              !o.companyId &&
              !c.companyId)),
      );
      if (
        !old?.identityChecked ||
        !old.website ||
        old.priority === 'HOLD' ||
        !old.siteCheckedAt ||
        !(Date.parse(old.siteCheckedAt) <= Date.now() && Date.parse(old.siteCheckedAt) >= Date.now() - 7 * 86400000)
      )
        continue;
      if (
        c.purchases?.rows.some((r) => r.website && domainKey(r.website) !== domainKey(old.website)) ||
        tasks.some((v) => v.c === c && v.urls.some((u) => domainKey(u) !== domainKey(old.website)))
      )
        continue;
      c.siteCheckedAt = old.siteCheckedAt;
      c.siteSource = old.siteSource;
      c.website = old.website;
      c.identityChecked = true;
      c.findings = structuredClone(old.findings);
      c.assurance = structuredClone(old.assurance);
      // 轮查只能沿用同一主体的网页证据。保留原始时间，不把旧公告、项目地址或回执移植到下一轮。
      const host = domainKey(c.website);
      const sameHost = (url: string) => !!host && domainKey(url) === host;
      const fresh = (at: string, days: number) => Date.parse(at) <= Date.now() && Date.parse(at) >= Date.now() - days * 86400000;
      c.relatedCodes = relatedCodes(c, options.keywords[t.country] ?? '');
      c.researchStaff = structuredClone(old.researchStaff?.filter((r) => sameHost(r.source) && fresh(r.checkedAt, 7)));
      c.researchLiaisons = structuredClone(
        old.researchLiaisons?.filter((f) => sameHost(f.sourceUrl) && sameHost(f.anchorUrl) && fresh(f.checkedAt, 7)),
      );
      const registry = old.registryOfficers;
      const requested = options.sites.filter((s) => s.country === t.country && key(s.company) === key(c.company) && s.ukCompanyNumber);
      if (registry && t.country === 'GB' && fresh(registry.checkedAt, 7) && requested.every((s) => s.ukCompanyNumber === registry.number))
        c.registryOfficers = structuredClone(registry);
      if (old.companyDesk && fresh(old.companyDesk.checkedAt, 7) && sameHost(old.companyDesk.home) && sameHost(old.companyDesk.contact))
        c.companyDesk = structuredClone(old.companyDesk);
      const routes = old.researchRoutes?.filter((r) => sameHost(r.url) && fresh(r.checkedAt, 7));
      if (routes?.length) c.researchRoutes = structuredClone(routes);
      const pages = old.supplierPages?.filter((page) => sameHost(page.url) && fresh(page.checkedAt, 7));
      if (pages?.length) c.supplierPages = structuredClone(pages);
      if (old.sourcing) {
        const signals = old.sourcing.signals.filter(
          (s) =>
            s.origin === 'WEBSITE' &&
            sameHost(s.url) &&
            fresh(s.checkedAt, 2) &&
            (!s.deadline || s.deadline >= new Date().toISOString().slice(0, 10)),
        );
        const current = c.sourcing;
        c.sourcing = {
          signals: [...(current?.signals ?? []), ...structuredClone(signals)],
          checked: old.sourcing.checked.filter(sameHost),
          gaps: [...new Set([...(current?.gaps ?? []), ...old.sourcing.gaps])],
        };
      }
    }
  }
  // Unresolved import names stay visible only as samples, not in buyer counts.
  for (const t of traces) t.candidates = t.candidates.filter((c) => !researchOnly.has(c) || c.identityChecked);
  // Omitted previews must disappear when a pinned list is replaced. Do not copy
  // a third-party sample into a different legal entity, product or transaction.
  for (const t of traces)
    for (const c of t.candidates) {
      delete c.publicPreview;
      delete c.receiptSamples;
      if (t.stale || c.priority === 'HOLD' || !c.identityChecked || !c.website) continue;
      const matches = options.sites.filter(
        (s) =>
          s.country === t.country &&
          key(s.company) === key(c.company) &&
          domainKey(s.website) === domainKey(c.website) &&
          (!s.ukTraderId || c.companyId === 'HMRC-' + s.ukTraderId),
      );
      if (matches.length === 1) {
        const site = matches[0]!;
        if (site.tradePreview) c.publicPreview = structuredClone(site.tradePreview);
        if (site.receiptSamples?.length)
          c.receiptSamples = [...new Map(site.receiptSamples.map((r) => [r.date + '|' + r.hsCode + '|' + r.source, r])).values()];
      }
    }
}

// Run after any external lookup. Document-only participants never seed a network request.
export function attachProjectHistory(t: SupplyTrace, keyword: string, docs: { url: string; text: string }[]) {
  if (t.country !== 'VN' || t.stale || t.basis !== 'HISTORY' || !docs.length) return;
  const links = vietnamArchiveLinks({ product: t.product, keyword }, docs);
  const buyers = new Set(links.map((l) => l.buyer));
  const rows: SupplyCandidate[] = [];
  for (const buyer of buyers) {
    const list = routeSuppliers(
      { ...t, buyer, demands: [] },
      links.filter((l) => l.buyer === buyer).map((l) => ({ ...l, origin: 'DOCUMENT' })),
      Date.now(),
    );
    for (const c of list) {
      if (!c.companyId || c.priority === 'HOLD') continue;
      const existing = [...t.candidates, ...rows].filter((o) => o.companyId === c.companyId || key(o.company) === key(c.company));
      if (existing.length) {
        const prior = existing[0]!;
        if (
          existing.length !== 1 ||
          prior.companyId !== c.companyId ||
          key(prior.company) !== key(c.company) ||
          prior.priority === 'HOLD'
        ) {
          t.gaps.push('开标企业未能唯一对应历史采购主体，已跳过关联');
          continue;
        }
        for (const edge of c.evidence)
          if (
            prior.evidence.length < 12 &&
            !prior.evidence.some((e) => e.url === edge.url && e.noticeId === edge.noticeId && e.role === edge.role)
          )
            prior.evidence.push(edge);
      } else
        rows.push({
          ...c,
          priority: 'CHECK',
          historyStatus: 'SUPPLEMENT',
          reason: '开标或授标补充原文，需核实履约和自主外采范围',
          next: '对照正式结果及合同，暂不联系',
        });
    }
  }
  t.candidates.push(...rows.slice(0, 20));
  if (rows.length > 20) t.gaps.push('仅展示前 20 家补充项目企业');
}

export function historyDiff(before: SupplyTrace[], after: SupplyTrace[], seenHistory?: Set<string>): ProcurementWatch['changes'] {
  const changes: ProcurementWatch['changes'] = [];
  for (const t of after)
    for (const c of t.candidates) {
      if (t.stale || c.priority === 'HOLD') continue;
      const old = before
        .find((s) => s.country === t.country && s.reportId === t.reportId && s.product === t.product)
        ?.candidates.find((o) => key(o.company) === key(c.company) && o.companyId === c.companyId);
      const priorDay = before
        .find((o) => o.country === t.country && o.reportId === t.reportId && o.product === t.product)
        ?.checkedAt.slice(0, 10);
      const due = contractWindows(c.purchases?.rows ?? [], t.checkedAt.slice(0, 10)).find(
        (w) => w.due && (!priorDay || w.at > priorDay || !old?.purchases?.rows.some((r) => r.ref === w.row.ref && r.contractEnd === w.end)),
      );
      if (due)
        changes.unshift({
          kind: 'SUPPLY',
          country: t.country,
          title: c.company,
          date: due.at,
          url: due.row.url,
          note: '合同公告列明 ' + due.end + ' 到期。请复查是否续签、变更或重新招标，不代表新需求。',
        });
      const newSignal =
        c.identityChecked &&
        c.sourcing?.signals.find(
          (s) =>
            s.origin === 'WEBSITE' &&
            (s.kind === 'SUPPLIER_ENTRY' || s.kind === 'NO_PURCHASE' || s.scope === 'PRODUCT') &&
            !old?.sourcing?.signals.some((o) => o.url === s.url && o.kind === s.kind && o.excerpt === s.excerpt),
        );
      if (newSignal)
        changes.push({
          kind: 'SUPPLY',
          country: t.country,
          title: c.company,
          date: t.checkedAt.slice(0, 10),
          url: newSignal.url,
          note:
            newSignal.kind === 'SUPPLIER_ENTRY'
              ? '官网有供应商申请渠道，需核实是否正在采购。'
              : newSignal.kind === 'NO_PURCHASE'
                ? '官网出现暂不采购说明，请暂停并核对范围。'
                : '官网采购或供货信息有变化，请核对产品、期限及资格。',
        });
      const newHead = c.assurance?.find(
        (a) =>
          ['LISTED', 'CORROBORATED'].includes(a.job) &&
          !old?.assurance?.some(
            (o) => o.name === a.name && o.email === a.email && o.job === a.job && o.verification?.status === a.verification?.status,
          ),
      );
      if (newHead && c.website)
        changes.push({
          kind: 'CONTACT',
          country: t.country,
          title: c.company,
          date: t.checkedAt.slice(0, 10),
          url: newHead.urls[0] ?? c.website,
          note: '官网采购负责人或渠道有更新，先核对品类权限和邮箱可达性。',
        });
      const fingerprint = (r: PurchaseRecord) =>
        [
          ref(r),
          key(r.supplier),
          r.date,
          r.contractEnd,
          r.laterDisclosure?.url,
          r.amount,
          r.currency,
          r.origin,
          r.scope,
          key(r.product),
        ].join('|');
      const seen = new Set(old?.purchases?.rows.map(fingerprint));
      const digest = (r: PurchaseRecord) =>
        createHash('sha256')
          .update(JSON.stringify([t.country, t.reportId, t.product, c.companyId, fingerprint(r)]))
          .digest('hex')
          .slice(0, 32);
      const added = c.purchases?.rows.find((r) => recent(r) && !seen.has(fingerprint(r)) && !seenHistory?.has(digest(r)));
      if (seenHistory)
        for (const r of c.purchases?.rows ?? [])
          if (recent(r)) {
            const id = digest(r);
            seenHistory.delete(id);
            seenHistory.add(id);
          }
      if (!added) {
        const access = c.supplierPages?.find(
          (page) => !old?.supplierPages?.some((prior) => prior.url === page.url && prior.label === page.label),
        );
        if (access && !access.contact)
          changes.push({
            kind: 'SUPPLY',
            country: t.country,
            title: c.company,
            date: t.checkedAt.slice(0, 10),
            url: access.url,
            note: '发现' + access.label + '，请核实适用主体和品类，当前采购需求仍待核实。',
          });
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
        note: added.laterDisclosure
          ? '采购协议双方有后续变更披露，先检查最新条款和履约情况。'
          : (old ? '历史采购有更新。' : '发现历史买方线索。') + c.reason + '。请先核实当前需求。',
      });
    }
  return changes.slice(0, 8);
}

// A public tender may point to a parent company's supplier site. Keep this route separate from identity and email verification.
export async function supplierPages(
  c: SupplyCandidate,
  reader: Pick<SafeWebsiteSourceFetcher, 'fetch'>,
  research = false,
  numbers: string[] = [],
  trace?: SupplyTrace,
) {
  const urls = new Set(
    c.purchases?.rows.flatMap((r) => (r.origin === 'PUBLIC' && r.website && r.scope === 'PRODUCT' && recent(r) ? [r.website] : [])),
  );
  const fromNotice = urls.size > 0;
  if (!fromNotice && c.identityChecked && c.website && c.priority !== 'HOLD') {
    const verified = URL.parse(c.website);
    if (verified && publicSubpage(c.website, verified)) urls.add(verified.origin + '/');
  }
  if (urls.size !== 1) return [];
  const root = URL.parse([...urls][0]!);
  if (!root || !publicSubpage(root.href, root)) return [];
  const signal = AbortSignal.timeout(11000);
  const home = await reader.fetch(root.href, signal, { allowPdf: true });
  if (!publicSubpage(home.canonicalUrl, root)) return [];
  const proof =
    research && trace && c.identityChecked && c.priority !== 'HOLD' && domainKey(root.href) === domainKey(c.website)
      ? inspectDisclosures(
          c,
          trace.product,
          reader,
          (home.links ?? []).flatMap((link) => {
            const hint = (link.label + ' ' + link.url).replace(/[-_]/g, ' ');
            const url = publicSubpage(link.url, root);
            return url &&
              /shipment confirmations?|出运确认书|signed contracts?|executed contracts?|procurement authori[sz]ation|delegation of authority|合同签订公告|已签署合同|采购授权书|审批授权书/iu.test(
                hint,
              )
              ? [url.href]
              : [];
          }),
          trace.gaps,
        ).catch(() => undefined)
      : undefined;
  const extra =
    research && !fromNotice && c.identityChecked && c.priority !== 'HOLD'
      ? researchRoutes(home, root, reader, signal, c, numbers).catch(() => undefined)
      : undefined;
  const classify = (text: string) => {
    const s = key(text.normalize('NFKD').replace(/\p{M}/gu, ''));
    if (
      /\b(?:purchas(?:e|ing) (?:terms|conditions)|terms (?:and conditions )?(?:of|for) purchas(?:e|ing)|conditions generales d achat|condiciones generales de compra|einkaufsbedingungen|condizioni generali di acquisto)\b|采购条款|采购通则/.test(
        s,
      )
    )
      return '采购条款';
    if (/pre qualificacao de fornecedores|(?:supplier|vendor) pre ?qualification|供应商预审|供应商资格/.test(s)) return '资格预审';
    if (
      /cadastro de fornecedores|(?:supplier|vendor) (?:registration|onboarding)|become (?:a|our) supplier|supplier portal|vendor portal|lieferantenportal|lieferantenregistrierung|portail fournisseurs|registro de proveedores|portale fornitori|供应商门户|dang ky nha cung cap|供应商注册|供应商准入|供应商登记/.test(
        s,
      )
    )
      return '供应商登记';
  };
  const links = new Map<string, URL>();
  for (const link of home.links ?? []) {
    const label = classify(link.label) ?? classify(link.url),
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
        if (label === '采购条款' && !/suppliers?|vendors?|lieferant|fournisseur|proveedor|fornitori|供应商/i.test(page.text)) return [];
        const item: NonNullable<SupplyCandidate['supplierPages']>[number] = {
          url: checked.href,
          label: label !== '采购条款' && registrationWarning(page.text) ? label + '（页面有暂停或限制提示，需核实开放状态）' : label,
          checkedAt,
          origin: fromNotice ? 'NOTICE' : 'WEBSITE',
        };
        if (label === '采购条款') return [item];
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
  await Promise.all([extra, proof]);
  return pages.flat();
}

export function buyerNameRelevance(company: string, product: string) {
  const tokens = (s: string) =>
    s
      .toLowerCase()
      .normalize('NFKC')
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = new Set(
    tokens(product).filter(
      (x) =>
        x.length >= 4 &&
        !/^(services?|products?|solutions?|systems?|industries|industrial|company|limited|equipment|group|international|global|business|supply|general|trading|group|corporation|technology|technologies)$/.test(
          x,
        ),
    ),
  );
  const name = tokens(company);
  let weight = 0;
  for (const term of terms) if (name.some((n) => n === term || n + 's' === term || term + 's' === n)) weight += Math.min(12, term.length);
  return weight;
}
