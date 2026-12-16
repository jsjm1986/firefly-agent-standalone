import {
  checkMailDomains,
  departmentCards,
  differentEntity,
  historicalPage,
  publicSubpage,
  type SafeWebsiteSourceFetcher,
} from '@firefly/domain';
import type { BuyerRoute, DecisionChain, SupplyCandidate } from '@firefly/shared';
import { domainKey } from '../db/customer-intake.js';
import { activeDirectors, branchDesk, reportedAuthority, registerUrl, type BuyerReply } from './buyer-proof.js';
import { candidatePurchases } from './supplier-opportunity.js';

type Reader = Pick<SafeWebsiteSourceFetcher, 'fetch'>;
type Page = Awaited<ReturnType<Reader['fetch']>>;
const labels = [
  {
    label: '供应商规范',
    pattern:
      /supplier (?:code|standards?|requirements?)|vendor (?:code|requirements?)|lieferantenkodex|code de conduite fournisseurs|供应商(?:规范|行为准则)/iu,
  },
  {
    label: '品牌与厂家目录',
    pattern: /\b(?:brands|manufacturers|fabrikanten|hersteller|marques|fabricantes|marchi|marcas)\b|合作品牌|制造商目录/iu,
  },
  { label: '公司联络页', pattern: /\b(?:contact(?:us|s|ez)?|kontakt|contato|contacto|contatti)\b|联系我们|聯絡/iu },
  {
    label: '管理团队',
    pattern:
      /leadership|executive team|management team|meet (?:the |our )?team|our team|procurement staff|our people|gestion des achats|管理团队|领导团队/iu,
  },
];
const excluded =
  /jobs|careers|archive|privacy|blog|news|press|login|recruit|support|emergency|complaints|emergencies|marketing|returns|sales enquiries|customer service|投诉|客服|招聘/iu;

// Read-only routing aids. A manufacturer directory may contain alternatives,
// own brands or unrelated products. It must not populate transaction suppliers.
export async function researchRoutes(
  home: Page,
  root: URL,
  reader: Reader,
  signal: AbortSignal,
  c: SupplyCandidate,
  numbers: string[] = [],
) {
  const officers = activeDirectors(c, home, reader, signal, numbers).catch(() => undefined);
  const picked = new Map<string, URL>();
  for (const link of home.links ?? []) {
    const url = publicSubpage(link.url, root);
    if (!url || /\.(?:pdf|zip|docx?|xlsx?)$/i.test(url.pathname)) continue;
    const hint = (url.pathname + ' ' + link.label).replace(/[-_]/g, ' ');
    if (excluded.test(hint)) continue;
    const rule = labels.find((r) => r.pattern.test(hint));
    if (rule && !picked.has(rule.label)) picked.set(rule.label, url);
  }
  const rows = await Promise.all(
    labels
      .filter((r) => picked.has(r.label))
      .slice(0, 3)
      .map(async (rule) => {
        const url = picked.get(rule.label)!;
        const page = await reader.fetch(url.href, signal, { publicParent: root.href }).catch(() => undefined);
        if (
          !page ||
          page.text.length < 90 ||
          !publicSubpage(page.canonicalUrl, root) ||
          historicalPage(page) ||
          differentEntity(page, c.company) ||
          excluded.test(page.title) ||
          !rule.pattern.test(page.title + ' ' + page.text.slice(0, 520)) ||
          /captcha|challenge|access denied/i.test(page.title)
        )
          return;
        if (rule.label === '公司联络页' && !/@|(?:tel|phone|call|office|email|address|enquiries|form|电话|邮箱|地址)/iu.test(page.text))
          return;
        const route: BuyerRoute = { label: rule.label, url: page.canonicalUrl, checkedAt: new Date().toISOString() };
        const desk = rule.label === '公司联络页' ? await branchDesk(c, home, page).catch(() => undefined) : undefined;
        return { route, desk, cards: departmentCards(page, root.href, c.country ?? '') };
      }),
  );
  c.registryOfficers = await officers;
  c.companyDesk = rows.find((r) => r?.desk)?.desk;
  c.researchRoutes = rows.flatMap((r) => (r ? [r.route] : []));
  const cards = rows.flatMap((r) => r?.cards ?? []);
  if (cards.length) {
    await checkMailDomains(cards);
    c.researchLiaisons = cards.filter((a) => a.mx === 'FOUND' && !cards.some((b) => a.email === b.email && a.name !== b.name));
  }
}

