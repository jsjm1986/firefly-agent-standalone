import { z } from 'zod';
import { htmlToText } from '../source/website-fetcher.js';
import type { AwardQuery, AwardLink, AwardReader, AwardResult } from './award-types.js';
import { directory } from '../market/market-scope.js';
import { vietnamPages as pages } from './vietnam.js';

const bidUrl = /^https:\/\/dauthau\.anovatech\.vn\/goi-thau\/(IB\d{10}-\d{2})$/;
const resultUrl = /^https:\/\/dauthau\.asia\/ketqua\/luachon-nhathau\/[a-z0-9-]{3,280}-\d{4,10}\.html$/;
const openUrl = /^https:\/\/dauthau\.asia\/ketquamothau\/[a-z0-9-]{3,280}-(IB\d{10}-\d{2})\.html$/;
const clean = (s = '') => s.normalize('NFC').replace(/\s+/g, ' ').trim();
const key = (s: string) =>
  clean(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const fold = (s: string) => key(s).normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
const matchBuyer = (buyer: string, expected: string) => key(expected).length >= 4 && key(buyer) === key(expected);
const termsFor = (q: AwardQuery) => pages.searchTerms({ countryCode: q.country, product: q.product, procurementKeyword: q.keyword });

function matchTitle(q: AwardQuery, title: string) {
  const terms = termsFor(q);
  if (!terms.token || !q.product.trim()) return null;
  const contains = (value: string) => fold(value).length >= 2 && (' ' + fold(title) + ' ').includes(' ' + fold(value) + ' ');
  return pages.classify(title, terms, () => {
    if (contains(q.product)) return 'PRODUCT';
    if (terms.insulators || contains(q.keyword)) return 'CATEGORY';
    return null;
  });
}

function day(value: string) {
  const [, d, m, y] = /(?:^|\s)(\d{2})\/(\d{2})\/(\d{4})(?:\s|$)/.exec(value) ?? [];
  const date = z.iso.date().safeParse([y, m, d].join('-')).data;
  if (!date || Date.parse(date) > Date.now() || Date.now() - Date.parse(date) > 3 * 365 * 86_400_000) return;
  return date;
}

/** 单页原文复核。只接受有完整编号、采购主体、时间、企业名称和登记号的明确开标或中标行。 */
// 只解析已识别列序的商品清单。多家中标且没有逐行归属时，不向任何供应商分摊。
function itemOrigins(q: AwardQuery, list: string) {
  const section = list.split(/STT\s*\|\s*Danh mục hàng hóa\s*\|\s*Khối lượng\s*\|\s*Đơn vị tính\s*\|\s*Xuất xứ\s*\|\s*Giá/iu)[1];
  if (!section) return [];
  const items: NonNullable<AwardLink['itemOrigins']> = [];
  const data = section.split(/Danh sách nhà thầu|Xem lịch sử|Thông tin phần|Bảng giá dự thầu của hàng hóa\s*:|\bSTT\s*\|/iu)[0]!;
  const seen = new Set<number>();
  for (const row of data.matchAll(
    /(?:^|\s)(\d{1,4})\s*\|\s*([^|]{3,430})\|\s*(\d[\d.,]{0,20})\s*\|\s*([^|]{1,40})\|\s*([^|]{2,180})\|\s*[\d.,]+(?=\s|\|)/gu,
  )) {
    const item = Number(row[1]),
      description = clean(row[2]),
      quantity = row[3]!,
      unit = clean(row[4]),
      origin = clean(row[5]);
    if (!item || seen.has(item)) return [];
    seen.add(item);
    if (
      !unit ||
      !/[1-9]/.test(quantity) ||
      !/\p{L}/u.test(origin) ||
      /@|https?:|[<>]/iu.test(description + unit + origin) ||
      /^(?:không rõ|chưa xác định|n\/a|theo hồ sơ)/iu.test(origin) ||
      !matchTitle(q, description)
    )
      continue;
    items.push({ item, description, quantity, unit, origin });
  }
  return items.slice(0, 40);
}

export function parseVietnamAwardPage(input: AwardQuery, url: string, htmlOrText: string): AwardLink[] {
  const linkedId = bidUrl.exec(url)?.[1] ?? openUrl.exec(url)?.[1];
  if (input.country !== 'VN' || (!linkedId && !resultUrl.test(url)) || htmlOrText.length > 1_500_000) return [];
  const html = htmlOrText
    .replace(/\[([^\]\n]{1,260})\]\(https?:\/\/[^)\n]+\)/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/td>/gi, ' | ')
    .replace(/<\/(?:dt|dd|li|tr)>/gi, '\n');
  const raw = htmlToText(html)
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ');
  const compact = clean(raw);
  const meta = compact.replace(/\s*\|\s*/g, ' ');
  const ids = new Set([...meta.matchAll(/(?:Số thông báo|Mã TBMT)\s*:?\s*(IB\d{10}-\d{2})\b/giu)].map((m) => m[1]));
  const id = ids.values().next().value;
  if (!id || ids.size !== 1 || (linkedId && id !== linkedId) || /(?:đã hủy thầu|đã hủy thông báo|gói thầu bị hủy)/iu.test(compact))
    return [];
  const buyer = clean(/Chủ đầu tư\s*:?\s*(.{4,250}?)\s+(?:Trạng thái|Hình thức dự thầu|Loại\b)/iu.exec(meta)?.[1]);
  const title = clean(
    /Tên gói thầu\s*:?\s*(.{3,680}?)\s+Chủ đầu tư/iu.exec(meta)?.[1] ??
      /<h1\b[^>]*>([^<]+)<\/h1>/iu.exec(html)?.[1] ??
      /^(?:#\s*)?(Gói thầu [^\n]+)/imu.exec(raw)?.[1],
  );
  if (!matchBuyer(buyer, input.buyer) || !title) return [];
  const list = compact.split(/Bảng giá dự thầu của hàng hóa\s*:/iu)[1]?.slice(0, 12000);
  const match =
    matchTitle(input, title) ??
    (list && resultUrl.test(url) && list.split(/\s*\|\s*/).some((cell) => cell.length < 450 && matchTitle(input, cell))
      ? 'CATEGORY'
      : null);
  if (!match) return [];
  const approved = resultUrl.test(url);
  const date = day(
    (approved ? /Ngày phê duyệt\s*:?\s*([^ ]+)/iu : /(?:Mở thầu vào|Mở thầu)\s*:?\s*((?:\d{1,2}:\d{2} )?\d{2}\/\d{2}\/\d{4})/iu).exec(
      meta,
    )?.[1] ?? '',
  );
  if (!date) return [];
  const records = new Map<string, AwardLink>();
  const add = (companyName: string, companyId: string, role: AwardLink['role'], excerpt: string) => {
    const company = clean(companyName);
    if (
      !/^(\d{10})(?:-?\d{3})?$/.test(companyId) ||
      /^(\d)\1+$/.test(companyId) ||
      !/^(?:công ty|tổng công ty|tập đoàn|doanh nghiệp|chi nhánh|hợp tác xã)\s/iu.test(company) ||
      company.length > 225 ||
      /@|https?:|liên danh|[|<>]/iu.test(company) ||
      matchBuyer(company, buyer)
    )
      return;
    if (!records.has(companyId))
      records.set(companyId, {
        company,
        companyId,
        companyCountry: 'VN',
        role,
        buyer,
        title,
        noticeId: id,
        date,
        url,
        excerpt: clean(excerpt).slice(0, 420),
        match,
      });
  };
  if (approved) {
    if (!/Kết quả đấu thầu\s*:?\s*Có nhà thầu trúng thầu/iu.test(meta)) return [];
    // 排除名单中也会出现“trúng thầu”，必须按表头切开。联合体成员不得单独冒充中标人。
    const winners =
      compact.split(/Danh sách nhà thầu trúng thầu/iu)[1]?.split(/Danh sách nhà thầu không trúng thầu|Bảng giá dự thầu|Xem lịch sử/iu)[0] ??
      '';
    for (const row of winners.matchAll(
      /\b\d{1,3}\s*\|\s*vn(\d{10}(?:-?\d{3})?)\s*\|\s*(\d{10}(?:-?\d{3})?)\s*\|\s*\|\s*([^|]{3,225})\s*\|\s*[\d.,]+\s*VND/giu,
    )) {
      if (row[1] === row[2]) add(row[3]!, row[1]!, 'WINNER', 'Danh sách nhà thầu trúng thầu · ' + row[0]);
    }
    if (
      list &&
      records.size === 1 &&
      (winners.match(/\bvn\d{10}(?:-?\d{3})?\b/giu) ?? []).length === 1 &&
      !/\bliên danh\s*[^|]*\|\s*(?:Công ty|Tổng công ty)/iu.test(winners)
    ) {
      const rows = itemOrigins(input, list);
      const award = [...records.values()][0]!;
      if (rows.length) {
        award.itemOrigins = rows;
        award.excerpt += ' · Xuất xứ ' + [...new Set(rows.map((r) => r.origin))].slice(0, 4).join(' / ');
      }
    }
  } else if (openUrl.test(url) && /Hoàn thành mở thầu/iu.test(compact)) {
    const table = compact.split(/Thông tin nhà thầu tham dự/iu)[1] ?? '';
    for (const row of table.matchAll(
      /#\d{1,3}\s+([^#]{3,225}?)\s+(?:Thêm so sánh\s+)?Mã định danh \(theo MSC mới\)\s+vn(\d{10}(?:-?\d{3})?)\b/giu,
    )) {
      add(row[1]!, row[2]!, 'BIDDER', row[0]);
    }
  } else if (bidUrl.test(url)) {
    const minutes = compact.split(/Biên bản mở thầu/iu)[1]?.split(/Hồ sơ mời thầu|Kết quả lựa chọn nhà thầu/iu)[0] ?? '';
    for (const row of minutes.matchAll(
      /Mã định danh:\s*vn(\d{10}(?:-?\d{3})?)\s*·\s*Tên nhà thầu:\s*([^·]{3,225}?)\s*·\s*Giá dự thầu \(VND\):\s*[\d.,]+/giu,
    )) {
      add(row[2]!, row[1]!, 'BIDDER', 'Biên bản mở thầu · ' + row[0]);
    }
  }
  return [...records.values()];
}

