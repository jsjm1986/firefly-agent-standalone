import type { ProcurementReader } from './procurement-evidence.js';

// 只提交用户指定的六位税号，不传企业名、规格、内部资料或买方。仅用于选择品类市场。
export async function categoryMarkets(reader: ProcurementReader | undefined, hs: string, countries: string[], now = new Date()) {
  if (!reader?.inspectHistoricalBuyers || !/^\d{6}$/.test(hs)) return [];
  const inspect = reader.inspectHistoricalBuyers.bind(reader);
  const result = await Promise.all(
    [...new Set(countries)]
      .filter((c) => c === 'CA' || c === 'GB')
      .map(async (country) => {
        const { rows } = await inspect({ country, hsCode: hs, keyword: '', product: '', signal: AbortSignal.timeout(26000) }).catch(() => ({
          rows: [],
        }));
        const eligible = rows
          .filter((r) => {
            if (
              r.origin !== 'PUBLIC' ||
              r.country !== country ||
              r.scope !== 'CATEGORY' ||
              r.kind !== 'SHIPMENT' ||
              !r.buyer.trim() ||
              !r.ref ||
              !r.url
            )
              return false;
            if (!(Date.parse(r.date) <= now.valueOf() && Date.parse(r.date) >= now.valueOf() - 1096 * 86400000)) return false;
            try {
              const url = new URL(r.url);
              if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
              if (country === 'CA')
                return (
                  r.period === 'YEAR' &&
                  /^\d{4}$/.test(r.date) &&
                  r.hsCode === hs &&
                  url.hostname === 'ised-isde.canada.ca' &&
                  url.pathname === '/app/ixb/cid-bdic/productReport.html' &&
                  url.searchParams.get('hsCode') === hs
                );
              return (
                r.period === 'MONTH' &&
                /^\d{4}-(0[1-9]|1[0-2])$/.test(r.date) &&
                r.hsCode?.startsWith(hs) &&
                /^\d{8}$/.test(r.hsCode) &&
                url.hostname === 'api.uktradeinfo.com' &&
                url.pathname === '/Import' &&
                new RegExp('^CommodityId eq ' + r.hsCode + '(?: |$)').test(url.searchParams.get('$filter') ?? '')
              );
            } catch {
              return false;
            }
          })
          .sort((a, b) => b.date.localeCompare(a.date));
        const latest = eligible[0];
        if (!latest) return [];
        const count = new Set(eligible.map((r) => r.buyer.normalize('NFKC').trim().toLowerCase())).size;
        const sourceTitle = country === 'CA' ? '加拿大官方进口商名录' : '英国 HMRC 月度进口名录';
        return [
          {
            countryCode: country,
            hsCode: hs,
            latestPeriod: latest.date,
            count,
            sourceTitle,
            sourceUrl: latest.url,
            sourceExcerpt: [latest.buyer, latest.hsCode, latest.date, latest.product].filter(Boolean).join(' · '),
            verifiedAt: now.toISOString(),
            claim:
              sourceTitle +
              '中，HS ' +
              hs +
              ' 品类样本含 ' +
              count +
              ' 个买方名称，最近记录 ' +
              latest.date +
              '。仅供市场初筛，具体型号、采购意向和联系人待核实。',
          },
        ];
      }),
  );
  return result.flat();
}
