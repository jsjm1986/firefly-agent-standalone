/**
 * 市场范围（洲/地区/国家集合运算） —— 逐行语义移植自旧系统
 * `系统文件/apps/api/dist/src/domain/market-scope.js`。
 * 地理目录与地区别名数据文件与旧系统字节一致（src/data/*.json）。
 */
import directoryJson from '../data/geography.json' with { type: 'json' };
import aliasesJson from '../data/region-aliases.json' with { type: 'json' };

export interface GeoPlace {
  code: string;
  name: string;
  en: string;
  continent: string;
  region: string;
}

export const directory: GeoPlace[] = directoryJson as GeoPlace[];
const aliases: Record<string, string[]> = aliasesJson as Record<string, string[]>;

export interface MarketScope {
  regions?: string[];
  countries?: string[];
  hsCode?: string;
  buyerSegments?: string[];
  [key: string]: unknown;
}

/**
 * 计算范围内的国家代码集合：
 * - regions 中「全球」被忽略；无有效地区时不限国家（返回 null）；
 * - 地区命中规则：continent 全等、region 全等、或别名展开后命中 region/name；
 * - countries 存在时取交集。
 */
export function countriesInScope(scope: MarketScope = {}): Set<string> | null {
  const regions = (scope.regions ?? []).filter((name) => name !== '全球');
  const regionCodes = regions.length
    ? new Set(
        directory
          .filter((place) =>
            regions.some(
              (name) =>
                place.continent === name ||
                place.region === name ||
                (aliases[name]?.some((alias) => alias === place.region || alias === place.name) ?? false),
            ),
          )
          .map((place) => place.code),
      )
    : null;
  // countryCode 单数键兜底：对话/工具层常以单数形态传参（agent 工具契约），
  // 修复前静默脱落导致国家范围完全失效——用户指定巴基斯坦却拿到沙特/马来买家。
  const countries = scope.countries?.length
    ? scope.countries
    : typeof scope['countryCode'] === 'string' && /^[A-Z]{2}$/i.test(scope['countryCode'] as string)
      ? [String(scope['countryCode']).toUpperCase()]
      : undefined;
  if (countries?.length) return new Set(countries.filter((code) => !regionCodes || regionCodes.has(code)));
  return regionCodes;
}

/** 按范围过滤带 countryCode 的行；allowed 为 null 时不过滤。 */
export function withinScope<T extends { countryCode: string }>(rows: T[], allowed: Set<string> | null): T[] {
  return allowed ? rows.filter((row) => allowed.has(row.countryCode)) : rows;
}
