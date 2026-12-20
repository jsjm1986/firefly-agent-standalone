import { evidenceSchema, type Evidence } from '../schemas/market.js';
import { publicSubpage, type SafeWebsiteSourceFetcher, type WebsiteFetchResult } from '../source/website-fetcher.js';
import { procurementFindings, checkMailDomains, externalContact, quotedEmails, linkedContactFindings } from './procurement-research.js';
import type { ProcurementFinding } from '@firefly/shared';
import { directoryLink, gradeRole } from './procurement-authority.js';

export const normalizeEvidenceText = (value: string): string => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
export function normalizeUrl(value: string): string {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return value.trim().replace(/\/$/, '');
  }
}

export function normalizeDomain(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .split('/')[0]
      ?.trim() ?? ''
  );
}

export function matchedEvidence(item: Evidence, page?: string) {
  const excerpt = normalizeEvidenceText(item.sourceExcerpt ?? '');
  return excerpt.length >= 16 && page && normalizeEvidenceText(page).includes(excerpt)
    ? { ...item, verifiedAt: new Date().toISOString() }
    : null;
}

// 企业名带挂牌简称或不同的标点时，仍要求匹配原文中的完整法定主体。
const entityWords = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
export const buyerLegalNameKey = (value: string) => entityWords(value.trim().replace(/\s+[-–—]\s+[A-Z\d]{3,12}$/, ''));
function hasBuyerName(text: string, name: string): boolean {
  return name.length >= 3 && ` ${entityWords(text)} `.includes(` ${name} `);
}

// A reseller listing can cite the exact legal name while belonging to its manufacturer.
export function isDealerListing(url: string) {
  try {
    return /(?:^|\/)(?:revendas?|revendedores?|distribuidores?|resellers?|(?:find-a-)?dealers?|dealer-locator|where-to-buy|store-locator|dai-ly|经销商|经销网点|代理商)(?:\/|$)/iu.test(
      decodeURIComponent(new URL(url).pathname),
    );
  } catch {
    return false;
  }
}
export function buyerEvidence(
  item: Evidence,
  page: { text: string; title: string; canonicalUrl: string } | undefined,
  name: string,
  domain: string | null,
) {
  if (page && item.evidenceType === 'ENTITY_IDENTITY' && (isDealerListing(page.canonicalUrl) || isDealerListing(item.sourceUrl)))
    return { ...item, evidenceType: 'MARKET_CONTEXT', sourceExcerpt: null, confidence: Math.min(0.49, item.confidence) };
  const matched = matchedEvidence(item, page?.text);
  if (!matched && page && domain && normalizeDomain(page.canonicalUrl) === domain && item.evidenceType === 'SUPPLIER_PORTAL') {
    const text = page.text.replace(/\s+/g, ' ');
    const section =
      /(?:supplier|vendor|fornecedor|lieferant|registration to the portal|供应商)(?:.{0,65})(?:registration|onboarding|register|invitation|cadastro|portal|准入|注册)/iu.exec(
        text,
      );
    if (section)
      return {
        ...item,
        sourceExcerpt: text.slice(section.index, section.index + 235),
        claim: '供应商入口或注册说明，准入范围待核对',
        verifiedAt: new Date().toISOString(),
      };
  }
  // 引文被模型翻译、截断或重排时，从官网重新截取法定名称，独立陈述可核对的最低限度事实。
  if (
    !matched &&
    page &&
    domain &&
    normalizeDomain(page.canonicalUrl) === domain &&
    name.length >= 3 &&
    item.evidenceType === 'ENTITY_IDENTITY' &&
    hasBuyerName(page.text, name)
  ) {
    const text = page.text.normalize('NFKC').replace(/\s+/g, ' ');
    const found = new RegExp(name.split(' ').join('[^\\p{L}\\p{N}]+'), 'iu').exec(text);
    if (found)
      return {
        ...item,
        sourceExcerpt: text.slice(Math.max(0, found.index - 24), found.index + found[0].length + 65).slice(0, 700),
        claim: '官网正文列出该企业全称，其他信息待核对',
        verifiedAt: new Date().toISOString(),
      };
  }
  if (matched && (item.evidenceType === 'ENTITY_IDENTITY' || item.evidenceType === 'PURCHASE_SIGNAL')) {
    const direct = hasBuyerName(matched.sourceExcerpt ?? '', name);
    const officialIdentity =
      item.evidenceType === 'ENTITY_IDENTITY' &&
      domain &&
      page &&
      normalizeDomain(page.canonicalUrl) === domain &&
      hasBuyerName(`${page.title} ${page.text}`, name);
    if (!direct && !officialIdentity) {
      return {
        ...item,
        evidenceType: 'MARKET_CONTEXT',
        sourceExcerpt: null,
        confidence: Math.min(0.49, item.confidence),
      };
    }
  }
  return matched ?? { ...item, sourceExcerpt: null, confidence: Math.min(0.49, item.confidence) };
}

