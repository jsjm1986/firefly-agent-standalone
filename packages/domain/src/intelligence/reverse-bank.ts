import { z } from 'zod';
import type { PurchaseRecord } from '@firefly/shared';
import { directory } from '../market/market-scope.js';
import { htmlToText } from '../source/website-fetcher.js';
import { awardedCompanies, bankCountry, bankUrl } from './vietnam-awards.js';

type Input = { country: string; product: string; keyword: string; signal: AbortSignal };
type Output = { rows: PurchaseRecord[]; gaps: string[] };
const root = 'https://search.worldbank.org/api/v2/procnotices?';
const clean = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();
const key = (s: string) =>
  clean(s)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();
const types = new Set(['Invitation for Bids', 'Request for Bids', 'Request for Quotations', 'Request for Proposals']);
const source = z.object({
  id: z.string().regex(/^OP\d{8,10}$/),
  project_id: z.string().regex(/^P\d{6,8}$/),
  notice_status: z.literal('Published'),
  notice_type: z.string(),
  project_ctry_name: z.string(),
  submission_date: z.string(),
  bid_reference_no: z
    .string()
    .trim()
    .regex(/^[\p{L}\d. _/-]{3,110}$/u),
  bid_description: z.string().trim().min(3).max(1200),
  contact_organization: z.string().nullish(),
  notice_text: z.string().max(600_000).nullish(),
});
type Notice = z.infer<typeof source>;
const stamp = (s: string) => z.iso.date().safeParse(s.slice(0, 10)).data;
const text = (notice: Notice) => clean(htmlToText(notice.notice_text ?? ''));
const packageId = (r: Notice) => r.project_id + '|' + r.bid_reference_no;
const isAward = (r: Notice) => r.notice_type === 'Contract Award';
const phrase = (s: string, term: string) =>
  term.length >= 2 && [' ' + term + ' ', ' ' + term + 's '].some((t) => (' ' + s + ' ').includes(t));
const currency = new Set<string>(Intl.supportedValuesOf('currency'));

function productTerms(input: Input) {
  const product = key(input.product);
  const keyword = key(input.keyword);
  const glass = /玻璃|glass/.test(product);
  const insulator = /绝缘子|insulators?/.test(product);
  const pump = /水泵|离心泵|循环泵|water pumps?|centrifugal pumps?/.test(product);
  const local = /^[a-z0-9 .-]+$/.test(product) ? product : keyword;
  const term = insulator ? 'insulator' : pump ? 'pump' : local;
  const query = insulator && glass ? 'glass insulator' : keyword || local;
  function match(s: string): PurchaseRecord['scope'] | undefined {
    const title = key(s);
    if (/\b(?:excludes?|excluding|except for|cancelled|canceled|withdrawn)\b/.test(title)) return;
    if (!phrase(title, term) && !phrase(title, product) && !phrase(title, keyword)) return;
    if (insulator && /optical insulator|insulator testing/.test(title)) return;
    if (pump && /infusion|syringe|fuel|blood|medical/.test(title)) return;
    if (phrase(title, product) && !(glass && /\b(?:porcelain|ceramic|polymer)\b/.test(title))) return 'PRODUCT';
    return 'CATEGORY';
  }
  return { term, query, match };
}

