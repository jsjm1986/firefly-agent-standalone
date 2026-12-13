import type { PurchaseRecord } from '@firefly/shared';

// UK importer data has one observation per trader, CN8 and month, with no invoice, value or partner.
export async function reverseUk(input: { country: string; hsCode?: string; signal: AbortSignal }, fetcher: typeof fetch = fetch) {
  const rows: PurchaseRecord[] = [],
    gaps: string[] = [];
  if (input.country !== 'GB' || !/^\d{6}$/.test(input.hsCode ?? '')) return { rows, gaps: ['英国企业进口名录需要六位 HS 编码'] };
  const base = 'https://api.uktradeinfo.com/';
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(16000)]);
  const get = async (url: string) => {
    const res = await fetcher(url, { redirect: 'error', signal, headers: { accept: 'application/json' } });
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
    const catalog = await get(base + "Commodity?$filter=Hs6Code%20eq%20'" + input.hsCode + "'&$top=8");
    const valid = catalog.filter(
      (r) =>
        r?.Hs6Code === input.hsCode &&
        typeof r.Cn8Code === 'string' &&
        /^\d{8}$/.test(r.Cn8Code) &&
        r.Cn8Code.startsWith(input.hsCode!) &&
        Number.isSafeInteger(r.CommodityId) &&
        Number(r.CommodityId) > 0,
    );
    if (valid.length > 3) gaps.push('英国名录本轮仅核对前三个细分税号');
    for (const c of valid.slice(0, 3)) {
      const url =
        base + 'Import?$filter=CommodityId%20eq%20' + c.CommodityId + '%20and%20MonthId%20ge%20' + from + '&$expand=Trader&$top=120';
      const data = await get(url);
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
