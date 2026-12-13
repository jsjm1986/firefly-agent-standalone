import { z } from 'zod';
import { directory } from '../market/market-scope.js';
import { htmlToText } from '../source/website-fetcher.js';
import { checkMailDomains, quotedEmails, sharedMailbox } from '../research/procurement-research.js';
import type { ProcurementFinding } from '@firefly/shared';
import type { ProcurementLookup, ProcurementNotice, ProcurementScope } from './public-procurement.js';

const aliases: Record<string, string> = {
  VN: 'Viet Nam',
  LA: 'Lao People’s Democratic Republic',
  KG: 'Kyrgyz Republic',
  EG: 'Egypt, Arab Rep.',
  YE: 'Yemen, Rep.',
  CD: 'Congo, Democratic Republic of',
  TR: 'Türkiye',
};
const text = (value: unknown) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const month = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
function day(value: string) {
  const [, d, m, y] = /^(\d{1,2})-([A-Z][a-z]{2})-(\d{4})$/.exec(value) ?? [];
  const date = y && m && d ? [y, String(month.indexOf(m) + 1).padStart(2, '0'), d.padStart(2, '0')].join('-') : value.slice(0, 10);
  return z.iso.date().safeParse(date).success ? date : '';
}
const CN_WORLD_BANK_KEYWORDS: Array<[RegExp, string]> = [
  [/绝缘子|insulator|isolador/i, 'insulators'],
  [/水泵|循环泵|离心泵/i, 'pumps'],
  [/变压器|变电站/i, 'transformers'],
  [/开关柜|断路器|配电/i, 'switchgear'],
  [/电缆|光缆|导线/i, 'cables'],
  [/光伏|太阳能|逆变器/i, 'solar photovoltaic'],
  [/储能|锂电|电池/i, 'battery energy storage'],
  [/医疗|诊断|监护|影像|超声|手术/i, 'medical equipment'],
  [/阀门|管道|法兰/i, 'valves'],
  [/农机|灌溉|水处理/i, 'water treatment'],
  [/冷链|制冷|暖通|空调/i, 'refrigeration'],
  [/工程机械|叉车|起重机/i, 'construction machinery'],
  [/软件|信息化|数字化|云平台|AI|物联网/i, 'software information system'],
  [/实验室|检测仪器|传感器/i, 'laboratory instruments'],
  [/照明|路灯|LED/i, 'lighting'],
];

const WB_QUERY_STOPWORDS = new Set(['and', 'for', 'the', 'with', 'of', 'in', 'to', 'equipment', 'system', 'systems', 'supply']);

