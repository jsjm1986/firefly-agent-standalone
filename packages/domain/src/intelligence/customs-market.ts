import { setTimeout as wait } from 'node:timers/promises';
import type { CustomsMarket } from '@firefly/shared';
import reporters from '../data/trade-reporters.json' with { type: 'json' };

type Input = { country: string; hsCode: string; signal: AbortSignal };
type Series = CustomsMarket['series'][number];
type Month = Series['months'][number];
type Row = Record<string, unknown>;
type Read = (url: string, body?: unknown) => Promise<Row>;
const comex = 'https://api-comexstat.mdic.gov.br/general?language=en';
const un = 'https://comtradeapi.un.org/public/v1/';
const codes = new Map(Object.entries(reporters).map(([n, iso]) => [iso, Number(n)]));
const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const numeric = (v: unknown) =>
  (typeof v === 'number' || (typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v))) && Number.isFinite(Number(v)) && Number(v) >= 0
    ? Number(v)
    : undefined;
const ym = (period: unknown) => {
  const match = /^((?:19|20)\d{2})(0[1-9]|1[012])$/.exec(String(period));
  return match ? match[1] + '-' + match[2] : '';
};
const offset = (date: Date, n: number) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + n, 1)).toISOString().slice(0, 7);
const label = (iso: string, partner: string) => (partner === 'WORLD' ? iso + ' 自全球进口' : '中国向 ' + iso + ' 出口镜像');
const ordered = (rows: Month[]) => rows.sort((a, b) => a.month.localeCompare(b.month));

function reader(fetcher: typeof fetch, signal: AbortSignal): Read {
  return async (url, body) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted) throw new Error('已超时或取消');
      const res = await fetcher(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
        redirect: 'error',
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      if (!res.ok || Number(res.headers.get('content-length')) > 3_000_000) {
        await res.body?.cancel();
        const retry = Number(res.headers.get('retry-after') ?? '3');
        if (res.status === 429 && attempt === 0 && retry >= 0 && retry <= 4) {
          await wait(retry * 1000, undefined, { signal });
          continue;
        }
        throw new Error(res.status === 429 ? '官方接口限流' : '来源返回异常');
      }
      const data: unknown = await res.json();
      if (!object(data) || data.error || data.success === false) throw new Error('来源格式异常');
      return data;
    }
    throw new Error('未获取数据');
  };
}

// Comex Stat 的起止月份会应用于每一个年份；必须请求整年，再筛选最近 24 个已结束的月份。
async function brazil(target: CustomsMarket, read: Read, now: Date) {
  const from = offset(now, -24);
  const before = offset(now, 0);
  const response = await read(comex, {
    flow: 'import',
    monthDetail: true,
    period: { from: from.slice(0, 4) + '-01', to: before.slice(0, 4) + '-12' },
    filters: [{ filter: 'subHeading', values: [target.hsCode] }],
    details: ['subHeading'],
    metrics: ['metricCIF', 'metricFOB', 'metricKG'],
  });
  if (!object(response.data) || !Array.isArray(response.data.list)) throw new Error('未返回月度清单');
  const entries = response.data.list.filter(object).filter((r) => String(r.subHeadingCode) === target.hsCode);
  const metric = entries.some((r) => numeric(r.metricCIF) !== undefined) ? 'metricCIF' : 'metricFOB';
  const months = new Map<string, Month | null>();
  for (const entry of entries) {
    const month = ym(String(entry.year) + String(entry.monthNumber).padStart(2, '0'));
    const usd = numeric(entry[metric]);
    if (!month || month < from || month >= before || usd === undefined) continue;
    const kg = numeric(entry.metricKG);
    // 同一 HS6 在本查询只应出现一个月度汇总，不重复累加，也不任选其中一行。
    months.set(month, months.has(month) ? null : { month, usd, ...(kg !== undefined ? { kg } : {}) });
  }
  const rows = ordered([...months.values()].filter((m): m is Month => m !== null));
  if (!rows.length) return;
  if (rows.length !== months.size) target.gaps.push('Comex Stat 存在重复月份，已排除该月');
  target.series.push({
    source: '巴西 Comex Stat · 自全球进口 · ' + (metric === 'metricCIF' ? 'CIF' : 'FOB') + ' 美元',
    url: 'https://comexstat.mdic.gov.br/en/geral',
    mirror: false,
    partner: 'WORLD',
    months: rows,
  });
  if (rows.length < 24) target.gaps.push('巴西近 24 个完整月仅查到 ' + rows.length + ' 个月，缺失月份不按零进口处理');
}

async function available(read: Read, reporter: number, before: string) {
  const url = un + 'getDA/C/M/HS?' + new URLSearchParams({ reporterCode: [...new Set([reporter, 156])].join(',') });
  const result = await read(url);
  if (!Array.isArray(result.data)) throw new Error('月度目录无效');
  const rows = result.data
    .filter(object)
    .filter((r) => r.typeCode === 'C' && r.freqCode === 'M' && r.classificationSearchCode === 'HS' && r.isOriginalClassification !== false);
  return (code: number) =>
    [
      ...new Set(
        rows
          .filter((r) => r.reporterCode === code)
          .map((r) => ym(r.period))
          .filter((p) => p && p < before),
      ),
    ]
      .sort()
      .reverse();
}