function transactionDates(raw: string, published: string) {
  function read(label: string) {
    const hit = new RegExp(label + '\\s*:?\\s*(?:\\(YYYY/MM/DD\\)\\s*)?(\\d{4}[-/]\\d{2}[-/]\\d{2}|\\d{1,2}-[A-Za-z]{3}-\\d{4})', 'i').exec(
      raw,
    )?.[1];
    if (!hit) return;
    const parts = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(hit);
    const date = parts
      ? [
          parts[3],
          String(1 + 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ').indexOf(parts[2]!.toLowerCase())).padStart(2, '0'),
          parts[1]!.padStart(2, '0'),
        ].join('-')
      : hit.replaceAll('/', '-');
    return stamp(date) ?? 'INVALID';
  }
  const signature = read('Contract Signature Date');
  const award = read('Date Notification of Award Issued');
  if (
    signature === 'INVALID' ||
    award === 'INVALID' ||
    (signature && signature > published) ||
    (award && award > published) ||
    (award && signature && signature < award)
  )
    return;
  return {
    date: signature ?? award ?? published,
    kind: signature ? ('CONTRACT' as const) : ('AWARD' as const),
    announcement: !signature && !award,
  };
}

function winner(raw: string, body: string) {
  // 仅消费授标区段，绝不将后列的评标价、开标价和未中标人混入。联合体保留原公告整体名称。
  const section = body
    .split(/Awarded Bidder\(s\)\s*:/i)[1]
    ?.split(/Beneficial Ownership|(?:Evaluated|Rejected|Unsuccessful|Disqualified) Bidder/i)[0];
  if (!section) return;
  const modern = awardedCompanies(raw);
  const legacy = [...section.matchAll(/\bName\s*:\s*(.{3,225}?)\s+Address\s*:/gi)].map((m) => m[1]!);
  const names = modern.length ? modern.map((m) => m.company) : legacy;
  const name = names[0];
  if (
    !name ||
    names.length !== 1 ||
    (section.match(/\bCountry\s*:/gi) ?? []).length !== 1 ||
    /@|https?:/i.test(name) ||
    !/\b(?:company|corporation|limited|ltd|corp|inc|llc|plc|gmbh|sarl|llp|pte|pvt|pty|jsc|enterprise|consortium|s\.?a\.?s?)\b|công ty|doanh nghiệp|公司/iu.test(
      name,
    )
  )
    return;
  const prices = [
    ...section.matchAll(/(?:^|\s)(?:Signed )?Contract Price\s*:?\s*([A-Z]{3})\s+((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*$/gi),
  ];
  const amount = Number(prices[0]?.[2]?.replaceAll(',', ''));
  const unit = prices[0]?.[1] ?? '';
  const valid =
    prices.length === 1 &&
    (section.match(/\bContract Price\b/gi) ?? []).length === 1 &&
    !/(?:estimated|evaluated|opening|proposed|indicative|original|initial)\s+contract price/i.test(section) &&
    currency.has(unit) &&
    amount > 0 &&
    amount <= Number.MAX_SAFE_INTEGER;
  return { supplier: name, ...(valid ? { amount, currency: unit } : {}) };
}

/** 从历史授标或历史原标起查。国家、世行项目号、完整标包号、标的、原标采购方必须相互印证。 */
export async function reverseBank(input: Input, fetcher: typeof fetch = fetch): Promise<Output> {
  const country = bankCountry[input.country] ?? directory.find((d) => d.code === input.country)?.en;
  const { term, query, match } = productTerms(input);
  if (input.signal.aborted) return { rows: [], gaps: ['历史采购查询已取消。'] };
  if (!country || !/^[A-Z]{2}$/.test(input.country) || !key(input.product) || !/^[\p{L}\d .-]{3,120}$/u.test(term))
    return { rows: [], gaps: ['需要可核对的国家、产品及当地或英文关键词。'] };
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(13_500)]);
  const today = new Date().toISOString().slice(0, 10);
  const gaps = new Set<string>();
  const notices = new Map<string, Notice>();
  const conflicts = new Set<string>();
  async function search(q: string, awards = false) {
    if (signal.aborted) return;
    try {
      const params = new URLSearchParams({
        format: 'json',
        rows: '30',
        os: '0',
        srt: 'noticedate',
        order: 'desc',
        project_ctry_name: country!,
        qterm: q,
        ...(awards ? { notice_type: 'Contract Award' } : {}),
      });
      const response = await fetcher(root + params, { signal, redirect: 'error', headers: { accept: 'application/json' } });
      if (!response.ok || Number(response.headers.get('content-length')) > 5_000_000) {
        await response.body?.cancel();
        throw new Error();
      }
      const result = (await response.json()) as { procnotices: unknown[]; total?: number };
      if (!Array.isArray(result?.procnotices)) throw new Error();
      if (Number(result.total) > 30) gaps.add('世行每个检索词仅核对前 30 条已发布记录。');
      for (const row of result.procnotices.slice(0, 30)) {
        const n = source.safeParse(row).data;
        if (
          !n ||
          n.project_ctry_name !== country ||
          (!types.has(n.notice_type) && !isAward(n)) ||
          !stamp(n.submission_date) ||
          n.submission_date.slice(0, 10) > today
        )
          continue;
        const prior = notices.get(n.id);
        if (
          prior &&
          (packageId(prior) !== packageId(n) ||
            prior.notice_type !== n.notice_type ||
            key(prior.bid_description) !== key(n.bid_description) ||
            key(prior.contact_organization ?? '') !== key(n.contact_organization ?? ''))
        ) {
          conflicts.add(n.id);
          gaps.add('同一公告的主体或项目编号存在冲突，已排除。');
        }
        notices.set(n.id, n);
      }
    } catch {
      gaps.add('部分世行历史公告未能回读，已保留其他核实记录。');
    }
  }
  await Promise.all([search(term, true), search(query.length >= 3 && query.length <= 120 ? query : term)]);
  const entries = [...notices.values()];
  const refs = new Set<string>();
  const discovery = entries.sort((a, b) => Number(isAward(b)) - Number(isAward(a)) || b.submission_date.localeCompare(a.submission_date));
  for (const n of discovery) {
    if (!match(n.bid_description) && !(!isAward(n) && match(text(n)))) continue;
    if (entries.some((r) => isAward(r) !== isAward(n) && packageId(r) === packageId(n))) continue;
    // 带斜杠的标包号会触发搜索语法错误。用较长片段检索，在本地严格验证完整包号。
    const part = n.bid_reference_no
      .split('/')
      .filter((s) => s.length >= 3)
      .sort((a, b) => b.length - a.length)[0];
    if (part) refs.add(part);
  }
  if (refs.size > 5) gaps.add('本轮仅补查前 5 个标包的原始采购公告。');
  await Promise.all([...refs].slice(0, 5).map((q) => search(q)));
  const rows: PurchaseRecord[] = [];
  const all = [...notices.values()].filter((n) => !conflicts.has(n.id));
  for (const n of all.filter(isAward)) {
    const raw = n.notice_text ?? '';
    const body = text(n);
    const dates = transactionDates(body, n.submission_date.slice(0, 10));
    const company = winner(raw, body);
    if (
      !company ||
      !dates ||
      /award cancelled|notice cancelled|cancellation of award/i.test(body) ||
      (body.match(/Awarded Bidder\(s\)\s*:/gi) ?? []).length !== 1
    )
      continue;
    const offers = all.filter(
      (other) => !isAward(other) && packageId(other) === packageId(n) && other.submission_date.slice(0, 10) <= dates.date,
    );
    const buyer = clean(offers[0]?.contact_organization ?? '');
    if (
      buyer.length < 3 ||
      buyer.length > 240 ||
      /@|https?:|^n\/a$|^unknown$/i.test(buyer) ||
      key(buyer) === key(company.supplier) ||
      offers.some((other) => key(other.contact_organization ?? '') !== key(buyer))
    )
      continue;
    const name = (v: string) =>
      key(v)
        .replace(/^package /, '')
        .replace(key(n.bid_reference_no), '')
        .replaceAll(' ', '');
    const invitation = offers.find((other) => name(other.bid_description) === name(n.bid_description));
    if (!invitation) continue;
    const scopeText =
      /Scope of Contract\s*:\s*(.+?)(?=\s+(?:Notice Version No|Duration of Contract|Contract Signature Date|Date Notification of Award Issued|Awarded Bidder))/i.exec(
        body,
      )?.[1];
    const title = scopeText ?? n.bid_description;
    const lots = /\blots?\b/i.test(n.bid_description + ' ' + title);
    if (lots && !scopeText) continue;
    let scope = match(title);
    if (
      !scope &&
      !lots &&
      name(title) === name(n.bid_description) &&
      match(text(invitation)) &&
      !/previous experience|past performance|prior contracts/i.test(text(invitation))
    )
      scope = 'CATEGORY';
    if (!scope) continue;
    rows.push({
      ...company,
      buyer,
      kind: dates.kind,
      date: dates.date,
      scope,
      country: input.country,
      product: title.slice(0, 900),
      ref: n.id,
      url: bankUrl(n.id),
      identityUrl: bankUrl(invitation.id),
      origin: 'PUBLIC',
      sourceName: dates.announcement ? '世界银行 · 授标公告发布日期' : '世界银行 · 采购授标公告',
    });
    if (dates.announcement) gaps.add('部分历史授标公告未列签约日或授标日，仅采用公告发布日期。');
  }
  if (!rows.length) gaps.add('世行公开记录未能同时核实标的、原始采购方及中标企业，不能据此判断没有采购。');
  if (rows.some((r) => r.kind === 'AWARD')) gaps.add('授标不代表已签约、付款或交付。即使列出合同价，也只按明确签约日期认定签约。');
  if (rows.some((r) => r.amount)) gaps.add('所列金额是标包或合同总价，不能作为单品价格。');
  if (rows.some((r) => Date.now() - Date.parse(r.date) > 3 * 365 * 86400000))
    gaps.add('含三年以上的历史记录，采购主体与产品需求需重新核查。');
  if (rows.some((r) => r.scope === 'CATEGORY')) gaps.add('同类或混合标包未能证实具体规格成交，需要核对原标和授标范围。');
  return { rows: rows.sort((a, b) => b.date.localeCompare(a.date)), gaps: [...gaps] };
}
