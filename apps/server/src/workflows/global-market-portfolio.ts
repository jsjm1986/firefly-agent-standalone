/**
 * 全球目标市场组合（Global Market Portfolio）：
 *
 * 统一「AI 推荐选国 + 全球 249 国自由增删/优先级/暂停/拉黑排除 + 全球自动滚动拓展」为企业唯一权威的目标市场口径：
 * - 底层接通 @firefly/domain 全量 249 个国家与地区（排除 CN）；
 * - 支持按 ISO 代码、中英文国名或区域预设（东南亚/中东/拉美/欧洲主力/非洲主力/北美/亚太）一键增删；
 * - 支持两种运作模式：
 *   1. FOCUSED（定向深耕）：只围绕清单内 ACTIVE 国家按优先级深挖与托管；
 *   2. GLOBAL_AUTO（全球自动滚动拓展）：以清单内 ACTIVE 国家为第一梯队逐国打穿，饱和后自动按全球需求梯队滚动拓展下一批新国家，严格跳过 EXCLUDED 排除名单并遵守 focusRegions 范围；
 * - 与旧 TARGET_MARKET 选定、DISCOVERY_FRONTIER 勘探图谱、AI_MARKET_OPPORTUNITIES 推荐、MARKET_AI_PLAYBOOK 分国打法与 Autopilot 托管巡检全面同步。
 */
import { directory } from '@firefly/domain';
import {
  AppError,
  type GlobalMarketPortfolio,
  type GlobalMarketPortfolioCountryStat,
  type GlobalMarketPortfolioEntry,
  type GlobalMarketPortfolioMutation,
  type MarketPortfolioPriority,
  type MarketPortfolioSource,
  type MarketPortfolioStatus,
  type MarketRolloutMode,
  type Principal,
} from '@firefly/shared';
import type { ChatProvider } from '@firefly/harness';
import type { Repository } from '../db/types.js';
import { AI_MARKET_OPPORTUNITIES_KIND, recommendCrossIndustryMarketsWithAi } from './ai-demand-discovery.js';

export const GLOBAL_MARKET_PORTFOLIO_KIND = 'GLOBAL_MARKET_PORTFOLIO';
export const GLOBAL_MARKET_PORTFOLIO_KEY = 'default';

/** 面向外贸实战的重点区域快捷国家包（用于一键按区域批量加，避免一次性塞入数十个袖珍岛屿）。 */
export const REGION_PRESET_PACKS: Array<{
  id: string;
  label: string;
  aliases: string[];
  countryCodes: string[];
}> = [
  {
    id: 'southeast_asia',
    label: '东南亚主力',
    aliases: ['东南亚', '东盟', 'asean', 'southeast asia', 'sea'],
    countryCodes: ['MY', 'VN', 'ID', 'TH', 'PH', 'SG'],
  },
  {
    id: 'middle_east',
    label: '中东主力',
    aliases: ['中东', '海湾', '中东与北非', 'mena', 'gcc', 'middle east'],
    countryCodes: ['SA', 'AE', 'QA', 'OM', 'KW', 'EG'],
  },
  {
    id: 'europe',
    label: '欧洲主力',
    aliases: ['欧洲', '欧盟', '西欧', '东欧', 'europe', 'eu'],
    countryCodes: ['DE', 'GB', 'FR', 'IT', 'ES', 'NL', 'PL', 'BE', 'SE', 'CZ'],
  },
  {
    id: 'latin_america',
    label: '拉美主力',
    aliases: ['拉美', '拉丁美洲', '南美', '南美洲', 'latin america', 'latam', 'south america'],
    countryCodes: ['BR', 'MX', 'CL', 'CO', 'PE', 'AR'],
  },
  {
    id: 'north_america',
    label: '北美',
    aliases: ['北美', '北美洲', 'north america'],
    countryCodes: ['US', 'CA'],
  },
  {
    id: 'africa',
    label: '非洲主力',
    aliases: ['非洲', 'africa'],
    countryCodes: ['ZA', 'KE', 'NG', 'MA', 'EG', 'GH'],
  },
  {
    id: 'apac_developed',
    label: '日韩澳新与南亚',
    aliases: ['大洋洲', '澳新', '东亚', '南亚', '日韩', '亚太', 'oceania', 'apac'],
    countryCodes: ['JP', 'KR', 'AU', 'NZ', 'IN'],
  },
  {
    id: 'central_asia',
    label: '中亚与独联体',
    aliases: ['中亚', '独联体', 'central asia'],
    countryCodes: ['KZ', 'UZ', 'TR', 'AZ', 'GE'],
  },
];

