import { z } from 'zod';
import type { PurchaseRecord } from '@firefly/shared';
import { htmlToText } from '../source/website-fetcher.js';
import { inspectWorldBankAwards } from './vietnam-awards.js';

type BuyerQuery = {
  country: string;
  company: string;
  companyId?: string;
  product: string;
  keyword: string;
  awards?: PurchaseRecord[];
  historyEnd?: string;
  signal: AbortSignal;
};
type History = { rows: PurchaseRecord[]; gaps: string[] };
const missing = (gap: string): History => ({ rows: [], gaps: [gap] });
const clean = (s: string) => s.trim().replace(/\s+/g, ' ');
const key = (s: string) =>
  clean(s)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();
const pncp = 'https://pncp.gov.br/api/';
const cnpj = z.string().regex(/^(?!([0-9])\1{13}$)\d{14}$/);
const agency = z.object({ cnpj, razaoSocial: z.string().trim().min(3) });
const contract = z.object({
  numeroControlePNCP: z.string(),
  anoContrato: z.number().int(),
  sequencialContrato: z.number().int().positive(),
  orgaoEntidade: agency,
  orgaoSubRogado: z.null().optional(),
  tipoContrato: z.object({ id: z.literal(1) }),
  tipoPessoa: z.literal('PJ'),
  niFornecedor: cnpj,
  nomeRazaoSocialFornecedor: z.string().trim().min(3).max(240),
  receita: z.literal(false),
  objetoContrato: z.string().trim().min(3).max(5120),
  dataAssinatura: z.iso.date(),
  dataVigenciaFim: z.iso.date().nullish(),
  valorGlobal: z.number().positive().max(Number.MAX_SAFE_INTEGER),
});

async function json(url: string, signal: AbortSignal, fetcher: typeof fetch): Promise<unknown> {
  signal.throwIfAborted();
  const response = await fetcher(url, { signal, redirect: 'error', headers: { accept: 'application/json' } });
  if (response.status === 204) return null;
  if (!response.ok || Number(response.headers.get('content-length')) > 3_000_000) {
    await response.body?.cancel();
    throw new Error('采购来源不可用');
  }
  const body = await response.text();
  if (body.length > 3_000_000) throw new Error('采购记录超出读取范围');
  return JSON.parse(body);
}