/** 仅消费已合法取得的单页原文；一份无效材料不能使其他来源失效，矛盾身份留给人工核查。 */
export function parseVietnamAwardPages(input: AwardQuery, documents: { url: string; text: string }[]): AwardResult {
  const sources = new Map<string, string>();
  const rows: AwardLink[] = [];
  const names = new Map<string, Set<string>>();
  const titles = new Map<string, Set<string>>();
  let incomplete = documents.length > 12;
  for (const doc of documents.slice(0, 12)) {
    if (
      !doc ||
      typeof doc.text !== 'string' ||
      typeof doc.url !== 'string' ||
      ![bidUrl, resultUrl, openUrl].some((pattern) => pattern.test(doc.url))
    ) {
      incomplete = true;
      continue;
    }
    const parsed = parseVietnamAwardPage(input, doc.url, doc.text);
    if (!parsed.length) {
      incomplete = true;
      continue;
    }
    sources.set(doc.url, parsed[0]!.noticeId + ' · ' + parsed[0]!.title.slice(0, 120));
    for (const link of parsed) {
      names.set(link.companyId!, new Set([...(names.get(link.companyId!) ?? []), key(link.company)]));
      titles.set(link.noticeId, new Set([...(titles.get(link.noticeId) ?? []), key(link.title)]));
      rows.push(link);
    }
  }
  const unique = new Map<string, AwardLink>();
  for (const row of rows) {
    if (names.get(row.companyId!)!.size > 1 || titles.get(row.noticeId)!.size > 1) {
      incomplete = true;
      continue;
    }
    unique.set([row.noticeId, row.companyId, row.role, row.url].join('|'), row);
  }
  const partial = incomplete || !unique.size;
  return {
    links: [...unique.values()],
    partial,
    sources: [...sources].map(([url, title]) => ({ url, title })),
    ...(partial ? { gap: '部分原文缺少可核对的投标关系，或公告标题、企业名称存在冲突。' } : {}),
  };
}