/** 全球滚动拓展的跨洲均衡兜底梯度（仅在 AI 推荐全部挖透后兜底续接，覆盖七大贸易板块）。 */
const GLOBAL_ROLLOUT_BACKSTOP_ORDER = [
  'MY',
  'DE',
  'SA',
  'BR',
  'MX',
  'AE',
  'VN',
  'ID',
  'US',
  'GB',
  'CL',
  'PL',
  'TH',
  'ZA',
  'JP',
  'FR',
  'IT',
  'ES',
  'AU',
  'KR',
  'TR',
  'IN',
  'NL',
  'KE',
  'CO',
  'PE',
  'CA',
  'PH',
  'SG',
  'OM',
  'QA',
  'EG',
  'MA',
  'CZ',
  'BE',
  'SE',
  'KZ',
  'UZ',
  'NG',
  'AR',
  'RO',
  'HU',
  'PT',
  'AT',
  'CH',
  'NZ',
  'PK',
  'BD',
  'KW',
  'JO',
];

const PRIORITY_RANK: Record<MarketPortfolioPriority, number> = {
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
};

const STATUS_RANK: Record<MarketPortfolioStatus, number> = {
  ACTIVE: 3,
  PAUSED: 2,
  EXCLUDED: 1,
};

const GEO_BY_CODE = new Map(directory.map((p) => [p.code.toUpperCase(), p]));

/** 常用中文简称别名，确保用户在对话/输入时说「阿联酋」「沙特」「印尼」「英国」「韩国」「俄罗斯」「美国」等都能秒命中。 */
const COMMON_COUNTRY_ALIASES: Record<string, string> = {
  阿联酋: 'AE',
  阿拉伯联合酋长国: 'AE',
  uae: 'AE',
  沙特: 'SA',
  沙特阿拉伯: 'SA',
  印尼: 'ID',
  印度尼西亚: 'ID',
  英国: 'GB',
  uk: 'GB',
  美国: 'US',
  usa: 'US',
  韩国: 'KR',
  南韩: 'KR',
  俄罗斯: 'RU',
  俄国: 'RU',
  越南: 'VN',
  大马: 'MY',
  马来: 'MY',
  澳洲: 'AU',
  澳大利亚: 'AU',
  新西兰: 'NZ',
  德国: 'DE',
  法国: 'FR',
  意大利: 'IT',
  西班牙: 'ES',
  荷兰: 'NL',
  波兰: 'PL',
  土耳其: 'TR',
  巴西: 'BR',
  墨西哥: 'MX',
  智利: 'CL',
  秘鲁: 'PE',
  哥伦比亚: 'CO',
  阿根廷: 'AR',
  南非: 'ZA',
  肯尼亚: 'KE',
  尼日利亚: 'NG',
  埃及: 'EG',
  摩洛哥: 'MA',
  加纳: 'GH',
  阿曼: 'OM',
  卡塔尔: 'QA',
  科威特: 'KW',
  巴林: 'BH',
  约旦: 'JO',
  以色列: 'IL',
  哈萨克斯坦: 'KZ',
  乌兹别克斯坦: 'UZ',
  印度: 'IN',
  巴基斯坦: 'PK',
  孟加拉: 'BD',
  日本: 'JP',
  泰国: 'TH',
  菲律宾: 'PH',
  新加坡: 'SG',
  加拿大: 'CA',
  捷克: 'CZ',
  比利时: 'BE',
  瑞典: 'SE',
  瑞士: 'CH',
  奥地利: 'AT',
  葡萄牙: 'PT',
  匈牙利: 'HU',
  罗马尼亚: 'RO',
  希腊: 'GR',
  挪威: 'NO',
  丹麦: 'DK',
  芬兰: 'FI',
  爱尔兰: 'IE',
};

/** 将单个国家/区域输入解析为去重后的 ISO 两位国家代码数组（排除 CN）。 */
export function resolveCountryOrRegionInput(raw: string): string[] {
  const cleaned = raw.normalize('NFKC').trim();
  if (!cleaned) return [];
  const lower = cleaned.toLowerCase();

  // 1. 精确两位代码
  const upper = cleaned.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper)) {
    if (upper === 'CN') return [];
    return GEO_BY_CODE.has(upper) ? [upper] : [];
  }

  // 2. 常用中文/英文简称
  const aliasHit = COMMON_COUNTRY_ALIASES[cleaned] ?? COMMON_COUNTRY_ALIASES[lower];
  if (aliasHit && aliasHit !== 'CN' && GEO_BY_CODE.has(aliasHit)) {
    return [aliasHit];
  }

  // 3. 精确匹配 249 国目录中的中/英文名
  const exactPlace = directory.find((p) => p.code !== 'CN' && (p.name.toLowerCase() === lower || p.en.toLowerCase() === lower));
  if (exactPlace) return [exactPlace.code];

  // 4. 区域快捷国家包（东南亚 / 中东 / 拉美 / 欧洲主力 等）
  const pack = REGION_PRESET_PACKS.find(
    (p) => p.id === lower || p.label.toLowerCase() === lower || p.aliases.some((a) => a.toLowerCase() === lower),
  );
  if (pack) return [...pack.countryCodes];

  // 5. 匹配地理目录中的 continent 或 region（如「亚洲」「西欧」「东南亚」「南美洲」）
  const regionMatches = directory
    .filter((p) => p.code !== 'CN' && (p.continent.toLowerCase() === lower || p.region.toLowerCase() === lower))
    .map((p) => p.code);
  if (regionMatches.length > 0) return regionMatches;

  // 6. 模糊包含匹配（中英文国名子串，仅在唯一命中时返回，防误匹配）
  const fuzzy = directory.filter((p) => p.code !== 'CN' && (p.name.toLowerCase().includes(lower) || p.en.toLowerCase().includes(lower)));
  if (fuzzy.length === 1) return [fuzzy[0]!.code];

  return [];
}

