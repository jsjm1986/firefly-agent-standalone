import { publicSubpage, type SafeWebsiteSourceFetcher } from '@firefly/domain';
import { getDomain } from 'tldts';
import { inboundText } from './response-strategy.js';
import type { BuyerDisclosure, PurchaseRecord, SupplyCandidate } from '@firefly/shared';
import { z } from 'zod';
const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const day = 86400000;
const date = (s: string) => z.iso.date().safeParse(s).success;
const id = (s: string) => fold(s).replace(/[‐‑–—]/gu, '-');

// Isolate one transaction at a time. Multiple item lines can share a reference.
// Do not let an unconfirmed file cancel a published purchase.
export function tradeConflicts(rows: PurchaseRecord[]) {
  const grouped = new Map<string, PurchaseRecord[]>();
  const excluded = new Set<PurchaseRecord>();
  for (const r of rows) {
    if (r.period || r.kind === 'AWARD' || r.origin === 'DOCUMENT') continue;
    const key = JSON.stringify([r.country, fold(r.buyer), r.kind, id(r.ref)]);
    const group = grouped.get(key) ?? [];
    group.push(r);
    grouped.set(key, group);
  }
  for (const records of grouped.values()) {
    const differs = (read: (r: PurchaseRecord) => string | undefined) => new Set(records.map(read).filter(Boolean)).size > 1;
    if (
      differs((r) => r.date) ||
      differs((r) => fold(r.supplier)) ||
      differs((r) => r.supplierId) ||
      differs((r) => r.buyerId) ||
      differs((r) => r.contractEnd)
    ) {
      for (const r of records) excluded.add(r);
      continue;
    }
    const lines = new Map<string, PurchaseRecord[]>();
    for (const r of records) {
      const k = fold(r.product);
      const line = lines.get(k) ?? [];
      line.push(r);
      lines.set(k, line);
    }
    for (const line of lines.values()) {
      const facts = [
        (r: PurchaseRecord) => (r.amount === undefined ? undefined : [r.amount, r.currency].join('|')),
        (r: PurchaseRecord) => (r.quantity === undefined ? undefined : [r.quantity, r.unit].join('|')),
        (r: PurchaseRecord) => r.hsCode,
      ];
      if (facts.some((get) => new Set(line.map(get).filter(Boolean)).size > 1)) for (const r of line) excluded.add(r);
    }
  }
  return excluded;
}

const labels = {
  buyer: /^(?:contracting authority|buyer|comprador|entidade adjudicante|bên mua|đơn vị mua|المشتري|采购人|采购方|买方)$/,
  product: /^(?:product|service|subject matter|produto|serviço|objeto|sản phẩm|dịch vụ|المنتج|الخدمة|采购标的|产品|服务)$/,
  ref: /^(?:contract (?:reference|number|id|no\.?)|número do contrato|số hợp đồng|رقم العقد|合同编号)$/,
  date: /^(?:date signed|signature date|data de assinatura|ngày ký|تاريخ التوقيع|签订日期|签署日期)$/,
  supplier: /^(?:supplier|contractor|fornecedor|nhà cung cấp|المورد|供应商|卖方|乙方)$/,
  amount: /^(?:contract value|contract amount|valor do contrato|giá trị hợp đồng|قيمة العقد|合同金额)$/,
  shipping: /^(?:bill of lading|shipment reference|提单号|运单号)$/,
  shipped: /^(?:shipment date|date shipped|出运日期|发货日期)$/,
  shipper: /^(?:shipper|发货人)$/,
  quantity: /^(?:quantity shipped|出运数量|发货数量)$/,
  person:
    /^(?:final (?:purchase |purchasing )?approver|aprovador final da compra|người phê duyệt cuối cùng|صاحب صلاحية الاعتماد النهائي|最终签批人|采购最终审批人)$/,
  email: /^(?:approver email|e-mail do aprovador|email người phê duyệt|签批人邮箱)$/,
  project: /^(?:rfq (?:reference|number|id)|referência da cotação|mã yêu cầu báo giá|رقم طلب عرض السعر|询价编号)$/,
  from: /^(?:valid from|válido a partir de|hiệu lực từ|ساري من|生效日期)$/,
  until: /^(?:valid until|válido até|hiệu lực đến|ساري حتى|有效期至)$/,
  limit: /^(?:approval limit|limite de aprovação|hạn mức phê duyệt|حد الموافقة|审批额度|审批上限)$/,
};
const money = /^([A-Z]{3}) ([1-9]\d{0,12}(?:\.\d{1,4})?|0\.\d{1,4})$/;
const exactRef = /^[\p{L}\d][\p{L}\d/._-]{2,99}$/u;
const disqualify =
  /\b(?:draft|example|sample|training|template|revoked|expired|terminated|cancelled|canceled|conditional|proposed|superseded|delegated|subject to|not|unless|pending|amended|joint|former)\b|revogad[oa]|cancelad[oa]|rascunho|minuta|conjunt[oa]|não |condicional|thu hồi|hết hiệu lực|đồng phê duyệt|dự thảo|không |bị hủy|ملغى|مسودة|مشترك|草案|示例|样例|范本|拟签|撤销|暂停|作废|变更|终止|过期|待批|无权|仅供|另需|会签|共同审批|须经|不得|不负责|已失效/iu;