const productQuery = (scope: ProcurementScope) => {
  const explicit = text(scope.procurementKeyword)
    .replace(/[^\p{L}\p{N} .-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
  if (explicit) return explicit;
  for (const [pattern, mapped] of CN_WORLD_BANK_KEYWORDS) {
    if (pattern.test(scope.product)) return mapped;
  }
  return text(scope.product)
    .replace(/[^\p{L}\p{N} .-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
};

function matchesMultiWordQuery(sentenceFolded: string, queryFolded: string): number {
  const exactIdx = sentenceFolded.indexOf(queryFolded.replace(/s$/, ''));
  if (exactIdx >= 0) return exactIdx;
  const tokens = queryFolded
    .split(/[\s-]+/)
    .map((t) => t.replace(/s$/, ''))
    .filter((t) => t.length >= 4 && !WB_QUERY_STOPWORDS.has(t));
  if (tokens.length < 2) return -1;
  const positions = tokens.map((tok) => sentenceFolded.indexOf(tok));
  if (positions.every((pos) => pos >= 0)) return Math.min(...positions);
  return -1;
}

// World Bank Procurement Notices, CC BY 4.0. The publisher provides contact fields separately
// from the invitation text. A project contact is never proof of purchasing authority.
export async function inspectWorldBank(
  scope: ProcurementScope,
  fetcher: typeof fetch,
  now: () => number,
  relevance: (line: string) => ProcurementNotice['relevance'] | null,
  mx: typeof checkMailDomains = checkMailDomains,
): Promise<ProcurementLookup> {
  const countryCode = scope.countryCode;
  const country = aliases[countryCode] ?? directory.find((d) => d.code === countryCode)?.en;
  const query = productQuery(scope);
  const base = { provider: 'WORLD_BANK' as const, countryCode, query, notices: [] as ProcurementNotice[] };
  if (!country) return { ...base, status: 'UNSUPPORTED_COUNTRY' };
  if (!query) return { ...base, status: 'KEYWORD_REQUIRED' };
  const params = new URLSearchParams({
    format: 'json',
    rows: '25',
    os: '0',
    srt: 'noticedate',
    order: 'desc',
    qterm: query,
    project_ctry_name: country,
  });
  const signal = AbortSignal.timeout(9500);
  try {
    const response = await fetcher('https://search.worldbank.org/api/v2/procnotices?' + params, { signal, redirect: 'error' });
    if (!response.ok) return { ...base, status: 'UNAVAILABLE', issue: 'HTTP' };
    if (Number(response.headers.get('content-length')) > 6_000_000) return { ...base, status: 'UNAVAILABLE', issue: 'FORMAT' };
    const payload = (await response.json()) as { procnotices: Record<string, unknown>[]; total?: number };
    if (!Array.isArray(payload?.procnotices)) return { ...base, status: 'UNAVAILABLE', issue: 'FORMAT' };
    const stamp = new Date(now()).toISOString();
    const today = stamp.slice(0, 10);
    const seen = new Set<string>();
    for (const r of payload.procnotices.slice(0, 25)) {
      const id = text(r?.['id']);
      const publishedAt = day(text(r?.['noticedate']));
      if (
        !/^OP\d{8,10}$/.test(id) ||
        seen.has(id) ||
        text(r['project_ctry_name']) !== country ||
        !publishedAt ||
        publishedAt > today ||
        now() - Date.parse(publishedAt) > 3 * 365 * 86400000
      )
        continue;
      const title = text(r['bid_description']);
      const body = htmlToText(text(r['notice_text']).slice(0, 180_000)).replace(/\s+/g, ' ');
      const awarded = /award/i.test(text(r['notice_type']));
      // Award tables name winning suppliers and losing bidders, not items being purchased.
      const description = awarded ? '' : body;
      const sentences = [title, ...description.split(/(?<=[.!?;])\s+/u)];
      const matches = sentences.flatMap((sentence) => {
        const at = matchesMultiWordQuery(fold(sentence), fold(query));
        const line = at < 0 ? sentence.slice(0, 650) : sentence.slice(Math.max(0, at - 160), at + 450);
        const intent =
          sentence === title ||
          /\b(?:supply|procurement|purchase|delivery|acquisition|provision|lot|suministro|fornecimento|fourniture|services)\b/i.test(line);
        if (/\b(?:exclud(?:es?|ing|ed)|not required|not included|except for|previous experience)\b/i.test(line)) return [];
        const matched = relevance(line);
        if (!intent || /\b(?:awarded bidder|bid price at opening|evaluated bid price|contract price)\b/i.test(line)) return [];
        const relatedPump = query === 'pumps' && /\b(?:motobombas?|bombas? (?:de|para) (?:agua|circulacao)|pompes?)\b/.test(fold(line));
        const rank = matched ?? ((at >= 0 && query.length >= 4) || relatedPump ? ('CATEGORY' as const) : null);
        return rank ? [{ line, rank }] : [];
      });
      const match =
        matches.find((m) => m.rank === 'PRODUCT') ?? matches.find((m) => /porcelain|silicone|glass|tempered/i.test(m.line)) ?? matches[0];
      if (!match) continue;
      const form = text(r['notice_type']);
      const status = text(r['notice_status']);
      const deadline = day(text(r['submission_deadline_date']));
      const stage = /cancel|withdraw/i.test(status + ' ' + form)
        ? 'CANCELLED'
        : /award/i.test(form)
          ? 'RESULT'
          : deadline && deadline < today
            ? 'CLOSED'
            : status === 'Published' && /Invitation for Bids|Request for (?:Bids|Expressions of Interest|Proposals|Quotations)/i.test(form)
              ? 'NOTICE'
              : 'UNKNOWN';
      const sourceUrl = 'https://projects.worldbank.org/en/projects-operations/procurement-detail/' + id;
      const buyerName = text(r['contact_organization']).slice(0, 240);
      const common = { purpose: 'PROJECT_ONLY' as const, checkedAt: stamp, sourceUrl, anchorUrl: sourceUrl, countryCode };
      const findings: ProcurementFinding[] = [];
      if (buyerName && stage === 'NOTICE' && deadline && deadline > today) {
        const name = text(r['contact_name']);
        if (name.length >= 3 && name.length < 100 && !/@|\d|^n\/a|unknown|not applicable/i.test(name) && name !== buyerName) {
          const email = text(r['contact_email']).toLowerCase();
          const personal =
            email &&
            quotedEmails(email)[0] === email &&
            !sharedMailbox(email) &&
            name.split(' ').some((word) => word.length > 2 && email.split('@')[0]!.includes(fold(word)));
          findings.push({
            ...common,
            kind: personal ? 'PERSON_EMAIL' : 'PERSON',
            name,
            role: '公告指定联络人',
            ...(personal ? { email } : {}),
            sourceExcerpt: personal ? name + ' · ' + email : name,
          });
        }
        for (const email of quotedEmails(body)) {
          const at = body.toLowerCase().indexOf(email);
          const excerpt = body.slice(Math.max(0, at - 155), at + email.length + 65);
          if (
            findings.some((f) => f.email === email) ||
            !/^(procurement|tender|purchase|compras|bids|licita|supply|acquisition)/i.test(email) ||
            !/bidder|information|contact|e-?mail|inquir|contacto|informação/i.test(excerpt) ||
            /complaint|fraud|integrity|grievance/i.test(excerpt)
          )
            continue;
          findings.push({ ...common, kind: 'ROLE_EMAIL', email, role: '招标咨询，限本项目', sourceExcerpt: excerpt });
          if (findings.length >= 3) break;
        }
      }
      seen.add(id);
      base.notices.push({
        provider: 'WORLD_BANK',
        countryCode,
        sourceUrl,
        checkedAt: stamp,
        id,
        title: (title || text(r['project_name']) || form).slice(0, 200),
        sourceExcerpt: match.line,
        buyerName,
        publishedAt,
        stage,
        relevance: match.rank,
        ...(deadline ? { submissionDeadline: deadline } : {}),
        ...(findings.length ? { projectContacts: findings } : {}),
      });
    }
    await mx(base.notices.flatMap((n) => n.projectContacts ?? []));
    // A low hit count can also mean that terms only occur in old awards or supplier names.
    return { ...base, status: Number(payload.total) > 25 ? 'PARTIAL' : base.notices.length ? 'FOUND' : 'EMPTY' };
  } catch (err) {
    return { ...base, status: 'UNAVAILABLE', issue: signal.aborted ? 'TIMEOUT' : err instanceof SyntaxError ? 'FORMAT' : 'CONNECTION' };
  }
}