type SourcePage = Pick<WebsiteFetchResult, 'text' | 'canonicalUrl' | 'title' | 'links'>;
type SourceRole = { name: string | null; role: string; sourceUrl: string | null };

export function checkedRoles(roles: SourceRole[], domain: string | null, sources: Set<string>, pages: Map<string, SourcePage>) {
  return roles.flatMap((d) => {
    if (!d.name || !d.sourceUrl || !d.role || !sources.has(normalizeUrl(d.sourceUrl))) return [];
    const page = pages.get(normalizeUrl(d.sourceUrl));
    if (!page || !domain || normalizeDomain(page.canonicalUrl) !== domain) return [];
    const text = page.text.replace(/\s+/g, ' ');
    const start = text.indexOf(d.name);
    const roleAt = text.indexOf(d.role, Math.max(0, start - 80));
    if (start < 0 || roleAt < 0 || Math.abs(start - roleAt) > 85) return [];
    return [
      {
        evidenceType: 'PROCUREMENT_ROLE',
        sourceName: d.name,
        sourceRole: d.role,
        sourceUrl: d.sourceUrl,
        sourceTitle: page.title,
        sourceTier: 'PRIMARY' as const,
        publishedAt: null,
        claim: '公开岗位，现任职责及决策权待确认',
        confidence: 0.6,
        verifiedAt: new Date().toISOString(),
        sourceExcerpt: text.slice(Math.min(start, roleAt), Math.max(start + d.name.length, roleAt + d.role.length) + 35),
      },
    ];
  });
}

const supplierPage =
  /procure|purchas|supplier|vendor|sourcing|tender|forneced|licitac|compras|suprimento|proveedor|einkauf|beschaff|lieferant|vergabe|ausschreib|bieter(?:kreis|datenbank)|fournisseur|achats|appalt|acquisti|mua sam|dau thau|采购|招标|供应商|調達|採購|закуп|المشتريات/iu;
const contactPage =
  /kontakt|contact|contato|fale[- ]conosco|ansprechpartner|ansprechpersonen|lien[- ]he|联系我们|聯絡|問合せ|お問い合わせ/iu;
const teamPage =
  /\b(?:team|staff|directory|leadership|management|about[- ]us|ue?ber[- ]?uns|diretoria|equipo|equipe|leitung|geschaftsfuhrung|organigram|organograma)\b|管理层|管理團隊|团队|经营团队|组织架构|部門紹介/iu;
const skipPage =
  /payment|payable|pagamento|faturamento|financeir|pagos|invoice|billing|fraud|compliance|privacy|press|datenschutz|blog|news|jobs|career|carreira|support|helpdesk|service[- ]desk|podcast|vodcast|archive|noticias|nachrichten|actualites|客服|隐私|支付|财务|开票|新闻|历史/iu;

const legalForm = /\b(?:GmbH|Gmbh|LLC|Ltd|Inc|Limited|AG|PLC|Ltda|JSC|SAS|Corp|S\.?A\.?S?|S\.?r\.?l)\b|有限公司|株式会社/u;
export function differentEntity(page: SourcePage, legalName: string) {
  const buyer = buyerLegalNameKey(legalName);
  // 集团共用域名时，子页若明确标出另一法人，不能沿用母站的岗位归属。
  if (legalForm.test(page.title) && !hasBuyerName(page.title, buyer)) return true;
  return legalForm.test(page.text) && !hasBuyerName(page.text, buyer);
}

