import { decodeHTML } from 'entities';
import { z } from 'zod';
import type { ProcurementLookup, ProcurementNotice, ProcurementScope } from './public-procurement.js';

// Đấu Thầu 365 是越南国家电子采购公告的公开镜像。只读无需登录的检索页和详情页，不取标书。
const index = 'https://dauthau.huesoft.vn/tenders';
const detail = /^https:\/\/dauthau\.huesoft\.vn\/tenders\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const clean = (value = '') => decodeHTML(value).normalize('NFC').replace(/\s+/g, ' ').trim();
const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'd');
type Relevance = (line: string) => ProcurementNotice['relevance'] | null;
type Issue = NonNullable<ProcurementLookup['issue']>;
type Card = { id: string; url: string; title: string; buyer: string; status: string };

function searchTerms(scope: ProcurementScope) {
  const product = fold(scope.product);
  const insulators = /绝缘子|\binsulators?\b|chuoi cach dien/i.test(product);
  const pump = /水泵|离心泵|循环泵|\bpumps?\b/.test(product);
  const supplied = scope.procurementKeyword?.trim() || scope.product;
  const term = supplied
    .replace(/[^\p{L}\p{N} .-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  // 此站将多个词按“或”检索。先检索区分度高的单词，再用完整品名核对原始标题。
  const tokens = term.split(' ').filter((t) => /\p{Script=Latin}/u.test(t) && t.length >= 2);
  const distinctive = tokens.filter((t) => !/^(may|dien|vat|tu|thiet|bi|cho|cung|cap|mua|sam|va|the|of)$/i.test(fold(t)));
  const token = insulators
    ? 'chuỗi'
    : pump
      ? 'bơm'
      : ((distinctive.length ? distinctive : tokens).sort((a, b) => b.length - a.length)[0] ?? '');
  // 复查需继续用完整关键词，不能把“giấy in”放宽成仅“giấy”。
  const query = scope.procurementKeyword?.trim() ? term : insulators ? 'chuỗi cách điện' : pump ? 'máy bơm' : term;
  return { query, token, insulators, pump };
}

function classify(title: string, terms: ReturnType<typeof searchTerms>, relevance: Relevance) {
  const line = fold(title);
  if (/\b(?:khong bao gom|ngoai tru|loai tru|khong mua|thanh ly|ban dau gia)\b/.test(line)) return null;
  if (terms.insulators) {
    if (
      !/\b(?:(?:chuoi|su|bat) cach dien|chuoi (?:neo|do) (?:don|kep|leo) thuy tinh loai \d+kn|cach dien (?:thuy tinh|composite|polymer))\b/.test(
        line,
      )
    )
      return null;
    // 只在判定时映射材料术语，保留原始越南语作为证据。未写钢化或额定规格时不得升为精准命中。
    if (/\b(?:phu kien (?:cho )?chuoi|gia do|cap quang|vien thong)\b/.test(line)) return 'CATEGORY';
    const material = /\bcach dien (?:don |kep )?(?:bang )?thuy tinh (?:cuong luc|toi luyen)\b/.test(line)
      ? 'tempered glass'
      : /\bcach dien (?:don |kep )?(?:bang )?thuy tinh\b/.test(line)
        ? 'glass'
        : /\bcach dien (?:composite|polymer)\b/.test(line)
          ? 'composite'
          : '';
    return relevance(material + ' insulator ' + title) ?? 'CATEGORY';
  }
  if (terms.pump && !/\bbom\b/.test(line)) return null;
  // 越南语 bơm 与 bom 去音标后相同，不能仅靠去音标的词匹配。
  if (terms.pump && !/bơm/iu.test(title)) return null;
  return relevance(title) ?? (terms.pump && /máy bơm|bơm nước|bơm ly tâm/iu.test(title) ? 'CATEGORY' : null);
}

function timestamp(raw: string | undefined) {
  const [, day, month, year, time] = /^(\d{2})\/(\d{2})\/(\d{4}) ([01]\d:[0-5]\d|2[0-3]:[0-5]\d)$/.exec(raw ?? '') ?? [];
  const date = [year, month, day].join('-');
  return time && z.iso.date().safeParse(date).success ? { date, at: Date.parse(date + 'T' + time + ':00+07:00') } : null;
}

class LookupError extends Error {
  constructor(readonly issue: Issue) {
    super(issue);
  }
}

async function page(url: string, fetcher: typeof fetch, signal: AbortSignal) {
  const response = await fetcher(url, { signal, redirect: 'error' });
  const limit = 1_500_000;
  if (!response.ok || response.redirected || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new LookupError(response.ok ? 'FORMAT' : 'HTTP');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new LookupError('FORMAT');
  const decoder = new TextDecoder();
  let size = 0,
    html = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if ((size += value.length) > limit) {
      await reader.cancel();
      throw new LookupError('FORMAT');
    }
    html += decoder.decode(value, { stream: true });
  }
  return (html + decoder.decode()).replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
}

function searchPage(html: string) {
  const count = /Tìm thấy\s*<span\b[^>]*>([\d,.]+)<\/span>\s*kết quả/i.exec(html)?.[1];
  if (!count) throw new LookupError('FORMAT');
  const total = Number(count.replace(/[,.]/g, ''));
  const ids = [...html.matchAll(/<span\b[^>]*>\s*(IB\d{10})\s*<\/span>/gi)];
  if (total && !ids.length) throw new LookupError('FORMAT');
  const cards: Card[] = [];
  for (const [i, hit] of ids.entries()) {
    const part = html.slice(hit.index! + hit[0].length, ids[i + 1]?.index);
    const status = clean(part.match(/<span\b[^>]*>([^<]*)<\/span>/i)?.[1]);
    const anchor = part.match(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([^<]+)<\/a>/i);
    const buyer = clean(part.match(/<p\b[^>]*>\s*Chủ đầu tư\s*<\/p>\s*<p\b[^>]*>([^<]+)<\/p>/i)?.[1]);
    const url = anchor?.[1],
      title = clean(anchor?.[2]);
    if (url && detail.test(url) && buyer && title) cards.push({ id: hit[1]!, url, title, buyer, status });
  }
  if ((total && !cards.length) || cards.length > total) throw new LookupError('FORMAT');
  return { cards, incomplete: total > cards.length, malformed: cards.length !== ids.length };
}

// 线上询价公告中有公开的货物明细表。按同一行的品名、数量和技术指标摘录，不能拼接其他标段的参数。
function quotedItem(html: string, relevance: Relevance) {
  for (const table of html.matchAll(/<thead\b[^>]*>([\s\S]*?)<\/thead>\s*<tbody\b[^>]*>([\s\S]*?)<\/tbody>/gi)) {
    const headers = [...table[1]!.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => clean(m[1]));
    const name = headers.indexOf('Danh mục hàng hóa');
    const specs = headers.indexOf('Thông số kỹ thuật');
    if (name < 0 || specs < 0) continue;
    for (const row of table[2]!.matchAll(/<tr\b[^>]*class="row-parent"[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...row[1]!.matchAll(/<td\b[^>]*>([^<]*)<\/td>/gi)].map((m) => clean(m[1]));
      if (cells.length !== headers.length || !cells[name] || !cells[specs]) continue;
      const summary = cells[name] + ' ' + cells[specs]!.slice(0, 300);
      if (/@|https?:|điện thoại/iu.test(summary) || !relevance(summary)) continue;
      const quantity = cells[headers.indexOf('Khối lượng')],
        unit = cells[headers.indexOf('Đơn vị tính')];
      const amount =
        quantity && /^[\d.,]+$/.test(quantity) && unit && /^[\p{L}\p{N} /²³.-]{1,25}$/u.test(unit) ? ' · ' + quantity + ' ' + unit : '';
      return cells[name] + amount + ' · ' + cells[specs]!.slice(0, 300);
    }
  }
}

function noticePage(
  card: Card,
  html: string,
  at: number,
  rank: ProcurementNotice['relevance'],
  relevance: Relevance,
): ProcurementNotice | null {
  const canonical = /<link\b[^>]*rel="canonical"\s+href="([^"]+)"/i.exec(html)?.[1];
  if (canonical !== card.url) throw new LookupError('FORMAT');
  const info = new Map<string, string>();
  for (const match of html.matchAll(/<div\b[^>]*\binfomation__content__title\b[^>]*>([^<]*)<\/div>\s*<div\b[^>]*>([^<]*)<\/div>/gi)) {
    const key = clean(match[1]),
      value = clean(match[2]);
    if (info.has(key) && info.get(key) !== value) throw new LookupError('FORMAT');
    info.set(key, value);
  }
  const published = timestamp(info.get('Ngày đăng tải'));
  const quoteEnd = info.get('Thời điểm kết thúc chào giá trực tuyến');
  const closes = timestamp(info.get('Thời điểm đóng thầu') ?? quoteEnd);
  if (
    card.id !== info.get('Mã TBMT') ||
    card.buyer !== info.get('Chủ đầu tư') ||
    card.title !== info.get('Tên gói thầu') ||
    !published ||
    !closes ||
    closes.at < published.at ||
    published.at > at
  )
    throw new LookupError('FORMAT');
  if (at - published.at > 3 * 365 * 86400000) return null;
  const status = fold(card.status + ' ' + (info.get('Trạng thái') ?? ''));
  const stage = /\bhuy thau\b|\bda huy\b/.test(status)
    ? 'CANCELLED'
    : /ket qua lua chon/.test(status)
      ? 'RESULT'
      : closes.at <= at || /da dong thau/.test(status)
        ? 'CLOSED'
        : /chua dong thau/.test(status)
          ? 'NOTICE'
          : 'UNKNOWN';
  // 招标地区只取公告给定的采购条件，不能从采购人所在地或招标语言推断投标资格。
  const participation = info.get('Trong nước / Quốc tế');
  const bidScope = participation === 'Trong nước' ? 'DOMESTIC' : participation === 'Quốc tế' ? 'INTERNATIONAL' : undefined;
  const evidence = [card.title];
  if (quoteEnd) {
    const item = quotedItem(html, relevance);
    if (item) evidence.push(item);
  }
  if (bidScope) evidence.push('Trong nước / Quốc tế: ' + participation);
  if (info.get('Hình thức dự thầu') === 'Qua mạng') evidence.push('Hình thức dự thầu: Qua mạng');
  if (info.get('Địa điểm nhận e-HSDT') === 'Website: https://muasamcong.mof.gov.vn') {
    evidence.push('Địa điểm nhận e-HSDT: Website: https://muasamcong.mof.gov.vn');
  }
  return {
    provider: 'VIETNAM',
    countryCode: 'VN',
    id: card.id,
    title: card.title.slice(0, 240),
    buyerName: card.buyer,
    sourceUrl: card.url,
    sourceExcerpt: evidence.join(' · '),
    publishedAt: published.date,
    checkedAt: new Date(at).toISOString(),
    stage,
    submissionDeadline: closes.date,
    relevance: rank,
    ...(bidScope ? { bidScope } : {}),
  };
}

// 历史投标关系复用相同的检索、正文限量及主体校验，不能只凭列表上的标题认定关联。
export const vietnamPages = { index, searchTerms, classify, page, searchPage, noticePage };

export async function inspectVietnam(
  scope: ProcurementScope,
  fetcher: typeof fetch,
  now: () => number,
  relevance: Relevance,
): Promise<ProcurementLookup> {
  const terms = searchTerms(scope);
  const base = { provider: 'VIETNAM' as const, countryCode: scope.countryCode, query: terms.query, notices: [] as ProcurementNotice[] };
  if (scope.countryCode !== 'VN') return { ...base, status: 'UNSUPPORTED_COUNTRY' };
  if (!terms.token) return { ...base, status: 'KEYWORD_REQUIRED' };
  const params = new URLSearchParams({ search: terms.token, ...(terms.insulators ? { invest_field: 'HH' } : {}), per_page: '100' });
  const signal = AbortSignal.timeout(11_000);
  const issueOf = (e: unknown): Issue =>
    signal.aborted || (e instanceof Error && e.name === 'TimeoutError') ? 'TIMEOUT' : e instanceof LookupError ? e.issue : 'CONNECTION';
  try {
    const result = searchPage(await page(index + '?' + params, fetcher, signal));
    let issue: Issue | undefined = result.malformed ? 'FORMAT' : undefined;
    const seen = new Set<string>();
    const selected = result.cards.flatMap((card) => {
      if (seen.has(card.id)) return [];
      seen.add(card.id);
      const rank = classify(card.title, terms, relevance);
      return rank ? [{ card, rank }] : [];
    });
    // 公告可能多次更正，按本站最新优先的顺序核对一个版本。最多两组并发，每组三页。
    const limit = 6;
    for (let i = 0; i < Math.min(selected.length, limit) && !signal.aborted; i += 3) {
      const batch = await Promise.all(
        selected.slice(i, i + 3).map(async ({ card, rank }) => {
          try {
            return noticePage(card, await page(card.url, fetcher, signal), now(), rank, relevance);
          } catch (e) {
            issue ??= issueOf(e);
            return null;
          }
        }),
      );
      for (const notice of batch) if (notice) base.notices.push(notice);
    }
    const partial = result.incomplete || selected.length > limit || issue;
    return {
      ...base,
      status: issue && !base.notices.length ? 'UNAVAILABLE' : partial ? 'PARTIAL' : base.notices.length ? 'FOUND' : 'EMPTY',
      ...(issue ? { issue } : {}),
    };
  } catch (e) {
    return { ...base, status: 'UNAVAILABLE', issue: issueOf(e) };
  }
}