function checkedValue(data: Row, reporter: number, partner: number, month: string, hsCode: string) {
  if (!Array.isArray(data.data)) throw new Error('月度统计格式异常');
  const matches = data.data
    .filter(object)
    .filter(
      (r) =>
        r.freqCode === 'M' &&
        r.typeCode === 'C' &&
        ym(r.period) === month &&
        r.reporterCode === reporter &&
        r.partnerCode === partner &&
        r.partner2Code === 0 &&
        r.flowCode === (partner ? 'X' : 'M') &&
        r.cmdCode === hsCode &&
        r.customsCode === 'C00' &&
        r.motCode === 0 &&
        r.classificationSearchCode === 'HS' &&
        r.isOriginalClassification !== false,
    );
  if (matches.length !== 1) return;
  const r = matches[0]!;
  const usd = numeric(r.primaryValue);
  const kg = r.isNetWgtEstimated === true ? undefined : numeric(r.netWgt);
  if (usd !== undefined) return { month, usd, ...(kg !== undefined ? { kg } : {}) };
}

async function comtrade(target: CustomsMarket, read: Read, now: Date, reporter: number, signal: AbortSignal) {
  const before = offset(now, 0);
  const periods = await available(read, reporter, before).catch(() => {
    target.gaps.push('UN Comtrade 月度发布目录不可用，仅尝试最近已结束的月份');
    return () => [1, 2, 3, 4].map((i) => offset(now, -i));
  });
  const direct = periods(reporter);
  const china = reporter === 156 ? [] : periods(156);
  const mirror = china.length > 0 && (!direct.length || china[0]! > direct[0]! || target.country === 'VN');
  if (!direct.length) target.gaps.push('未查到 ' + target.country + ' 的 UN Comtrade 月度进口发布记录');
  const makeSeries = (mirror: boolean): Series => ({
    source: 'UN Comtrade · ' + label(target.country, mirror ? 'CN' : 'WORLD') + ' · 主要贸易额（美元）',
    url: '',
    mirror,
    partner: mirror ? 'CN' : 'WORLD',
    months: [],
  });
  const totals = makeSeries(false),
    exports = makeSeries(true);
  const stream = [{ months: direct, series: totals }, ...(mirror ? [{ months: china, series: exports }] : [])]
    .filter((s) => s.months.length)
    .sort((a, b) => b.months[0]!.localeCompare(a.months[0]!));
  // 匿名预览每次限一个月。先逐来源取最新一期；单次任务总计最多四期，限流或中断时保留已成功的月份。
  const work = [0, 1, 2, 3]
    .flatMap((i) => stream.flatMap((s) => (s.months[i] ? [{ series: s.series, month: s.months[i]! }] : [])))
    .slice(0, 4);
  for (const { series, month } of work) {
    const from = series.mirror ? 156 : reporter;
    const partner = series.mirror ? reporter : 0;
    const url =
      un +
      'preview/C/M/HS?' +
      new URLSearchParams({
        reporterCode: String(from),
        period: month.replace('-', ''),
        cmdCode: target.hsCode,
        flowCode: series.mirror ? 'X' : 'M',
        partnerCode: String(partner),
        partner2Code: '0',
        customsCode: 'C00',
        motCode: '0',
        maxRecords: '500',
      });
    try {
      const value = checkedValue(await read(url), from, partner, month, target.hsCode);
      if (!value) continue;
      series.url ||= url;
      series.months.push(value);
    } catch (error) {
      const limited = error instanceof Error && error.message === '官方接口限流';
      target.gaps.push('UN Comtrade ' + (limited ? '限流' : signal.aborted ? '查询中断' : '部分月份读取失败') + '，已保留成功记录');
      if (signal.aborted || limited) break;
    }
  }
  for (const s of [totals, exports]) if (s.months.length) target.series.push({ ...s, months: ordered(s.months) });
  if (exports.months.length)
    target.gaps.push('中国出口镜像仅覆盖中国向 ' + target.country + ' 的出口，不能代表该国全部进口，不与进口数据相加');
  if (work.length) target.gaps.push('UN Comtrade 为逐月抽查，链接指向该来源最新核实月份；空缺月份不按零进口处理');
}

export async function inspectCustomsMarket(input: Input, fetcher: typeof fetch = fetch): Promise<CustomsMarket> {
  const now = new Date();
  const country = input.country.trim().toUpperCase(),
    hsCode = input.hsCode.trim();
  const target: CustomsMarket = { country, hsCode, checkedAt: now.toISOString(), series: [], gaps: [] };
  const reporter = codes.get(country);
  if (!reporter || !/^[A-Z]{2}$/.test(country) || !/^\d{6}$/.test(hsCode) || hsCode.startsWith('00')) {
    target.gaps.push('需要有效的两位国家代码和六位 HS 编码');
    return target;
  }
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(18_000)]);
  const read = reader(fetcher, signal);
  if (country === 'BR') {
    try {
      await brazil(target, read, now);
    } catch {
      target.gaps.push('巴西 Comex Stat 暂不可用');
    }
    if (!target.series.length && !signal.aborted) target.gaps.push('未获得巴西本地月度进口数据，尝试 UN Comtrade');
  }
  if (!target.series.length && !signal.aborted) await comtrade(target, read, now, reporter, signal);
  for (const s of target.series) {
    const latest = s.months.at(-1)!.month;
    if (latest < offset(now, -3)) target.gaps.push(label(country, s.partner) + '仅核实到 ' + latest + '，只能作为历史参考');
  }
  if (!target.series.length) target.gaps.push(signal.aborted ? '月度贸易查询超时或取消' : '未核实该 HS6 的月度贸易额，不能据此判定无需求');
  target.gaps = [...new Set(target.gaps)];
  return target;
}
