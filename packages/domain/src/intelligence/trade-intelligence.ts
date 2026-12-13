/**
 * UN Comtrade 贸易情报客户端 —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/domain/trade-intelligence.js`。
 *
 * 语义锁定：
 * - 内存缓存按 HS 税号，基线数据 HS854610 预置（数据文件字节一致）；
 * - 目标年度 = 当前 UTC 年 - 1；同年缓存 24h 内直接命中；
 * - 同一税号并发请求合并（inflight）；
 * - 429 时按 retry-after 设置全局恢复时刻，未过恢复期直接失败；
 * - 抓取失败且有旧快照 → fallback 快照；否则 503 TRADE_SOURCE_UNAVAILABLE；
 * - 行级过滤严格核对税号/年度/流向/伙伴/海关/运输方式，重复报告国直接判失败。
 */
import { AppError } from '../errors.js';
import { directory, countriesInScope, type MarketScope } from '../market/market-scope.js';
import reportersJson from '../data/trade-reporters.json' with { type: 'json' };
import baselineJson from '../data/trade-baseline-854610.json' with { type: 'json' };

export interface TradeSeries {
  year: number;
  partner: number;
  url: string;
  checkedAt: string;
  values: Record<string, number>;
}

export interface TradeSnapshot {
  hsCode: string;
  year: number;
  series: TradeSeries[];
}

export interface TradeBuyerRef {
  countryCode: string;
  legalName: string;
  buyerType: string;
  evidence?: Array<{ sourceUrl?: string | null }>;
  profile?: {
    contactPage?: string | null;
    procurementRequirements?: string[];
    asOf?: string;
  };
}

const reporters: Record<string, string> = reportersJson as Record<string, string>;
const baseline = baselineJson as unknown as TradeSnapshot;
const endpoint = 'https://comtradeapi.un.org/public/v1/preview/C/A/HS';
const names = new Map(directory.map((row) => [row.code, row.name] as const));

interface ProcurementRoute {
  name: string;
  step: string;
  url: string;
  checked?: string;
  published?: string;
}

const procurementRoutes: Record<string, ProcurementRoute[]> = {
  MY: [
    {
      name: 'Tenaga Nasional Berhad',
      step: '先核对供应品类及招标文件中的资格要求。官网列出的本地供应商注册程序有特定适用范围，境外制造商须核对对应路径。',
      url: 'https://www.tnb.com.my/doing-business-with-tnb/suppliers/register-as-tnb-supplier',
      checked: '2026-11-20',
    },
    {
      name: 'Sarawak Energy',
      step: '通过 SEPRO 查询公开招标并查看所需材料，具体项目通过电子招标系统申请参与。',
      url: 'https://vendor.sarawakenergy.com/support/solutions/articles/44002755218-how-do-i-apply-for-a-tender-',
      published: '2026-06-29',
      checked: '2026-11-20',
    },
  ],
  SA: [
    {
      name: 'Saudi Electricity Company',
      step: '官方预审登记面向境内外厂商。按物料类别核实登记表、证书和认证材料要求。',
      url: 'https://www.se.com.sa/suppliers/Home.aspx/Home.aspx',
      checked: '2026-11-20',
    },
  ],
  ID: [
    {
      name: 'PT PLN (Persero)',
      step: '从 PLN 电子采购平台登记企业资料，并按公告核对供应商核验步骤与具体项目要求。',
      url: 'https://www.pln.co.id/tentang-kami-id/pengadaan-barang-jasa-id',
      checked: '2026-11-20',
    },
  ],
};

const day = 86_400_000;

export interface TradeIntelligenceClient {
  officialMarket(
    scope: MarketScope & { hsCode: string },
    buyers?: TradeBuyerRef[],
  ): Promise<{
    analysis: {
      tradeIntelligence: {
        hsCode: string;
        year: number;
        checkedAt: string;
        fallback: boolean;
        reporters: number;
        sources: Array<Omit<TradeSeries, 'values'>>;
      };
      priorityCountries: unknown[];
      executiveSummary: string;
      buyerSegments: Array<{ segment: string }>;
      acquisitionPlan: unknown[];
      limitations: string[];
    };
    evidence: unknown[];
  }>;
}