// Archive-only research can start from closed tenders without an active notice.
// The extracted name is a grouping key, never a verified identity or network input.
export function vietnamArchiveLinks(scope: Pick<AwardQuery, 'product' | 'keyword'>, docs: { url: string; text: string }[]) {
  const rows: AwardLink[] = [];
  for (const doc of docs.slice(0, 12)) {
    if (![openUrl, resultUrl, bidUrl].some((pattern) => pattern.test(doc.url)) || doc.text.length > 250000) continue;
    const raw = clean(htmlToText(doc.text)).replace(/\s*\|\s*/g, ' ');
    const owners = [
      ...new Set([...raw.matchAll(/Chủ đầu tư\s*:?\s*(.{4,250}?)\s+(?:Trạng thái|Hình thức dự thầu|Loại\b)/giu)].map((m) => clean(m[1]))),
    ];
    if (owners.length !== 1 || /[<>@]|https?:/i.test(owners[0]!)) continue;
    const links = parseVietnamAwardPage(
      { ...scope, country: 'VN', buyer: owners[0]!, signal: new AbortController().signal },
      doc.url,
      doc.text,
    );
    rows.push(...links.slice(0, 80));
  }
  const names = new Map<string, Set<string>>(),
    projects = new Map<string, Set<string>>();
  for (const r of rows) {
    names.set(r.companyId!, new Set([...(names.get(r.companyId!) ?? []), key(r.company)]));
    projects.set(r.noticeId, new Set([...(projects.get(r.noticeId) ?? []), JSON.stringify([key(r.buyer), key(r.title)])]));
  }
  return rows.filter((r) => names.get(r.companyId!)!.size === 1 && projects.get(r.noticeId)!.size === 1);
}

