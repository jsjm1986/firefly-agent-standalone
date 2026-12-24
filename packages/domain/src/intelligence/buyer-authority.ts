/**
 * 潜在客户多源权威情报连接器（T1 官方权威 / T2 官网与域名一手 / T3 商业插槽 / T4 公开权威新闻）。
 *
 * 设计铁律：
 * - 所有外部调用必须严格超时控制、容错隔离（单源失败绝不影响其他源）；
 * - 严格按企业名/域名/国别交叉匹配，宁缺毋滥，绝不把同名无关企业张冠李戴；
 * - 每一条产出信息必须携带来源名称、权威等级（T1/T2/T3/T4）、原文 URL 与核验时间戳；
 * - 依赖（fetch / dns / websiteFetcher）全部可注入，便于自动化回归测试与真实环境共用同一套解析代码。
 */
import { resolveMx, resolveTxt } from 'node:dns/promises';
import type {
  BuyerDiscoveredContact,
  BuyerDomainHealth,
  BuyerEntityVerification,
  BuyerNewsSignal,
  BuyerProcurementSignal,
  BuyerSourceCheckResult,
  BuyerSupplierPortal,
} from '@firefly/shared';
import type { WebsiteFetchResult } from '../source/website-fetcher.js';
import {
  filterTemplateResidueEmails,
  compressPageForExtraction,
  prefilterHasContactSignals,
  validateExtractedContacts,
  type BuyerContactExtractor,
} from './contact-extraction.js';

export type BuyerDnsResolver = {
  resolveMx: (host: string) => Promise<Array<{ exchange: string; priority: number }>>;
  resolveTxt: (host: string) => Promise<string[][]>;
};

export type BuyerWebsiteReader = {
  fetch(url: string, signal?: AbortSignal, options?: { publicParent?: string; directoryLinks?: boolean }): Promise<WebsiteFetchResult>;
};

export type BuyerAuthorityProbeOptions = {
  legalName: string;
  countryCode: string;
  domain?: string | null;
  productName?: string;
  fetchFn?: typeof fetch;
  dnsResolver?: BuyerDnsResolver;
  websiteReader?: BuyerWebsiteReader;
  /** 模型原生联系方式提取器（语义理解层）——缺失时降级 regex 兜底路径 */
  contactExtractor?: BuyerContactExtractor;
  keys?: {
    companiesHouseApiKey?: string;
    samGovApiKey?: string;
  };
};

export type BuyerAuthorityProbeResult = {
  entity: BuyerEntityVerification;
  domainHealth: BuyerDomainHealth | null;
  supplierPortals: BuyerSupplierPortal[];
  discoveredContacts: BuyerDiscoveredContact[];
  procurementSignals: BuyerProcurementSignal[];
  recentNews: BuyerNewsSignal[];
  sourceChecks: BuyerSourceCheckResult[];
};

const defaultDns: BuyerDnsResolver = {
  resolveMx: (host) => resolveMx(host),
  resolveTxt: (host) => resolveTxt(host),
};

const LEGAL_SUFFIX_RE =
  /\b(?:sdn\.?\s*bhd\.?|bhd\.?|berhad|pte\.?\s*ltd\.?|ltd\.?|limited|inc\.?|incorporated|corp\.?|corporation|llc|l\.l\.c\.|plc|p\.l\.c\.|gmbh|ag|sa|s\.a\.|s\.a\.s\.|sas|s\.r\.l\.|srl|bv|b\.v\.|nv|n\.v\.|ab|as|a\/s|oy|oyj|kk|co\.?|company|group|holdings?|ltda\.?|eireli|jsc|pjsc|llp|tbk|pt|cv|sp\.?\s*z\.?\s*o\.?\s*o\.?)\b/gi;

const normalizeTokens = (value: string): string[] =>
  value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(LEGAL_SUFFIX_RE, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length >= 2);

/** 名称相似度校验：防止把仅重合一个泛词的无关企业错当成目标买家。 */
export function isStrongNameMatch(targetName: string, candidateName: string): boolean {
  const a = normalizeTokens(targetName);
  const b = normalizeTokens(candidateName);
  if (!a.length || !b.length) return false;
  const setB = new Set(b);
  const hits = a.filter((t) => setB.has(t));
  if (!hits.length) return false;
  const overlapTarget = hits.length / a.length;
  const overlapCand = hits.length / b.length;
  if (a.length === 1) return b[0] === a[0] && b.length <= 2;
  return overlapTarget >= 0.6 && overlapCand >= 0.45;
}

