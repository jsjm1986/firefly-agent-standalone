import { quotedEmails, checkMailDomains } from '../research/procurement-research.js';
import { buyerSite, cpvInScope, procurementChecks, portalRequired } from './notice-review.js';
import { publicOrders } from './public-orders.js';
import { reverseSec } from './reverse-sec.js';
import { reverseCanada } from './reverse-canada.js';
import { reverseUk, reverseUkTrader } from './reverse-uk.js';
import { reverseBank } from './reverse-bank.js';
import { reverseBrazil } from './reverse-brazil.js';
import { inspectBuyerTransactions } from './buyer-transactions.js';
import { inspectCustomsMarket } from './customs-market.js';
import type { AwardQuery, AwardResult } from './award-types.js';
import { inspectVietnamAwards, inspectWorldBankAwards } from './vietnam-awards.js';
import { inspectUKAwards, ukContractReader } from './uk-awards.js';
import { inspectBrazilAwards } from './brazil-awards.js';
import { inspectCompras } from './compras-br.js';
import { inspectUK } from './uk.js';
import { inspectVietnam } from './vietnam.js';
import { inspectWorldBank } from './world-bank.js';
import type { ProcurementFinding } from '@firefly/shared';

export type ProcurementNotice = {
  buyerWebsite?: string;
  reviewReasons?: string[];
  deadlineKind?: 'REQUEST' | 'TENDER';
  bidScope?: 'DOMESTIC' | 'INTERNATIONAL';
  projectContacts?: ProcurementFinding[];
  provider: 'TED' | 'PNCP' | 'WORLD_BANK' | 'VIETNAM' | 'UK' | 'COMPRAS_BR';
  id: string;
  countryCode: string;
  title: string;
  buyerName: string;
  buyerRegistration?: string;
  contact?: { email: string; role: string; name?: string; excerpt: string };
  sourceUrl: string;
  sourceExcerpt: string;
  publishedAt: string;
  checkedAt: string;
  stage: 'NOTICE' | 'CLOSED' | 'RESULT' | 'CANCELLED' | 'UNKNOWN';
  submissionDeadline?: string;
  relevance: 'PRODUCT' | 'CATEGORY';
};

export type ProcurementScope = {
  countryCode: string;
  product: string;
  cpvCode?: string;
  procurementKeyword?: string;
};
type Relevance = ProcurementNotice['relevance'];
type ResearchProfile = { cpv?: string; keyword?: string; portuguese?: string; relevance: (text: string) => Relevance | null };

export type ProcurementLookup = {
  countryCode: string;
  provider: ProcurementNotice['provider'] | null;
  status: 'FOUND' | 'EMPTY' | 'PARTIAL' | 'UNAVAILABLE' | 'UNSUPPORTED_COUNTRY' | 'KEYWORD_REQUIRED';
  notices: ProcurementNotice[];
  query?: string;
  keywordSource?: 'CONFIRMED' | 'TRANSLATED';
  issue?: 'TIMEOUT' | 'CONNECTION' | 'HTTP' | 'FORMAT';
};

const TED_SEARCH = 'https://api.ted.europa.eu/v3/notices/search';
const BRAZIL_PORTAL = 'https://pncp.gov.br';
const TED_COUNTRY: Record<string, string> = {
  AT: 'AUT',
  BE: 'BEL',
  BG: 'BGR',
  CY: 'CYP',
  CZ: 'CZE',
  DE: 'DEU',
  DK: 'DNK',
  EE: 'EST',
  ES: 'ESP',
  FI: 'FIN',
  FR: 'FRA',
  GR: 'GRC',
  HR: 'HRV',
  HU: 'HUN',
  IE: 'IRL',
  IT: 'ITA',
  LT: 'LTU',
  LU: 'LUX',
  LV: 'LVA',
  MT: 'MLT',
  NL: 'NLD',
  PL: 'POL',
  PT: 'PRT',
  RO: 'ROU',
  SE: 'SWE',
  SI: 'SVN',
  SK: 'SVK',
};
export function nationalProcurementProvider(countryCode: string): ProcurementLookup['provider'] {
  if (countryCode === 'BR') return 'PNCP';
  if (countryCode === 'GB') return 'UK';
  if (countryCode === 'VN') return 'VIETNAM';
  return Object.hasOwn(TED_COUNTRY, countryCode) ? 'TED' : null;
}
export function supportsPublicProcurement(countryCode: string): boolean {
  return !!nationalProcurementProvider(countryCode);
}
const language: Record<string, string> = { ES: 'spa', DE: 'deu', FR: 'fra', IT: 'ita', PT: 'por' };
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');
const fold = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const plainList = (value: unknown) => (Array.isArray(value) ? value : [value]).map(text).filter(Boolean);
function localizedList(value: unknown, preferred: string) {
  const names = record(value);
  return plainList(names[preferred] ?? names['eng'] ?? Object.values(names)[0] ?? value);
}