const inspectLocalAwards: AwardReader = async (input, fetcher = fetch) => {
  const terms = termsFor(input);
  const sources: { url: string; title: string }[] = [];
  const gap = (message: string) => ({ links: [], partial: true, sources, gap: message });
  if (input.country !== 'VN' || !terms.token || key(input.buyer).length < 4 || !input.product.trim()) {
    return gap('请核实越南采购人全称和当地产品关键词。');
  }
  const { signal } = input;
  try {
    // 允许逐页复核用户指定的公开结果，不把任意网址传给网络请求。
    const supplied = input.noticeId ?? '';
    if (supplied.includes('://')) {
      if (![resultUrl, openUrl, bidUrl].some((re) => re.test(supplied))) return gap('仅支持越南公开开标或授标结果详情链接。');
      sources.push({ url: supplied, title: '核对公开投标结果及企业登记号' });
      const links = parseVietnamAwardPage(input, supplied, await pages.page(supplied, fetcher, signal));
      return links.length ? { links, partial: false, sources } : gap('原文未能同时确认采购人、货物、投标关系和企业登记号。');
    }
    const params = new URLSearchParams({ search: terms.token, investor: input.buyer, per_page: '100' });
    const page = pages.searchPage(await pages.page(pages.index + '?' + params, fetcher, signal));
    const seen = new Set<string>();
    const candidates = page.cards.filter((card) => {
      if (seen.has(card.id)) return false;
      seen.add(card.id);
      return matchBuyer(card.buyer, input.buyer) && /đã đóng thầu/iu.test(card.status) && Boolean(matchTitle(input, card.title));
    });
    candidates.sort((a, b) => Number(b.id === supplied) - Number(a.id === supplied));
    const results = await Promise.all(
      candidates.slice(0, 3).map(async (card) => {
        try {
          const html = await pages.page(card.url, fetcher, signal);
          const notice = pages.noticePage(card, html, Date.now(), 'CATEGORY', (line) => matchTitle(input, line));
          const version = /Phiên bản thay\s+đổi\s*<\/div>[^]*?<select\b[^>]*>\s*<option\b[^>]*>\s*(\d{2})\s*<\/option>/iu.exec(html)?.[1];
          if (
            notice?.stage !== 'CLOSED' ||
            !version ||
            !notice.submissionDeadline ||
            notice.submissionDeadline > new Date().toISOString().slice(0, 10)
          )
            return;
          const id = card.id + '-' + version;
          const linked = [...html.matchAll(/href=["'](https:\/\/dauthau\.asia\/ketqua\/luachon-nhathau\/[^"']+)["']/gi)]
            .map((m) => m[1]!)
            .find((u) => resultUrl.test(u));
          return { id, card, linked, url: 'https://dauthau.anovatech.vn/goi-thau/' + id };
        } catch {
          return;
        }
      }),
    );
    for (const row of results)
      if (row) sources.push({ url: row.url, title: '核对开标名单 · ' + row.id + ' · ' + row.card.title.slice(0, 100) });
    const first = results.find((r) => r !== undefined);
    if (!first) return gap('当前检索范围内尚未确认同一采购人的同类历史公告，请补充公开开标或中标结果。');
    // Use only published result links. A failed result must not remove independent opening evidence.
    const awards: AwardLink[] = [];
    for (const item of results) {
      if (!item?.linked || signal.aborted) continue;
      try {
        const rows = parseVietnamAwardPage(input, item.linked, await pages.page(item.linked, fetcher, signal)).filter(
          (r) => r.noticeId === item.id && key(r.title) === key(item.card.title),
        );
        if (rows.length) {
          awards.push(...rows);
          sources.push({ url: item.linked, title: '核对中标结果 · ' + item.id });
        }
      } catch {
        continue;
      }
    }
    if (awards.length) return { links: awards, partial: true, sources, gap: '仅覆盖已核实的结果页，尚未确认中标方的外采需求。' };
    const links = parseVietnamAwardPage(input, first.url, await pages.page(first.url, fetcher, signal)).filter(
      (row) => row.noticeId === first.id && key(row.title) === key(first.card.title),
    );
    if (!links.length) return gap('已定位相关历史采购，请打开来源核对开标企业、登记号或正式授标结果。');
    return { links, partial: true, sources, gap: '仅核对一份历史开标记录，参与投标不代表已中标或参与本期项目。' };
  } catch {
    return gap(
      signal.aborted
        ? '越南公开结果查询超时，请稍后复查。'
        : sources.length
          ? '公开结果页当前无法直读，请按来源核对开标名单和授标决定。'
          : '越南公开采购索引暂不可用。',
    );
  }
};

