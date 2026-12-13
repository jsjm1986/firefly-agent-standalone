/**
 * 地理目录与市场范围工具。
 *
 * data/geography.json / region-aliases.json 为 packages/domain/src/data 同名字节的静态拷贝
 * （国家/地区命名属稳定参考数据；两端保持一致，改动需同步）。集合运算语义对齐
 * domain/market-scope.ts（countriesInScope）：regions 中「全球」被忽略，
 * 地区命中规则为 continent 全等、region 全等、或别名展开后命中。
 */
import directoryJson from '../data/geography.json';
import aliasesJson from '../data/region-aliases.json';

export type GeoPlace = {
  code: string;
  name: string;
  en: string;
  continent: string;
  region: string;
};

export const geoDirectory: GeoPlace[] = directoryJson as GeoPlace[];
const aliases: Record<string, string[]> = aliasesJson as Record<string, string[]>;

/** 国家代码 → 中文名；未收录时回退代码本身。 */
export function countryNameZh(code: string | undefined): string {
  if (!code) return '—';
  if (code === 'ZZ') return '地区待核实';
  return geoDirectory.find((place) => place.code === code)?.name ?? code;
}

/** 国家代码 → 目录条目。 */
export function geoPlace(code: string | undefined): GeoPlace | undefined {
  if (!code) return undefined;
  return geoDirectory.find((place) => place.code === code);
}

export type MarketScopeShape = {
  regions?: string[];
  countries?: string[];
};

/**
 * 计算范围内的国家代码集合：无有效地区时不限国家（返回 null）；
 * countries 存在时与地区集合取交集。语义对齐 domain/market-scope.ts。
 */
export function countriesInScope(scope: MarketScopeShape = {}): Set<string> | null {
  const regions = (scope.regions ?? []).filter((name) => name !== '全球');
  const regionCodes = regions.length
    ? new Set(
        geoDirectory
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
  if (scope.countries?.length) return new Set(scope.countries.filter((code) => !regionCodes || regionCodes.has(code)));
  return regionCodes;
}

/** 范围中文名：有国家列国家，否则列地区，兜底「全球」。 */
export function scopeNameZh(scope: MarketScopeShape): string {
  if (scope.countries?.length) return scope.countries.map((code) => countryNameZh(code)).join('、');
  return scope.regions?.filter((name) => name.length > 0).join('、') || '全球';
}