/** 批量解析国家/区域输入列表，返回命中的去重代码与未识别的词条。 */
export function resolveCountryInputList(inputs: string[] | undefined): { codes: string[]; unknown: string[] } {
  const seen = new Set<string>();
  const codes: string[] = [];
  const unknown: string[] = [];
  for (const raw of inputs ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = resolveCountryOrRegionInput(trimmed);
    if (!resolved.length) {
      unknown.push(trimmed);
      continue;
    }
    for (const cc of resolved) {
      if (!seen.has(cc)) {
        seen.add(cc);
        codes.push(cc);
      }
    }
  }
  return { codes, unknown };
}

/** 判断某国家是否落在用户的 focusRegions 范围内（空数组或含「全球」表示全球不限）。 */
export function isCountryInFocusRegions(countryCode: string, focusRegions: string[]): boolean {
  const cleanRegions = focusRegions.map((r) => r.trim()).filter((r) => Boolean(r) && r !== '全球' && r.toLowerCase() !== 'global');
  if (cleanRegions.length === 0) return true;
  const cc = countryCode.toUpperCase();
  const place = GEO_BY_CODE.get(cc);
  if (!place) return false;
  for (const region of cleanRegions) {
    const lower = region.toLowerCase();
    if (place.continent.toLowerCase() === lower || place.region.toLowerCase() === lower) return true;
    const pack = REGION_PRESET_PACKS.find(
      (p) => p.id === lower || p.label.toLowerCase() === lower || p.aliases.some((a) => a.toLowerCase() === lower),
    );
    if (pack) {
      if (pack.countryCodes.includes(cc)) return true;
      // 同时允许同属该大洲/次区域的其他国家（例如选了「欧洲」，不仅包含 10 个主力国，整个欧洲 50 国都允许滚动）
      if (pack.id === 'europe' && place.continent === '欧洲') return true;
      if (pack.id === 'southeast_asia' && place.region === '东南亚') return true;
      if (pack.id === 'middle_east' && (place.region === '西亚' || place.region === '北非' || cc === 'IR')) return true;
      if (pack.id === 'latin_america' && ['南美洲', '中美洲', '加勒比'].includes(place.region)) return true;
      if (pack.id === 'north_america' && place.region === '北美') return true;
      if (pack.id === 'africa' && place.continent === '非洲') return true;
      if (pack.id === 'apac_developed' && (place.continent === '大洋洲' || place.region === '东亚' || place.region === '南亚')) return true;
      if (pack.id === 'central_asia' && (place.region === '中亚' || cc === 'TR')) return true;
    }
  }
  return false;
}

function makeEntry(
  countryCode: string,
  opts: {
    status?: MarketPortfolioStatus;
    priority?: MarketPortfolioPriority;
    source?: MarketPortfolioSource;
    fitScore?: number;
    note?: string;
    addedAt?: string;
    updatedAt?: string;
  } = {},
): GlobalMarketPortfolioEntry | null {
  const cc = countryCode.trim().toUpperCase();
  if (!cc || cc === 'CN') return null;
  const place = GEO_BY_CODE.get(cc);
  if (!place) return null;
  const now = new Date().toISOString();
  return {
    countryCode: cc,
    countryNameZh: place.name,
    countryNameEn: place.en,
    continent: place.continent,
    region: place.region,
    status: opts.status ?? 'ACTIVE',
    priority: opts.priority ?? 'MEDIUM',
    source: opts.source ?? 'USER',
    ...(typeof opts.fitScore === 'number' ? { fitScore: Math.round(opts.fitScore) } : {}),
    ...(opts.note ? { note: opts.note.trim().slice(0, 200) } : {}),
    addedAt: opts.addedAt ?? now,
    updatedAt: opts.updatedAt ?? now,
  };
}

function sortEntries(entries: GlobalMarketPortfolioEntry[]): GlobalMarketPortfolioEntry[] {
  return [...entries].sort((a, b) => {
    const statusDiff = STATUS_RANK[b.status] - STATUS_RANK[a.status];
    if (statusDiff !== 0) return statusDiff;
    const prioDiff = PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority];
    if (prioDiff !== 0) return prioDiff;
    return (b.fitScore ?? 0) - (a.fitScore ?? 0) || a.addedAt.localeCompare(b.addedAt);
  });
}