// 只接受公告中直接把岗位和邮箱写在一起的联系行。供应商、平台客服或多买家共享的地址不归属个人。
function procurementContact(fields: unknown[]): ProcurementNotice['contact'] {
  const role =
    /^(agente de contratação|pregoeir[oa]|comissão (?:permanente )?de licitação|(?:departamento|setor|coordenação) de (?:compras|licitações)|procurement (?:office|officer|department|team)|purchasing department|vergabestelle|servicio de contratación|service des marchés publics)\s*[:–—-]\s*(?:(?:e-?mail|correio eletrônico)\s*[:–—-]?\s*)?([\w.+-]+@(?:[\w-]+\.)+[a-z]{2,63})[.!]?$/iu;
  const contacts = new Map<string, NonNullable<ProcurementNotice['contact']>>();
  for (const field of fields) {
    if (typeof field !== 'string') continue;
    for (const line of field.split(/[\r\n;]|(?<=[.!?])\s+/u)) {
      const excerpt = line.trim();
      if (excerpt.length > 340) continue;
      const match = role.exec(excerpt);
      if (!match) continue;
      const email = match[2]!;
      if (email.includes('..') || email.startsWith('.') || email.includes('.@')) continue;
      contacts.set(email.toLowerCase(), { role: match[1]!, email, excerpt });
    }
  }
  return contacts.size === 1 ? contacts.values().next().value : undefined;
}

class ProcurementError extends Error {
  constructor(readonly issue: NonNullable<ProcurementLookup['issue']>) {
    super('公开采购来源暂不可用');
  }
}

function namedSpecifications(value: string): Set<string> {
  const units: Record<string, { unit: string; multiplier: number }> = {
    kv: { unit: 'v', multiplier: 1000 },
    千伏: { unit: 'v', multiplier: 1000 },
    v: { unit: 'v', multiplier: 1 },
    kn: { unit: 'kn', multiplier: 1 },
    千牛: { unit: 'kn', multiplier: 1 },
    mm: { unit: 'mm', multiplier: 1 },
    毫米: { unit: 'mm', multiplier: 1 },
  };
  const matches = fold(value).matchAll(/(\d+(?:[.,]\d+)?)\s*(kv|kn|mm|千伏|千牛|毫米|v)(?![a-z])/g);
  return new Set(
    [...matches].map((match) => {
      const scale = units[match[2]!]!;
      return Number(match[1]!.replace(',', '.')) * scale.multiplier + scale.unit;
    }),
  );
}

export function procurementStage(
  notice: Pick<ProcurementNotice, 'stage' | 'submissionDeadline'>,
  today = new Date().toISOString().slice(0, 10),
): ProcurementNotice['stage'] {
  return notice.stage === 'NOTICE' && notice.submissionDeadline && notice.submissionDeadline < today ? 'CLOSED' : notice.stage;
}