async function brazil(input: BuyerQuery, fetcher: typeof fetch): Promise<History> {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(18_000)]);
  const company = key(input.company);
  let id = input.companyId?.replace(/[.\/\s-]/g, '');
  if (input.companyId && !cnpj.safeParse(id).success) return missing('巴西采购方登记号无效，请核对 CNPJ。');
  if (!id) {
    const search = pncp + 'pncp/v1/orgaos/?' + new URLSearchParams({ razaoSocial: clean(input.company), pagina: '1' });
    const results = await json(search, signal, fetcher);
    const ids = new Set<string>();
    if (Array.isArray(results))
      for (const item of results) {
        const agencyRow = agency.safeParse(item).data;
        if (agencyRow && item.statusAtivo === true && item.validado === true && key(agencyRow.razaoSocial) === company)
          ids.add(agencyRow.cnpj);
      }
    if (ids.size !== 1) return missing('PNCP 未按全名唯一核实采购机关，请补充采购方 CNPJ。');
    id = [...ids][0]!;
  }
  // 以公布日期查询，交易时间取实际签约日。只收初始支出合同，排除收入、其他文书及自然人。
  const now = Date.now();
  const day = (back: number) => new Date(now - back * 86400000).toISOString().slice(0, 10);
  const windows = [day(0)];
  if (
    input.historyEnd &&
    z.iso.date().safeParse(input.historyEnd).success &&
    input.historyEnd <= day(14) &&
    input.historyEnd >= day(5 * 366)
  )
    windows.push(input.historyEnd);
  const gaps: string[] = [];
  const records: unknown[] = [];
  // Only public procurement IDs are sent to PNCP. Never query imported or manually entered references.
  const refs = new Map<string, PurchaseRecord[]>();
  for (const a of input.awards ?? []) {
    const m = /^(\d{14})-1-(\d{1,9})\/(\d{4}) #\d+$/.exec(a.ref);
    if (
      !m ||
      m[1] !== id ||
      !Number(m[2]) ||
      a.buyerId !== id ||
      key(a.buyer) !== company ||
      a.country !== 'BR' ||
      a.kind !== 'AWARD' ||
      a.origin !== 'PUBLIC' ||
      !a.url.startsWith('https://dadosabertos.compras.gov.br/modulo-contratacoes/') ||
      !cnpj.safeParse(a.supplierId).success
    )
      continue;
    const path = m[3] + '/' + Number(m[2]);
    refs.set(path, [...(refs.get(path) ?? []), a]);
  }
  const exact = Promise.all(
    [...refs].slice(0, 4).map(async ([path, awards]) => {
      try {
        const result = await json(pncp + 'pncp/v1/orgaos/' + id + '/contratos/contratacao/' + path, signal, fetcher);
        if (result === null) return [];
        if (!Array.isArray(result)) throw new Error();
        return result
          .slice(0, 100)
          .filter((x) =>
            awards.some(
              (a) =>
                x?.niFornecedor === a.supplierId &&
                key(String(x.nomeRazaoSocialFornecedor)) === key(a.supplier) &&
                x.dataAssinatura >= a.date &&
                (!x.numeroControlePNCPCompra || x.numeroControlePNCPCompra === a.ref.split(' #')[0]),
            ),
          );
      } catch {
        gaps.push('按采购编号 ' + path + ' 追查签约文件失败，保留授标依据。');
        return [];
      }
    }),
  );

  for (const end of windows) {
    const from = new Date(Date.parse(end) - 13 * 86400000).toISOString().slice(0, 10);
    const params = new URLSearchParams({
      dataInicial: from.replaceAll('-', ''),
      dataFinal: end.replaceAll('-', ''),
      cnpjOrgao: id,
      pagina: '1',
      tamanhoPagina: '200',
    });
    try {
      const result = await json(pncp + 'consulta/v1/contratos?' + params, signal, fetcher);
      const page = result === null ? [] : z.object({ data: z.array(z.unknown()) }).parse(result).data;
      records.push(...page.slice(0, 200));
      gaps.push('PNCP 公布期 ' + from + ' 至 ' + end + '，读取 ' + Math.min(page.length, 200) + ' 份，单期上限 200。');
    } catch {
      gaps.push('PNCP ' + from + ' 至 ' + end + ' 读取失败，无法判断该期交易。');
      break;
    }
  }
  records.push(...(await exact).flat());
  const rejected = new Set<string>();
  const rows = new Map<string, PurchaseRecord>();
  for (const record of records) {
    const v = contract.safeParse(record).data;
    if (
      !v ||
      v.orgaoEntidade.cnpj !== id ||
      key(v.orgaoEntidade.razaoSocial) !== company ||
      v.niFornecedor === id ||
      key(v.nomeRazaoSocialFornecedor) === company ||
      v.dataAssinatura > day(0)
    )
      continue;
    const ref = v.numeroControlePNCP;
    const parts = /^(\d{14})-2-(\d{1,10})\/(\d{4})$/.exec(ref);
    if (!parts || parts[1] !== id || Number(parts[2]) !== v.sequencialContrato || Number(parts[3]) !== v.anoContrato) continue;
    const product = clean(v.objetoContrato);
    const description = ' ' + key(product) + ' ';
    const mentions = (term: string) => key(term).length >= 3 && description.includes(' ' + key(term) + ' ');
    if (!mentions(input.product) && !mentions(input.keyword)) continue;
    if (rejected.has(ref)) continue;
    const existing = rows.get(ref);
    const contractEnd = v.dataVigenciaFim && v.dataVigenciaFim >= v.dataAssinatura ? v.dataVigenciaFim : undefined;
    if (
      existing &&
      (existing.supplierId !== v.niFornecedor ||
        existing.date !== v.dataAssinatura ||
        existing.amount !== v.valorGlobal ||
        existing.supplier !== clean(v.nomeRazaoSocialFornecedor) ||
        existing.contractEnd !== contractEnd ||
        existing.product !== product)
    ) {
      rejected.add(ref);
      rows.delete(ref);
      gaps.push('合同编号 ' + ref + ' 对应的披露记录存在冲突，暂停推算。');
      continue;
    }
    rows.set(ref, {
      ...(contractEnd ? { contractEnd } : {}),
      kind: 'CONTRACT',
      buyerId: id,
      supplierId: v.niFornecedor,
      ref,
      date: v.dataAssinatura,
      buyer: clean(v.orgaoEntidade.razaoSocial),
      supplier: clean(v.nomeRazaoSocialFornecedor),
      product,
      country: 'BR',
      origin: 'PUBLIC',
      url: 'https://pncp.gov.br/app/contratos/' + id + '/' + v.anoContrato + '/' + v.sequencialContrato,
      amount: v.valorGlobal,
      currency: 'BRL',
      scope: mentions(input.product) ? 'PRODUCT' : 'CATEGORY',
    });
  }
  gaps.push('金额为整份合同总额，不代表单品金额、付款或交货。');
  if (!rows.size) gaps.push('未查到采购方和品名同时相符的已签合同，仍可能有非公开采购或更早交易。');
  return { rows: [...rows.values()].sort((a, b) => b.date.localeCompare(a.date)), gaps };
}