// 世行中标公告通常没有采购人。只能用项目号与完整包号关联原招标，不能用项目名称推断买家。
export const bankCountry: Record<string, string> = {
  VN: 'Viet Nam',
  LA: 'Lao People’s Democratic Republic',
  KG: 'Kyrgyz Republic',
  EG: 'Egypt, Arab Rep.',
  YE: 'Yemen, Rep.',
  CD: 'Congo, Democratic Republic of',
  TR: 'Türkiye',
};
export const bankUrl = (id: string) => 'https://projects.worldbank.org/en/projects-operations/procurement-detail/' + id;
const asText = (v: unknown) => (typeof v === 'string' ? clean(v) : '');
type BankNotice = Record<string, unknown>;
const published = (row: BankNotice) => z.iso.date().safeParse(asText(row['submission_date']).slice(0, 10)).data;

export function awardedCompanies(raw: string) {
  // 只读取授标节的企业，不读取落选/评审名单、实际控制人、地址和世行内部供应商编号。
  const body = raw.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const awarded =
    body
      .split(/<b>\s*Awarded Bidder\(s\):\s*<\/b>/i)[1]
      ?.split(/Beneficial Ownership|Evaluated Bidder|Rejected Bidder|Unsuccessful Bidder|Disqualified Bidder|Contract price/i)[0] ?? '';
  const companies = [];
  for (const block of awarded.matchAll(/<b>([^<>]{3,225})\s+\(\d+\)<\/b>([^]*?)<\/div>/gi)) {
    const company = clean(htmlToText(block[1]!));
    const country = /Country:\s*([^<\n]+)/iu.exec(block[2]!)?.[1];
    if (
      !country ||
      /@|https?:|\b(?:consultant|individual)\b/i.test(company) ||
      !/\b(?:company|corporation|limited|ltd|corp|inc|llc|plc|gmbh|sarl|llp|pte|pvt|pty|jsc|enterprise|s\.?a\.?s?)\b|công ty|doanh nghiệp|公司/iu.test(
        company,
      )
    )
      continue;
    const place = directory.find((place) => [place.en, bankCountry[place.code]].some((name) => name && key(name) === key(country)));
    companies.push({ company, ...(place ? { companyCountry: place.code } : {}) });
  }
  return companies;
}