function linkPriority(url: URL, label: string, buyer: boolean) {
  const hint = (decodeURIComponent(url.pathname) + ' ' + label).normalize('NFKD').replace(/\p{M}/gu, '');
  if (skipPage.test(hint) || /(?:products?|products?[-_]management|erp-system|solutions?)\//iu.test(hint)) return -1;
  if (/services?\//iu.test(hint) && !(buyer && supplierPage.test(hint))) return -1;
  if (buyer && (directoryLink(hint) || (supplierPage.test(hint) && (contactPage.test(hint) || teamPage.test(hint))))) return 0;
  if (supplierPage.test(hint)) return 1;
  if (buyer && contactPage.test(hint)) return 2;
  if (buyer && teamPage.test(hint)) return 3;
  return -1;
}

export function uniqueFindings(results: ProcurementFinding[]) {
  const unique = new Map<string, ProcurementFinding>();
  const conflicts = new Set<string>();
  for (const raw of results) {
    const person = raw.kind === 'PERSON' || raw.kind === 'PERSON_EMAIL';
    const row =
      person && !raw.tenure ? { ...raw, ...gradeRole(raw.role ?? '', raw.sourceExcerpt, false, raw.purpose === 'PROJECT_ONLY') } : raw;
    if (row.kind === 'PERSON_EMAIL' && row.tenure === 'HISTORICAL') continue;
    const id = JSON.stringify([row.countryCode, row.kind, row.email ?? [row.sourceUrl, row.name, row.role]]);
    if (conflicts.has(id)) continue;
    const prior = unique.get(id);
    if (prior && row.kind === 'PERSON_EMAIL' && normalizeEvidenceText(prior.name ?? '') !== normalizeEvidenceText(row.name ?? '')) {
      conflicts.add(id);
      unique.delete(id);
      continue;
    }
    if (!prior || (prior.tenure === 'UNKNOWN' && row.tenure && row.tenure !== 'UNKNOWN')) unique.set(id, row);
  }
  return [...unique.values()].slice(0, 32);
}

type Proof = Evidence & { verifiedAt?: string };
type Anchor = { row: Proof; countryCode: string; root: URL };
/** 从已核实的锚点查找采购部门，再沿同站公开链接读取人员目录。子页不能授予触达权限。 */
export async function followProcurementPages(
  reader: Pick<SafeWebsiteSourceFetcher, 'fetch'>,
  pages: ReadonlyMap<string, SourcePage>,
  checked: readonly Proof[],
  buyer?: { legalName: string; domain: string | null; countryCode: string; useSitemap?: boolean },
  signal = AbortSignal.timeout(7_000),
) {
  const results: ProcurementFinding[] = [];
  const evidence: Array<Evidence & { sourceExcerpt: string; verifiedAt: string }> = [];
  const visited = new Set<string>();
  const links = new Map<string, { anchor: Anchor; url: URL; rank: number }>();
  let checkedHome: Anchor | undefined;
  for (const row of checked) {
    if (!row.verifiedAt || !row.sourceExcerpt || row.evidenceType !== (buyer ? 'ENTITY_IDENTITY' : 'PURCHASE_SIGNAL')) continue;
    const page = pages.get(normalizeUrl(row.sourceUrl));
    const countryCode = buyer?.countryCode ?? row.countryCode;
    if (!page || !countryCode || !matchedEvidence(row, page.text)) continue;
    let root: URL;
    try {
      root = new URL(page.canonicalUrl);
      const ref = new URL(row.sourceUrl);
      if (
        root.protocol !== 'https:' ||
        ref.protocol !== 'https:' ||
        root.port ||
        root.username ||
        root.password ||
        normalizeDomain(ref.hostname) !== normalizeDomain(root.hostname)
      )
        continue;
    } catch {
      continue;
    }
    if (
      buyer &&
      (!buyer.domain ||
        normalizeDomain(root.hostname) !== normalizeDomain(buyer.domain) ||
        !hasBuyerName(page.title + ' ' + page.text, buyerLegalNameKey(buyer.legalName)))
    )
      continue;
    // 中央公告平台可能同时服务许多单位，不能用平台联系页替代买家官网。
    if (!buyer && /(?:^|\.)(?:pncp\.gov\.br|ted\.europa\.eu|compras\.gov\.br|ungm\.org|worldbank\.org|sam\.gov)$/i.test(root.hostname))
      continue;
    if (buyer)
      results.push(
        ...linkedContactFindings(page, row.sourceUrl, countryCode, true),
        ...externalContact(page, row.sourceUrl, countryCode, buyer.legalName),
      );
    const anchor = { row, countryCode, root };
    if (page.links) checkedHome ??= anchor;
    visited.add(normalizeUrl(page.canonicalUrl));
    for (const link of page.links ?? []) {
      const url = publicSubpage(link.url, root);
      if (!url || visited.has(normalizeUrl(url.href))) continue;
      const rank = linkPriority(url, link.label, !!buyer);
      const key = normalizeUrl(url.href);
      if (rank >= 0 && !links.has(key) && (!pages.has(key) || (buyer && rank === 0))) links.set(key, { anchor, url, rank });
    }
  }
  // 从检索返回、已回读的团队页可能未在首页导航中出现。必须先有独立主体锚点，
  // 只采本域采购目录，沿用下方的法人冲突、正文及任职检查。
  if (buyer?.useSitemap && checkedHome) {
    for (const [requested, page] of pages) {
      const url = publicSubpage(requested, checkedHome.root);
      const actual = publicSubpage(page.canonicalUrl, checkedHome.root);
      if (!url || !actual || visited.has(normalizeUrl(actual.href)) || linkPriority(actual, page.title, true) !== 0) continue;
      if (!supplierPage.test(page.title + ' ' + actual.pathname)) continue;
      links.set(requested, { anchor: checkedHome, url, rank: 0 });
    }
  }
  // 只在已对照主体的官网缺少人员入口时查一份同站地图。地图只选链接，证据必须来自回读的页面。
  const anchor = checkedHome;
  if (buyer?.useSitemap && anchor && !signal.aborted && ![...links.values()].some((l) => l.rank === 0)) {
    const root = anchor.root;
    const sitemap = new URL('/sitemap.xml', root);
    const map = await reader
      .fetch(sitemap.href, AbortSignal.any([signal, AbortSignal.timeout(3000)]), { publicParent: root.href, allowSitemap: true })
      .catch(() => null);
    const xml = map?.text.slice(0, 512 * 1024).replace(/<!--[\s\S]*?-->/g, '') ?? '';
    if (map && publicSubpage(map.canonicalUrl, root) && /<urlset(?:\s|>)/i.test(xml) && !/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
      for (const m of xml.matchAll(/<loc>\s*(https:\/\/[^<\s]{1,510})\s*<\/loc>/gi)) {
        const url = publicSubpage(m[1]!, root);
        if (!url || /\.(?:xml|pdf|zip|docx?|xlsx?|gz)$/i.test(url.pathname)) continue;
        const hint = decodeURIComponent(url.pathname).normalize('NFKD').replace(/\p{M}/gu, '');
        if (!supplierPage.test(hint)) continue;
        const rank = linkPriority(url, '', true);
        const key = normalizeUrl(url.href);
        if (rank >= 0 && rank <= 1 && !links.has(key) && !visited.has(key)) links.set(key, { anchor, url, rank });
      }
    }
  }
  const byHost = new Map<string, number>();
  const selected = [...links.values()]
    .sort((a, b) => a.rank - b.rank)
    .filter(({ url }) => {
      const host = normalizeDomain(url.hostname);
      const count = byHost.get(host) ?? 0;
      byHost.set(host, count + 1);
      return count < 3 && !visited.has(normalizeUrl(url.href));
    })
    .slice(0, buyer ? 3 : 6);
  const queued = new Set(selected.map((s) => normalizeUrl(s.url.href)));
  const firstCount = selected.length;
  const deeper = new Map<string, (typeof selected)[number]>();
  let requested = 0;
  let fetched = 0;
  for (let i = 0; i < selected.length && !signal.aborted; ) {
    const batch = selected.slice(i, i + 3);
    const firstPass = i < firstCount;
    i += batch.length;
    const loaded = await Promise.all(
      batch.map(async ({ anchor, url }) => {
        const cached = pages.get(normalizeUrl(url.href));
        if (cached) return publicSubpage(cached.canonicalUrl, anchor.root) ? { anchor, page: cached, fromCache: true } : null;
        requested++;
        const page = await reader
          .fetch(url.href, signal, { publicParent: anchor.root.href, ...(buyer?.useSitemap && firstPass ? { directoryLinks: true } : {}) })
          .catch(() => null);
        return page && publicSubpage(page.canonicalUrl, anchor.root) ? { anchor, page, fromCache: false } : null;
      }),
    );
    for (const item of loaded) {
      if (!item) continue;
      if (!item.fromCache) fetched++;
      const { anchor, page } = item;
      const key = normalizeUrl(page.canonicalUrl);
      if (visited.has(key)) continue;
      visited.add(key);
      if (skipPage.test(page.title) || (buyer && differentEntity(page, buyer.legalName))) continue;
      if (buyer?.useSitemap && firstPass) {
        for (const link of page.links ?? []) {
          const url = publicSubpage(link.url, anchor.root);
          if (!url) continue;
          const normalized = normalizeUrl(url.href);
          if (queued.has(normalized) || visited.has(normalized)) continue;
          const rank = linkPriority(url, link.label, true);
          const parent = supplierPage.test(page.title + ' ' + new URL(page.canonicalUrl).pathname);
          if (
            rank === 0 ||
            (parent && (rank === 2 || (rank === 3 && directoryLink(link.label)))) ||
            (rank === 1 && /(?:procurement|purchasing|einkauf|achats|compras|采购)\/?$/iu.test(url.pathname))
          )
            deeper.set(normalized, { anchor, url, rank });
        }
      }
      const extra = uniqueFindings([
        ...linkedContactFindings(page, anchor.row.sourceUrl, anchor.countryCode, !!buyer),
        ...(buyer ? externalContact(page, anchor.row.sourceUrl, anchor.countryCode, buyer.legalName) : []),
      ]);
      // 官网介绍页和同域联系页都明示同一个外部部门地址。保留双重出处，只供人工复核。
      if (buyer && /\/(?:contact(?:-us)?|kontakt|lien-he|contato|contacto)\/?$/i.test(new URL(page.canonicalUrl).pathname)) {
        const root = pages.get(normalizeUrl(anchor.row.sourceUrl));
        const known = new Set(quotedEmails(root?.text ?? ''));
        const addresses = quotedEmails(page.text);
        const address = addresses[0];
        if (
          address &&
          addresses.length === 1 &&
          known.has(address) &&
          /^(?:tender|procurement|purchasing|sourcing|purchases|compras|muahang)@/i.test(address) &&
          address.split('@')[1] !== normalizeDomain(page.canonicalUrl)
        ) {
          const text = page.text.replace(/\s+/g, ' ');
          const start = text.toLowerCase().indexOf(address);
          const snippet = text.slice(Math.max(0, start - 75), start + address.length + 30);
          if (!/complaint|privacy|support|career|denuncia|投诉|举报|khiếu nại/iu.test(snippet))
            extra.push({
              kind: 'EXTERNAL_EMAIL',
              role: '官网列出的外部部门邮箱，归属和用途待核实',
              email: address,
              countryCode: buyer.countryCode,
              sourceUrl: page.canonicalUrl,
              anchorUrl: anchor.row.sourceUrl,
              sourceExcerpt: snippet,
              checkedAt: new Date().toISOString(),
            });
        }
      }
      for (const f of extra) {
        const evidenceType =
          f.kind === 'PORTAL'
            ? 'SUPPLIER_PORTAL'
            : f.kind === 'PERSON'
              ? 'PROCUREMENT_ROLE'
              : f.kind === 'COMPANY_EMAIL' || f.kind === 'EXTERNAL_EMAIL' || f.kind === 'PUBLIC_INBOX'
                ? 'PUBLIC_CONTACT'
                : 'PROCUREMENT_CONTACT';
        if (evidence.some((e) => e.sourceUrl === f.sourceUrl && e.sourceExcerpt === f.sourceExcerpt)) continue;
        evidence.push({
          evidenceType,
          sourceUrl: f.sourceUrl,
          sourceTitle: page.title,
          sourceExcerpt: f.sourceExcerpt,
          countryCode: f.countryCode,
          sourceTier: 'PRIMARY',
          confidence: 0.6,
          publishedAt: null,
          verifiedAt: f.checkedAt,
          claim: '同站公开资料，岗位、联系用途与主体归属仍需核实',
          ...(f.name ? { sourceName: f.name, sourceRole: f.role } : {}),
        });
      }
      results.push(...extra);
    }
    if (firstPass && deeper.size) {
      selected.push(
        ...[...deeper.values()]
          .filter((l) => !visited.has(normalizeUrl(l.url.href)))
          .sort((a, b) => a.rank - b.rank)
          .slice(0, 2),
      );
    }
  }
  return { evidence, findings: uniqueFindings(results), requested, fetched };
}

/** 回读已保存的公共来源及少量关联入口。搜索服务不可用时也不能沿用上次的核验状态。 */
export async function reviewPublicPages(
  reader: Pick<SafeWebsiteSourceFetcher, 'fetch'>,
  rows: Evidence[],
  buyer?: { domain: string | null; countryCode: string; legalName: string; roles: SourceRole[]; useSitemap?: boolean },
) {
  const pages = new Map<string, SourcePage>();
  const urls = [...new Set(rows.map((r) => normalizeUrl(r.sourceUrl)))]
    .filter((value) => {
      try {
        const u = new URL(value);
        return (
          u.protocol === 'https:' &&
          !u.username &&
          !u.password &&
          !/(?:token|password|signature|api[_-]?key|credential|secret)/i.test(u.search)
        );
      } catch {
        return false;
      }
    })
    .slice(0, 16);
  const signal = AbortSignal.timeout(22_000);
  for (let index = 0; index < urls.length && !signal.aborted; index += 6) {
    await Promise.all(
      urls.slice(index, index + 6).map(async (url) => {
        const page = await reader.fetch(url, signal, { allowPdf: true }).catch(() => null);
        if (page) pages.set(url, page);
      }),
    );
  }
  const evidence = rows.flatMap((raw) => {
    const parsed = evidenceSchema.safeParse(raw);
    if (!parsed.success) return [];
    const row = parsed.data;
    const page = pages.get(normalizeUrl(row.sourceUrl));
    if (!page) return [];
    const checked = buyer ? buyerEvidence(row, page, buyerLegalNameKey(buyer.legalName), buyer.domain) : matchedEvidence(row, page.text);
    if (!checked || !('verifiedAt' in checked) || !checked.sourceExcerpt) return [];
    return [{ ...checked, sourceExcerpt: checked.sourceExcerpt, verifiedAt: checked.verifiedAt }];
  });
  const roles = buyer ? checkedRoles(buyer.roles, buyer.domain, new Set(urls), pages) : [];
  const extra = await followProcurementPages(reader, pages, evidence, buyer, AbortSignal.any([signal, AbortSignal.timeout(7_000)]));
  const findings = uniqueFindings([
    ...procurementFindings([...evidence, ...roles], (url) => pages.get(normalizeUrl(url)), buyer),
    ...extra.findings,
  ]);
  await checkMailDomains(findings);
  return {
    evidence: [...evidence, ...extra.evidence],
    findings,
    requested: urls.length + extra.requested,
    fetched: pages.size + extra.fetched,
  };
}