export function cleanDomainHost(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .split(/[/?#]/)[0]
    ?.trim()
    .toLowerCase();
  if (!cleaned || !cleaned.includes('.') || cleaned.endsWith('.invalid') || cleaned.endsWith('.local')) return null;
  if (!/^[a-z0-9.-]{4,253}$/.test(cleaned)) return null;
  return cleaned;
}

function detectMailProvider(mxHosts: string[]): string | undefined {
  const joined = mxHosts.join(' ').toLowerCase();
  if (!joined) return undefined;
  if (/protection\.outlook\.com|mail\.eo\.outlook|outlook\.com/.test(joined)) return 'Microsoft 365 / Outlook';
  if (/aspmx\.l\.google\.com|google\.com|googlemail\.com/.test(joined)) return 'Google Workspace';
  if (/zoho\.com|zohomail/.test(joined)) return 'Zoho Mail';
  if (/pphosted\.com|proofpoint/.test(joined)) return 'Proofpoint 企业安全邮局';
  if (/mimecast\.com/.test(joined)) return 'Mimecast 企业安全邮局';
  if (/mxhichina\.com|qiye\.aliyun/.test(joined)) return '阿里企业邮箱';
  if (/mxbiz\d?\.qq\.com|exmail\.qq/.test(joined)) return '腾讯企业邮箱';
  if (/ym\.163\.com|qiye\.163/.test(joined)) return '网易企业邮箱';
  if (/yahoodns\.net|yahoomail/.test(joined)) return 'Yahoo Business Mail';
  return `企业自建/托管邮局（${mxHosts[0]}）`;
}

const NOISE_EMAIL_RE =
  /^(?:noreply|no-reply|donotreply|do-not-reply|privacy|dpo|gdpr|legal|abuse|postmaster|webmaster|hostmaster|careers?|jobs?|hr|recruit|talent|press|investor|ir|security|dmca|copyright|unsubscribe|bounce|mailer-daemon|whistleblow(?:ing)?|tuyendung|tuyen-dung|nhansu|nhan-su|vieclam|viec-lam|ungtuyen|john[._]?doe|jane[._]?doe|jdoe|doej|doe|test|sample|demo)@/i;
const ROLE_EMAIL_RE =
  /^(?:procurement|purchasing|purchase|sourcing|supply|vendor|supplier|tender|rfq|bid|bidding|compras|einkauf|achats|sales|export|import|commercial|business|info|contact|enquir|inquir|office|general|hello|trade|projects?)@/i;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/* ---------- 1. T1 官方权威：GLEIF LEI（全球法人识别码，免 Key） ---------- */

async function lookupGleifLei(
  legalName: string,
  countryCode: string,
  fetchFn: typeof fetch,
): Promise<{
  partial?: Partial<BuyerEntityVerification>;
  source?: BuyerEntityVerification['sources'][number];
  check: BuyerSourceCheckResult;
}> {
  const checkedAt = new Date().toISOString();
  const q = legalName.trim();
  if (q.length < 3) {
    return {
      check: {
        key: 'gleif_lei',
        label: 'GLEIF 全球法人库（LEI）',
        tier: 'T1_OFFICIAL',
        status: 'SKIPPED',
        detail: '企业名称过短',
        checkedAt,
      },
    };
  }
  try {
    const url = `https://api.gleif.org/api/v1/lei-records?filter[fulltext]=${encodeURIComponent(q)}&page[size]=6`;
    const res = await fetchFn(url, {
      headers: { accept: 'application/vnd.api+json, application/json', 'user-agent': 'FireflyTradeAgent/1.0' },
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) {
      return {
        check: {
          key: 'gleif_lei',
          label: 'GLEIF 全球法人库（LEI）',
          tier: 'T1_OFFICIAL',
          status: 'ERROR',
          detail: `GLEIF 接口返回 HTTP ${res.status}`,
          checkedAt,
        },
      };
    }
    const body = (await res.json()) as {
      data?: Array<{
        id?: string;
        attributes?: {
          lei?: string;
          entity?: {
            legalName?: { name?: string };
            status?: string;
            jurisdiction?: string;
            registeredAs?: string;
            registeredAt?: { id?: string };
            legalAddress?: {
              addressLines?: string[];
              city?: string;
              country?: string;
              postalCode?: string;
            };
          };
        };
        relationships?: {
          'direct-parent'?: { links?: { 'lei-record'?: string } };
          'ultimate-parent'?: { links?: { 'lei-record'?: string } };
        };
      }>;
    };
    const cc = countryCode.trim().toUpperCase();
    const candidates = (body.data ?? []).filter((row) => {
      const name = row.attributes?.entity?.legalName?.name ?? '';
      return isStrongNameMatch(q, name);
    });
    const best =
      candidates.find((row) => {
        const c = (row.attributes?.entity?.legalAddress?.country ?? row.attributes?.entity?.jurisdiction ?? '').toUpperCase();
        return cc && c.startsWith(cc);
      }) ?? candidates[0];

    if (!best?.attributes?.entity) {
      return {
        check: {
          key: 'gleif_lei',
          label: 'GLEIF 全球法人库（LEI）',
          tier: 'T1_OFFICIAL',
          status: 'EMPTY',
          detail: '未匹配到高置信 LEI 法人记录（多见于未上市中小私营企业）',
          checkedAt,
        },
      };
    }

    const lei = best.attributes.lei || best.id || '';
    const ent = best.attributes.entity;
    const addr = ent.legalAddress;
    const legalAddress = [...(addr?.addressLines ?? []), addr?.city, addr?.postalCode, addr?.country]
      .filter(Boolean)
      .join(', ')
      .slice(0, 220);

    // 顺手查询直接母公司与最终控股集团（并发、短超时、失败静默）
    const fetchParentName = async (link?: string): Promise<string | undefined> => {
      if (!link) return undefined;
      try {
        const pr = await fetchFn(link, {
          headers: { accept: 'application/vnd.api+json, application/json' },
          signal: AbortSignal.timeout(5000),
        });
        if (!pr.ok) return undefined;
        const pj = (await pr.json()) as { data?: { attributes?: { entity?: { legalName?: { name?: string } } } } };
        return pj.data?.attributes?.entity?.legalName?.name?.trim() || undefined;
      } catch {
        return undefined;
      }
    };
    const [parentEntity, ultimateParent] = await Promise.all([
      fetchParentName(best.relationships?.['direct-parent']?.links?.['lei-record']),
      fetchParentName(best.relationships?.['ultimate-parent']?.links?.['lei-record']),
    ]);

    const rawStatus = (ent.status ?? '').toUpperCase();
    const entityStatus: BuyerEntityVerification['entityStatus'] =
      rawStatus === 'ACTIVE' ? 'ACTIVE' : rawStatus === 'INACTIVE' ? 'INACTIVE' : 'UNKNOWN';
    const recordUrl = `https://search.gleif.org/#/record/${encodeURIComponent(lei)}`;

    return {
      partial: {
        lei,
        officialLegalName: ent.legalName?.name?.trim() || undefined,
        entityStatus,
        jurisdiction: ent.jurisdiction || addr?.country || undefined,
        ...(legalAddress ? { legalAddress } : {}),
        ...(ent.registeredAs ? { registrationId: ent.registeredAs } : {}),
        ...(ent.registeredAt?.id ? { registrationAuthority: ent.registeredAt.id } : {}),
        ...(parentEntity ? { parentEntity } : {}),
        ...(ultimateParent ? { ultimateParent } : {}),
      },
      source: {
        tier: 'T1_OFFICIAL',
        sourceName: 'GLEIF 全球法人识别库（LEI）',
        url: recordUrl,
        verifiedAt: checkedAt,
      },
      check: {
        key: 'gleif_lei',
        label: 'GLEIF 全球法人库（LEI）',
        tier: 'T1_OFFICIAL',
        status: 'HIT',
        detail: `已核验 LEI ${lei}（状态：${entityStatus}${ultimateParent ? `，控股集团：${ultimateParent}` : ''}）`,
        checkedAt,
      },
    };
  } catch (err) {
    return {
      check: {
        key: 'gleif_lei',
        label: 'GLEIF 全球法人库（LEI）',
        tier: 'T1_OFFICIAL',
        status: 'ERROR',
        detail: err instanceof Error ? err.message.slice(0, 80) : '查询超时',
        checkedAt,
      },
    };
  }
}

/* ---------- 2. T1 官方/公开实体图谱：Wikidata（免 Key） ---------- */

async function lookupWikidataEntity(
  legalName: string,
  domain: string | null,
  fetchFn: typeof fetch,
): Promise<{
  partial?: Partial<BuyerEntityVerification>;
  source?: BuyerEntityVerification['sources'][number];
  check: BuyerSourceCheckResult;
}> {
  const checkedAt = new Date().toISOString();
  const q = legalName.trim();
  if (q.length < 3) {
    return {
      check: { key: 'wikidata', label: 'Wikidata 跨国实体图谱', tier: 'T1_OFFICIAL', status: 'SKIPPED', detail: '名称过短', checkedAt },
    };
  }
  try {
    const searchUrl = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(q)}&language=en&format=json&limit=5`;
    const res = await fetchFn(searchUrl, {
      headers: { 'user-agent': 'FireflyTradeAgent/1.0 (https://firefly.local)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return {
        check: {
          key: 'wikidata',
          label: 'Wikidata 跨国实体图谱',
          tier: 'T1_OFFICIAL',
          status: 'ERROR',
          detail: `HTTP ${res.status}`,
          checkedAt,
        },
      };
    }
    const data = (await res.json()) as {
      search?: Array<{ id: string; label?: string; description?: string }>;
    };
    const matches = (data.search ?? []).filter((item) => {
      const desc = (item.description ?? '').toLowerCase();
      if (/film|song|album|book|novel|episode|person|actor|politician|footballer/.test(desc)) return false;
      return isStrongNameMatch(q, item.label ?? '');
    });
    if (!matches.length) {
      return {
        check: {
          key: 'wikidata',
          label: 'Wikidata 跨国实体图谱',
          tier: 'T1_OFFICIAL',
          status: 'EMPTY',
          detail: '未命中公开企业词条',
          checkedAt,
        },
      };
    }

    const ids = matches
      .slice(0, 3)
      .map((m) => m.id)
      .join('|');
    const entRes = await fetchFn(
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(ids)}&props=labels|descriptions|claims&languages=en|zh&format=json`,
      {
        headers: { 'user-agent': 'FireflyTradeAgent/1.0 (https://firefly.local)' },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!entRes.ok) {
      return {
        check: {
          key: 'wikidata',
          label: 'Wikidata 跨国实体图谱',
          tier: 'T1_OFFICIAL',
          status: 'ERROR',
          detail: `详情 HTTP ${entRes.status}`,
          checkedAt,
        },
      };
    }
    const entJson = (await entRes.json()) as {
      entities?: Record<
        string,
        {
          id: string;
          labels?: Record<string, { value: string }>;
          descriptions?: Record<string, { value: string }>;
          claims?: Record<string, Array<{ mainsnak?: { datavalue?: { value?: unknown } } }>>;
        }
      >;
    };

    const claimStr = (claims: Record<string, Array<{ mainsnak?: { datavalue?: { value?: unknown } } }>> | undefined, prop: string) => {
      const val = claims?.[prop]?.[0]?.mainsnak?.datavalue?.value;
      if (typeof val === 'string') return val.trim();
      if (val && typeof val === 'object') {
        const rec = val as Record<string, unknown>;
        if (typeof rec['time'] === 'string') return rec['time'].replace(/^\+/, '').slice(0, 4);
        if (typeof rec['amount'] === 'string') return rec['amount'].replace(/^\+/, '');
      }
      return undefined;
    };

    const entList = Object.values(entJson.entities ?? {});
    const chosen =
      (domain
        ? entList.find((e) => {
            const site = cleanDomainHost(claimStr(e.claims, 'P856'));
            return site && (site === domain || site.endsWith('.' + domain) || domain.endsWith('.' + site));
          })
        : undefined) ??
      entList.find((e) => {
        const desc = `${e.descriptions?.['en']?.value ?? ''} ${e.descriptions?.['zh']?.value ?? ''}`.toLowerCase();
        return /company|corporation|utility|enterprise|manufacturer|group|contractor|energy|power|grid|firm|business|公司|企业|集团|电力/.test(
          desc,
        );
      });

    if (!chosen) {
      return {
        check: {
          key: 'wikidata',
          label: 'Wikidata 跨国实体图谱',
          tier: 'T1_OFFICIAL',
          status: 'EMPTY',
          detail: '候选词条与企业/官网不匹配',
          checkedAt,
        },
      };
    }

    const officialWebsite = claimStr(chosen.claims, 'P856');
    const foundedYear = claimStr(chosen.claims, 'P571');
    const employeesRaw = claimStr(chosen.claims, 'P1128');
    const ticker = claimStr(chosen.claims, 'P249');
    const leiFromWiki = claimStr(chosen.claims, 'P1278');
    const desc = chosen.descriptions?.['zh']?.value || chosen.descriptions?.['en']?.value;
    const wikiUrl = `https://www.wikidata.org/wiki/${chosen.id}`;

    return {
      partial: {
        wikidataId: chosen.id,
        ...(officialWebsite ? { officialWebsite } : {}),
        ...(foundedYear && /^\d{4}$/.test(foundedYear) ? { foundedYear } : {}),
        ...(employeesRaw ? { employeeCount: `${Number(employeesRaw).toLocaleString('en-US')} 人` } : {}),
        ...(ticker ? { stockTicker: ticker } : {}),
        ...(leiFromWiki ? { lei: leiFromWiki } : {}),
        ...(desc ? { industryClassification: desc.slice(0, 120) } : {}),
      },
      source: {
        tier: 'T1_OFFICIAL',
        sourceName: 'Wikidata 开放实体图谱',
        url: wikiUrl,
        verifiedAt: checkedAt,
      },
      check: {
        key: 'wikidata',
        label: 'Wikidata 跨国实体图谱',
        tier: 'T1_OFFICIAL',
        status: 'HIT',
        detail: `已命中 ${chosen.id}${foundedYear ? `（成立 ${foundedYear}）` : ''}${employeesRaw ? ` · 员工约 ${Number(employeesRaw).toLocaleString('en-US')}` : ''}`,
        checkedAt,
      },
    };
  } catch (err) {
    return {
      check: {
        key: 'wikidata',
        label: 'Wikidata 跨国实体图谱',
        tier: 'T1_OFFICIAL',
        status: 'ERROR',
        detail: err instanceof Error ? err.message.slice(0, 80) : '查询超时',
        checkedAt,
      },
    };
  }
}

/* ---------- 3. T1 官方权威：美国 SEC EDGAR（免 Key，上市/美企年报） ---------- */

async function lookupSecEdgar(
  legalName: string,
  countryCode: string,
  fetchFn: typeof fetch,
): Promise<{
  partial?: Partial<BuyerEntityVerification>;
  source?: BuyerEntityVerification['sources'][number];
  check: BuyerSourceCheckResult;
}> {
  const checkedAt = new Date().toISOString();
  const cc = countryCode.trim().toUpperCase();
  if (cc && !['US', 'CA', 'GB', 'DE', 'FR', 'NL', 'CH', 'JP', 'CN', 'BR', 'MX', 'AU', 'SG'].includes(cc)) {
    return {
      check: {
        key: 'sec_edgar',
        label: '美国 SEC EDGAR 上市库',
        tier: 'T1_OFFICIAL',
        status: 'SKIPPED',
        detail: '非美股/主要跨国上市覆盖国别',
        checkedAt,
      },
    };
  }
  try {
    const url = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${legalName.trim()}"`)}&forms=10-K,20-F&from=0&size=3`;
    const res = await fetchFn(url, {
      headers: {
        'user-agent': 'FireflyTradeAgent/1.0 (compliance@firefly.local)',
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return {
        check: {
          key: 'sec_edgar',
          label: '美国 SEC EDGAR 上市库',
          tier: 'T1_OFFICIAL',
          status: 'ERROR',
          detail: `HTTP ${res.status}`,
          checkedAt,
        },
      };
    }
    const json = (await res.json()) as {
      hits?: {
        hits?: Array<{
          _source?: {
            ciks?: string[];
            display_names?: string[];
            sics?: string[];
            form?: string;
            file_date?: string;
          };
        }>;
      };
    };
    const hit = (json.hits?.hits ?? []).find((h) =>
      (h._source?.display_names ?? []).some((n) => isStrongNameMatch(legalName, n.replace(/\(CIK.*$/i, '').trim())),
    );
    const cikRaw = hit?._source?.ciks?.[0];
    if (!cikRaw) {
      return {
        check: {
          key: 'sec_edgar',
          label: '美国 SEC EDGAR 上市库',
          tier: 'T1_OFFICIAL',
          status: 'EMPTY',
          detail: '非 SEC 备案上市企业',
          checkedAt,
        },
      };
    }
    const cikPadded = cikRaw.replace(/\D/g, '').padStart(10, '0');
    const subRes = await fetchFn(`https://data.sec.gov/submissions/CIK${cikPadded}.json`, {
      headers: { 'user-agent': 'FireflyTradeAgent/1.0 (compliance@firefly.local)', accept: 'application/json' },
      signal: AbortSignal.timeout(7000),
    });
    let ticker: string | undefined;
    let sicDesc: string | undefined;
    let officialName: string | undefined;
    let website: string | undefined;
    if (subRes.ok) {
      const sub = (await subRes.json()) as {
        name?: string;
        tickers?: string[];
        sicDescription?: string;
        website?: string;
      };
      officialName = sub.name?.trim();
      ticker = sub.tickers?.[0]?.trim();
      sicDesc = sub.sicDescription?.trim();
      website = sub.website?.trim();
    }
    const secUrl = `https://www.sec.gov/edgar/browse/?CIK=${cikPadded}`;
    return {
      partial: {
        secCik: cikPadded,
        ...(officialName ? { officialLegalName: officialName } : {}),
        ...(ticker ? { stockTicker: ticker } : {}),
        ...(sicDesc ? { industryClassification: sicDesc } : {}),
        ...(website ? { officialWebsite: website } : {}),
        entityStatus: 'ACTIVE',
      },
      source: {
        tier: 'T1_OFFICIAL',
        sourceName: '美国 SEC EDGAR 官方备案库',
        url: secUrl,
        verifiedAt: checkedAt,
      },
      check: {
        key: 'sec_edgar',
        label: '美国 SEC EDGAR 上市库',
        tier: 'T1_OFFICIAL',
        status: 'HIT',
        detail: `已核验 SEC CIK ${cikPadded}${ticker ? `（${ticker}）` : ''}${sicDesc ? ` · ${sicDesc}` : ''}`,
        checkedAt,
      },
    };
  } catch (err) {
    return {
      check: {
        key: 'sec_edgar',
        label: '美国 SEC EDGAR 上市库',
        tier: 'T1_OFFICIAL',
        status: 'ERROR',
        detail: err instanceof Error ? err.message.slice(0, 80) : '查询超时',
        checkedAt,
      },
    };
  }
}

/* ---------- 4. T1/T3 可插拔：英国 Companies House（配置 Key 时自动启用） ---------- */

async function lookupCompaniesHouse(
  legalName: string,
  countryCode: string,
  apiKey: string | undefined,
  fetchFn: typeof fetch,
): Promise<{
  partial?: Partial<BuyerEntityVerification>;
  source?: BuyerEntityVerification['sources'][number];
  check: BuyerSourceCheckResult;
}> {
  const checkedAt = new Date().toISOString();
  if (countryCode.toUpperCase() !== 'GB') {
    return {
      check: {
        key: 'uk_companies_house',
        label: '英国 Companies House',
        tier: 'T1_OFFICIAL',
        status: 'SKIPPED',
        detail: '仅适用英国企业',
        checkedAt,
      },
    };
  }
  if (!apiKey) {
    return {
      check: {
        key: 'uk_companies_house',
        label: '英国 Companies House',
        tier: 'T1_OFFICIAL',
        status: 'SKIPPED',
        detail: '未配置 COMPANIES_HOUSE_API_KEY（可免费申请后插槽启用）',
        checkedAt,
      },
    };
  }
  try {
    const authHeader = `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
    const res = await fetchFn(
      `https://api.company-information.service.gov.uk/search/companies?q=${encodeURIComponent(legalName)}&items_per_page=5`,
      {
        headers: { authorization: authHeader, accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!res.ok) {
      return {
        check: {
          key: 'uk_companies_house',
          label: '英国 Companies House',
          tier: 'T1_OFFICIAL',
          status: 'ERROR',
          detail: `HTTP ${res.status}`,
          checkedAt,
        },
      };
    }
    const json = (await res.json()) as {
      items?: Array<{
        company_number?: string;
        title?: string;
        company_status?: string;
        date_of_creation?: string;
        address_snippet?: string;
      }>;
    };
    const hit = (json.items ?? []).find((item) => isStrongNameMatch(legalName, item.title ?? ''));
    if (!hit?.company_number) {
      return {
        check: {
          key: 'uk_companies_house',
          label: '英国 Companies House',
          tier: 'T1_OFFICIAL',
          status: 'EMPTY',
          detail: '未命中英国工商注册号',
          checkedAt,
        },
      };
    }
    const statusLower = (hit.company_status ?? '').toLowerCase();
    const entityStatus: BuyerEntityVerification['entityStatus'] =
      statusLower === 'active' ? 'ACTIVE' : /dissolved|liquidation|closed|struck/.test(statusLower) ? 'INACTIVE' : 'UNKNOWN';
    const url = `https://find-and-update.company-information.service.gov.uk/company/${encodeURIComponent(hit.company_number)}`;
    return {
      partial: {
        registrationId: hit.company_number,
        registrationAuthority: 'UK Companies House',
        officialLegalName: hit.title?.trim(),
        entityStatus,
        jurisdiction: 'GB',
        ...(hit.address_snippet ? { legalAddress: hit.address_snippet } : {}),
        ...(hit.date_of_creation ? { foundedYear: hit.date_of_creation.slice(0, 4) } : {}),
      },
      source: {
        tier: 'T1_OFFICIAL',
        sourceName: 'UK Companies House 官方工商库',
        url,
        verifiedAt: checkedAt,
      },
      check: {
        key: 'uk_companies_house',
        label: '英国 Companies House',
        tier: 'T1_OFFICIAL',
        status: 'HIT',
        detail: `已核验英国注册号 ${hit.company_number}（状态：${hit.company_status}）`,
        checkedAt,
      },
    };
  } catch (err) {
    return {
      check: {
        key: 'uk_companies_house',
        label: '英国 Companies House',
        tier: 'T1_OFFICIAL',
        status: 'ERROR',
        detail: err instanceof Error ? err.message.slice(0, 80) : '查询超时',
        checkedAt,
      },
    };
  }
}

/* ---------- 5. T1 官方权威：单客招采与项目反向追踪（EU TED + World Bank + 可选 SAM.gov） ---------- */

const EU_TED_ISO3: Record<string, string> = {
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

async function lookupBuyerProcurementSignals(
  legalName: string,
  countryCode: string,
  productName: string | undefined,
  fetchFn: typeof fetch,
  samGovApiKey?: string,
): Promise<{ signals: BuyerProcurementSignal[]; check: BuyerSourceCheckResult }> {
  const checkedAt = new Date().toISOString();
  const signals: BuyerProcurementSignal[] = [];
  const cc = countryCode.trim().toUpperCase();
  const cleanName = legalName.replace(LEGAL_SUFFIX_RE, ' ').replace(/\s+/g, ' ').trim();
  const hitProviders: string[] = [];

  // 5a) 欧盟 27 国 TED 官方招采反查（按买方全称检索）
  const tedIso3 = EU_TED_ISO3[cc];
  if (tedIso3 && cleanName.length >= 3) {
    try {
      const safeQ = cleanName.replace(/"/g, '').slice(0, 60);
      const res = await fetchFn('https://api.ted.europa.eu/v3/notices/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          query: `buyer-country = ${tedIso3} AND buyer-name ~ "${safeQ}"`,
          fields: ['publication-number', 'notice-title', 'publication-date', 'deadline-receipt-tender-date-lot', 'buyer-name', 'links'],
          limit: 5,
        }),
        signal: AbortSignal.timeout(9000),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          notices?: Array<Record<string, unknown>>;
        };
        for (const n of data.notices ?? []) {
          const pubNo = String(n['publication-number'] ?? '').trim();
          if (!pubNo) continue;
          const titleObj = n['notice-title'];
          const title =
            typeof titleObj === 'string'
              ? titleObj
              : titleObj && typeof titleObj === 'object'
                ? String(Object.values(titleObj as Record<string, unknown>)[0] ?? pubNo)
                : pubNo;
          const pubDate = String(n['publication-date'] ?? '').slice(0, 10) || checkedAt.slice(0, 10);
          const deadline = String(n['deadline-receipt-tender-date-lot'] ?? '').slice(0, 10) || undefined;
          signals.push({
            id: `ted:${pubNo}`,
            provider: '欧盟 TED 官方招采',
            title: title.slice(0, 180),
            countryCode: cc,
            stage: deadline && deadline >= checkedAt.slice(0, 10) ? '在招' : '历史公告',
            publishedAt: pubDate,
            ...(deadline ? { deadline } : {}),
            sourceUrl: `https://ted.europa.eu/en/notice/-/detail/${encodeURIComponent(pubNo)}`,
            tier: 'T1_OFFICIAL',
            checkedAt,
          });
        }
        if (signals.length) hitProviders.push('EU TED');
      }
    } catch {
      /* 忽略单源超时 */
    }
  }

  // 5b) 世界银行 World Bank Projects API（免 Key，全球 100+ 发展中国家电网/基建/采购项目）
  if (cc && cc !== 'US' && !tedIso3) {
    try {
      const qTerm = [cleanName, productName ?? ''].filter(Boolean).join(' ').slice(0, 80);
      const wbUrl = `https://search.worldbank.org/api/v2/projects?format=json&countrycode_exact=${encodeURIComponent(cc)}&qterm=${encodeURIComponent(qTerm)}&rows=5&fl=id,project_name,boardapprovaldate,closingdate,totalamt,impagency,status,url`;
      const res = await fetchFn(wbUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(9000),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          projects?: Record<
            string,
            {
              id?: string;
              project_name?: string;
              boardapprovaldate?: string;
              closingdate?: string;
              totalamt?: string;
              impagency?: string;
              status?: string;
              url?: string;
            }
          >;
        };
        for (const proj of Object.values(data.projects ?? {})) {
          if (!proj?.id || !proj.project_name) continue;
          const agencyMatch = proj.impagency ? isStrongNameMatch(legalName, proj.impagency) : false;
          const nameTokens = normalizeTokens(cleanName);
          const projText = `${proj.project_name} ${proj.impagency ?? ''}`.toLowerCase();
          const hasRelevantHit = agencyMatch || nameTokens.some((tok) => tok.length >= 4 && projText.includes(tok));
          if (!hasRelevantHit) continue;
          signals.push({
            id: `wb:${proj.id}`,
            provider: '世界银行公开项目库',
            title: `${proj.project_name}${proj.impagency ? `（执行机构：${proj.impagency}）` : ''}`.slice(0, 180),
            countryCode: cc,
            stage: proj.status || 'Active',
            publishedAt: (proj.boardapprovaldate ?? '').slice(0, 10) || checkedAt.slice(0, 10),
            ...(proj.closingdate ? { deadline: proj.closingdate.slice(0, 10) } : {}),
            ...(proj.totalamt ? { amountSummary: `USD ${proj.totalamt}` } : {}),
            sourceUrl: proj.url || `https://projects.worldbank.org/en/projects-operations/project-detail/${encodeURIComponent(proj.id)}`,
            tier: 'T1_OFFICIAL',
            checkedAt,
          });
        }
        if (signals.some((s) => s.id.startsWith('wb:'))) hitProviders.push('World Bank');
      }
    } catch {
      /* 忽略单源超时 */
    }
  }

  // 5c) 美国 SAM.gov（配置 SAM_GOV_API_KEY 时自动启用）
  if (cc === 'US' && samGovApiKey && cleanName.length >= 3) {
    try {
      const samUrl = `https://api.sam.gov/entity-information/v3/entities?api_key=${encodeURIComponent(samGovApiKey)}&legalBusinessName=${encodeURIComponent(cleanName)}&includeSections=entityRegistration`;
      const res = await fetchFn(samUrl, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const json = (await res.json()) as {
          entityData?: Array<{ entityRegistration?: { ueiSAM?: string; legalBusinessName?: string; registrationStatus?: string } }>;
        };
        const hit = (json.entityData ?? []).find((e) => isStrongNameMatch(legalName, e.entityRegistration?.legalBusinessName ?? ''));
        if (hit?.entityRegistration?.ueiSAM) {
          signals.push({
            id: `sam:${hit.entityRegistration.ueiSAM}`,
            provider: '美国联邦 SAM.gov 实体库',
            title: `SAM.gov 已登记实体 UEI ${hit.entityRegistration.ueiSAM}（状态：${hit.entityRegistration.registrationStatus ?? 'Active'}）`,
            countryCode: 'US',
            stage: hit.entityRegistration.registrationStatus ?? 'Active',
            publishedAt: checkedAt.slice(0, 10),
            sourceUrl: `https://sam.gov/search/?index=ei&q=${encodeURIComponent(hit.entityRegistration.ueiSAM)}`,
            tier: 'T1_OFFICIAL',
            checkedAt,
          });
          hitProviders.push('SAM.gov');
        }
      }
    } catch {
      /* 忽略 */
    }
  }

  return {
    signals: signals.slice(0, 8),
    check: {
      key: 'procurement_reverse',
      label: '官方招采与多边项目反查',
      tier: 'T1_OFFICIAL',
      status: signals.length ? 'HIT' : 'EMPTY',
      detail: signals.length
        ? `命中 ${signals.length} 条公开招采/项目记录（${hitProviders.join(' / ')}）`
        : '暂未在官方招采库匹配到该主体直接公告',
      checkedAt,
    },
  };
}

/* ---------- 6. T2 一手域名与邮局健康体检（RDAP + DNS MX/SPF/DMARC + HTTP 存活） ---------- */

async function probeSingleUrlHttp(
  url: string,
  fetchFn: typeof fetch,
): Promise<{ ok: boolean; status: number | null; url: string | undefined }> {
  try {
    const r = await fetchFn(url, {
      method: 'HEAD',
      redirect: 'follow',
      headers: { 'user-agent': 'FireflyTradeAgent/1.0' },
      signal: AbortSignal.timeout(5500),
    });
    if (r.status < 400 || (r.status >= 400 && r.status < 500 && r.status !== 405 && r.status !== 403)) {
      return { ok: r.status < 500, status: r.status, url: r.url || url };
    }
    // 部分企业 WAF 屏蔽 HEAD 返回 403/405，回退轻量 GET（立即取消 body）
  } catch {
    // HEAD 连接失败或超时，尝试轻量 GET
  }
  try {
    const r2 = await fetchFn(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'user-agent': 'FireflyTradeAgent/1.0' },
      signal: AbortSignal.timeout(6500),
    });
    await r2.body?.cancel().catch(() => undefined);
    return { ok: r2.status < 500, status: r2.status, url: r2.url || url };
  } catch {
    return { ok: false, status: null, url: undefined };
  }
}

async function probeDomainHttp(
  domain: string,
  fetchFn: typeof fetch,
  preferredUrl?: string,
): Promise<{ ok: boolean; status: number | null; url: string | undefined }> {
  const candidates: string[] = [];
  if (preferredUrl && /^https?:\/\//i.test(preferredUrl)) {
    const prefHost = cleanDomainHost(preferredUrl);
    if (prefHost && (prefHost === domain || prefHost.endsWith('.' + domain))) {
      candidates.push(preferredUrl);
    }
  }
  candidates.push(`https://${domain}`, `https://www.${domain}`);
  const uniqueUrls = [...new Set(candidates)];
  let lastResult: { ok: boolean; status: number | null; url: string | undefined } = { ok: false, status: null, url: undefined };
  for (const url of uniqueUrls) {
    const res = await probeSingleUrlHttp(url, fetchFn);
    if (res.ok) return res;
    if (res.status !== null) lastResult = res;
  }
  return lastResult;
}

async function checkBuyerDomainHealth(
  domain: string | null,
  dnsResolver: BuyerDnsResolver,
  fetchFn: typeof fetch,
  preferredUrl?: string,
): Promise<{ health: BuyerDomainHealth | null; check: BuyerSourceCheckResult }> {
  const checkedAt = new Date().toISOString();
  if (!domain) {
    return {
      health: null,
      check: {
        key: 'domain_health',
        label: '域名 RDAP 与邮局 DNS 体检',
        tier: 'T2_FIRST_PARTY',
        status: 'SKIPPED',
        detail: '客户尚未登记官网域名',
        checkedAt,
      },
    };
  }

  const riskFlags: string[] = [];

  // 并行执行：DNS MX / SPF / DMARC + IANA RDAP + HTTPS 存活探针（自动兼容 www. 回退）
  const [mxRes, txtRes, dmarcRes, rdapRes, httpRes] = await Promise.all([
    dnsResolver.resolveMx(domain).catch(() => []),
    dnsResolver.resolveTxt(domain).catch(() => []),
    dnsResolver.resolveTxt(`_dmarc.${domain}`).catch(() => []),
    fetchFn(`https://rdap.org/domain/${encodeURIComponent(domain)}`, {
      headers: { accept: 'application/rdap+json, application/json' },
      signal: AbortSignal.timeout(7000),
    })
      .then(async (r) => (r.ok ? ((await r.json()) as Record<string, unknown>) : null))
      .catch(() => null),
    probeDomainHttp(domain, fetchFn, preferredUrl),
  ]);

  const mxHosts = mxRes
    .slice()
    .sort((a, b) => a.priority - b.priority)
    .map((m) => m.exchange.replace(/\.$/, '').toLowerCase())
    .filter(Boolean);
  const mailProvider = detectMailProvider(mxHosts);
  const hasSpf = txtRes.some((chunks) => chunks.join('').toLowerCase().includes('v=spf1'));
  const hasDmarc = dmarcRes.some((chunks) => chunks.join('').toLowerCase().includes('v=dmarc1'));

  if (!mxHosts.length) riskFlags.push('该域名当前无有效 MX 邮件记录，企业邮箱可能无法收信');
  if (httpRes.ok === false) riskFlags.push('官网 HTTPS 无法访问，需核实是否停运或更换域名');

  let redirectedToDifferentHost = false;
  if (httpRes.url) {
    const finalHost = cleanDomainHost(httpRes.url);
    if (finalHost && finalHost !== domain && !finalHost.endsWith('.' + domain) && !domain.endsWith('.' + finalHost)) {
      redirectedToDifferentHost = true;
      riskFlags.push(`官网已跳转至其他主域（${finalHost}），需核实并购或更名`);
    }
  }

  let rdapRegisteredAt: string | undefined;
  let rdapRegistrar: string | undefined;
  let domainAgeYears: number | null = null;
  if (rdapRes) {
    const events = Array.isArray(rdapRes['events']) ? (rdapRes['events'] as Array<Record<string, unknown>>) : [];
    const regEv = events.find((e) => String(e['eventAction'] ?? '').toLowerCase() === 'registration');
    if (typeof regEv?.['eventDate'] === 'string') {
      rdapRegisteredAt = regEv['eventDate'].slice(0, 10);
      const regMs = Date.parse(rdapRegisteredAt);
      if (Number.isFinite(regMs)) {
        domainAgeYears = Math.max(0, Math.round(((Date.now() - regMs) / (365.25 * 86_400_000)) * 10) / 10);
        if (domainAgeYears < 0.5) riskFlags.push(`域名注册不足半年（${rdapRegisteredAt}），建议谨慎核实真实经营背景`);
      }
    }
    const entities = Array.isArray(rdapRes['entities']) ? (rdapRes['entities'] as Array<Record<string, unknown>>) : [];
    const registrar = entities.find((e) => Array.isArray(e['roles']) && (e['roles'] as unknown[]).includes('registrar'));
    const vcard = Array.isArray(registrar?.['vcardArray']) ? (registrar['vcardArray'] as unknown[])[1] : undefined;
    if (Array.isArray(vcard)) {
      const fn = vcard.find((row) => Array.isArray(row) && row[0] === 'fn') as unknown[] | undefined;
      if (typeof fn?.[3] === 'string') rdapRegistrar = fn[3].trim();
    }
  }

  const health: BuyerDomainHealth = {
    domain,
    httpAlive: httpRes.ok,
    httpStatus: httpRes.status,
    ...(httpRes.url ? { resolvedUrl: httpRes.url } : {}),
    redirectedToDifferentHost,
    ...(rdapRegisteredAt ? { rdapRegisteredAt } : {}),
    ...(rdapRegistrar ? { rdapRegistrar } : {}),
    domainAgeYears,
    mxHosts: mxHosts.slice(0, 5),
    ...(mailProvider ? { mailProvider } : {}),
    hasSpf,
    hasDmarc,
    riskFlags,
    checkedAt,
  };

  return {
    health,
    check: {
      key: 'domain_health',
      label: '域名 RDAP 与邮局 DNS 体检',
      tier: 'T2_FIRST_PARTY',
      status: mxHosts.length || httpRes.ok || rdapRegisteredAt ? 'HIT' : 'ERROR',
      detail: [
        httpRes.ok ? '官网可访问' : '官网异常',
        mailProvider ? `邮局 ${mailProvider}` : '无 MX 记录',
        domainAgeYears != null ? `域龄 ${domainAgeYears} 年` : '',
      ]
        .filter(Boolean)
        .join(' · '),
      checkedAt,
    },
  };
}

/* ---------- 7. T2 一手官网关键路径深抓（供应商门户 / 采购邮箱 / 近期官方新闻） ---------- */

const PORTAL_PATH_RE = /(?:procure|purchas|supplier|vendor|tender|rfq|e-?procure|bidding|compras|licitac|einkauf|achats|供应商|招标|采购)/i;
const CONTACT_PATH_RE = /(?:contact|about|team|leadership|management|organization|company|lien-he|lienhe|联系|关于|团队)/i;
const NEWS_PATH_RE = /(?:news|press|media|announcement|project|updates?|新闻|动态|项目)/i;
const EMAIL_EXTRACT_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,63}\b/gi;
const LINKEDIN_COMPANY_RE = /https?:\/\/(?:www\.)?linkedin\.com\/company\/[a-z0-9._-]+/gi;
// 电话/Zalo 公开通道提取（F4 方法论：越南等市场电话/Zalo 文化优先于邮箱）——
// 保守精度优先：国际格式必须带 + 与分隔符，越南本地手机严格 0[3579] 起 10 位，
// Zalo 链接取数字串即电话本体；税号/年份类噪声靠位数与分隔结构排除。
const ZALO_LINK_RE = /zalo\.me\/(\+?[\d][\d\s.-]{7,16}\d)/gi;
const INTL_PHONE_RE = /\+\d{1,3}[\s.\-]\(?\d{2,4}\)?(?:[\s.\-]\d{3,4}){2,3}/g;
const VN_MOBILE_RE = /\b0[3579]\d(?:[\s.\-]?\d){7}\b/g;

/** 从网页文本提取公开电话/Zalo 号码——归一化为数字串（保留 + 前缀），去重封顶 4 个。 */
export function minePublicPhones(text: string): string[] {
  const found = new Map<string, string>();
  const consider = (raw: string) => {
    const hasPlus = raw.trim().startsWith('+');
    const digits = raw.replace(/[^\d]/g, '');
    // E.164 上限 15 位；越南本地手机 10 位；低于 8 位必为噪声
    if (digits.length < 8 || digits.length > 15) return;
    if (!hasPlus && digits.length !== 10) return;
    // 全同数字/顺序数字必为占位噪声
    if (/^(\d)\1{7,}$/.test(digits) || digits === '0123456789' || digits === '1234567890') return;
    const normalized = (hasPlus ? '+' : '') + digits;
    if (!found.has(normalized)) found.set(normalized, normalized);
  };
  for (const m of text.matchAll(ZALO_LINK_RE)) consider(m[1] ?? '');
  for (const m of text.matchAll(INTL_PHONE_RE)) consider(m[0]);
  for (const m of text.matchAll(VN_MOBILE_RE)) consider(m[0]);
  return [...found.values()].slice(0, 4);
}

async function probeOfficialBuyerWebsite(
  domain: string | null,
  mxFound: boolean,
  reader?: BuyerWebsiteReader,
  preferredUrl?: string,
  extractor?: BuyerContactExtractor,
): Promise<{
  portals: BuyerSupplierPortal[];
  contacts: BuyerDiscoveredContact[];
  news: BuyerNewsSignal[];
  check: BuyerSourceCheckResult;
}> {
  const checkedAt = new Date().toISOString();
  if (!domain || !reader) {
    return {
      portals: [],
      contacts: [],
      news: [],
      check: {
        key: 'official_website',
        label: '客户官网关键路径深抓',
        tier: 'T2_FIRST_PARTY',
        status: 'SKIPPED',
        detail: !domain ? '缺少官网域名' : '官网抓取器未启用',
        checkedAt,
      },
    };
  }

  const candidateHomeUrls: string[] = [];
  if (preferredUrl && /^https?:\/\//i.test(preferredUrl)) {
    const prefHost = cleanDomainHost(preferredUrl);
    if (prefHost && (prefHost === domain || prefHost.endsWith('.' + domain))) {
      candidateHomeUrls.push(preferredUrl);
    }
  }
  candidateHomeUrls.push(`https://${domain}`, `https://www.${domain}`);
  const uniqueHomeUrls = [...new Set(candidateHomeUrls)];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 16_000);

  try {
    let home: WebsiteFetchResult | null = null;
    for (const url of uniqueHomeUrls) {
      home = await reader.fetch(url, controller.signal, { directoryLinks: true }).catch(() => null);
      if (home) break;
    }
    if (!home) {
      return {
        portals: [],
        contacts: [],
        news: [],
        check: {
          key: 'official_website',
          label: '客户官网关键路径深抓',
          tier: 'T2_FIRST_PARTY',
          status: 'ERROR',
          detail: `无法读取官网首页（已尝试 ${uniqueHomeUrls.join(' / ')}）`,
          checkedAt,
        },
      };
    }

    const pages: WebsiteFetchResult[] = [home];
    const discoveredLinks = home.links ?? [];
    const pickTopLinks = (re: RegExp, max: number) =>
      discoveredLinks
        .filter((l) => re.test(`${l.label} ${l.url}`))
        .slice(0, max)
        .map((l) => l.url);

    const subUrls = [
      ...new Set([...pickTopLinks(PORTAL_PATH_RE, 2), ...pickTopLinks(CONTACT_PATH_RE, 2), ...pickTopLinks(NEWS_PATH_RE, 1)]),
    ]
      .filter((u) => u !== home.canonicalUrl)
      .slice(0, 5);

    const fetchedSubs = await Promise.all(
      subUrls.map((u) => reader.fetch(u, controller.signal, { publicParent: home.canonicalUrl, directoryLinks: true }).catch(() => null)),
    );
    for (const p of fetchedSubs) if (p) pages.push(p);

    const portalMap = new Map<string, BuyerSupplierPortal>();
    const contactMap = new Map<string, BuyerDiscoveredContact>();
    const newsList: BuyerNewsSignal[] = [];
    // 模型提取预算闸：单探针最多 3 次 AI 调用——成本闭环，杜绝开环开销
    let aiCallsLeft = 3;

    for (const page of pages) {
      // 1) 识别供应商准入/招采门户
      if (PORTAL_PATH_RE.test(`${page.title} ${page.canonicalUrl}`)) {
        portalMap.set(page.canonicalUrl, {
          label: (page.title || '官方采购与供应商入口').slice(0, 80),
          url: page.canonicalUrl,
          tier: 'T2_FIRST_PARTY',
          sourceName: '客户官网采购/供应商页',
          checkedAt,
        });
      }
      for (const link of page.links ?? []) {
        if (PORTAL_PATH_RE.test(`${link.label} ${link.url}`) && !portalMap.has(link.url) && portalMap.size < 6) {
          portalMap.set(link.url, {
            label: (link.label || '供应商/招采入口').slice(0, 80),
            url: link.url,
            tier: 'T2_FIRST_PARTY',
            sourceName: '客户官网导航发现',
            checkedAt,
          });
        }
      }

      // 2) 联系方式提取——模型原生语义理解为「主」，regex 为「降级兜底」，二者互斥不混用（单一事实来源）：
      //    模型覆盖任意语言市场的 Zalo/电话/角色语义，无需逐市场拟合规则；regex 仅在提取器缺席或失败时启用。
      let aiContacts: ReturnType<typeof validateExtractedContacts> | null = null;
      if (
        extractor &&
        aiCallsLeft > 0 &&
        domain &&
        prefilterHasContactSignals({ text: page.text, url: page.canonicalUrl, links: page.links ?? [] })
      ) {
        aiCallsLeft -= 1;
        const raw = await extractor({
          pageText: compressPageForExtraction(page.text),
          pageUrl: page.canonicalUrl,
          pageTitle: page.title ?? '',
          domain,
        }).catch(() => null);
        if (raw) aiContacts = validateExtractedContacts(raw, page.text, domain);
      }

      if (aiContacts) {
        for (const c of aiContacts) {
          if (contactMap.has(c.value)) continue;
          if (c.kind === 'EMAIL') {
            const isRole = ROLE_EMAIL_RE.test(c.value);
            contactMap.set(c.value, {
              email: c.value,
              name: c.name || c.role,
              role: c.role,
              channelType: 'EMAIL',
              isRoleAddress: isRole,
              mxVerified: mxFound,
              tier: 'T2_FIRST_PARTY',
              sourceName: `官网公开页（${(page.title || domain).slice(0, 40)}）`,
              sourceUrl: page.canonicalUrl,
              verifiedAt: checkedAt,
            });
          } else if (c.kind === 'PHONE' || c.kind === 'ZALO' || c.kind === 'WHATSAPP') {
            contactMap.set(c.value, {
              phone: c.value,
              name: c.name || c.role,
              role: c.role,
              channelType: c.kind === 'WHATSAPP' ? 'WHATSAPP' : 'PHONE',
              tier: 'T2_FIRST_PARTY',
              sourceName: `官网公开页（${(page.title || domain).slice(0, 40)}）`,
              sourceUrl: page.canonicalUrl,
              verifiedAt: checkedAt,
            });
          }
        }
      }

      // regex 降级兜底路径——仅在模型提取本轮缺席/失败时启用
      if (!aiContacts) {
        // 提取官网公开同域邮箱（严格剔除 noreply/privacy/hr 噪音）
        // 页级模板簇过滤：doe 族与 john&jane 签名对同页共现即模板残留实锤——
        // 单发裸名不动（真人名邮箱误伤代价高于漏判），集合级语义在入 loop 前判定
        const rawEmails = filterTemplateResidueEmails([
          ...(page.supplierHelp ?? []).map((h) => h.email),
          ...(page.text.match(EMAIL_EXTRACT_RE) ?? []),
        ]);
        for (const rawEmail of rawEmails) {
          const email = rawEmail.trim().toLowerCase();
          const host = email.split('@')[1] ?? '';
          if (!host || (host !== domain && !host.endsWith('.' + domain))) continue;
          if (NOISE_EMAIL_RE.test(email) || contactMap.has(email)) continue;
          const isRole = ROLE_EMAIL_RE.test(email);
          contactMap.set(email, {
            email,
            name: isRole ? '官网采购/业务公开邮箱' : '官网公开联系人',
            role: isRole ? '采购/业务部门公开入口' : '官网公开联系人',
            channelType: 'EMAIL',
            isRoleAddress: isRole,
            mxVerified: mxFound,
            tier: 'T2_FIRST_PARTY',
            sourceName: `官网公开页（${(page.title || domain).slice(0, 40)}）`,
            sourceUrl: page.canonicalUrl,
            verifiedAt: checkedAt,
          });
        }
      }

      // 3) 提取官方 LinkedIn 主页链接
      for (const li of page.text.match(LINKEDIN_COMPANY_RE) ?? []) {
        const cleanLi = li.replace(/[.,;)]+$/, '');
        if (!contactMap.has(cleanLi)) {
          contactMap.set(cleanLi, {
            name: '官方 LinkedIn 主页',
            role: '企业官方社媒通道',
            channelType: 'LINKEDIN',
            tier: 'T2_FIRST_PARTY',
            sourceName: '客户官网社媒链接',
            sourceUrl: cleanLi,
            verifiedAt: checkedAt,
          });
        }
      }

      // 3b) 提取官网公开电话/Zalo（regex 兜底——模型路径成功时已覆盖）
      if (!aiContacts) {
        for (const phone of minePublicPhones(page.text)) {
          if (!contactMap.has(phone)) {
            contactMap.set(phone, {
              phone,
              name: '官网公开电话/Zalo',
              role: '企业公开电话通道',
              channelType: 'PHONE',
              tier: 'T2_FIRST_PARTY',
              sourceName: `官网公开页（${(page.title || domain).slice(0, 40)}）`,
              sourceUrl: page.canonicalUrl,
              verifiedAt: checkedAt,
            });
          }
        }
      }

      // 4) 从官网新闻/项目页抓取带日期的近期官方动态标题
      if (NEWS_PATH_RE.test(`${page.title} ${page.canonicalUrl}`) && newsList.length < 4) {
        const lines = page.text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length >= 22 && l.length <= 160);
        for (const line of lines) {
          if (/(?:202[4-9]|contract|award|project|tender|expansion|grid|substation|plant|partner|supply|中标|项目|扩建|投产)/i.test(line)) {
            const dateMatch = line.match(/\b(202[4-9][-/.]\d{1,2}(?:[-/.]\d{1,2})?)\b/);
            newsList.push({
              id: `web-news:${newsList.length}:${line.slice(0, 32)}`,
              title: line.slice(0, 140),
              publisher: `${domain} 官网`,
              ...(dateMatch?.[1] ? { publishedAt: dateMatch[1] } : {}),
              url: page.canonicalUrl,
              tier: 'T2_FIRST_PARTY',
              checkedAt,
            });
            if (newsList.length >= 4) break;
          }
        }
      }
    }

    const portals = [...portalMap.values()].slice(0, 6);
    const contacts = [...contactMap.values()].slice(0, 8);
    return {
      portals,
      contacts,
      news: newsList,
      check: {
        key: 'official_website',
        label: '客户官网关键路径深抓',
        tier: 'T2_FIRST_PARTY',
        status: 'HIT',
        detail: `已深抓 ${pages.length} 个官方页面：发现 ${portals.length} 个采购入口、${contacts.length} 条公开联系方式`,
        checkedAt,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- 8. T4 公开权威新闻动态（Google News RSS，免 Key、带发布媒体与日期） ---------- */

async function lookupBuyerPublicNews(
  legalName: string,
  countryCode: string,
  fetchFn: typeof fetch,
): Promise<{ news: BuyerNewsSignal[]; check: BuyerSourceCheckResult }> {
  const checkedAt = new Date().toISOString();
  const cleanName = legalName.replace(LEGAL_SUFFIX_RE, ' ').replace(/\s+/g, ' ').trim();
  if (cleanName.length < 3) {
    return {
      news: [],
      check: {
        key: 'public_news',
        label: '公开行业新闻与项目动态',
        tier: 'T4_WEB_SIGNAL',
        status: 'SKIPPED',
        detail: '名称过短',
        checkedAt,
      },
    };
  }
  try {
    const q = `"${cleanName}" (project OR tender OR contract OR expansion OR procurement OR supply)`;
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=${encodeURIComponent(countryCode || 'US')}&ceid=US:en`;
    const res = await fetchFn(rssUrl, {
      headers: { 'user-agent': 'FireflyTradeAgent/1.0', accept: 'application/rss+xml, application/xml, text/xml' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      return {
        news: [],
        check: {
          key: 'public_news',
          label: '公开行业新闻与项目动态',
          tier: 'T4_WEB_SIGNAL',
          status: 'ERROR',
          detail: `HTTP ${res.status}`,
          checkedAt,
        },
      };
    }
    const xml = await res.text();
    const items: BuyerNewsSignal[] = [];
    const nameTokens = normalizeTokens(cleanName);
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
      const block = m[1] ?? '';
      const rawTitle = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '';
      const rawLink = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '';
      const rawDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] ?? '';
      const rawSource = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1] ?? '';
      const title = decodeXmlEntities(rawTitle)
        .replace(/\s+-\s+[^-]+$/, '')
        .trim();
      const url = decodeXmlEntities(rawLink);
      const publisher = decodeXmlEntities(rawSource) || '公开行业媒体';
      if (!title || !url || !/^https?:\/\//i.test(url)) continue;
      // 确保标题或媒体与目标企业确实相关，防止泛词噪音
      const lowerTitle = title.toLowerCase();
      if (!nameTokens.some((t) => t.length >= 3 && lowerTitle.includes(t))) continue;
      const parsedMs = Date.parse(decodeXmlEntities(rawDate));
      const publishedAt = Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString().slice(0, 10) : undefined;
      items.push({
        id: `gnews:${items.length}:${publishedAt ?? 'nd'}:${title.slice(0, 24)}`,
        title: title.slice(0, 160),
        publisher: publisher.slice(0, 60),
        ...(publishedAt ? { publishedAt } : {}),
        url,
        tier: 'T4_WEB_SIGNAL',
        checkedAt,
      });
      if (items.length >= 5) break;
    }
    return {
      news: items,
      check: {
        key: 'public_news',
        label: '公开行业新闻与项目动态',
        tier: 'T4_WEB_SIGNAL',
        status: items.length ? 'HIT' : 'EMPTY',
        detail: items.length ? `捕获 ${items.length} 条近期公开项目/招标动态` : '近期暂无匹配公开新闻',
        checkedAt,
      },
    };
  } catch (err) {
    return {
      news: [],
      check: {
        key: 'public_news',
        label: '公开行业新闻与项目动态',
        tier: 'T4_WEB_SIGNAL',
        status: 'ERROR',
        detail: err instanceof Error ? err.message.slice(0, 80) : '新闻抓取超时',
        checkedAt,
      },
    };
  }
}

/* ---------- 统一编排入口：并行探测 T1 + T2 + T4 多源权威情报 ---------- */

export async function probeBuyerAuthoritativeSources(opts: BuyerAuthorityProbeOptions): Promise<BuyerAuthorityProbeResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const dnsResolver = opts.dnsResolver ?? defaultDns;
  const domain = cleanDomainHost(opts.domain);

  // 第 1 阶段并发：T1（GLEIF LEI + Wikidata + SEC EDGAR + UK Companies House + 招采反查）+ T2（RDAP/DNS 域名体检）+ T4（公开新闻）
  const [gleif, wiki, sec, ukCh, proc, domainCheck, pubNews] = await Promise.all([
    lookupGleifLei(opts.legalName, opts.countryCode, fetchFn),
    lookupWikidataEntity(opts.legalName, domain, fetchFn),
    lookupSecEdgar(opts.legalName, opts.countryCode, fetchFn),
    lookupCompaniesHouse(opts.legalName, opts.countryCode, opts.keys?.companiesHouseApiKey, fetchFn),
    lookupBuyerProcurementSignals(opts.legalName, opts.countryCode, opts.productName, fetchFn, opts.keys?.samGovApiKey),
    checkBuyerDomainHealth(domain, dnsResolver, fetchFn),
    lookupBuyerPublicNews(opts.legalName, opts.countryCode, fetchFn),
  ]);

  // 合并法定主体信息（优先级：GLEIF LEI > UK Companies House > SEC EDGAR > Wikidata）
  const sources: BuyerEntityVerification['sources'] = [
    ...(gleif.source ? [gleif.source] : []),
    ...(ukCh.source ? [ukCh.source] : []),
    ...(sec.source ? [sec.source] : []),
    ...(wiki.source ? [wiki.source] : []),
  ];

  const mergedStatus: BuyerEntityVerification['entityStatus'] =
    gleif.partial?.entityStatus === 'INACTIVE' || ukCh.partial?.entityStatus === 'INACTIVE'
      ? 'INACTIVE'
      : gleif.partial?.entityStatus === 'ACTIVE' || ukCh.partial?.entityStatus === 'ACTIVE' || sec.partial?.entityStatus === 'ACTIVE'
        ? 'ACTIVE'
        : 'UNKNOWN';

  const entity: BuyerEntityVerification = {
    entityStatus: mergedStatus,
    ...(gleif.partial?.lei || wiki.partial?.lei ? { lei: gleif.partial?.lei || wiki.partial?.lei } : {}),
    ...(ukCh.partial?.registrationId || gleif.partial?.registrationId
      ? { registrationId: ukCh.partial?.registrationId || gleif.partial?.registrationId }
      : {}),
    ...(ukCh.partial?.registrationAuthority || gleif.partial?.registrationAuthority
      ? { registrationAuthority: ukCh.partial?.registrationAuthority || gleif.partial?.registrationAuthority }
      : {}),
    ...(gleif.partial?.officialLegalName || ukCh.partial?.officialLegalName || sec.partial?.officialLegalName
      ? { officialLegalName: gleif.partial?.officialLegalName || ukCh.partial?.officialLegalName || sec.partial?.officialLegalName }
      : {}),
    ...(gleif.partial?.jurisdiction || ukCh.partial?.jurisdiction
      ? { jurisdiction: gleif.partial?.jurisdiction || ukCh.partial?.jurisdiction }
      : {}),
    ...(gleif.partial?.legalAddress || ukCh.partial?.legalAddress
      ? { legalAddress: gleif.partial?.legalAddress || ukCh.partial?.legalAddress }
      : {}),
    ...(ukCh.partial?.foundedYear || wiki.partial?.foundedYear
      ? { foundedYear: ukCh.partial?.foundedYear || wiki.partial?.foundedYear }
      : {}),
    ...(gleif.partial?.parentEntity ? { parentEntity: gleif.partial.parentEntity } : {}),
    ...(gleif.partial?.ultimateParent ? { ultimateParent: gleif.partial.ultimateParent } : {}),
    ...(sec.partial?.stockTicker || wiki.partial?.stockTicker
      ? { stockTicker: sec.partial?.stockTicker || wiki.partial?.stockTicker }
      : {}),
    ...(sec.partial?.industryClassification || wiki.partial?.industryClassification
      ? { industryClassification: sec.partial?.industryClassification || wiki.partial?.industryClassification }
      : {}),
    ...(wiki.partial?.employeeCount ? { employeeCount: wiki.partial.employeeCount } : {}),
    ...(wiki.partial?.officialWebsite || sec.partial?.officialWebsite
      ? { officialWebsite: wiki.partial?.officialWebsite || sec.partial?.officialWebsite }
      : {}),
    ...(wiki.partial?.wikidataId ? { wikidataId: wiki.partial.wikidataId } : {}),
    ...(sec.partial?.secCik ? { secCik: sec.partial.secCik } : {}),
    sources,
  };

  // 第 2 阶段：若客户原本无域名但 Wikidata/SEC 核验出了权威官网域名，顺手补做域名体检与官网关键路径深抓；优先用解析后真实入口（如 https://www.xxx）
  const effectiveDomain = domain ?? cleanDomainHost(entity.officialWebsite);
  const finalDomainCheck =
    !domain && effectiveDomain
      ? await checkBuyerDomainHealth(effectiveDomain, dnsResolver, fetchFn, entity.officialWebsite)
      : domainCheck.health && !domainCheck.health.httpAlive && entity.officialWebsite
        ? await checkBuyerDomainHealth(effectiveDomain, dnsResolver, fetchFn, entity.officialWebsite)
        : domainCheck;
  const mxFound = Boolean(finalDomainCheck.health && finalDomainCheck.health.mxHosts.length > 0);
  const preferredWebUrl = finalDomainCheck.health?.resolvedUrl ?? entity.officialWebsite;
  const websiteProbe = await probeOfficialBuyerWebsite(
    effectiveDomain,
    mxFound,
    opts.websiteReader,
    preferredWebUrl,
    opts.contactExtractor,
  );

  // 合并新闻（官网一手 T2 优先，其次公开行业媒体 T4，按标题去重）
  const seenNews = new Set<string>();
  const recentNews: BuyerNewsSignal[] = [];
  for (const item of [...websiteProbe.news, ...pubNews.news]) {
    const k = item.title.toLowerCase().slice(0, 48);
    if (seenNews.has(k)) continue;
    seenNews.add(k);
    recentNews.push(item);
    if (recentNews.length >= 8) break;
  }

  return {
    entity,
    domainHealth: finalDomainCheck.health,
    supplierPortals: websiteProbe.portals,
    discoveredContacts: websiteProbe.contacts,
    procurementSignals: proc.signals,
    recentNews,
    sourceChecks: [gleif.check, wiki.check, sec.check, ukCh.check, proc.check, finalDomainCheck.check, websiteProbe.check, pubNews.check],
  };
}