export const inspectWorldBankAwards: AwardReader = async (input, fetcher = fetch) => {
  const country = bankCountry[input.country] ?? directory.find((place) => place.code === input.country)?.en;
  const product = clean(input.product);
  const term = /绝缘子|insulators?/i.test(product)
    ? 'insulator'
    : /水泵|循环泵|离心泵/i.test(product)
      ? 'pump'
      : /^[\p{Script=Latin}\d .-]+$/u.test(product)
        ? product
        : clean(input.keyword);
  const skip = (gap: string) => ({ links: [], partial: true, gap });
  if (!country || !product || term.length < 3 || term.length > 120 || !/^[\p{L}\d .-]+$/u.test(term)) {
    return skip('需要可检索的国家及当地或英文品名，才能核查世行授标公告。');
  }
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(9500)]);
  const search = async (query: string, awards = false) => {
    const params = new URLSearchParams({
      format: 'json',
      rows: '15',
      os: '0',
      srt: 'noticedate',
      order: awards ? 'desc' : 'asc',
      project_ctry_name: country,
      qterm: query,
      ...(awards ? { notice_type: 'Contract Award' } : {}),
    });
    const body = JSON.parse(await pages.page('https://search.worldbank.org/api/v2/procnotices?' + params, fetcher, signal)) as {
      procnotices?: BankNotice[];
    };
    if (!Array.isArray(body.procnotices)) throw new Error('采购公告格式已变更');
    return body.procnotices
      .slice(0, 15)
      .filter(
        (n) =>
          n &&
          n['project_ctry_name'] === country &&
          n['notice_status'] === 'Published' &&
          /^OP\d{8,10}$/.test(asText(n['id'])) &&
          /^P\d{6,8}$/.test(asText(n['project_id'])) &&
          published(n),
      );
  };
  const links: AwardLink[] = [],
    sources: NonNullable<AwardResult['sources']> = [];
  try {
    const notices = await search(term, true);
    const pool = notices.flatMap((row) => {
      const title = asText(row['bid_description']),
        ref = asText(row['bid_reference_no']),
        raw = asText(row['notice_text']);
      if (
        row['notice_type'] !== 'Contract Award' ||
        !/^[\p{L}\d. _/-]{3,100}$/u.test(ref) ||
        !title ||
        title.length > 1200 ||
        (!(' ' + fold(title) + ' ').includes(' ' + fold(term) + ' ') && !(' ' + fold(title) + ' ').includes(' ' + fold(term) + 's '))
      )
        return [];
      const stamp = /(?:Date Notification of Award Issued|Contract Signature Date)\s*\(YYYY\/MM\/DD\)\s*(\d{4}\/\d\d\/\d\d)/i.exec(
        clean(htmlToText(raw)),
      )?.[1];
      const date = stamp && z.iso.date().safeParse(stamp.replaceAll('/', '-')).data;
      if (!date || date > published(row)! || Date.parse(published(row)!) > Date.now() || Date.now() - Date.parse(date) > 3 * 365 * 86400000)
        return [];
      const companies = awardedCompanies(raw);
      return companies.length ? [{ row, title, ref, date, companies }] : [];
    });
    // 一个框架采购可以对应多份授标。只查一次原标包，按从旧到新取回最早的邀请。
    const originals = new Map<string, Promise<BankNotice[]>>();
    const results = await Promise.allSettled(
      pool.slice(0, 3).map(async (item) => {
        const { row, title, ref, date, companies } = item;
        const listing = originals.get(ref) ?? search(ref);
        originals.set(ref, listing);
        const offers = (await listing).filter(
          (other) =>
            other['project_id'] === row['project_id'] &&
            asText(other['bid_reference_no']) === ref &&
            published(other)! <= date &&
            ['Invitation for Bids', 'Request for Bids', 'Request for Quotations', 'Request for Proposals'].includes(
              asText(other['notice_type']),
            ),
        );
        const invitation = offers.find((n) => key(asText(n['bid_description'])) === key(title));
        const buyer = asText(invitation?.['contact_organization']);
        if (!invitation || !matchBuyer(buyer, input.buyer) || offers.some((n) => !matchBuyer(asText(n['contact_organization']), buyer)))
          return;
        const url = bankUrl(asText(row['id']));
        return {
          url,
          title,
          invitation: bankUrl(asText(invitation['id'])),
          awards: companies
            .filter((c) => !matchBuyer(c.company, buyer))
            .map((c) => ({
              ...c,
              buyer,
              title,
              noticeId: asText(row['id']),
              date,
              url,
              role: 'WINNER' as const,
              excerpt: 'Bid/Contract Reference No: ' + ref + ' · Awarded Bidder(s): ' + c.company,
              match: (' ' + fold(title) + ' ').includes(' ' + fold(product) + ' ') ? ('PRODUCT' as const) : ('CATEGORY' as const),
            })),
        };
      }),
    );
    for (const r of results)
      if (r.status === 'fulfilled' && r.value?.awards.length) {
        links.push(...r.value.awards);
        sources.push({ url: r.value.url, title: '世行授标 · ' + r.value.title });
        if (!sources.some((s) => s.url === r.value?.invitation))
          sources.push({ url: r.value.invitation, title: '原始采购人 · ' + input.buyer });
      }
    return {
      links,
      sources,
      partial: true,
      gap: links.length ? '世行仅覆盖其资助的部分项目，最多复核三份近期授标。' : '世行近期授标中未同时核实采购人、项目号、标包和中标企业。',
    };
  } catch {
    return skip(signal.aborted ? '世行授标查询超时。' : '世行授标来源当前不可用。');
  }
};

export const inspectVietnamAwards: AwardReader = async (input, fetcher = fetch) => {
  if (input.country !== 'VN' || input.noticeId?.includes('://') || !input.buyer.trim()) return inspectLocalAwards(input, fetcher);
  const [local, bank] = await Promise.all([inspectLocalAwards(input, fetcher), inspectWorldBankAwards(input, fetcher)]);
  return {
    links: [...local.links, ...bank.links],
    sources: [...(local.sources ?? []), ...(bank.sources ?? [])],
    partial: local.partial || bank.partial,
    gap: [local.gap, bank.gap].filter(Boolean).join(' '),
  };
};
