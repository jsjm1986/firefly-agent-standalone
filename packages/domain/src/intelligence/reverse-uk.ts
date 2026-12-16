import type { PurchaseRecord } from '@firefly/shared';

// Keep the original three lines. Spend at most two additional requests on
// commodity descriptions that match the user's product words. No search terms leave this process.
function selectLines(rows: Record<string, unknown>[], query: string) {
  const tokens = (value: string) =>
    new Set(
      (
        value
          .normalize('NFKC')
          .toLowerCase()
          .match(/[a-z]{3,}/g) ?? []
      )
        .filter(
          (x) =>
            !/^(the|and|for|from|with|not|other|services?|products?|systems?|industry|industrial|equipment|parts?|supplies|company|general|accessories|including)$/.test(
              x,
            ),
        )
        .map((x) => (x.length > 4 && !x.endsWith('ss') ? x.replace(/s$/, '') : x)),
    );
  const terms = tokens(query);
  const documents = rows.map((r) => tokens(String(r.Cn8LongDescription ?? '').split(/\b(?:excl|excluding|except)\b/i)[0]!));
  const weight = new Map([...terms].map((word) => [word, 1 / (1 + documents.filter((doc) => doc.has(word)).length)]));
  const ranked = rows
    .map((entry, i) => ({ entry, score: [...terms].reduce((n, t) => n + (documents[i]!.has(t) ? weight.get(t)! : 0), 0) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score);
  const first = rows.slice(0, 3);
  const extra = ranked.filter(({ entry, score }) => !first.includes(entry) && score === ranked[0]?.score).slice(0, 2);
  return [...first, ...extra.map(({ entry }) => entry)];
}

// UK importer data has one observation per trader, CN8 and month, with no invoice, value or partner.
export async function reverseUk(
  input: { keyword?: string; product?: string; country: string; hsCode?: string; signal: AbortSignal },
  fetcher: typeof fetch = fetch,
) {
  const rows: PurchaseRecord[] = [],
    gaps: string[] = [];
  if (input.country !== 'GB' || !/^\d{6}$/.test(input.hsCode ?? '')) return { rows, gaps: ['英国企业进口名录需要六位 HS 编码'] };
  const base = 'https://api.uktradeinfo.com/';
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(24500)]);
  const read = async (url: string) => {
    const res = await fetcher(url, {
      redirect: 'error',
      signal: url.includes('/Commodity?') ? AbortSignal.any([signal, AbortSignal.timeout(5500)]) : signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok || Number(res.headers.get('content-length')) > 1_500_000) throw Error();
    const raw = await res.text();
    if (raw.length > 1_500_000) throw Error();
    const data = JSON.parse(raw);
    if (!Array.isArray(data?.value)) throw Error();
    return data.value as Record<string, unknown>[];
  };
  const month = (ago: number) => {
    const date = new Date();
    return Number(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - ago, 1)).toISOString().slice(0, 7).replace('-', ''));
  };
  const from = month(11),
    to = month(0);
  try {
    const baseQuery = base + "Commodity?$filter=Hs6Code%20eq%20'" + input.hsCode + "'&$top=";
    const search = [input.keyword, input.product].filter(Boolean).join(' ');
    const catalog = await read(baseQuery + (search ? '48' : '8')).catch(async () => {
      if (signal.aborted) throw new Error();
      const retry = await read(baseQuery + '8');
      if (search) gaps.push('细分税号目录未查全，已回退至前八项');
      return retry;
    });
    const valid = catalog.filter(
      (r) =>
        r?.Hs6Code === input.hsCode &&
        typeof r.Cn8Code === 'string' &&
        /^\d{8}$/.test(r.Cn8Code) &&
        r.Cn8Code.startsWith(input.hsCode!) &&
        Number.isSafeInteger(r.CommodityId) &&
        Number(r.CommodityId) > 0,
    );
    const selected = selectLines(valid, search);
    if (valid.length > selected.length || catalog.length >= (search ? 48 : 8))
      gaps.push('英国名录本轮按目录顺序及品类相关性核对 ' + selected.length + ' 个细分税号，未穷尽全部细分品类');
    // A missing CN8 response must not discard its siblings. Preserve catalog
    // order so equal-ranked buyers stay stable when requests finish out of order.
    const results = await Promise.all(
      selected.map(async (c) => {
        const url =
          base +
          'Import?$filter=CommodityId%20eq%20' +
          c.CommodityId +
          '%20and%20MonthId%20ge%20' +
          from +
          '&$expand=Trader($select=TraderId,CompanyName)&$select=TraderId,MonthId,CommodityId&$top=120';
        const data = await read(url).catch(() => undefined);
        return { c, url, data };
      }),
    );
    for (const { c, url, data } of results) {
      if (!data) {
        gaps.push('英国进口名录 ' + c.Cn8Code + ' 未查全，其他细分税号已独立处理');
        continue;
      }
      if (data.length >= 120) gaps.push('英国名录该税号仅查前 120 行');
      for (const item of data.slice(0, 120)) {
        const trader = item?.Trader as Record<string, unknown> | undefined;
        const name = typeof trader?.CompanyName === 'string' ? trader.CompanyName.trim() : '';
        const m = Number(item?.MonthId);
        if (
          !name ||
          !/\b(?:limited|ltd|plc|llp|inc|corp|gmbh|company|university|council|trust)\b/i.test(name) ||
          item.CommodityId !== c.CommodityId ||
          !Number.isSafeInteger(item.TraderId) ||
          Number(item.TraderId) <= 0 ||
          trader?.TraderId !== item.TraderId ||
          !/^20\d\d(?:0[1-9]|1[012])$/.test(String(m)) ||
          m < from ||
          m >= to
        )
          continue;
        const ref = 'HMRC-' + item.TraderId + '-' + c.Cn8Code + '-' + m;
        if (rows.some((r) => r.ref === ref)) continue;
        rows.push({
          origin: 'PUBLIC',
          kind: 'SHIPMENT',
          period: 'MONTH',
          country: 'GB',
          scope: 'CATEGORY',
          buyer: name,
          buyerId: 'HMRC-' + item.TraderId,
          hsCode: String(c.Cn8Code),
          ref,
          url,
          supplier: '',
          date: String(m).slice(0, 4) + '-' + String(m).slice(4),
          product: String(c.Cn8LongDescription || c.Hs6Description || c.Cn8Code),
        });
      }
    }
    if (!rows.length) gaps.push('英国企业名录本轮未查到对应进口记录');
  } catch {
    gaps.push('英国进口名录未查全，可能受限或超时');
  }
  gaps.push('英国税务海关总署名录仅表明企业在该月有该税目进口记录，未披露供货商、金额或交易次数');
  return { rows, gaps: [...new Set(gaps)] };
}