export interface TradeIntelligenceOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** 创建独立缓存/限流状态的客户端实例（测试或多实例场景）。 */
export function createTradeIntelligence(options: TradeIntelligenceOptions = {}): TradeIntelligenceClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const memory = new Map<string, TradeSnapshot>([[baseline.hsCode, baseline]]);
  const inflight = new Map<string, Promise<{ snapshot: TradeSnapshot; fallback: boolean }>>();
  let resumeAt = 0;

  interface ComtradeRow {
    reporterCode?: number;
    cmdCode?: string;
    period?: number | string;
    flowCode?: string;
    partnerCode?: number;
    partner2Code?: number;
    customsCode?: string;
    motCode?: number | string;
    primaryValue?: number;
  }

  async function readSeries(hsCode: string, year: number, partner: number): Promise<TradeSeries> {
    if (now() < resumeAt) throw new Error('RATE_LIMIT');
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      period: String(year),
      cmdCode: hsCode,
      flowCode: 'M',
      partnerCode: String(partner),
      partner2Code: '0',
      customsCode: 'C00',
      motCode: '0',
      maxRecords: '500',
    }).toString();
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(8500) } as RequestInit);
    if (response.status === 429) {
      const retry = response.headers.get('retry-after');
      const delay = retry && !Number.isNaN(Number(retry)) ? Number(retry) * 1000 : Date.parse(retry || '') - now();
      resumeAt = now() + (Number.isFinite(delay) ? Math.max(delay, 1000) : 60_000);
    }
    if (!response.ok) throw new Error('SOURCE_UNAVAILABLE');
    const result = (await response.json()) as { data?: ComtradeRow[] };
    if (!Array.isArray(result.data) || result.data.length >= 500) throw new Error('INCOMPLETE_SERIES');
    const values: Record<string, number> = {};
    for (const r of result.data) {
      const code = reporters[String(r.reporterCode)];
      if (
        !code ||
        r.cmdCode !== hsCode ||
        Number(r.period) !== year ||
        r.flowCode !== 'M' ||
        r.partnerCode !== partner ||
        r.partner2Code !== 0 ||
        r.customsCode !== 'C00' ||
        Number(r.motCode) !== 0 ||
        !Number.isFinite(r.primaryValue) ||
        (r.primaryValue as number) < 0
      )
        continue;
      if (Object.hasOwn(values, code)) throw new Error('DUPLICATE_REPORTER');
      values[code] = r.primaryValue as number;
    }
    return { year, partner, url: url.href, checkedAt: new Date().toISOString(), values };
  }

  async function lookup(hsCode: string): Promise<{ snapshot: TradeSnapshot; fallback: boolean }> {
    const previous = memory.get(hsCode);
    const target = new Date().getUTCFullYear() - 1;
    if (previous?.year === target && now() - Date.parse(previous.series[0]?.checkedAt ?? '') < day)
      return { snapshot: previous, fallback: false };
    try {
      let current = await readSeries(hsCode, target, 0);
      if (!Object.keys(current.values).length) current = await readSeries(hsCode, target - 1, 0);
      if (!Object.keys(current.values).length)
        throw new AppError(422, 'NO_TRADE_RECORD', '联合国尚未提供该税号的近两年年度进口记录，请核对产品税号。');
      const series: TradeSeries[] = [current];
      for (const [year, partner] of [
        [current.year - 1, 0],
        [current.year, 156],
      ] as Array<[number, number]>) {
        try {
          series.push(await readSeries(hsCode, year, partner));
        } catch {
          const older = previous?.series.find((s) => s.year === year && s.partner === partner);
          if (older) series.push(older);
        }
      }
      const snapshot: TradeSnapshot = { hsCode, year: current.year, series };
      if (memory.size > 80) {
        for (const code of memory.keys()) {
          if (code !== baseline.hsCode) {
            memory.delete(code);
            break;
          }
        }
      }
      memory.set(hsCode, snapshot);
      return { snapshot, fallback: false };
    } catch (e) {
      if (previous) return { snapshot: previous, fallback: true };
      if (e instanceof AppError) throw e;
      throw new AppError(503, 'TRADE_SOURCE_UNAVAILABLE', '联合国数据服务暂时不可用。本次未生成报告，请稍后重试。');
    }
  }

  async function officialMarket(scope: MarketScope & { hsCode: string }, buyers: TradeBuyerRef[] = []) {
    const hs = scope.hsCode;
    if (!inflight.has(hs))
      inflight.set(
        hs,
        lookup(hs).finally(() => inflight.delete(hs)),
      );
    const { snapshot, fallback } = await (inflight.get(hs) as Promise<{ snapshot: TradeSnapshot; fallback: boolean }>);
    const { year, series } = snapshot;
    const current = series.find((s) => s.year === year && s.partner === 0) as TradeSeries;
    const prior = series.find((s) => s.year === year - 1 && s.partner === 0);
    const china = series.find((s) => s.year === year && s.partner === 156);
    const allowed = countriesInScope(scope);
    const codes = new Set([
      ...Object.keys(current.values),
      ...Object.keys(prior?.values || {}),
      ...buyers.map((b) => b.countryCode),
      ...(scope.countries || []),
    ]);
    const countries = [...codes]
      .filter((code) => names.has(code) && (!allowed || allowed.has(code)))
      .map((code) => {
        const amount = current.values[code] ?? null;
        const previous = prior?.values[code] ?? null;
        const fromChina = china?.values[code] ?? null;
        const accounts = buyers.filter((b) => b.countryCode === code);
        return {
          countryCode: code,
          countryNameZh: names.get(code),
          amount,
          previous,
          fromChina,
          procurementRoutes: hs === '854610' ? procurementRoutes[code] || [] : [],
          change: amount !== null && (previous as number) > 0 ? ((amount as number) / (previous as number) - 1) * 100 : null,
          chinaShare:
            (amount as number) > 0 && fromChina !== null && (fromChina as number) <= (amount as number)
              ? ((fromChina as number) / (amount as number)) * 100
              : null,
          buyerReferences: accounts.map((b) => ({
            name: b.legalName,
            type: b.buyerType,
            url: b.evidence?.[0]?.sourceUrl || null,
            contactPage: b.profile?.contactPage || null,
            requirement: b.profile?.procurementRequirements?.[0] || '',
            asOf: b.profile?.asOf || '',
          })),
        };
      })
      .sort((a, b) => ((b.amount ?? -1) as number) - ((a.amount ?? -1) as number) || a.countryCode.localeCompare(b.countryCode));
    const evidence = series.map((s) => ({
      evidenceType: 'OFFICIAL_STATISTICS',
      sourceTitle: 'UN Comtrade · ' + s.year + ' · ' + (s.partner ? '自中国进口' : '自全球进口'),
      sourceUrl: s.url,
      claim: 'HS ' + hs + '；年度进口贸易额，以美元计。',
      sourceTier: 'PRIMARY',
      confidence: null,
      publishedAt: null,
    }));
    return {
      analysis: {
        tradeIntelligence: {
          hsCode: hs,
          year,
          checkedAt: current.checkedAt,
          fallback,
          reporters: Object.keys(current.values).length,
          sources: series.map(({ values: _values, ...s }) => s),
        },
        priorityCountries: countries,
        executiveSummary: year + ' 年有 ' + countries.filter((c) => c.amount !== null).length + ' 个所选经济体报告了该税号进口额。',
        buyerSegments: (scope.buyerSegments || []).map((segment) => ({ segment })),
        acquisitionPlan: [],
        limitations: [
          '年度数据按报告经济体、进口流向及六位 HS 税号汇总，金额以美元计。',
          '同比仅比较两个年度均有记录且上年金额大于零的市场。空缺表示该序列缺少记录。',
          '企业名录来自可追溯的业务资料，具体订单、采购量和联系人权限需另行核验。',
        ],
      },
      evidence,
    };
  }

  return { officialMarket };
}

/** 默认单例 —— 与旧系统模块级缓存/限流语义一致。 */
const defaultClient = createTradeIntelligence();
export const officialMarket = defaultClient.officialMarket;
