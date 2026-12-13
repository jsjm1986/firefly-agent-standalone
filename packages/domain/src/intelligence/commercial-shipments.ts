import { z } from 'zod';
import type { PurchaseRecord } from '@firefly/shared';
import { directory } from '../market/market-scope.js';

type Input = { country: string; product: string; keyword: string; hsCode?: string; signal: AbortSignal };
type Result = { rows: PurchaseRecord[]; gaps: string[] };
const endpoint = 'https://api.panjiva.com/latest/shipments/search';
const instructions = 'https://panjiva.com/api-guide/retrieving-records/shipments';
const pageSize = 100;
const maxBytes = 2_000_000;
const missing = (message: string): Result => ({ rows: [], gaps: [message] });
const clean = (s: string) => s.trim().replace(/\s+/gu, ' ');
const norm = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const identity = (s: string) => norm(s).replaceAll(' ', '');

// https://panjiva.com/api-guide/spec
// https://panjiva.com/api-guide/data-schemas/shipments
// https://panjiva.com/api-guide/data-schemas/companies
// 各数据源字段不同。仅接受可核实的公共字段，内部企业编号不作登记号，估值不作合同金额。
const page = z.object({
  record_count: z.object({ total: z.int().nonnegative(), returned: z.int().nonnegative() }),
  records: z.array(z.unknown()).max(pageSize),
});
const company = z.object({ name: z.string().transform(clean), country: z.string().nullish(), profile_url: z.string().nullish() });
const shipment = z.object({
  record_id: z.union([
    z
      .string()
      .trim()
      .regex(/^[\p{L}\d][\p{L}\d._:/-]{1,119}$/u),
    z.int().positive().transform(String),
  ]),
  record_date: z.iso.date(),
  trade_direction: z.string().trim().toLowerCase(),
  consignee: company,
  shipper: company,
  description: z.string().nullish(),
  items: z.array(z.object({ description: z.string().nullish() })).nullish(),
});

function companyOk(name: string) {
  return (
    identity(name).length >= 2 &&
    name.length <= 350 &&
    /\p{L}/u.test(name) &&
    !/(?:@|https?:|[*<>]|\b(?:to order|unknown|not available|withheld|confidential|redacted|undisclosed|freight forward(?:ing|er)|customs broker|demo|mock|synthetic|fixture|example|test)\b|未公开|保密|未知|货运代理|报关行)/iu.test(
      name,
    ) &&
    !/^(?:na|none|null|order|sameasabove|consignee|shipper|importer|exporter|buyer|seller)$/i.test(identity(name))
  );
}