function profileFor(scope: ProcurementScope): ResearchProfile {
  const product = fold(scope.product);
  const requestedSpecs = namedSpecifications(scope.product);
  const hasRequestedSpecs = (candidate: string) => {
    const observed = namedSpecifications(candidate);
    return [...requestedSpecs].every((value) => observed.has(value));
  };
  const insulator = /绝缘子|insulator|isolador|aislador/.test(product);
  const term = text(scope.procurementKeyword)
    .replace(/[^\p{L}\p{N} .,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 128);
  const keyword =
    term ||
    (/\p{Script=Latin}/u.test(product) && !/\p{Script=Han}/u.test(product)
      ? text(scope.product)
          .replace(/[^\p{L}\p{N} .,-]/gu, ' ')
          .trim()
          .slice(0, 128)
      : '');
  const explicitCpv = /^\d{8}$/.test(scope.cpvCode ?? '') ? scope.cpvCode : undefined;
  const cpv = explicitCpv ?? (insulator ? '44111511' : undefined);
  const keywordTokens = fold(keyword)
    .split(/[\s,/-]+/)
    .map((t) => t.replace(/s$/, ''))
    .filter((t) => t.length >= 3 && !['and', 'for', 'the', 'with', 'del', 'der', 'und', 'des', 'les', 'para', 'con'].includes(t));
  const exact = (value: string): Relevance | null => {
    if (!keyword) return null;
    const normalized = fold(value);
    const phrase = fold(keyword);
    const exactPhrase = /[\p{Script=Han}\p{Script=Thai}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(phrase)
      ? normalized.includes(phrase)
      : (' ' + normalized.replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ').includes(' ' + phrase.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ');
    // A broad description can mention both a service and a government department
    // without procuring the service. Keep distant tokens as research only.
    const words = normalized.split(/[^\p{L}\p{N}]+/u).map((w) => w.replace(/s$/, ''));
    const close =
      keywordTokens.length >= 2 &&
      words.some((word, i) => {
        if (word !== keywordTokens[0]) return false;
        // A specific three-word product can include one extra technical modifier.
        let gap = 0;
        for (let j = 1; j < keywordTokens.length; j++) {
          if (words[i + j + gap] === keywordTokens[j]) continue;
          if (gap || keywordTokens.length < 3 || words[i + j + 1] !== keywordTokens[j]) return false;
          gap = 1;
        }
        return true;
      });
    if (exactPhrase || close) return hasRequestedSpecs(value) ? 'PRODUCT' : 'CATEGORY';
    if (keywordTokens.length >= 2 && keywordTokens.every((t) => words.includes(t))) return 'CATEGORY';
    return null;
  };
  const insulatorWord = /\b(?:insulator|aislador|isolador|isolateur|isolatore|isolator)[a-z]*\b|绝缘子/;
  const glass = /\b(?:glass|vidro|vidrio|verre|vetro|glas)\b|玻璃/;
  const composite = /\b(?:composite|polimeric|polymeric|komposit)[a-z]*\b|复合/;
  const tempered = /\b(?:tempered|toughened|templad|temperad|tremp|gehartet)[a-z]*\b|钢化/;
  const classifyInsulator =
    (material: RegExp, requireTempered = false) =>
    (value: string): Relevance | null => {
      const normalized = fold(value);
      const insulatorPosition = normalized.search(insulatorWord);
      if (insulatorPosition < 0) return null;
      const item = normalized.slice(Math.max(0, insulatorPosition - 90), insulatorPosition + 115);
      const connectedItem =
        /\b(?:telecomunicac|telecommunication|fibra optica|fiber[- ]optic|fibre optique|cabo[s]? optico)[a-z]*\b|光纤|通信线缆/.test(
          normalized,
        ) ||
        /^(?:pino|parafuso|suporte|arruela|ferragem|bolt|washer|bracket|pin|support bracket)\b/.test(normalized) ||
        /^(?:螺栓|螺丝|销轴|垫圈|绝缘子支架|绝缘子金具)/.test(normalized);
      return !connectedItem && material.test(item) && (!requireTempered || tempered.test(item)) && hasRequestedSpecs(item)
        ? 'PRODUCT'
        : 'CATEGORY';
    };
  if (insulator && glass.test(product)) {
    return {
      ...(cpv ? { cpv } : {}),
      portuguese: term || 'isolador de vidro',
      relevance: classifyInsulator(glass, tempered.test(product)),
    };
  }
  if (insulator && composite.test(product)) {
    return { ...(cpv ? { cpv } : {}), portuguese: term || 'isolador polimérico', relevance: classifyInsulator(composite) };
  }
  return { ...(cpv ? { cpv } : {}), ...(keyword ? { keyword, portuguese: keyword } : {}), relevance: exact };
}

function dateOnly(value: unknown) {
  const day = text(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day ? day : '';
}

export function createPublicProcurement(fetcher: typeof fetch = fetch, now = Date.now, checkDomains = checkMailDomains) {
  const contracts = ukContractReader(fetcher, now);
  const cache = new Map<string, { expires: number; result: Promise<ProcurementLookup> }>();
  const minimumDate = () => new Date(now() - 3 * 365 * 86_400_000).toISOString().slice(0, 10);
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const validDate = (date: string) => date >= minimumDate() && date <= today();
  const get = async (url: string, signal: AbortSignal, init?: RequestInit, alternateUrl = url): Promise<unknown> => {
    // PNCP 搜索偶发主动断连。先改查普通词组，仍失败再回到精确短语，所有请求共用一份总超时。
    const attempts = alternateUrl === url ? 2 : 3;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 160 * attempt));
      if (signal.aborted) throw new ProcurementError('TIMEOUT');
      const request = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      try {
        const response = await fetcher(attempt === 1 ? alternateUrl : url, { ...init, signal: request, redirect: 'error' });
        if (response.ok) return await response.json();
        await response.body?.cancel();
        if (attempt + 1 === attempts || ![429, 502, 503, 504].includes(response.status)) throw new ProcurementError('HTTP');
        if (response.status === 429 && response.headers.has('retry-after')) throw new ProcurementError('HTTP');
      } catch (error) {
        if (error instanceof ProcurementError) throw error;
        if (request.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
          if (signal.aborted || attempt + 1 === attempts) throw new ProcurementError('TIMEOUT');
        } else if (error instanceof SyntaxError || error instanceof TypeError) {
          if (attempt + 1 === attempts) throw new ProcurementError(error instanceof SyntaxError ? 'FORMAT' : 'CONNECTION');
        } else throw error;
      }
    }
    throw new ProcurementError('CONNECTION');
  };

  async function readTed(scope: ProcurementScope, topics: ResearchProfile, signal: AbortSignal): Promise<ProcurementNotice[]> {
    const buyerCountry = TED_COUNTRY[scope.countryCode];
    if (!buyerCountry || (!topics.cpv && !topics.keyword)) return [];
    const filter = topics.cpv ? `classification-cpv = ${topics.cpv}` : `FT ~ ("${topics.keyword}")`;
    const query = `${filter} AND buyer-country = ${buyerCountry} AND publication-date >= ${minimumDate().replaceAll('-', '')} SORT BY publication-date DESC`;
    const raw = record(
      await get(TED_SEARCH, signal, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query,
          limit: 20,
          page: 1,
          scope: 'ALL',
          fields: [
            'publication-number',
            'publication-date',
            'notice-title',
            'buyer-name',
            'buyer-email',
            'buyer-internet-address',
            'organisation-internet-address-buyer',
            'main-classification-proc',
            'main-classification-lot',
            'title-proc',
            'title-lot',
            'buyer-contact-point',
            'buyer-country',
            'classification-cpv',
            'form-type',
            'deadline-receipt-tender-date-lot',
            'deadline-receipt-request-date-lot',
            'description-proc',
            'description-lot',
          ],
        }),
      }),
    );
    if (!Array.isArray(raw['notices'])) throw new ProcurementError('FORMAT');
    const notices: ProcurementNotice[] = raw['notices'].flatMap<ProcurementNotice>((entry) => {
      const row = record(entry);
      const id = text(row['publication-number']);
      const publishedAt = dateOnly(row['publication-date']);
      const buyers = localizedList(row['buyer-name'], language[scope.countryCode] ?? 'eng');
      const countries = new Set(plainList(row['buyer-country']));
      const cpvCodes = plainList(row['classification-cpv']).flatMap((item) => item.split(/[^\d-]+/));
      const titles = localizedList(row['notice-title'], language[scope.countryCode] ?? 'eng');
      const title = titles[0]?.slice(0, 600);
      if (
        !/^\d{1,8}-\d{4}$/.test(id) ||
        !validDate(publishedAt) ||
        !title ||
        countries.size !== 1 ||
        !countries.has(buyerCountry) ||
        (topics.cpv && !cpvCodes.some((item) => cpvInScope(topics.cpv!, item.split('-')[0]!)))
      )
        return [];
      const tenderDates = plainList(row['deadline-receipt-tender-date-lot']);
      const deadlines = [
        ...new Set((tenderDates.length ? tenderDates : plainList(row['deadline-receipt-request-date-lot'])).map(dateOnly).filter(Boolean)),
      ].sort();
      const submissionDeadline = deadlines.at(-1);
      const site =
        buyers.length === 1
          ? buyerSite([...plainList(row['buyer-internet-address']), ...plainList(row['organisation-internet-address-buyer'])])
          : undefined;
      const mainCodes = (key: string) =>
        plainList(row[key])
          .map((s) => s.split('-')[0]!)
          .filter((s) => /^\d{8}$/.test(s));
      const procedure = mainCodes('main-classification-proc');
      const lots = mainCodes('main-classification-lot');
      const primary = [...procedure, ...lots];
      const languageCode = language[scope.countryCode] ?? 'eng';
      const descriptions = [
        ...localizedList(row['title-proc'], languageCode),
        ...localizedList(row['title-lot'], languageCode),
        ...localizedList(row['description-lot'], languageCode),
        ...localizedList(row['description-proc'], languageCode),
      ];
      const content = [title, ...descriptions].join(' ');
      const portal = portalRequired(content);
      const reasons = procurementChecks(content);
      if (portal) reasons.push('公告限定平台沟通，请通过指定入口咨询');
      if (deadlines.length > 1) reasons.push('分包截止日期不一致，请核对对应标段');
      if (!tenderDates.length && submissionDeadline) reasons.push('这是参与申请截止日，请先核对预审资格');
      if (topics.cpv && primary.length && !primary.some((c) => cpvInScope(topics.cpv!, c)))
        reasons.push('产品仅在附属分类出现，请核实是否可单独供应');
      else if (
        topics.cpv &&
        procedure.length &&
        !procedure.some((c) => cpvInScope(topics.cpv!, c)) &&
        lots.some((c) => cpvInScope(topics.cpv!, c))
      )
        reasons.push('仅部分标段匹配，请核对标段编号、数量和单独投标资格');
      else if (lots.length > 1 || tenderDates.length > 1 || localizedList(row['title-lot'], languageCode).length > 1)
        reasons.push('公告含多个标段，请核对产品、数量及对应截止日');
      const contact = !portal && buyers.length === 1 && buyers[0] ? procurementContact(descriptions) : undefined;
      const matching = [...descriptions, title]
        .flatMap((entry) => entry.split(/(?<=\p{L}[.!?])\s+/u))
        .filter(
          (entry) =>
            entry.length <= 700 &&
            !/\b(?:excluding|excluded|not required|not included|except for|non requis|nicht enthalten|ausgenommen)\b|不包含|不需要/iu.test(
              entry,
            ),
        )
        .find((entry) => topics.relevance(entry) === 'PRODUCT');
      if (
        matching === title &&
        descriptions.length &&
        title.includes(' – ') &&
        topics.relevance(title.split(' – ').slice(2).join(' ')) !== 'PRODUCT'
      )
        reasons.push('产品词只出现在公告分类标题，请核对采购清单');
      const form = text(row['form-type']);
      const stage = form === 'competition' ? 'NOTICE' : form === 'result' ? 'RESULT' : 'UNKNOWN';
      const sourceUrl = `https://ted.europa.eu/en/notice/-/detail/${id}`;
      const checkedAt = new Date(now()).toISOString();
      const emails = [...new Set(plainList(row['buyer-email']).map((e) => e.toLowerCase()))];
      const email = emails[0];
      const points = plainList(row['buyer-contact-point']);
      const point = points.length === 1 ? points[0]?.slice(0, 120) : undefined;
      const projectContacts: ProcurementFinding[] = [];
      // TED 买方邮箱只用于核对本项目。不根据邮箱、联络点推断个人身份或采购权限。
      if (
        stage === 'NOTICE' &&
        !portal &&
        matching &&
        buyers.length === 1 &&
        buyers[0] &&
        email &&
        emails.length === 1 &&
        quotedEmails(email)[0] === email &&
        submissionDeadline &&
        deadlines.length === 1 &&
        submissionDeadline >= today() &&
        !/helpdesk|support|complaint|privacy|noreply|invoice|payment|datenschutz/i.test(email + ' ' + (point ?? ''))
      ) {
        projectContacts.push({
          kind: 'PUBLIC_INBOX',
          role: '公告买方邮箱，限本项目',
          email,
          countryCode: scope.countryCode,
          sourceUrl,
          anchorUrl: sourceUrl,
          checkedAt,
          deadline: submissionDeadline,
          purpose: 'PROJECT_ONLY',
          authority: 'PROJECT_CONTACT',
          sourceExcerpt: [buyers[0].slice(0, 200), point, email].filter(Boolean).join(' · '),
        });
      }
      return [
        {
          provider: 'TED',
          ...(site ? { buyerWebsite: site } : {}),
          ...(reasons.length ? { reviewReasons: reasons } : {}),
          ...(submissionDeadline ? { deadlineKind: tenderDates.length ? ('TENDER' as const) : ('REQUEST' as const) } : {}),
          id,
          countryCode: scope.countryCode,
          title,
          buyerName: buyers.length === 1 ? buyers[0]!.slice(0, 240) : '',
          sourceUrl,
          ...(projectContacts.length ? { projectContacts } : {}),
          sourceExcerpt: matching?.slice(0, 700) ?? title,
          publishedAt,
          checkedAt,
          stage: procurementStage({ stage, ...(submissionDeadline ? { submissionDeadline } : {}) }, today()),
          ...(submissionDeadline ? { submissionDeadline } : {}),
          ...(contact ? { contact } : {}),
          relevance: matching ? 'PRODUCT' : 'CATEGORY',
        },
      ];
    });
    const contacts = notices.flatMap((n) => n.projectContacts ?? []);
    if (contacts.length) await checkDomains(contacts);
    return notices;
  }

  const pncpRequest: RequestInit = { headers: { accept: 'application/json', connection: 'close' } };

  async function readPncp(
    topics: ResearchProfile,
    signal: AbortSignal,
    incomplete: (error: unknown) => void,
  ): Promise<ProcurementNotice[]> {
    if (!topics.portuguese) return [];
    const term = topics.portuguese.replaceAll('"', '');
    if (!term) return [];
    const params = new URLSearchParams({
      q: `"${term}"`,
      tipos_documento: 'edital',
      status: 'todos',
      ordenacao: '-data',
      pagina: '1',
      tam_pagina: '12',
    });
    const url = BRAZIL_PORTAL + '/api/search/?' + params;
    params.set('q', term);
    const raw = record(await get(url, signal, pncpRequest, BRAZIL_PORTAL + '/api/search/?' + params));
    if (!Array.isArray(raw['items'])) throw new ProcurementError('FORMAT');
    const candidates = raw['items'].slice(0, 12).map(record);
    const notices = await Promise.all(
      candidates.map(async (row, index): Promise<ProcurementNotice | null> => {
        const path = text(row['item_url']);
        const id = text(row['numero_controle_pncp']);
        const publishedAt = dateOnly(row['data_publicacao_pncp']);
        const buyerName = text(row['orgao_nome']).slice(0, 240);
        const buyerRegistration = text(row['orgao_cnpj']);
        const description = text(row['description']);
        const parts = /^\/compras\/(\d{14})\/(\d{4})\/(\d{1,10})$/.exec(path);
        if (!parts || !id || parts[1] !== buyerRegistration || !buyerName || !validDate(publishedAt)) return null;
        const basePath = `/api/pncp/v1/orgaos/${buyerRegistration}/compras/${parts[2]}/${parts[3]}`;
        let relevance = topics.relevance(description);
        let excerpt = relevance ? description : '';
        if (relevance !== 'PRODUCT' && index < 6 && !signal.aborted) {
          const items = await get(BRAZIL_PORTAL + basePath + '/itens?pagina=1&tamanhoPagina=50', signal, pncpRequest).catch(
            (error: unknown) => {
              incomplete(error);
              return [];
            },
          );
          const values = Array.isArray(items) ? items : (record(items)['itens'] ?? record(items)['data']);
          if (!Array.isArray(values)) incomplete(new ProcurementError('FORMAT'));
          const lines = list(values);
          const classified = lines.map((item) => {
            const line = text(record(item)['descricao']);
            return { line, relevance: topics.relevance(line) };
          });
          const match =
            classified.find((candidate) => candidate.relevance === 'PRODUCT') ??
            classified.find((candidate) => candidate.relevance === 'CATEGORY');
          if (match?.relevance) {
            excerpt = match.line;
            relevance = match.relevance;
          }
        }
        if (!excerpt || !relevance) return null;
        const stage = row['cancelado'] === true ? 'CANCELLED' : row['tem_resultado'] === true ? 'RESULT' : 'NOTICE';
        const fields = [row['description'], row['informacao_complementar']];
        let submissionDeadline = dateOnly(row['data_encerramento_proposta'] ?? row['dataEncerramentoProposta']);
        if (!submissionDeadline && stage === 'NOTICE' && relevance === 'PRODUCT' && index < 6 && !signal.aborted) {
          const detail = record(
            await get(BRAZIL_PORTAL + basePath, signal, pncpRequest).catch((error: unknown) => {
              incomplete(error);
              return null;
            }),
          );
          submissionDeadline = dateOnly(detail['dataEncerramentoProposta']);
          fields.push(detail['informacaoComplementar']);
        }
        const contact = procurementContact(fields);
        const window = submissionDeadline ? { submissionDeadline } : {};
        return {
          provider: 'PNCP',
          id,
          countryCode: 'BR',
          buyerName,
          buyerRegistration,
          ...(contact ? { contact } : {}),
          title: text(row['title']).slice(0, 150) || '巴西公开采购公告',
          sourceExcerpt: excerpt.slice(0, 700),
          sourceUrl: BRAZIL_PORTAL + '/app/editais' + path.slice('/compras'.length),
          publishedAt,
          checkedAt: new Date(now()).toISOString(),
          stage: procurementStage({ stage, ...window }, today()),
          ...window,
          relevance,
        };
      }),
    );
    return notices.filter((notice): notice is ProcurementNotice => Boolean(notice));
  }

  function inspect(scope: ProcurementScope): Promise<ProcurementLookup> {
    const { countryCode } = scope;
    const provider = nationalProcurementProvider(countryCode);
    if (!provider) return Promise.resolve({ countryCode, provider, status: 'UNSUPPORTED_COUNTRY', notices: [] });
    const topics = profileFor(scope);
    if (provider === 'UK') return inspectUK(scope, fetcher, now, topics.relevance);
    if (provider === 'VIETNAM') return inspectVietnam(scope, fetcher, now, topics.relevance);
    const query = countryCode === 'BR' ? topics.portuguese : (topics.cpv ?? topics.keyword);
    if (!query) return Promise.resolve({ countryCode, provider, status: 'KEYWORD_REQUIRED', notices: [] });
    const key = JSON.stringify([countryCode, fold(scope.product), query, topics.keyword, topics.cpv]);
    const existing = cache.get(key);
    if (existing && existing.expires > now()) return existing.result;
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    const signal = AbortSignal.timeout(12_000);
    const issueOf = (e: unknown) => (signal.aborted ? 'TIMEOUT' : e instanceof ProcurementError ? e.issue : 'CONNECTION');
    let issue: ProcurementLookup['issue'];
    const pending =
      countryCode === 'BR'
        ? readPncp(topics, signal, (e) => {
            issue ??= issueOf(e);
          })
        : readTed(scope, topics, signal);
    const result = pending
      .then((notices): ProcurementLookup => {
        if (issue) cache.delete(key);
        return {
          countryCode,
          provider,
          query,
          status: issue ? 'PARTIAL' : notices.length ? 'FOUND' : 'EMPTY',
          ...(issue ? { issue } : {}),
          notices: [...new Map(notices.map((item) => [item.sourceUrl, item])).values()],
        };
      })
      .catch((e: unknown): ProcurementLookup => {
        cache.delete(key);
        return { countryCode, provider, query, status: 'UNAVAILABLE', notices: [], issue: issueOf(e) };
      });
    cache.set(key, { expires: now() + 10 * 60_000, result });
    return result;
  }

  return {
    inspect,
    inspectTraderHistory(input: { country: string; hsCode: string; company: string; ukTraderId: string; signal: AbortSignal }) {
      return reverseUkTrader(input, input, fetcher);
    },
    async inspectHistoricalBuyers(input: {
      previousAwards?: import('@firefly/shared').PurchaseRecord[];
      traders?: { company: string; ukTraderId: string }[];
      country: string;
      product: string;
      keyword: string;
      hsCode?: string;
      signal: AbortSignal;
    }) {
      const tasks = [input.country === 'BR' ? reverseBrazil(input, fetcher) : reverseBank(input, fetcher)];
      if (input.country === 'US') tasks.push(reverseSec(input, fetcher), publicOrders(input, fetcher));
      if (input.country === 'CA') tasks.push(reverseCanada(input, fetcher));
      if (input.country === 'GB') {
        for (const t of input.traders?.slice(0, 4) ?? []) tasks.push(reverseUkTrader(input, t, fetcher));
        tasks.push(contracts(input));
        if (input.hsCode) tasks.push(reverseUk(input, fetcher));
      }
      const parts = await Promise.all(tasks.map((task) => task.catch(() => ({ rows: [], gaps: ['部分历史买方数据源暂不可用'] }))));
      const seen = new Set<string>();
      const rows = parts
        .flatMap((p) => p.rows)
        .filter((r) => {
          if (r.period !== 'MONTH') return true;
          const key = JSON.stringify([r.ref, r.buyerId, r.buyer]);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      return { rows, gaps: [...new Set(parts.flatMap((p) => p.gaps))] };
    },
    inspectBuyerTransactions: (input: Parameters<typeof inspectBuyerTransactions>[0]) => inspectBuyerTransactions(input, fetcher),
    inspectCustomsMarket: (input: Parameters<typeof inspectCustomsMarket>[0]) => inspectCustomsMarket(input, fetcher),
    inspectAwards(input: AwardQuery): Promise<AwardResult> {
      const read =
        input.country === 'VN'
          ? inspectVietnamAwards
          : input.country === 'GB'
            ? inspectUKAwards
            : input.country === 'BR'
              ? inspectBrazilAwards
              : inspectWorldBankAwards;
      return read(input, fetcher);
    },
    inspectCompras(scope: ProcurementScope) {
      return inspectCompras(scope, fetcher, now, profileFor(scope).relevance);
    },
    inspectProjects(scope: ProcurementScope) {
      return inspectWorldBank(scope, fetcher, now, profileFor(scope).relevance);
    },
    async search(scope: ProcurementScope): Promise<ProcurementNotice[]> {
      return (await inspect(scope)).notices;
    },
  };
}