// Only one labelled, unambiguous record per first-party page. Never synthesize
// one from fragments across pages or promote the agent's description.
export function disclosure(text: string, url: string, buyer: string, product: string, now: number): BuyerDisclosure | undefined {
  if (text.length > 40000 || disqualify.test(text)) return;
  const lines = text
    .normalize('NFKC')
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  const fields: Partial<Record<keyof typeof labels, string>> = {};
  for (const line of lines) {
    const match = /^([^:]{1,48}):\s*(.{1,350})$/u.exec(line);
    if (!match) continue;
    const key = (Object.keys(labels) as (keyof typeof labels)[]).find((k) => labels[k].test(fold(match[1]!)));
    if (!key) continue;
    if (fields[key]) return;
    fields[key] = match[2]!.trim();
  }
  if (!fields.buyer || !fields.product || fold(fields.buyer) !== fold(buyer) || fold(fields.product) !== fold(product)) return;
  const checkedAt = new Date(now).toISOString(),
    today = checkedAt.slice(0, 10);
  const base = { buyer, product, url, checkedAt };
  const { person, project, from, until, limit, ref, supplier, amount } = fields;
  const contract = lines.some((l) =>
    /^(?:signed contract|executed contract|contrato assinado|hợp đồng đã ký|عقد موقع|已签署合同|合同签订公告)$/iu.test(l),
  );
  const grant = lines.some((l) =>
    /^(?:delegation of authority|procurement authorization|autorização de compra|ủy quyền mua hàng|تفويض الشراء|采购授权书|审批授权书)$/iu.test(
      l,
    ),
  );
  const shipment = lines.some((l) => /^(?:shipment confirmation|出运确认书)$/iu.test(l));
  if (Number(contract) + Number(grant) + Number(shipment) !== 1) return;
  if (fields.email && (!grant || !z.email().safeParse(fields.email).success)) return;
  if (shipment) {
    const { shipping, shipped, shipper, quantity } = fields;
    const parsed = /^([1-9]\d{0,12}(?:\.\d{1,4})?|0\.\d{1,4}) ([\p{L}][\p{L}\d ./·²³-]{0,29})$/u.exec(quantity ?? '');
    if (
      !ref &&
      !person &&
      !supplier &&
      shipping &&
      exactRef.test(shipping) &&
      shipped &&
      date(shipped) &&
      shipped <= today &&
      shipper &&
      fold(shipper) !== fold(buyer) &&
      !/^(?:n\/a|none|tbd|redacted|unknown|undisclosed|confidential|保密|未披露|未知)$/iu.test(shipper) &&
      parsed &&
      Number(parsed[1]) > 0
    )
      return { ...base, kind: 'SHIPMENT', ref: shipping, date: shipped, supplier: shipper, quantity: Number(parsed[1]), unit: parsed[2]! };
    return;
  }
  if (fields.shipping || fields.shipper || fields.shipped || fields.quantity) return;
  if (
    grant &&
    person &&
    project &&
    from &&
    until &&
    limit &&
    !ref &&
    !supplier &&
    exactRef.test(project) &&
    /^[\p{L}\p{M} .’'-]{2,80}$/u.test(person) &&
    date(from) &&
    date(until) &&
    from <= today &&
    until >= today &&
    money.test(limit) &&
    Number(limit.slice(4)) > 0
  )
    return { ...base, kind: 'SIGNER', ...(fields.email ? { email: fields.email.toLowerCase() } : {}), person, project, from, until, limit };
  if (
    contract &&
    ref &&
    exactRef.test(ref) &&
    supplier &&
    fold(supplier) !== fold(buyer) &&
    !person &&
    !project &&
    !/^(?:n\/a|none|tbd|redacted|unknown|undisclosed|confidential|保密|未披露|未知)$/iu.test(supplier) &&
    fields.date &&
    date(fields.date) &&
    fields.date <= today &&
    amount &&
    money.test(amount) &&
    Number(amount.slice(4)) > 0
  ) {
    return { ...base, kind: 'CONTRACT', ref, supplier, date: fields.date, amount: Number(amount.slice(4)), currency: amount.slice(0, 3) };
  }
}

// Use a small, same-site, two-level search. A navigation link is never itself evidence of authority.
export async function discoverDisclosures(
  c: SupplyCandidate,
  product: string,
  reader: Pick<SafeWebsiteSourceFetcher, 'fetch'>,
  gaps: string[],
  homepage?: Awaited<ReturnType<SafeWebsiteSourceFetcher['fetch']>>,
) {
  const root = URL.parse(c.website ?? '');
  if (!root || !c.identityChecked || c.priority === 'HOLD' || !publicSubpage(root.href, root)) return;
  const signal = AbortSignal.timeout(9000);
  const home = homepage ?? (await reader.fetch(root.origin + '/', signal, { allowPdf: true }).catch(() => undefined));
  if (!home || !publicSubpage(home.canonicalUrl, root) || home.warnings?.length) return;
  const direct = new Set<string>(),
    hubs = new Set<string>();
  const collect = (links: typeof home.links, first: boolean) => {
    for (const link of links ?? []) {
      const url = publicSubpage(link.url, root);
      if (!url || url.hash || url.pathname === '/') continue;
      const hint = (link.label + ' ' + url.pathname).normalize('NFKC').replace(/[-_]/gu, ' ');
      if (
        /shipment confirmations?|出运确认书|signed contracts?|executed contracts?|procurement authori[sz]ation|delegation of authority|contrato[s]? assinado[s]?|autorizaç[ãõ](?:o|es) de compra|ủy quyền mua hàng|hợp đồng đã ký|تفويض الشراء|عقد موقع|合同签订公告|已签署合同|采购授权书|审批授权书/iu.test(
          hint,
        )
      )
        direct.add(url.href);
      else if (
        first &&
        /supplier portal|procurement|purchasing|licitac|licitaç|fornecedores|mua hàng|đấu thầu|المشتريات|采购|供应商/iu.test(hint)
      )
        hubs.add(url.href);
    }
  };
  collect(home.links, true);
  if (direct.size < 3) {
    const pages = await Promise.all(
      [...hubs].slice(0, 2).map((u) => reader.fetch(u, signal, { publicParent: root.href, directoryLinks: true }).catch(() => undefined)),
    );
    for (const page of pages) if (page && !page.warnings?.length && publicSubpage(page.canonicalUrl, root)) collect(page.links, false);
  }
  if (direct.size) await inspectDisclosures(c, product, reader, [...direct], gaps);
}

export async function inspectDisclosures(
  c: SupplyCandidate,
  product: string,
  reader: Pick<SafeWebsiteSourceFetcher, 'fetch'>,
  urls: string[],
  gaps: string[],
) {
  const root = URL.parse(c.website ?? '');
  if (!root || !c.identityChecked || c.priority === 'HOLD' || !product.trim()) return;
  const signal = AbortSignal.timeout(11000);
  const found = await Promise.all(
    [...new Set(urls)].slice(0, 3).map(async (raw) => {
      const url = publicSubpage(raw, root);
      if (!url || url.hash || url.pathname === '/') return;
      const page = await reader.fetch(url.href, signal, { publicParent: root.href, allowPdf: true }).catch(() => undefined);
      if (
        !page ||
        !publicSubpage(page.canonicalUrl, root) ||
        page.canonicalUrl !== url.href ||
        page.warnings?.length ||
        disqualify.test(page.title)
      )
        return;
      return disclosure(page.text, page.canonicalUrl, c.company, product, Date.now());
    }),
  );
  const valid = found.filter((x): x is BuyerDisclosure => !!x);
  if (valid.length) c.buyerDisclosures = valid;
  if (valid.length < found.length) gaps.push(c.company + ' · 官网资料未能核实完整的采购授权或签约信息');
}

function mentionsProject(text: string, project: string) {
  const key = id(project);
  const ids = [
    ...fold(text).matchAll(
      /(?:^|[\s;，。])(?:rfq (?:reference|number|id)|referência da cotação|mã yêu cầu báo giá|رقم طلب عرض السعر|询价编号)\s*:\s*([\p{L}\d][\p{L}\d/._-]{2,99})(?=\s|[,;，。]|$)/gu,
    ),
  ].map((m) => id(m[1]!));
  return ids.length > 0 && ids.every((v) => v === key);
}
export function reviewProof(c: SupplyCandidate, product: string, now: number, reply?: import('./buyer-proof.js').BuyerReply) {
  const chain = c.decisionChain;
  if (!chain) return;
  const root = URL.parse(c.website ?? '');
  const today = new Date(now).toISOString().slice(0, 10);
  const docs = (c.buyerDisclosures ?? []).filter(
    (d) =>
      root &&
      publicSubpage(d.url, root) &&
      d.buyer === c.company &&
      d.product === product &&
      Date.parse(d.checkedAt) <= now &&
      Date.parse(d.checkedAt) >= now - 2 * day,
  );
  const signers = docs.filter((d) => d.kind === 'SIGNER' && d.from <= today && d.until >= today);
  const contracts = docs.filter((d) => d.kind !== 'SIGNER');
  const people = c.buyerLink?.people ?? [];
  const privateRequest = (g: BuyerDisclosure) =>
    g.kind === 'SIGNER' &&
    !!reply &&
    !!chain.replyLink?.recipientMatched &&
    chain.replyLink.inbound === reply.message.id &&
    reply.product === product &&
    c.buyerLink?.evidence === 'INQUIRY' &&
    Date.parse(reply.message.occurredAt) >= Date.parse(g.from) &&
    people.some((p) => fold(p.name) === fold(g.person) && p.email === reply.address && p.mail === 'REPLIED') &&
    mentionsProject(
      inboundText(reply.message.originalText.replace(/^\[[^\n]*\]\r?\n/, '').replace(/^subject:[^\n]*(?:\n|$)/i, '')),
      g.project,
    );
  const grants = signers.filter((g) => {
    if (g.kind !== 'SIGNER' || chain.authority?.scope === 'DENIED') return false;
    const matches = people.filter((p) => fold(p.name) === fold(g.person) && p.mail !== 'RISK');
    const sameProject = signers.filter((x) => x.kind === 'SIGNER' && id(x.project) === id(g.project));
    if (matches.length !== 1 || sameProject.length !== 1 || (g.email && matches[0]?.email?.toLowerCase() !== g.email)) return false;
    return (
      privateRequest(g) ||
      (c.buyerLink?.evidence === 'RFQ' &&
        c.sourcing?.signals.some(
          (s) =>
            s.kind === 'RFQ' &&
            s.url === c.buyerLink?.evidenceUrl &&
            s.origin === 'WEBSITE' &&
            s.scope === 'PRODUCT' &&
            root &&
            publicSubpage(s.url, root) &&
            s.deadline &&
            date(s.deadline) &&
            s.deadline > today &&
            s.deadline <= g.until &&
            (!s.published || s.published <= today) &&
            Date.parse(s.checkedAt) <= now &&
            Date.parse(s.checkedAt) >= now - 2 * day &&
            mentionsProject(s.excerpt, g.project),
        ))
    );
  });
  const transaction =
    chain.transactions?.some(
      (t) =>
        t.status === 'RECORD' &&
        fold(t.product) === fold(product) &&
        contracts.some(
          (d) =>
            id(d.ref) === id(t.ref) &&
            d.date === t.date &&
            fold(d.supplier) === fold(t.party) &&
            d.kind === t.kind &&
            (d.kind === 'CONTRACT' ? d.amount === t.amount && d.currency === t.currency : d.quantity === t.quantity && d.unit === t.unit) &&
            !!getDomain(t.url) &&
            !!getDomain(d.url) &&
            getDomain(d.url) !== getDomain(t.url) &&
            contracts.filter((x) => x.kind === d.kind && id(x.ref) === id(d.ref)).length === 1,
        ),
    ) ?? false;
  delete chain.disclosures;
  if (docs.length) chain.disclosures = docs;
  const approval = grants.length === 1;
  const replyTime = Date.parse(chain.replyLink?.at ?? '');
  const recipient =
    !!chain.replyLink?.recipientMatched &&
    replyTime <= now &&
    replyTime >= now - 90 * day &&
    (!reply ||
      (reply.message.id === chain.replyLink.inbound &&
        reply.message.occurredAt === chain.replyLink.at &&
        reply.product === product &&
        people.some((p) => p.mail === 'REPLIED' && p.email === reply.address))) &&
    people.filter((p) => p.mail === 'REPLIED' && p.email).length === 1;
  const own = reply ? inboundText(reply.message.originalText.replace(/^\[[^\n]*\]\r?\n/, '').replace(/^subject:[^\n]*(?:\n|$)/i, '')) : '';
  const denial =
    !!reply &&
    /não tenho (?:autoridade|poder) para aprovar|não sou (?:o |a )?aprovador(?:a)? final|tôi không có (?:quyền|thẩm quyền) phê duyệt|لا أملك صلاحية الموافقة|no authority to approve|i cannot approve|not the final approver|我无权审批|我不负责最终审批/iu.test(
      own,
    );
  const differentProject =
    grants[0]?.kind === 'SIGNER' &&
    !!own &&
    /(?:rfq (?:reference|number|id)|referência da cotação|mã yêu cầu báo giá|رقم طلب عرض السعر|询价编号)\s*[:：]/iu.test(own) &&
    !mentionsProject(own, grants[0].project);
  const same =
    !denial &&
    !differentProject &&
    approval &&
    recipient &&
    grants[0]?.kind === 'SIGNER' &&
    fold(grants[0].person) === fold(people.find((p) => p.mail === 'REPLIED')!.name) &&
    !!chain.replyLink &&
    chain.replyLink.at.slice(0, 10) >= grants[0].from;
  const demand =
    c.review?.demand === 'CURRENT' && c.opportunity?.stage === 'OPEN' && ['INQUIRY', 'RFQ'].includes(c.buyerLink?.evidence ?? '');
  const gaps: string[] = [];
  if (!demand) gaps.push('缺有效的本品类询价');

  if (denial) gaps.push('最新回复否认签批权，转人工核实');
  if (differentProject) gaps.push('来信中的项目编号与授权不一致');
  if (!approval) gaps.push('缺在任负责人对应本次询价的有效签批授权');
  if (!recipient) gaps.push('缺原收件地址直接回复的记录');
  if (approval && recipient && !same && !differentProject && !denial) gaps.push('回复人与获授权人不一致');
  if (!c.buyerLink?.contactable && demand && same) gaps.push('客户适配或联络状态待复查');
  const verifiedGrant = approval && !differentProject && !denial;
  const matched = !gaps.length;
  if (!transaction) gaps.push('历史交易缺少逐笔旁证，首次采购可单独评估');
  chain.audit = {
    ...(verifiedGrant && grants[0]?.kind === 'SIGNER' ? { signer: grants[0] } : {}),
    matched,
    transaction,
    approval: verifiedGrant,
    recipient,
    demand,
    gaps,
  };
}