// 厂商只公开了企业页字段，没有公开可拼接的单据链接。没有安全的企业页时明确展示检索说明。
function profile(raw: string | null | undefined) {
  if (!raw || raw.length > 800 || /[\s\\?#%]/.test(raw)) return;
  try {
    const u = new URL(raw);
    if (
      u.protocol === 'https:' &&
      /^(?:www\.)?panjiva\.com$/.test(u.hostname) &&
      !u.username &&
      !u.password &&
      !u.port &&
      u.pathname !== '/' &&
      !/\/(?:login|logout|auth|admin|api)(?:\/|$)/i.test(u.pathname)
    )
      return u.href;
  } catch {
    return;
  }
}

function terms(raw: string) {
  const term = norm(raw);
  return term.length >= 2 && term.length <= 160 && /\p{L}/u.test(term) ? term : '';
}

function mentions(text: string, term: string) {
  if (!term) return false;
  if (/^\p{Script=Han}+$/u.test(term)) return text.includes(term);
  return (
    (' ' + text + ' ').includes(' ' + term + ' ') || (/^[a-z ]+[a-rt-z]$/.test(term) && (' ' + text + ' ').includes(' ' + term + 's '))
  );
}

function goods(record: z.infer<typeof shipment>, product: string, keyword: string) {
  // 逐项判断，不跨明细拼接词语。不把整票 HS 筛选条件回填为某项产品的实际编码。
  const lines = record.items?.length ? record.items.map((item) => item.description) : [record.description];
  let category: string | undefined;
  for (const line of lines) {
    if (!line) continue;
    const original = clean(line);
    const text = norm(original);
    if (
      original.length > 1200 ||
      /\b(?:excluding|excluded|except|without|not|cancelled|canceled|empty container|dummy|demo data)\b|不含|不包括|除外|取消|模拟数据|测试数据/i.test(
        text,
      )
    )
      continue;
    const exact = mentions(text, product);
    if (!exact && !mentions(text, keyword)) continue;
    const parts = /\b(?:parts?|accessor(?:y|ies)|components?|packaging|samples?)\b|配件|零件|包装|样品/iu;
    if (exact && (!parts.test(text) || parts.test(product))) return { product: original, scope: 'PRODUCT' as const };
    category ??= original;
  }
  if (category) return { product: category, scope: 'CATEGORY' as const };
}

async function readPage(response: Response, signal: AbortSignal) {
  if (!response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) return;
      chunks.push(value);
    }
    const data = page.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).data;
    if (data && data.record_count.returned === data.records.length && data.record_count.total >= data.records.length) return data;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type Credentials = { url: string; key: string; clientId?: string; clientSecret?: string };
const tokenSyntax = /^[A-Za-z0-9._~+/-]+=*$/;
// One in-memory token per configured service, including simultaneous market lookups.
function authorization(config: Credentials, fetcher: typeof fetch) {
  let cached: { token: string; expires: number } | undefined;
  let pending: Promise<string> | undefined;
  async function generate() {
    const response = await fetcher('https://api.panjiva.com/latest/auth/token', {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ grant_type: 'client_credentials', client_id: config.clientId, client_secret: config.clientSecret }),
    });
    if (!response.ok || response.redirected || Number(response.headers.get('content-length')) > 32000) {
      await response.body?.cancel();
      return '';
    }
    const data = z
      .object({ token: z.string().max(12000).regex(tokenSyntax), expires_at: z.iso.datetime({ offset: true }) })
      .safeParse(await response.json()).data;
    if (!data || Date.parse(data.expires_at) <= Date.now() + 60000) return '';
    cached = { token: data.token, expires: Math.min(Date.parse(data.expires_at), Date.now() + 86400000) };
    return cached.token;
  }
  return async () => {
    if (!config.clientId || !config.clientSecret) return config.key;
    if (cached && cached.expires > Date.now() + 60000) return cached.token;
    pending ??= generate().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

export function commercialShipments(config: Credentials, fetcher: typeof fetch = fetch) {
  const authorize = authorization(config, fetcher);
  return async (input: Input): Promise<Result> => {
    if (config.url !== endpoint || (!(config.clientId && config.clientSecret) && !tokenSyntax.test(config.key)))
      return missing('请配置 Panjiva 官方货运检索地址和有效的授权令牌。');
    const country = input.country.trim().toUpperCase();
    const market = directory.find((d) => d.code === country);
    const product = terms(input.product),
      keyword = terms(input.keyword);
    const hs = input.hsCode?.trim().replace(/[.\s-]/g, '');
    if (!market || !product || !/^[A-Z]{2}$/.test(country) || (hs && !/^\d{6,12}$/.test(hs)))
      return missing('请核对收货企业国家、产品名称和可选的 HS 六位编码。');
    const names = [...new Set([market.en, new Intl.DisplayNames('en', { type: 'region' }).of(country) ?? market.en])];
    const countries = new Set([...names, country].map(identity));
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(12_000)]);
    const today = new Date();
    const to = today.toISOString().slice(0, 10);
    today.setUTCFullYear(today.getUTCFullYear() - 5);
    const from = today.toISOString().slice(0, 10);
    // https://panjiva.com/api-guide/data-selection/examples/shipments
    // 用字面短语限定货描，不让名称、箱唛或用户输入的查询运算符触发匹配。
    const query = [...new Set([product, keyword].filter(Boolean))].map((t) => '"' + t + '"').join(' | ');
    const body = {
      data_source: 'global',
      size: pageSize,
      offset: 0,
      format: { description: 'full' },
      query: { custom_group: ['commodity_description'], text: query },
      filters: {
        trade_direction: 'import',
        consignee_country: names,
        destination_countries: names,
        record_date: { gte: from, lte: to },
        consignee_name: '*',
        shipper_name: '*',
        ...(hs ? { hs_codes_6: hs.slice(0, 6) } : {}),
      },
      sort: [{ field: 'record_date', order: 'desc' }],
    };
    try {
      signal.throwIfAborted();
      const token = await authorize();
      if (!token) return missing('Panjiva 未取得有效访问令牌，请核对企业授权与配置。');
      signal.throwIfAborted();
      const response = await fetcher(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal,
        cache: 'no-store',
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok || response.redirected) {
        await response.body?.cancel();
        if ([401, 403].includes(response.status)) return missing('Panjiva 授权不可用，请核对令牌有效期和订阅覆盖范围。');
        if (response.status === 429) return missing('Panjiva 查询达到限额，请稍后再查。');
        return missing('Panjiva 货运检索未成功，请核对订阅范围或稍后再查。');
      }
      const data = await readPage(response, signal);
      if (!data) return missing('Panjiva 响应超限或记录数量与明细不一致，请在授权账户核对。');
      const gaps = new Set<string>();
      const selected = new Map<string, PurchaseRecord>(),
        owners = new Map<string, string>(),
        conflicts = new Set<string>();
      for (const raw of data.records) {
        const r = shipment.safeParse(raw).data;
        if (
          !r ||
          r.trade_direction !== 'import' ||
          r.record_date < from ||
          r.record_date > to ||
          !countries.has(identity(r.consignee.country ?? '')) ||
          !companyOk(r.consignee.name) ||
          !companyOk(r.shipper.name) ||
          identity(r.consignee.name) === identity(r.shipper.name) ||
          /^(?:unknown|none|null|redacted|demo|mock|test|na)$/i.test(identity(r.record_id))
        ) {
          gaps.add('已排除收发货主体、国家、方向、日期或编号无法核实的记录。');
          continue;
        }
        const buyer = r.consignee.name,
          supplier = r.shipper.name,
          ref = r.record_id;
        const owner = [identity(buyer), identity(supplier), r.record_date].join('|');
        if (owners.has(ref) && owners.get(ref) !== owner) conflicts.add(ref);
        owners.set(ref, owner);
        const match = goods(r, product, keyword);
        if (!match || selected.get(ref)?.scope === 'PRODUCT') continue;
        const url = profile(r.consignee.profile_url);
        selected.set(ref, {
          ...match,
          ref,
          buyer,
          supplier,
          date: r.record_date,
          country,
          kind: 'SHIPMENT',
          origin: 'LICENSED',
          url: url ?? instructions,
          sourceName: url ? 'Panjiva 收货企业页（授权账户按记录号核验）' : 'Panjiva 检索说明（授权账户按记录号核验）',
        });
      }
      for (const id of conflicts) selected.delete(id);
      if (conflicts.size) gaps.add('同一货运记录号的日期或主体冲突，已整单排除。');
      const rows = [...selected.values()].sort((a, b) => b.date.localeCompare(a.date));
      if (data.record_count.total > data.records.length)
        gaps.add('Panjiva 仅查最近 ' + data.records.length + ' 条匹配记录，未覆盖全部历史。');
      if (!rows.length) gaps.add('Panjiva 近五年授权范围内未找到可核实的同产品或同类进口记录，不能据此排除采购。');
      else
        gaps.add(
          'Panjiva 仅覆盖近五年授权数据。收发货方可能是代理，实际买卖双方及当前需求待核。链接为企业页或检索说明，需在授权账户按记录号核验。',
        );
      return { rows, gaps: [...gaps] };
    } catch {
      return missing(signal.aborted ? 'Panjiva 查询已取消或超时。' : 'Panjiva 查询失败或返回格式无法核实，请在授权账户复查。');
    }
  };
}