function normalizeStoredPortfolio(raw: Record<string, unknown> | undefined): GlobalMarketPortfolio | null {
  if (!raw) return null;
  const rawEntries = Array.isArray(raw['entries']) ? (raw['entries'] as Array<Record<string, unknown>>) : [];
  const entries: GlobalMarketPortfolioEntry[] = [];
  const seen = new Set<string>();
  for (const item of rawEntries) {
    const cc = typeof item['countryCode'] === 'string' ? item['countryCode'].trim().toUpperCase() : '';
    if (!cc || seen.has(cc)) continue;
    const status = item['status'] === 'PAUSED' || item['status'] === 'EXCLUDED' ? (item['status'] as MarketPortfolioStatus) : 'ACTIVE';
    const priority = item['priority'] === 'HIGH' || item['priority'] === 'LOW' ? (item['priority'] as MarketPortfolioPriority) : 'MEDIUM';
    const source: MarketPortfolioSource =
      item['source'] === 'AI_RECOMMENDED' || item['source'] === 'REPORT' || item['source'] === 'GLOBAL_ROLLOUT' ? item['source'] : 'USER';
    const built = makeEntry(cc, {
      status,
      priority,
      source,
      ...(typeof item['fitScore'] === 'number' ? { fitScore: item['fitScore'] } : {}),
      ...(typeof item['note'] === 'string' && item['note'].trim() ? { note: item['note'] } : {}),
      ...(typeof item['addedAt'] === 'string' ? { addedAt: item['addedAt'] } : {}),
      ...(typeof item['updatedAt'] === 'string' ? { updatedAt: item['updatedAt'] } : {}),
    });
    if (built) {
      seen.add(cc);
      entries.push(built);
    }
  }
  const rolloutMode: MarketRolloutMode = raw['rolloutMode'] === 'GLOBAL_AUTO' ? 'GLOBAL_AUTO' : 'FOCUSED';
  const focusRegions = Array.isArray(raw['focusRegions'])
    ? [
        ...new Set(
          (raw['focusRegions'] as unknown[]).filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim()),
        ),
      ]
    : [];
  const maxParallelCountries =
    typeof raw['maxParallelCountries'] === 'number' && Number.isFinite(raw['maxParallelCountries'])
      ? Math.max(1, Math.min(20, Math.round(raw['maxParallelCountries'])))
      : 5;
  return {
    rolloutMode,
    focusRegions,
    entries: sortEntries(entries),
    maxParallelCountries,
    autoExpandWhenSaturated: raw['autoExpandWhenSaturated'] !== false,
    version: typeof raw['version'] === 'number' ? raw['version'] : 1,
    updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : new Date().toISOString(),
    ...(typeof raw['updatedBy'] === 'string' ? { updatedBy: raw['updatedBy'] } : {}),
  };
}

