import { supplierSelectionTerms } from '../intelligence/supplier-selection.js';
import { z } from 'zod';
import type { SourcingSignal } from '@firefly/shared';
import { publicSitemapPath, publicSubpage, type SafeWebsiteSourceFetcher, type WebsiteFetchResult } from '../source/website-fetcher.js';

type Input = { hints?: string[]; website: string; company: string; product: string; keyword: string; country: string; signal: AbortSignal };
type Report = { signals: SourcingSignal[]; checked: string[]; gaps: string[] };
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const fold = (s: string) => clean(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('đ', 'd');
const words = (s: string) =>
  fold(s)
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();
const ignore =
  /\b(?:blog|news|prensa|noticias|case studies|case study|projects?|portfolio|careers?|jobs|vacancies|shop|cart|catalog|products?|collections|customers?|press|archive|tin tuc|tuyen dung|du an|san pham|khach hang|huong dan mua hang|privacy|payment|finance|pagamento)\b|新闻|案例|招聘|产品中心|商城|隐私|支付|中标公示/iu;
const buying =
  /\b(?:rfq|einkauf|beschaffung|lieferant(?:en)?|lieferantenbewerbung|ausschreibung|achats|fournisseurs?|proveedores?|compras|acquisti|fornitori|tenders?|bids?|procurement|purchasing|supplier registration|vendor registration|become (?:a |our )?supplier|suppliers?|vendors?|sourcing|outsourcing|compras|licitacao|fornecedores?|cotacao|moi thau|goi thau|moi chao gia|moi bao gia|nha cung cap|mua sam|thu mua|mua hang)\b|招标|询价|采购|供应商|外协/iu;
const about =
  /\b(?:about|who we are|company profile|our factory|production|manufacturing|factory|imports?|importacao|quem somos|sobre nos|gioi thieu|nha may|ve chung toi|thu ngo|ho so nang luc|san xuat|nhap khau)\b|关于我们|公司简介|生产能力|进口业务/iu;
const trace = /\b(?:truy xuat|nguon goc|xuat xu|traceability|raw materials|origem dos materiais|rastreabilidade)\b|原料溯源|来源追溯/iu;
const rawMaterial = /nguyen lieu|raw materials|materia[s ]+prima|原材料|原料/iu;
const skip = (hint: string) =>
  ignore.test(trace.test(hint) ? hint.replace(/\b(?:san pham|products?)\b/g, '') : hint) ||
  (!buying.test(hint) && /\b(?:19|20)\d{2}\b/.test(hint));

function pathText(url: URL) {
  try {
    return words(decodeURIComponent(url.pathname));
  } catch {
    return '';
  }
}

function actor(input: Input) {
  const legal = fold(input.company);
  const alias = legal
    .replace(/^(?:cong ty (?:co phan|tnhh|cp)|ctcp|cty tnhh)\s+/, '')
    .replace(/\s+(?:joint stock company|company limited|co\.?,? ltd\.?|ltda\.?|jsc|inc\.?|limited|llc|corporation)$/, '');
  const names = [...new Set([legal, alias])]
    .filter((n) => n.length >= 4 && n.length <= 200)
    .map((n) => n.replace(/[.*+?^$()|[\]\\]/g, '\\$&'));
  return new RegExp(
    '^(?:(?:we|wir|nous|nosotros|noi|our company|chung toi|cong ty chung toi|nossa empresa|nos' +
      (names.length ? '|' + names.join('|') : '') +
      ')(?:\\s+|[,，:：]\\s*)|我司|我们公司|本公司|我们|本集团|我厂|本厂)',
    'iu',
  );
}

// 先判定谁在做什么，再核对同一句中的标的。客户来询价、转述别人的招标、对政府供货均不是本企业需求。
function kindOf(value: string, owner: RegExp, procurementPage: boolean): SourcingSignal['kind'] | undefined {
  const own = owner.test(value);
  const action = value
    .replace(owner, '')
    .replace(
      /^(?:currently |directly |actively |regularly |are currently |are |dang |truc tiep |hien dang |atualmente |正在|现正|目前|现|直接){1,3}/,
      '',
    );
  if (
    /on behalf of|for our clients|our customers|our client|was awarded|awarded (?:us|the)|we won|contract award|cancelled|canceled|withdrawn|revogad|cancelad|adjudicad|ganhamos|trung thau|huy thau|da huy|im auftrag|fur unsere kunden|nos clients|pour le compte|nuestros clientes|khach hang|thay mat|代客户|我司中标|中标公告|招标终止|终止招标|已取消|已撤销|作废|代为采购/.test(
      value,
    )
  )
    return;
  if (
    (own &&
      /^(?:(?:do not|don't|does not|no longer|are not|not) (?:purchase|buy|purchasing|buying|source|accept(?:ing)? (?:new )?(?:suppliers?|vendors?))\b|kaufen (?:derzeit )?keine|beschaffen keine|n.achetons pas|no compramos|khong (?:con |co nhu cau )?(?:mua|thu mua|tiep nhan nha cung cap)|nao (?:compra|aceita novos fornecedores)|(?:不再|暂不|不对外|无需|不)(?:采购|外采|外购|接受新供应商))/.test(
        action,
      )) ||
    /^nao (?:compramos|aceitamos novos fornecedores)\b/.test(value)
  )
    return 'NO_PURCHASE';
  if (
    /\b(?:not|nicht|kein|keine|pas|sin|never|no longer|cannot|without|formerly|previously|used to|didn't|nao|sem|khong|truoc day|da tung)\b|不再|并非|并不|暂不|从未|拒绝|曾经|过去|原先/.test(
      value,
    )
  )
    return;
  if (
    /^(?:nguyen lieu(?: chinh)?:\s*nhap khau tu|(?:our )?raw materials:\s*imported from|materias primas:\s*importadas de|主要原材料[:：].{0,30}进口)/.test(
      value,
    )
  )
    return 'IMPORT';
  // Some corporate portals explicitly invite registration on an approved list.
  // A list is an onboarding route only; it confers no qualification or purchase intent.
  if (
    own &&
    procurementPage &&
    /^(?:\([a-z0-9.-]{2,18}\) )?(?:(?:would like to |wishes to )?(?:give|offer)s? (?:an |the )?opportunity (?:for|to)|invite[s]?) (?:new |prospective |potential )?(?:vendors|suppliers|manufacturers)\b[^.!?;]{0,100}\bto register (?:within|on|in|for) [^.!?;]{0,50}\bapproved (?:vendors?|suppliers?|manufacturers?)\b/.test(
      action,
    ) &&
    !/\b(?:not|only|except|closed|terminated|suspended|previously|no longer|customers?)\b/.test(value)
  )
    return 'SUPPLIER_ENTRY';
  // 供应商门户常以“潜在供应商如何注册”说明流程。须同时有本企业采购页面和明确的准入原文。
  if (
    procurementPage &&
    !/existing suppliers only|current suppliers only|closed|suspended|仅限现有|暂停|已关闭/.test(value) &&
    /(?:how to |please |can |may |to )register as (?:a |an )?(?:new |potential |prospective )?(?:supplier|vendor)\b|(?:potential|prospective|new) (?:vendors|suppliers) (?:can|may|must|should) register\b|(?:新|潜在)供应商(?:可|请|需|须)在.{0,30}注册/.test(
      value,
    )
  )
    return 'SUPPLIER_ENTRY';
  if (own && /^(?:invite(?:s)? (?:qualified |interested )?(?:suppliers|vendors) to register|邀请.{0,25}供应商(?:入驻|注册))/.test(action))
    return 'SUPPLIER_ENTRY';
  if (
    (own &&
      /^(?:bitten um (?:angebote|angebotesabgabe)|demandons des devis|solicitamos cotizaciones|invit(?:e|es|ing) (?:qualified |interested )?(?:bidders|suppliers|vendors|bids|tenders|quotations|quotes)|request(?:s|ing)? (?:bids|quotes|quotations|proposals)|seek(?:s|ing)? (?:bids|quotations)|(?:tran trong )?moi (?:chao gia|bao gia|thau|cac nha cung cap)|solicita(?:mos)? (?:propostas|cotacoes)|(?:公开|诚邀)?(?:招标|询价|征集报价)|邀请.{0,25}报价)/.test(
        action,
      )) ||
    /^solicitamos (?:propostas|cotacoes)\b/.test(value)
  )
    return 'RFQ';
  if (
    procurementPage &&
    /^(?:rfq\b|invitation (?:to bid|for bids|to tender)|(?:thu |thong bao )?moi (?:thau|chao gia|bao gia)|edital de licitacao|convite para cotacao|招标公告|询价公告|采购询价)/.test(
      value,
    )
  )
    return 'RFQ';
  if (
    (own &&
      /^(?:seek(?:s|ing)? (?:new |qualified )?(?:suppliers|vendors)|accept(?:s|ing)? (?:new )?supplier registrations|looking for (?:new )?suppliers|tim (?:kiem )?nha cung cap|busca (?:novos )?fornecedores|征集供应商|招募供应商|寻找供应商)/.test(
        action,
      )) ||
    /^(?:onlinebewerbung fur lieferanten|ihre bewerbung als lieferant|lieferant werden|lieferantenregistrierung|devenir fournisseur|registro de proveedores|diventa fornitore|become (?:our|a) supplier|register as (?:a |our )?(?:supplier|vendor)|cadastre se como fornecedor|seja nosso fornecedor|dang ky (?:lam |tro thanh )?nha cung cap|申请成为我们的供应商|供应商入驻申请)/.test(
      value.replaceAll('-', ' '),
    )
  )
    return 'SUPPLIER_ENTRY';
  if (
    (own &&
      /^(?:importieren\b|importons\b|imports?\b(?! and export| export| co\b| services| business)|importing\b|nhap khau\b|importa\b|进口(?!商|业务|服务|代理|贸易)|从.{1,32}进口)/.test(
        action,
      )) ||
    /^importamos\b/.test(value)
  )
    return 'IMPORT';
  if (
    (own &&
      /^(?:kaufen\b|beschaffen\b|achetons\b|acquistiamo\b|purchases?\b(?! orders?| agreements?)|buy(?:s|ing)?\b|sources?\b|outsourc(?:e|es|ing)\b|thue ngoai\b|thu mua\b|mua (?:tu|nguyen|vat tu|hang tu)|compra (?:de |diretamente )|terceiriza\b|对外采购|外采|外购|委外加工|外包|采购(?!部|经理|主管|公告|人员|制度|政策|专员|业务|服务|指南|流程|合同)|向.{1,32}采购)/.test(
        action,
      )) ||
    /^(?:compramos|terceirizamos)\b/.test(value)
  )
    return 'OUTSOURCE';
  if (
    (own &&
      /^(?:manufactur(?:es?|ing)\b|produc(?:es?|ing)\b|own(?:s)? (?:our |a )?(?:factory|manufacturing plant)|san xuat\b|so huu nha may san xuat|la (?:mot trong nhung )?(?:nha|hang) san xuat|fabrica\b|produz\b|自主生产|自行生产|自产|自有工厂|自行制造)/.test(
        action,
      )) ||
    /^(?:fabricamos|produzimos)\b/.test(value)
  )
    return 'IN_HOUSE';
  return;
}

function productMatch(value: string, input: Input) {
  const line = ' ' + words(value) + ' ';
  const found = [input.product, input.keyword]
    .map(words)
    .some(
      (term) =>
        term.length >= 2 &&
        (/\p{Script=Han}/u.test(term) ? line.includes(term) : line.includes(' ' + term + ' ') || line.includes(' ' + term + 's ')),
    );
  if (!found) return false;
  const product = fold(input.product);
  if (/玻璃|glass|vidro/.test(product) && !/玻璃|\b(?:glass|vidro|thuy tinh)\b/.test(value)) return false;
  if (/钢化|tempered|toughened/.test(product) && !/钢化|tempered|toughened|temperad|cuong luc/.test(value)) return false;
  const normalized = (s: string) =>
    s
      .replace(/(\d),(\d)/g, '$1.$2')
      .replace(/(\d)\s+(?=[a-z])/g, '$1')
      .replaceAll('千伏', 'kv')
      .replaceAll('千牛', 'kn');
  const specs = (s: string) => normalized(s).match(/\d+(?:\.\d+)?(?:kv|kn|mm|hz|mpa|kw|hp|v)\b/g) ?? [];
  const seen = new Set(specs(value));
  return specs(product).every((spec) => seen.has(spec));
}

const issued =
  /(?:published(?: on)?|veroffentlicht am|publie le|publicado el|publication date|posted on|issue date|ngay dang|ngay phat hanh|publicado em|data de publicacao|发布日期|发布时间|公告日期)\s*[:：-]?\s*$/;
const due =
  /(?:submission deadline|deadline(?: for (?:submission|bids|quotes))?|(?:bids|offers|quotations|quotes|responses) due(?: by)?|angebotsfrist|abgabefrist|date limite|fecha limite|closing date|han (?:chot |cuoi )?(?:nop|nhan|gui)(?: ho so| bao gia)?|(?:thoi gian |thoi diem )?dong thau|data limite|prazo final|encerramento|recebimento ate|(?:投标|报价|提交)?截止(?:时间|日期)?)\s*[:：-]?\s*$/;
function dates(line: string, country: string, today: string) {
  const fields: Pick<SourcingSignal, 'deadline' | 'published'> = {};
  const matches = [...line.matchAll(/(?<!\d)(\d{4}|\d{1,2})[-/.年](\d{1,2})[-/.月](\d{4}|\d{1,2})日?(?!\d)/g)];
  for (const m of matches) {
    const prefix = line.slice(0, m.index);
    const type = due.test(prefix) ? 'deadline' : issued.test(prefix) ? 'published' : null;
    if (!type || fields[type]) return null;
    const [a, b, c] = [m[1]!, m[2]!, m[3]!];
    const [year, month, date] = a.length === 4 ? [a, b, c] : country === 'US' ? [c, a, b] : [c, b, a];
    const value = [year, month.padStart(2, '0'), date.padStart(2, '0')].join('-');
    if (!z.iso.date().safeParse(value).success) return null;
    fields[type] = value;
  }
  if (fields.published && (fields.published > today || (fields.deadline && fields.published > fields.deadline))) return null;
  if (!matches.length && /\b(?:19|20)\d{2}\b|(?:19|20)\d{2}年|deadline|closing date|截止|prazo final|dong thau/.test(line)) return null;
  return fields;
}

// A dated pause can remain online after reopening. Do not infer either
// availability or a company-wide refusal from a registration notice.
export function registrationWarning(text: string) {
  const notice = fold(text.slice(0, 200000)).replace(/\s+/g, ' ');
  return /\b(?:registrations?|supplier applications?|vendor applications?|onboarding|supplier portal|vendor portal) (?:is |are |has been |have been )?(?:currently |temporarily )?(?:paused|closed|suspended|unavailable|on hold|by invitation only)\b|\b(?:paused|suspended|closed) (?:new )?(?:supplier |vendor )?(?:registrations?|applications?)\b|(?:供应商|供方)(?:登记|注册|申请|准入)(?:已|暂时|目前)?(?:暂停|关闭|仅限邀请)|(?:暂停|暂不接受)(?:新)?(?:供应商|供方)(?:申请|登记|注册)|(?:cadastro de fornecedores|inscriptions? fournisseurs?) (?:suspens[oa]|suspendues?|fermees?|encerrado)/iu.test(
    notice,
  );
}

function extract(page: WebsiteFetchResult, input: Input, report: Report, now: string) {
  const path = pathText(new URL(page.canonicalUrl));
  if (skip(path)) return;
  const owner = actor(input);
  const restricted = registrationWarning(page.text);
  const buyerPage = buying.test(path + ' ' + words(page.title));
  const lines = page.text
    .slice(0, 200_000)
    .split(/[\n\r]+|(?<=[。！？!?])|(?<=\.)\s+(?!deadline|published|closing date|prazo final|hạn |投标截止|报价截止)/iu);
  for (const raw of lines) {
    const excerpt = clean(raw);
    if (excerpt.length < 6 || excerpt.length > 650 || report.signals.length >= 20) continue;
    const value = fold(excerpt).replace(/^[✔✓•‣◎✅\uFE0F\s*-]+/u, '');
    const statement = value.replace(
      /^(?:published(?: on)?|posted on|ngay dang|publicado em|发布日期)\s*[:：]?\s*[\d./年月日-]{8,12}[ ,|:：-]+/,
      '',
    );
    let kind = kindOf(statement, owner, buyerPage);
    if (
      !kind &&
      buyerPage &&
      productMatch(value, input) &&
      !/on behalf of|for our clients|our customers|代客户|thay mat|中标公告|awarded|cancelled|[?？]/.test(value)
    ) {
      const term = supplierSelectionTerms(excerpt);
      if (term.status !== 'UNKNOWN' || term.lockDate || term.conditional || term.reference || term.ambiguous) kind = 'SUPPLIER_ENTRY';
    }
    if (!kind) continue;
    const timing = dates(value, input.country, now.slice(0, 10));
    if (
      !timing ||
      /;(?!\s*(?:deadline|published|closing date|prazo final|han |截止|报价截止|投标截止|发布日期))|,\s*(?:but |and we )|但|而我们/.test(
        value,
      )
    )
      continue;
    const scope = productMatch(value, input) && (!rawMaterial.test(value) || rawMaterial.test(fold(input.product))) ? 'PRODUCT' : 'COMPANY';
    // 对某一无关品类拒采不能扩大解释为整家企业暂停采购。
    if (
      kind === 'NO_PURCHASE' &&
      scope === 'COMPANY' &&
      !/accept(?:ing)? (?:new )?(?:suppliers?|vendors?)|buy (?:externally|from outside)|purchase (?:externally|from outside)|aceitamos novos fornecedores|tiep nhan nha cung cap|不接受新供应商|不对外采购|(?:buy|purchase|source|外采|采购|外购)[.。]?$/.test(
        statement,
      )
    )
      continue;
    if (report.signals.some((s) => s.excerpt === excerpt && s.kind === kind)) continue;
    report.signals.push({
      origin: 'WEBSITE',
      kind,
      scope,
      url: page.canonicalUrl,
      excerpt,
      checkedAt: now,
      ...timing,
      ...(kind === 'SUPPLIER_ENTRY' && restricted ? { registrationWarning: true } : {}),
    });
  }
}

/** 调用方已核实域名属于该主体。仅核对首页及至多三次同站补查，站点地图只用于选链接。 */
export async function inspectSourcing(reader: Pick<SafeWebsiteSourceFetcher, 'fetch'>, input: Input): Promise<Report> {
  const report: Report = { signals: [], checked: [], gaps: [] };
  let seed: URL;
  try {
    seed = new URL(input.website);
    if (!input.company.trim() || !publicSubpage(seed.href, seed)) throw new Error();
  } catch {
    report.gaps.push('缺少可核实的企业官网入口');
    return report;
  }
  const home = new URL('/', seed);
  const now = new Date().toISOString();
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(12_000)]);
  async function read(url: URL, first = false) {
    try {
      if (signal.aborted) throw new Error();
      const page = await reader.fetch(
        url.href,
        AbortSignal.any([signal, AbortSignal.timeout(5_500)]),
        first ? { allowPdf: true } : { publicParent: home.href },
      );
      if (!publicSubpage(page.canonicalUrl, home)) throw new Error();
      return page;
    } catch {
      report.gaps.push('未能核对官网页面 ' + url.href);
      return;
    }
  }
  const root = await read(home, true);
  const candidates = new Map<string, { url: URL; rank: number }>();
  function consider(raw: string, label = '') {
    const url = publicSubpage(raw, home);
    if (
      !url ||
      url.href === home.href ||
      url.href === root?.canonicalUrl ||
      /\.(?:xml|gz|zip|pdf|exe|js|json|csv|xlsx?)$/i.test(url.pathname)
    )
      return;
    const hint = pathText(url) + ' ' + words(label);
    if (skip(hint)) return;
    const rank =
      url.href === seed.href && !buying.test(hint)
        ? 1
        : buying.test(hint)
          ? 0
          : trace.test(hint)
            ? 1
            : about.test(hint) || pathText(url).startsWith('ve ')
              ? 2
              : 3;
    if (rank < (candidates.get(url.href)?.rank ?? 3)) candidates.set(url.href, { url, rank });
  }
  for (const candidate of input.hints?.slice(0, 3) ?? []) {
    const url = publicSubpage(candidate, home);
    if (url && buying.test(pathText(url))) consider(url.href);
  }
  consider(seed.href);
  for (const link of root?.links ?? []) consider(link.url, link.label);
  let budget = 3;
  // 没有采购或原料来源入口时，尝试一个地图和至多一个文章/页面索引，至少留一次正文回读。
  let map: URL | undefined = new URL('/sitemap.xml', home);
  while (root && root.links && map && budget > 1 && !signal.aborted && ![...candidates.values()].some((c) => c.rank <= 1)) {
    budget--;
    try {
      const data: WebsiteFetchResult = await reader.fetch(map.href, AbortSignal.any([signal, AbortSignal.timeout(2_700)]), {
        publicParent: home.href,
        allowSitemap: true,
      });
      const actual = publicSubpage(data.canonicalUrl, home);
      if (!actual || !publicSitemapPath(actual)) break;
      const xml = data.text.slice(0, 512 * 1024).replace(/<!--[\s\S]*?-->/g, '');
      const index = /<sitemapindex(?:\s|>)/i.test(xml);
      if (!index && !/<urlset(?:\s|>)/i.test(xml)) break;
      map = undefined;
      for (const m of xml.matchAll(/<loc>\s*(https:\/\/[^<\s]{1,510})\s*<\/loc>/gi)) {
        const child = publicSubpage(m[1]!, home);
        if (!child) continue;
        if (index) {
          if (!map && publicSitemapPath(child) && /(?:post|page)/i.test(child.pathname)) map = child;
        } else consider(child.href);
      }
    } catch {
      break;
    }
  }
  const pages = await Promise.all(
    [...candidates.values()]
      .sort((a, b) => a.rank - b.rank)
      .slice(0, budget)
      .map(({ url }) => read(url)),
  );
  for (const page of [root, ...pages])
    if (page && !report.checked.includes(page.canonicalUrl)) {
      report.checked.push(page.canonicalUrl);
      extract(page, input, report, now);
    }
  if (!report.signals.length) report.gaps.push('已查页面未能证明该企业对外采购或自产情况');
  return report;
}