// 只有单一供应商、单一签约价才归入金额。授标通知日期不能作为签约日。
async function enrich(row: PurchaseRecord, signal: AbortSignal, fetcher: typeof fetch): Promise<PurchaseRecord> {
  const url = 'https://search.worldbank.org/api/v2/procnotices?format=json&id=' + row.ref;
  const detail = z
    .object({
      procnotices: z
        .array(
          z.object({
            id: z.literal(row.ref),
            notice_type: z.literal('Contract Award'),
            notice_status: z.literal('Published'),
            bid_description: z.string(),
            notice_text: z.string(),
            submission_date: z.string(),
          }),
        )
        .length(1),
    })
    .parse(await json(url, signal, fetcher)).procnotices[0]!;
  if (key(detail.bid_description) !== key(row.product)) return row;
  const raw = detail.notice_text;
  const section = raw
    .split(/<b>\s*Awarded Bidder\(s\):\s*<\/b>/i)[1]
    ?.split(/Beneficial Ownership|Evaluated Bidder|Rejected Bidder|Unsuccessful Bidder|Disqualified Bidder/i)[0];
  if (!section) return row;
  const winners = [...section.matchAll(/<b>([^<>]+?)\s+\(\d+\)<\/b>/gi)];
  const prices = [...section.matchAll(/Signed Contract price\s*<br\s*\/?>\s*([A-Z]{3})\s+(\d+(?:\.\d+)?)\s*<\/div>/g)];
  if (winners.length !== 1 || key(htmlToText(winners[0]![1]!)) !== key(row.supplier) || prices.length !== 1) return row;
  const amount = Number(prices[0]![2]),
    currency = prices[0]![1]!;
  if (!(amount > 0 && amount <= Number.MAX_SAFE_INTEGER) || !Intl.supportedValuesOf('currency').includes(currency)) return row;
  const stamp = /Contract Signature Date\s*\(YYYY\/MM\/DD\)\s*(\d{4}\/\d\d\/\d\d)/i.exec(clean(htmlToText(raw)))?.[1];
  const date = stamp && z.iso.date().safeParse(stamp.replaceAll('/', '-')).data;
  const published = z.iso.date().safeParse(detail.submission_date.slice(0, 10)).data;
  if (date && published && date >= row.date && date <= published && Date.parse(published) <= Date.now()) {
    return { ...row, amount, currency, kind: 'CONTRACT', date };
  }
  return { ...row, amount, currency };
}

async function bank(input: BuyerQuery, fetcher: typeof fetch): Promise<History> {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(13_000)]);
  const result = await inspectWorldBankAwards({ ...input, buyer: input.company, signal }, fetcher);
  const records = new Map<string, PurchaseRecord>();
  for (const item of result.links) {
    if (item.role !== 'WINNER' || key(item.buyer) !== key(input.company) || key(item.company) === key(input.company)) continue;
    records.set(item.noticeId + '|' + key(item.company), {
      kind: 'AWARD',
      ref: item.noticeId,
      date: item.date,
      buyer: item.buyer,
      supplier: item.company,
      product: item.title,
      country: input.country,
      url: item.url,
      scope: item.match,
      origin: 'PUBLIC',
    });
  }
  const list = [...records.values()];
  const rows = await Promise.all(
    list.map((row) => (list.some((other) => other !== row && other.ref === row.ref) ? row : enrich(row, signal, fetcher).catch(() => row))),
  );
  const gaps = result.gap ? [result.gap] : [];
  if (rows.some((row) => row.kind === 'AWARD')) gaps.push('仅有授标证据的项目不计入签约周期。联合体金额不分摊，缺失金额需核对原文。');
  if (rows.length && input.companyId) gaps.push('世行原标按采购方全名核对，未提供可比对的买方登记号。');
  return { rows, gaps };
}

export async function inspectBuyerTransactions(input: BuyerQuery, fetcher: typeof fetch = fetch): Promise<History> {
  if (
    !/^[A-Z]{2}$/.test(input.country) ||
    key(input.company).length < 3 ||
    input.company.length > 240 ||
    !key(input.product) ||
    input.product.length > 240 ||
    input.keyword.length > 160
  )
    return missing('请核对采购方全名、国家及产品名称。');
  if (input.signal.aborted) return missing('采购历史核查已中止。');
  try {
    return input.country === 'BR' ? await brazil(input, fetcher) : await bank(input, fetcher);
  } catch {
    return missing('公开采购合同来源超时或不可用，暂时无法判断采购历史。');
  }
}