/** 读取企业全球目标市场组合；若尚未显式保存，则优雅聚合旧 TARGET_MARKET 选定与已有勘探图谱作为初始视图（不隐式写库）。 */
export async function getGlobalMarketPortfolio(repo: Repository, p: Principal, companyId: string): Promise<GlobalMarketPortfolio> {
  const storedRecs = await repo
    .listWorkspaceRecords(p, companyId, GLOBAL_MARKET_PORTFOLIO_KIND, GLOBAL_MARKET_PORTFOLIO_KEY)
    .catch(() => []);
  const exact = storedRecs.find((r) => r.recordKey === GLOBAL_MARKET_PORTFOLIO_KEY);
  const parsed = normalizeStoredPortfolio(exact?.data as Record<string, unknown> | undefined);
  if (parsed) return parsed;

  // 兼容冷启动：聚合已确认的旧 TARGET_MARKET（ACTIVE/PAUSED）与已真实探索过的 DISCOVERY_FRONTIER
  const [legacyTargets, frontiers] = await Promise.all([
    repo.listWorkspaceRecords(p, companyId, 'TARGET_MARKET').catch(() => []),
    repo.listWorkspaceRecords(p, companyId, 'DISCOVERY_FRONTIER').catch(() => []),
  ]);
  const map = new Map<string, GlobalMarketPortfolioEntry>();
  for (const row of legacyTargets) {
    const cc = typeof row.data['countryCode'] === 'string' ? row.data['countryCode'].trim().toUpperCase() : '';
    if (!cc || map.has(cc)) continue;
    const state = row.data['state'] === 'PAUSED' ? 'PAUSED' : 'ACTIVE';
    const entry = makeEntry(cc, {
      status: state,
      priority: state === 'ACTIVE' ? 'HIGH' : 'MEDIUM',
      source: 'REPORT',
      addedAt: typeof row.data['confirmedAt'] === 'string' ? row.data['confirmedAt'] : row.createdAt,
      updatedAt: row.updatedAt,
    });
    if (entry) map.set(cc, entry);
  }
  for (const row of frontiers) {
    const cc = typeof row.data['countryCode'] === 'string' ? row.data['countryCode'].trim().toUpperCase() : '';
    const rounds = typeof row.data['totalRounds'] === 'number' ? row.data['totalRounds'] : 0;
    if (!cc || rounds <= 0 || map.has(cc)) continue;
    const entry = makeEntry(cc, {
      status: 'ACTIVE',
      priority: 'MEDIUM',
      source: 'USER',
      addedAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
    if (entry) map.set(cc, entry);
  }
  return {
    rolloutMode: 'FOCUSED',
    focusRegions: [],
    entries: sortEntries([...map.values()]),
    maxParallelCountries: 5,
    autoExpandWhenSaturated: true,
    version: 0,
    updatedAt: new Date().toISOString(),
  };
}

/** 更新企业全球目标市场组合（支持 249 国自由增删、大洲批量添加、暂停/恢复、永久排除、优先级与全球滚动模式切换）。 */
export async function updateGlobalMarketPortfolio(
  repo: Repository,
  p: Principal,
  companyId: string,
  mutation: GlobalMarketPortfolioMutation,
  opts?: { chatProvider?: ChatProvider },
): Promise<{
  portfolio: GlobalMarketPortfolio;
  changedCodes: string[];
  unknownInputs: string[];
}> {
  const current = await getGlobalMarketPortfolio(repo, p, companyId);
  const now = new Date().toISOString();
  const byCode = new Map(current.entries.map((e) => [e.countryCode, { ...e }]));
  const changed = new Set<string>();
  const unknownInputs: string[] = [];

  // 1. 一键采纳 AI 推荐市场（自动跳过已 EXCLUDED 的国家）
  if (mutation.adoptAiRecommended) {
    const opp = await recommendCrossIndustryMarketsWithAi(repo, p, companyId, opts?.chatProvider, {
      ...(mutation.productName ? { productName: mutation.productName } : {}),
      forceRefresh: false,
      cacheOnly: true,
    }).catch(() => null);
    const items = opp?.recommendedMarkets ?? [];
    for (const item of items) {
      const cc = item.countryCode.toUpperCase();
      const existing = byCode.get(cc);
      if (existing?.status === 'EXCLUDED') continue;
      if (existing) {
        existing.status = 'ACTIVE';
        if (typeof item.fitScore === 'number') existing.fitScore = Math.round(item.fitScore);
        existing.updatedAt = now;
        byCode.set(cc, existing);
      } else {
        const entry = makeEntry(cc, {
          status: 'ACTIVE',
          priority: item.fitScore >= 82 ? 'HIGH' : 'MEDIUM',
          source: 'AI_RECOMMENDED',
          fitScore: item.fitScore,
          note: item.whyThisMarket?.slice(0, 140),
          addedAt: now,
          updatedAt: now,
        });
        if (entry) byCode.set(cc, entry);
      }
      changed.add(cc);
    }
  }

  // 2. 添加国家或区域包
  if (mutation.addCountries?.length) {
    const { codes, unknown } = resolveCountryInputList(mutation.addCountries);
    unknownInputs.push(...unknown);
    if (!codes.length && unknown.length) {
      throw new AppError(422, 'COUNTRY_UNKNOWN', `未识别国家或区域：${unknown.join('、')}，请使用标准国家名或两位代码`);
    }
    const aiOppRecs = await repo.listWorkspaceRecords(p, companyId, AI_MARKET_OPPORTUNITIES_KIND).catch(() => []);
    const aiScoreByCode = new Map<string, number>();
    for (const r of aiOppRecs) {
      const list = Array.isArray(r.data['recommendedMarkets'])
        ? (r.data['recommendedMarkets'] as Array<{ countryCode?: string; fitScore?: number }>)
        : [];
      for (const m of list) {
        if (m.countryCode && typeof m.fitScore === 'number') {
          aiScoreByCode.set(m.countryCode.toUpperCase(), Math.round(m.fitScore));
        }
      }
    }
    for (const cc of codes) {
      const existing = byCode.get(cc);
      if (existing) {
        existing.status = 'ACTIVE';
        if (mutation.addPriority) existing.priority = mutation.addPriority;
        if (mutation.addNote) existing.note = mutation.addNote;
        existing.updatedAt = now;
        byCode.set(cc, existing);
      } else {
        const entry = makeEntry(cc, {
          status: 'ACTIVE',
          priority: mutation.addPriority ?? 'MEDIUM',
          source: mutation.addSource ?? 'USER',
          ...(aiScoreByCode.has(cc) ? { fitScore: aiScoreByCode.get(cc)! } : {}),
          ...(mutation.addNote ? { note: mutation.addNote } : {}),
          addedAt: now,
          updatedAt: now,
        });
        if (entry) byCode.set(cc, entry);
      }
      changed.add(cc);
    }
  }

  // 3. 暂停国家
  if (mutation.pauseCountries?.length) {
    const { codes, unknown } = resolveCountryInputList(mutation.pauseCountries);
    unknownInputs.push(...unknown);
    for (const cc of codes) {
      const existing = byCode.get(cc);
      if (existing) {
        existing.status = 'PAUSED';
        existing.updatedAt = now;
        byCode.set(cc, existing);
        changed.add(cc);
      }
    }
  }

  // 4. 恢复国家
  if (mutation.resumeCountries?.length) {
    const { codes, unknown } = resolveCountryInputList(mutation.resumeCountries);
    unknownInputs.push(...unknown);
    for (const cc of codes) {
      const existing = byCode.get(cc);
      if (existing) {
        existing.status = 'ACTIVE';
        existing.updatedAt = now;
        byCode.set(cc, existing);
        changed.add(cc);
      } else {
        const entry = makeEntry(cc, { status: 'ACTIVE', priority: 'MEDIUM', source: 'USER', addedAt: now, updatedAt: now });
        if (entry) {
          byCode.set(cc, entry);
          changed.add(cc);
        }
      }
    }
  }

  // 5. 永久排除（拉黑，不开发也不让 AI 自动推荐/滚动触碰）
  if (mutation.excludeCountries?.length) {
    const { codes, unknown } = resolveCountryInputList(mutation.excludeCountries);
    unknownInputs.push(...unknown);
    for (const cc of codes) {
      const existing = byCode.get(cc);
      if (existing) {
        existing.status = 'EXCLUDED';
        existing.updatedAt = now;
        byCode.set(cc, existing);
      } else {
        const entry = makeEntry(cc, { status: 'EXCLUDED', priority: 'LOW', source: 'USER', addedAt: now, updatedAt: now });
        if (entry) byCode.set(cc, entry);
      }
      changed.add(cc);
    }
  }

  // 6. 移出排除名单（回到未加入态）
  if (mutation.unexcludeCountries?.length) {
    const { codes, unknown } = resolveCountryInputList(mutation.unexcludeCountries);
    unknownInputs.push(...unknown);
    for (const cc of codes) {
      const existing = byCode.get(cc);
      if (existing?.status === 'EXCLUDED') {
        byCode.delete(cc);
        changed.add(cc);
      }
    }
  }

  // 7. 彻底移出清单
  if (mutation.removeCountries?.length) {
    const { codes, unknown } = resolveCountryInputList(mutation.removeCountries);
    unknownInputs.push(...unknown);
    for (const cc of codes) {
      if (byCode.delete(cc)) changed.add(cc);
    }
  }

  // 8. 调整优先级
  if (mutation.setPriorities?.length) {
    for (const item of mutation.setPriorities) {
      const resolved = resolveCountryOrRegionInput(item.country);
      if (!resolved.length) {
        unknownInputs.push(item.country);
        continue;
      }
      for (const cc of resolved) {
        const existing = byCode.get(cc);
        if (existing) {
          existing.priority = item.priority;
          existing.updatedAt = now;
          byCode.set(cc, existing);
          changed.add(cc);
        } else {
          const entry = makeEntry(cc, { status: 'ACTIVE', priority: item.priority, source: 'USER', addedAt: now, updatedAt: now });
          if (entry) {
            byCode.set(cc, entry);
            changed.add(cc);
          }
        }
      }
    }
  }

  // 9. 更新备注
  if (mutation.setNotes?.length) {
    for (const item of mutation.setNotes) {
      const resolved = resolveCountryOrRegionInput(item.country);
      for (const cc of resolved) {
        const existing = byCode.get(cc);
        if (existing) {
          if (item.note.trim()) existing.note = item.note.trim().slice(0, 200);
          else delete existing.note;
          existing.updatedAt = now;
          byCode.set(cc, existing);
          changed.add(cc);
        }
      }
    }
  }

  const nextFocusRegions =
    mutation.focusRegions !== undefined
      ? [...new Set(mutation.focusRegions.map((r) => r.trim()).filter((r) => Boolean(r) && r !== '全球' && r.toLowerCase() !== 'global'))]
      : current.focusRegions;

  const nextPortfolio: GlobalMarketPortfolio = {
    rolloutMode: mutation.rolloutMode ?? current.rolloutMode,
    focusRegions: nextFocusRegions,
    entries: sortEntries([...byCode.values()]),
    maxParallelCountries: mutation.maxParallelCountries ?? current.maxParallelCountries,
    autoExpandWhenSaturated: mutation.autoExpandWhenSaturated ?? current.autoExpandWhenSaturated,
    version: current.version + 1,
    updatedAt: now,
    updatedBy: p.userId,
  };

  await repo.updateWorkspaceRecord(
    p,
    companyId,
    GLOBAL_MARKET_PORTFOLIO_KIND,
    GLOBAL_MARKET_PORTFOLIO_KEY,
    nextPortfolio as unknown as Record<string, unknown>,
  );

  await repo
    .appendAudit(p, {
      action: 'GLOBAL_MARKET_PORTFOLIO_UPDATED',
      entityType: 'company',
      entityId: companyId,
      after: {
        rolloutMode: nextPortfolio.rolloutMode,
        focusRegions: nextPortfolio.focusRegions,
        activeCount: nextPortfolio.entries.filter((e) => e.status === 'ACTIVE').length,
        pausedCount: nextPortfolio.entries.filter((e) => e.status === 'PAUSED').length,
        excludedCount: nextPortfolio.entries.filter((e) => e.status === 'EXCLUDED').length,
        changedCodes: [...changed],
      },
    })
    .catch(() => undefined);

  return {
    portfolio: nextPortfolio,
    changedCodes: [...changed],
    unknownInputs: [...new Set(unknownInputs)],
  };
}

/** 旧市场报告确认选定国家时，自动同步写入全球目标市场组合（跳过已被用户显式拉黑的国家）。 */
export async function syncReportSelectionToPortfolio(
  repo: Repository,
  p: Principal,
  companyId: string,
  countryCodes: string[],
  state: 'ACTIVE' | 'PAUSED',
): Promise<void> {
  if (!countryCodes.length) return;
  const current = await getGlobalMarketPortfolio(repo, p, companyId);
  const excluded = new Set(current.entries.filter((e) => e.status === 'EXCLUDED').map((e) => e.countryCode));
  const eligible = countryCodes.map((c) => c.trim().toUpperCase()).filter((c) => c && c !== 'CN' && !excluded.has(c));
  if (!eligible.length) return;
  if (state === 'ACTIVE') {
    await updateGlobalMarketPortfolio(repo, p, companyId, {
      addCountries: eligible,
      addSource: 'REPORT',
    });
  } else {
    await updateGlobalMarketPortfolio(repo, p, companyId, {
      pauseCountries: eligible,
    });
  }
}

/** 汇总各国已有的非重复勘探图谱进度，用于在市场组合卡片上直观展示每国深挖轮次与候选池规模。 */
export async function listPortfolioCountryStats(
  repo: Repository,
  p: Principal,
  companyId: string,
): Promise<Record<string, GlobalMarketPortfolioCountryStat>> {
  const rows = await repo.listWorkspaceRecords(p, companyId, 'DISCOVERY_FRONTIER').catch(() => []);
  const stats: Record<string, GlobalMarketPortfolioCountryStat> = {};
  for (const row of rows) {
    const data = row.data as {
      countryCode?: string;
      totalRounds?: number;
      totalUniqueProspects?: number;
      promotedCount?: number;
      slices?: Array<{ status?: string }>;
    };
    const cc = typeof data.countryCode === 'string' ? data.countryCode.trim().toUpperCase() : '';
    if (!cc) continue;
    const slices = Array.isArray(data.slices) ? data.slices : [];
    const pendingSlices = slices.filter((s) => s.status === 'PENDING').length;
    const prev = stats[cc];
    stats[cc] = {
      countryCode: cc,
      totalRounds: (prev?.totalRounds ?? 0) + (data.totalRounds ?? 0),
      totalUniqueProspects: (prev?.totalUniqueProspects ?? 0) + (data.totalUniqueProspects ?? 0),
      promotedCount: (prev?.promotedCount ?? 0) + (data.promotedCount ?? 0),
      pendingSlices: (prev?.pendingSlices ?? 0) + pendingSlices,
      totalSlices: (prev?.totalSlices ?? 0) + slices.length,
    };
  }
  return stats;
}

/**
 * 为自动托管巡检决定下一个要推进非重复勘探的目标国家：
 * 1. 严格遵守用户 EXCLUDED 排除名单和 PAUSED 暂停状态；
 * 2. 优先在清单内 ACTIVE 国家中按优先级（HIGH > MEDIUM > LOW）挑选还有待探索切片的国家；
 * 3. 若清单内 ACTIVE 国家已全部挖透（或用户尚未手动加国家），且处于 GLOBAL_AUTO 模式：
 *    自动从 AI 推荐市场 + 全球跨洲梯度里挑选下一个满足 focusRegions 且未排除的新国家，并自动纳入清单（source = 'GLOBAL_ROLLOUT'）！
 */
export async function pickNextCountryForAutopilotExplore(
  repo: Repository,
  p: Principal,
  companyId: string,
  opts?: { chatProvider?: ChatProvider },
): Promise<{
  countryCode: string;
  countryNameZh: string;
  autoExpanded: boolean;
  reason: string;
} | null> {
  const [portfolio, stats] = await Promise.all([
    getGlobalMarketPortfolio(repo, p, companyId),
    listPortfolioCountryStats(repo, p, companyId),
  ]);

  const excludedSet = new Set(portfolio.entries.filter((e) => e.status === 'EXCLUDED').map((e) => e.countryCode));
  const pausedSet = new Set(portfolio.entries.filter((e) => e.status === 'PAUSED').map((e) => e.countryCode));
  const activeEntries = portfolio.entries.filter((e) => e.status === 'ACTIVE');

  // 1. 优先从 ACTIVE 清单里找尚未建图谱或仍有待勘探切片的国家
  const activeWithPending = activeEntries.find((entry) => {
    const st = stats[entry.countryCode];
    return !st || st.totalRounds === 0 || st.pendingSlices > 0;
  });
  if (activeWithPending) {
    return {
      countryCode: activeWithPending.countryCode,
      countryNameZh: activeWithPending.countryNameZh,
      autoExpanded: false,
      reason: `按目标市场清单优先级（${activeWithPending.priority}）推进 ${activeWithPending.countryNameZh} 非重复勘探`,
    };
  }

  // 2. 若开启全球自动滚动拓展（GLOBAL_AUTO），且允许饱和后自动扩圈，按「AI 推荐 → 全球跨洲梯队」自动拓展下一国
  if (portfolio.rolloutMode === 'GLOBAL_AUTO' && portfolio.autoExpandWhenSaturated) {
    const alreadyTracked = new Set(portfolio.entries.map((e) => e.countryCode));
    const oppRecs = await repo.listWorkspaceRecords(p, companyId, AI_MARKET_OPPORTUNITIES_KIND).catch(() => []);
    const aiCodes = oppRecs.flatMap((r) =>
      Array.isArray(r.data['recommendedMarkets'])
        ? (r.data['recommendedMarkets'] as Array<{ countryCode?: string }>)
            .map((m) => (typeof m.countryCode === 'string' ? m.countryCode.trim().toUpperCase() : ''))
            .filter(Boolean)
        : [],
    );
    const candidatePool = [...aiCodes, ...GLOBAL_ROLLOUT_BACKSTOP_ORDER, ...directory.map((d) => d.code).filter((c) => c !== 'CN')];
    const nextCode = candidatePool.find(
      (cc) =>
        cc !== 'CN' &&
        GEO_BY_CODE.has(cc) &&
        !excludedSet.has(cc) &&
        !pausedSet.has(cc) &&
        !alreadyTracked.has(cc) &&
        isCountryInFocusRegions(cc, portfolio.focusRegions),
    );
    if (nextCode) {
      const place = GEO_BY_CODE.get(nextCode)!;
      await updateGlobalMarketPortfolio(
        repo,
        p,
        companyId,
        {
          addCountries: [nextCode],
          addPriority: 'MEDIUM',
          addSource: 'GLOBAL_ROLLOUT',
          addNote: '当前重点国家已饱和，全球自动滚动拓展自动切入该市场',
        },
        opts,
      ).catch(() => undefined);
      return {
        countryCode: nextCode,
        countryNameZh: place.name,
        autoExpanded: true,
        reason: `当前重点国家已深度勘探，全球滚动拓展自动切入新市场：${place.name}`,
      };
    }
  }

  // 3. 若仍在定向深耕且全部 ACTIVE 国家已跑过，则选轮次最少的一个 ACTIVE 国家继续推进雪球/法人库翻页
  if (activeEntries.length > 0) {
    const leastExplored = [...activeEntries].sort(
      (a, b) => (stats[a.countryCode]?.totalRounds ?? 0) - (stats[b.countryCode]?.totalRounds ?? 0),
    )[0]!;
    return {
      countryCode: leastExplored.countryCode,
      countryNameZh: leastExplored.countryNameZh,
      autoExpanded: false,
      reason: `继续深挖目标市场 ${leastExplored.countryNameZh} 的下一轮增量切片`,
    };
  }

  // 4. 清单为空且未开启全球滚动：兜底参考 AI 推荐中未被排除的首选国（兼容旧企业冷启动）
  const oppRecs = await repo.listWorkspaceRecords(p, companyId, AI_MARKET_OPPORTUNITIES_KIND).catch(() => []);
  const fallbackAi = oppRecs
    .flatMap((r) => (Array.isArray(r.data['recommendedMarkets']) ? (r.data['recommendedMarkets'] as Array<{ countryCode?: string }>) : []))
    .map((m) => (typeof m.countryCode === 'string' ? m.countryCode.trim().toUpperCase() : ''))
    .find((cc) => cc && cc !== 'CN' && GEO_BY_CODE.has(cc) && !excludedSet.has(cc) && !pausedSet.has(cc));
  if (fallbackAi) {
    const place = GEO_BY_CODE.get(fallbackAi)!;
    return {
      countryCode: fallbackAi,
      countryNameZh: place.name,
      autoExpanded: false,
      reason: `按 AI 优先推荐市场冷启动推进 ${place.name} 勘探`,
    };
  }

  return null;
}
