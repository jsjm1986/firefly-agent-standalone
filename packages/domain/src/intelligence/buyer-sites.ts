import { getDomainWithoutSuffix } from 'tldts';
import { buyerSite } from './notice-review.js';
import type { DeepSeekWebTools } from './deepseek-search.js';

type Input = { country: string; company: string; official?: string; deep: boolean; signal: AbortSignal };
export type SiteLookup = (input: Input) => Promise<{ urls: string[]; source?: string; gap?: string }>;
const key = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const host = (s: string) => new URL(s).hostname.replace(/^www\./, '');
const clean = (s: string) =>
  key(s)
    .replace(/\b(?:limited|corporation|company|plc|gmbh|inc|ltd|corp|group|the|co|llc|and)\b/g, ' ')
    .trim()
    .replace(/ +/g, ' ');
const team =
  /procurement|purchasing|supplier|sourcing|vendor|einkauf|beschaffung|fournisseur|achats|compras|供应商|采购|acquisti|proveedor|fornecedor|lieferant|調達|採購|구매|المشتريات/i;
const person = /contact|team|staff|people|directory|ansprech|leitung|department|团队|负责人|equipe/i;
const rank = (s: string) => {
  const buying = team.test(s);
  if (buying && person.test(s)) return 6;
  if (/rfq|tender|request.for.quotation|招标|询价/i.test(s)) return 5;
  if (buying) return 3;
  return Number(person.test(s));
};
const wiki = 'https://www.wikidata.org/w/api.php?format=json&';
const countries: Record<string, string> = {
  GB: 'Q145',
  CA: 'Q16',
  US: 'Q30',
  DE: 'Q183',
  FR: 'Q142',
  BR: 'Q155',
  CN: 'Q148',
  IN: 'Q668',
  AU: 'Q408',
  JP: 'Q17',
  IT: 'Q38',
  ES: 'Q29',
  NL: 'Q55',
  MX: 'Q96',
};
export function siteLookup(fetcher: typeof fetch = fetch, web?: Pick<DeepSeekWebTools, 'searchWeb'>): SiteLookup {
  return async ({ country, company, official, deep, signal }) => {
    const read = async (url: string) => {
      const res = await fetcher(url, {
        signal,
        redirect: 'error',
        headers: {
          'User-Agent': 'FireflyCompanyResearch/1.0 (https://github.com/jsjm1986/firefly-agent-standalone)',
          accept: 'application/json',
        },
      });
      if (!res.ok || Number(res.headers.get('content-length')) > 1500000) throw Error();
      const s = await res.text();
      if (s.length > 1500000) throw Error();
      return JSON.parse(s);
    };
    if (!key(company) || company.length > 180 || /@|https?:|[<>"\r\n]/i.test(company) || !/^([A-Z]{2})$/.test(country)) return { urls: [] };
    const officialUrl = buyerSite([official]);
    let root = officialUrl,
      source = officialUrl ? '公开合同' : undefined;
    const q = encodeURIComponent(company);
    if (!root)
      try {
        const items = await read('https://api.ror.org/v2/organizations?query=' + q);
        const matched = items.items.filter(
          (o: {
            status: string;
            names: { value: string; types: string[] }[];
            locations: { geonames_details: { country_code: string } }[];
          }) =>
            o.status === 'active' &&
            o.locations.length > 0 &&
            o.locations.every((l) => l.geonames_details.country_code === country) &&
            o.names.some((n) => n.types.includes('label') && key(n.value) === key(company)),
        );
        if (matched.length > 1) return { urls: [], gap: '同名机构不唯一' };
        if (matched.length === 1) {
          const org = matched[0];
          const url = buyerSite(org.links.filter((l: { type: string }) => l.type === 'website').map((l: { value: string }) => l.value));
          if (url && (!org.domains?.length || org.domains.includes(host(url)))) {
            root = url;
            source = 'ROR';
          }
        }
      } catch {
        /* A failed directory does not establish identity. */
      }
    if (!root && countries[country] && clean(company).length >= 4)
      try {
        const results = await read(wiki + 'action=wbsearchentities&language=en&limit=5&search=' + encodeURIComponent(clean(company)));
        const ids = results.search
          .filter((s: { label: string; id: string }) => /^Q\d+$/.test(s.id) && clean(s.label) === clean(company))
          .map((s: { id: string }) => s.id);
        if (ids.length === 1) {
          const entity = (await read(wiki + 'action=wbgetentities&props=claims&ids=' + ids[0])).entities[ids[0]];
          const values = (p: string) =>
            (entity.claims[p] ?? [])
              .filter((c: { rank: string; qualifiers?: { P582?: unknown } }) => c.rank !== 'deprecated' && !c.qualifiers?.P582)
              .map((c: { mainsnak: { datavalue: { value: unknown } } }) => c.mainsnak.datavalue.value);
          const locations = values('P17');
          if (locations.length === 1 && locations[0]?.id === countries[country]) {
            root = buyerSite(values('P856'));
            if (root) source = 'Wikidata';
          }
        }
      } catch {
        /* optional public source */
      }
    const urls = new Map<string, number>();
    function consider(url: string, score: number) {
      if (score > 0) urls.set(url, Math.max(score, urls.get(url) ?? 0));
    }
    if (deep && web && !signal.aborted) {
      const query = root
        ? 'site:' + host(root) + ' "procurement" team purchasing contacts suppliers'
        : '"' + company + '" ' + country + ' official website contact';
      let unavailable = false;
      const search = async (query: string) =>
        web.searchWeb({ query, count: 10 }).catch(() => {
          unavailable = true;
          return [];
        });
      let results = await search(query);
      if (!root && !results.length && !signal.aborted && clean(company) !== key(company) && clean(company).length >= 4)
        results = await search('"' + clean(company) + '" ' + country + ' company website');
      if (!results.length && unavailable && !root) return { urls: [], gap: '官网搜索服务暂不可用，请稍后重查' };
      const sites = results
        .flatMap((r) => {
          if (/\.(pdf|docx?|xlsx?|pptx?|zip)\b|\/(?:archive|news|blog|press|event|20\d\d)(?:[-/]|$)/i.test(r.url)) return [];
          const u = buyerSite([r.url]);
          return u ? [{ url: u, score: rank(r.title + ' ' + u), title: r.title }] : [];
        })
        .sort((a, b) => b.score - a.score);
      if (!root) {
        // Search snippets never prove affiliation. Screen out directories and require a
        // single brand domain before the independent full legal-name check on the page.
        const names = clean(company).split(' ');
        const candidates = sites.filter((r) => {
          const d = key(getDomainWithoutSuffix(host(r.url)) ?? '').replaceAll(' ', '');
          return (
            d.length >= 4 &&
            (names.join('').startsWith(d) || names.some((n) => n.length >= 4 && d === n)) &&
            names.some((n) => n.length >= 4 && key(r.title).includes(n))
          );
        });
        if (new Set(candidates.map((r) => host(r.url))).size === 1) {
          root = new URL(candidates[0]!.url).origin + '/';
          source = '联网检索';
        }
      }
      if (root) for (const u of sites) if (host(u.url) === host(root) && u.score > 0) consider(u.url, u.score);
    }
    if (root && !officialUrl && source === '联网检索' && web && deep && !signal.aborted) {
      const more = await web
        .searchWeb({ query: 'site:' + host(root) + ' procurement purchasing contacts about us', count: 8 })
        .catch(() => []);
      for (const hit of more) {
        const url = buyerSite([hit.url]);
        if (
          url &&
          host(url) === host(root) &&
          !/\.(?:pdf|docx?|xlsx?|zip)\b|\/(news|blog|archive|20\d\d)\//i.test(url) &&
          rank(hit.title + ' ' + url) > 0
        )
          consider(url, rank(hit.title + ' ' + url));
      }
    }
    if (!root) return { urls: [], gap: '公开目录未能唯一确定官网' };
    // 两次搜索结果统一排序，保留官网入口和最有用的同域页面。
    const ranked = [...urls].filter(([url]) => url !== root).sort((a, b) => b[1] - a[1]);
    return { urls: [root, ...ranked.slice(0, 2).map(([url]) => url)], source };
  };
}