export function relatedCodes(c: SupplyCandidate, keyword: string) {
  const tokens = (s: string) =>
    new Set(
      (
        s
          .normalize('NFKC')
          .toLowerCase()
          .match(/[\p{L}]{3,}/gu) ?? []
      )
        .filter(
          (w) => !/^(?:the|for|and|with|from|other|parts|products?|equipment|services?|system[s]?|general|supplies|industrial)$/.test(w),
        )
        .map((w) => (w.length > 4 && !w.endsWith('ss') ? w.replace(/s$/, '') : w)),
    );
  const words = [...tokens(keyword)];
  if (!words.length) return [];
  return [
    ...new Set(
      (c.purchases?.rows ?? []).flatMap((r) => {
        if (r.origin !== 'PUBLIC' || r.period !== 'MONTH' || !r.hsCode) return [];
        const text = tokens(r.product.split(/\b(?:excl|excluding|except|other than)\b/i)[0]!);
        return words.every((w) => text.has(w)) ? [r.hsCode] : [];
      }),
    ),
  ];
}

export function decisionChain(
  c: SupplyCandidate,
  country: string,
  allowed: (email: string) => boolean,
  now = Date.now(),
  reply?: BuyerReply,
): DecisionChain | undefined {
  const domain = domainKey(c.website),
    root = URL.parse(c.website ?? '');
  if (
    !domain ||
    !root ||
    !publicSubpage(root.href, root) ||
    !c.identityChecked ||
    c.priority === 'HOLD' ||
    c.review?.fit === 'HOLD' ||
    c.opportunity?.stage === 'HOLD' ||
    (c.country && c.country !== country)
  )
    return;
  const fresh = (at: string) => Date.parse(at) <= now && Date.parse(at) >= now - 7 * 86400000;
  const routes = (c.researchRoutes ?? []).filter((r) => !!publicSubpage(r.url, root) && fresh(r.checkedAt));
  const registry = c.registryOfficers;
  const officers =
    country === 'GB' && registry && fresh(registry.checkedAt) && registry.url === registerUrl(registry.number) ? registry : undefined;
  const office = c.companyDesk;
  const desk =
    office &&
    fresh(office.checkedAt) &&
    publicSubpage(office.home, root) &&
    routes.some((r) => r.url === office.contact) &&
    allowed(office.email)
      ? office
      : undefined;
  const authority = reportedAuthority(c, reply, now);
  const preview = c.publicPreview;
  const transactions: NonNullable<DecisionChain['transactions']> = [];
  const liaisons = (c.researchLiaisons ?? []).flatMap((f) => {
    if (
      f.kind !== 'PERSON_EMAIL' ||
      !f.name ||
      !f.email ||
      !f.role ||
      f.countryCode !== country ||
      f.authority !== 'OTHER' ||
      f.tenure !== 'UNKNOWN' ||
      f.mx !== 'FOUND' ||
      f.purpose ||
      !fresh(f.checkedAt) ||
      f.email.split('@')[1] !== domain ||
      !allowed(f.email) ||
      c.assurance?.some(
        (a) => a.email?.toLowerCase() === f.email && (a.job === 'CONFLICT' || a.mail === 'BOUNCED' || a.verification?.status === 'INVALID'),
      ) ||
      !publicSubpage(f.anchorUrl, root) ||
      !routes.some((r) => r.url === f.sourceUrl) ||
      c.findings.some((o) => o.email === f.email && o.name && o.name !== f.name)
    )
      return [];
    return [{ name: f.name, role: f.role, email: f.email, url: f.sourceUrl, checkedAt: f.checkedAt }];
  });
  const nowUTC = new Date(now);
  const from = new Date(Date.UTC(nowUTC.getUTCFullYear(), nowUTC.getUTCMonth() - 12, 1)).toISOString().slice(0, 7);
  const relationships: DecisionChain['relationships'] = [];
  const groups = new Map<string, DecisionChain['activity'][number]>();
  for (const row of candidatePurchases(c, nowUTC.toISOString().slice(0, 10))) {
    if (
      row.country === country &&
      !row.period &&
      row.kind !== 'AWARD' &&
      row.scope === 'PRODUCT' &&
      row.supplier.trim() &&
      row.url.startsWith('https://') &&
      transactions.length < 6 &&
      (row.origin === 'DOCUMENT' || (c.opportunity?.refs.includes(row.ref) && c.opportunity.suppliers.includes(row.supplier.trim())))
    ) {
      transactions.push({
        ref: row.ref,
        kind: row.kind,
        party: row.supplier,
        date: row.date,
        product: row.product,
        url: row.url,
        quantity: row.quantity,
        unit: row.unit,
        amount: row.amount,
        currency: row.currency,
        status: row.origin === 'DOCUMENT' ? 'UNVERIFIED' : row.laterDisclosure ? 'AMENDED' : row.contractBasis ? 'AGREEMENT' : 'RECORD',
      });
    }
    if (
      row.country === country &&
      row.origin !== 'DOCUMENT' &&
      !row.period &&
      row.kind !== 'AWARD' &&
      row.scope === 'PRODUCT' &&
      row.url.startsWith('https://') &&
      c.opportunity?.refs.includes(row.ref) &&
      c.opportunity.suppliers.includes(row.supplier.trim()) &&
      relationships.length < 6 &&
      !relationships.some((item) => item.party === row.supplier.trim() && item.kind === row.kind)
    ) {
      relationships.push({
        party: row.supplier.trim(),
        kind: row.kind,
        date: row.date,
        url: row.url,
        end: row.contractEnd,
        amended: !!row.laterDisclosure,
      });
    }
    if (
      row.country !== country ||
      row.origin !== 'PUBLIC' ||
      row.kind !== 'SHIPMENT' ||
      row.scope !== 'CATEGORY' ||
      row.period !== 'MONTH' ||
      !row.hsCode ||
      row.date < from ||
      !fresh(row.lastObserved ?? c.purchases?.checkedAt ?? '') ||
      !row.url.startsWith('https://')
    )
      continue;
    const group = groups.get(row.hsCode) ?? {
      code: row.hsCode,
      months: [] as string[],
      url: row.url,
      related: !!c.relatedCodes?.includes(row.hsCode),
    };
    if (!group.months.includes(row.date)) group.months.push(row.date);
    groups.set(row.hsCode, group);
  }
  const staff = (c.researchStaff ?? []).filter(
    (s) =>
      fresh(s.checkedAt) &&
      (!s.verification || !['INVALID', 'RISKY'].includes(s.verification.status)) &&
      publicSubpage(s.source, root) &&
      (!s.email ||
        (s.mx === 'FOUND' &&
          allowed(s.email) &&
          !c.findings.some(
            (f) => f.email?.toLowerCase() === s.email && (f.purpose || f.tenure === 'HISTORICAL' || (f.name && f.name !== s.name)),
          ) &&
          !c.assurance?.some(
            (a) =>
              a.email?.toLowerCase() === s.email &&
              (a.mail === 'BOUNCED' || a.job === 'CONFLICT' || ['RISKY', 'INVALID'].includes(a.verification?.status ?? '')),
          ))),
  );
  const activity = [...groups.values()].sort((a, b) => Number(b.related) - Number(a.related) || b.months.length - a.months.length);
  if (
    !activity.length &&
    !staff.length &&
    !preview &&
    !c.buyerDisclosures?.length &&
    !c.receiptSamples?.length &&
    !officers &&
    !desk &&
    !routes.length &&
    !liaisons.length &&
    !c.buyerLink?.people.length &&
    !c.buyerLink?.team?.length &&
    !c.purchases?.rows.length &&
    !c.supplierPages?.length
  )
    return;
  const questions: string[] = [];
  if (authority?.scope === 'DENIED') questions.push('对方明确不掌握本品类最终审批权，请核实实际签批人。');
  else if (c.buyerLink?.people.length)
    questions.push(
      authority
        ? '本人自述拥有审批权，仍须核对项目授权、金额上限和适用期限。'
        : '核对本项目授权依据、审批范围和金额上限，职称无法证明签批权。',
    );
  if (preview) questions.push('补查公开样本的交易日期、原始单号、完整货描和买卖双方，不能把平台摘要当订单。');
  if (c.review?.demand !== 'CURRENT') questions.push('是否正在外采这一规格或服务？先核对用途、数量和时间。');
  if (!c.buyerLink?.people.length)
    questions.push(
      staff.length || liaisons.length || c.buyerLink?.team?.length
        ? '请对接部门确认谁负责选型、供应商评审和最终签批。'
        : '查品类负责人、技术评审人和签批人，分别核实任职与权限。',
    );
  if (!c.buyerLink?.contactable && c.buyerLink?.people.length) questions.push('核验负责人邮箱归属和实际收件情况。');
  questions.push(c.supplierPages?.length ? '核对准入资料适用的法人、品类和资质要求。' : '是否接受备选供应商？查资质、试用或评审流程。');
  questions.push(
    c.opportunity?.suppliers.length ? '核对现供合同的范围、有效期和替换条件。' : '查同一买方的合同或交付凭证，确认实际供货商。',
  );
  if (!c.purchases?.cycle && !c.opportunity?.reviewAt) questions.push('查独立签约或交付日期，确认下一次评审窗口。');
  return {
    ...(staff.length ? { staff } : {}),
    samples: c.receiptSamples,
    activity,
    routes,
    liaisons,
    questions,
    relationships,
    transactions,
    officers,
    desk,
    authority,
    preview,
  };
}