// 用户指定的公开 HMRC 编号只向官方目录提交数字及税号。名称在本地核对，避免全市场截断。
export async function reverseUkTrader(
  input: { country: string; hsCode?: string; signal: AbortSignal },
  trader: { company: string; ukTraderId: string },
  fetcher: typeof fetch = fetch,
) {
  const rows: PurchaseRecord[] = [];
  const code = input.hsCode;
  const id = trader.ukTraderId;
  if (input.country !== 'GB' || !code || !/^\d{6}$/.test(code) || !/^[1-9]\d{0,11}$/.test(id))
    return { rows, gaps: ['英国定向查询需要六位 HS 和 HMRC 公开企业编号'] };
  const now = new Date();
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 12, 1)).toISOString().slice(0, 7).replace('-', '');
  const to = now.toISOString().slice(0, 7).replace('-', '');
  const url =
    'https://api.uktradeinfo.com/Import?$filter=TraderId%20eq%20' +
    id +
    '%20and%20MonthId%20ge%20' +
    from +
    "%20and%20Commodity/Hs6Code%20eq%20'" +
    code +
    "'&$expand=Commodity,Trader&$top=120";
  const norm = (s: string) =>
    s
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\d]+/gu, ' ')
      .trim();
  const gaps: string[] = [];
  try {
    const res = await fetcher(url, { signal: AbortSignal.any([input.signal, AbortSignal.timeout(16000)]), redirect: 'error' });
    if (!res.ok || Number(res.headers.get('content-length')) > 1_500_000) throw Error();
    const raw = await res.text();
    if (raw.length > 1_500_000) throw Error();
    const data = JSON.parse(raw);
    if (!Array.isArray(data?.value)) throw Error();
    if (data.value.length >= 120) gaps.push('HMRC 定向查询仅覆盖前 120 行');
    for (const r of data.value.slice(0, 120)) {
      const m = String(r?.MonthId),
        c = r?.Commodity;
      if (
        r?.TraderId !== Number(id) ||
        r.Trader?.TraderId !== Number(id) ||
        typeof r.Trader.CompanyName !== 'string' ||
        !norm(trader.company) ||
        norm(r.Trader.CompanyName) !== norm(trader.company) ||
        !Number.isSafeInteger(r.CommodityId) ||
        r.CommodityId < 1 ||
        c?.CommodityId !== r.CommodityId ||
        c.Hs6Code !== code ||
        typeof c.Cn8Code !== 'string' ||
        !/^\d{8}$/.test(c.Cn8Code) ||
        !c.Cn8Code.startsWith(code) ||
        !/^20\d\d(?:0[1-9]|1[012])$/.test(m) ||
        m < from ||
        m >= to
      )
        continue;
      const ref = ['HMRC', id, c.Cn8Code, m].join('-');
      if (!rows.some((x) => x.ref === ref))
        rows.push({
          origin: 'PUBLIC',
          country: 'GB',
          period: 'MONTH',
          kind: 'SHIPMENT',
          scope: 'CATEGORY',
          buyer: r.Trader.CompanyName.trim(),
          buyerId: 'HMRC-' + id,
          ref,
          hsCode: c.Cn8Code,
          supplier: '',
          product: String(c.Cn8LongDescription || c.Hs6Description || c.Cn8Code),
          date: m.slice(0, 4) + '-' + m.slice(4),
          url,
        });
    }
    if (!rows.length) gaps.push('未找到同时符合 HMRC 企业编号、全名及税号的进口月份');
    return { rows, gaps };
  } catch {
    return { rows: [] as PurchaseRecord[], gaps: ['英国定向进口查询暂不可用'] };
  }
}
