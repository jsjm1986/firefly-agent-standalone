import { profileReadiness } from './profile-readiness.js';
import { createHash } from 'node:crypto';
import { countriesInScope, directory, glassInsulatorArchiveScope, buyerTypeMatches } from '@firefly/domain';
import { z } from 'zod';
import { AppError, type Principal } from '@firefly/shared';
import { loadBusinessClaims, marketFactsFingerprint, normalizedFactText } from '../db/profile-facts.js';
import type { MarketAnalysis, Repository } from '../db/types.js';
import { marketBlocks, syncReportSelectionToPortfolio } from './global-market-portfolio.js';

export const scopeText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
export const scopeList = (value: unknown): string[] => (Array.isArray(value) ? value.map(scopeText).filter(Boolean) : []);
export const requiredSignalsSchema = z.array(z.string().trim().min(1).max(200)).max(20);
export const buyerSegmentsSchema = z.array(z.string().trim().min(1).max(150)).max(20);

const marketNames = z.array(z.string().trim().min(1).max(100)).max(30);
export const marketResearchScope = z.looseObject({
  providerId: z.string().max(32).optional(),
  recheckSourcesOnly: z.boolean().optional().describe('仅联网回读已有采购原文及公开采购接口，不调用模型搜索。需已有同产品同国家原文。'),
  product: z
    .string()
    .max(200)
    .optional()
    .describe('使用 enterprise_brief.products 中原样的 name。用途放入 applications，不要把说明拼入名称。'),
  hsCode: z
    .string()
    .optional()
    .transform((raw) => {
      if (raw === undefined) return undefined;
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      const digits = trimmed.replace(/[^0-9]/g, '');
      if (digits.length >= 6 && digits.length <= 10) return digits.slice(0, 6);
      return trimmed;
    })
    .refine((val) => val === undefined || /^\d{6}$/.test(val), '请输入六位 HS 税号'),
  sourceMode: z.enum(['official', 'archive', 'live', 'procurement']).optional(),
  studyPeriod: z.string().max(40).optional(),
  countries: marketNames.optional().describe('限定市场的国家/地区，优先使用两位代码，例如 ["BR"]。也接受目录中的中文或英文国名。'),
  countryCodes: marketNames.optional().describe('兼容旧调用的国家/地区列表，优先填写 countries。'),
  countryCode: z.string().trim().min(1).max(100).optional().describe('兼容单个国家/地区，优先填写 countries。'),
  regions: z.array(z.string()).max(12).optional(),
  buyerSegments: buyerSegmentsSchema.optional().describe('只填客户类型，例如制造工厂。具体企业名放在 requiredSignals。'),
  requiredSignals: requiredSignalsSchema.optional(),
  cpvCode: z
    .string()
    .regex(/^\d{8}$/)
    .optional(),
  procurementKeyword: z.string().trim().min(1).max(128).optional(),
  procurementKeywords: z
    .record(z.string().regex(/^[A-Z]{2}$/), z.string().trim().min(2).max(128))
    .optional()
    .describe('每国只写一个当地语言的简短产品词，不能拼入企业、岗位、渠道或查询指令。'),
  applications: z.array(z.string()).max(20).optional(),
  strategy: z.enum(['FOCUS', 'ICP', 'BROAD']).optional(),
});

// 只拆分明确的「已知产品名：场景」。未知型号和多产品不做相似度猜测，审批人可核对拆分后的用途。
export function alignMarketProduct(scope: z.output<typeof marketResearchScope>, products: string[]) {
  const raw = scope.product?.trim();
  const names = new Map(products.map((name) => [normalizedFactText(name), name]));
  if (!raw) return products.length === 1 ? { ...scope, product: products[0]! } : scope;
  const exact = names.get(normalizedFactText(raw));
  if (exact) return { ...scope, product: exact };
  const pieces = raw.match(/^([^:：]+)[:：]\s*(.+)$/u);
  const product = pieces?.[1] && names.get(normalizedFactText(pieces[1]));
  const detail = pieces?.[2]?.trim();
  if (!product || !detail || products.some((name) => normalizedFactText(detail).includes(normalizedFactText(name)))) return scope;
  const applications = combineSearchTerms(scope.applications, [detail]);
  return applications.length > 20 ? scope : { ...scope, product, applications };
}

export function normalizeMarketCountries(...groups: Array<string[] | undefined>): string[] | undefined {
  const scopes = groups
    .filter((values): values is string[] => Boolean(values?.length))
    .map(
      (values) =>
        new Set(
          values.map((name) => {
            const query = name.normalize('NFKC').trim().toLowerCase();
            const place = directory.find(({ code, name, en }) => [code, name, en].some((value) => value.toLowerCase() === query));
            if (!place) throw new AppError(422, 'COUNTRY_UNKNOWN', '请选择目录中的国家或地区');
            return place.code;
          }),
        ),
    );
  const [primary, ...aliases] = scopes;
  if (!primary) return undefined;
  if (aliases.some((alias) => alias.size !== primary.size || [...alias].some((code) => !primary.has(code)))) {
    throw new AppError(422, 'MARKET_COUNTRY_SCOPE_CONFLICT', '同一次研究指定了不同的国家范围，请确认目标市场');
  }
  return [...primary];
}

export function combineSearchTerms(...groups: unknown[]): string[] {
  return [...new Map(groups.flatMap(scopeList).map((term) => [normalizedFactText(term), term])).values()];
}

const normal = (value: unknown) => normalizedFactText(scopeText(value));
const maxReportAgeMs = 90 * 86_400_000;

export function reportIsCurrent(report: MarketAnalysis, fingerprint: string): boolean {
  const prior = scopeText(report.scope['factFingerprint']);
  return report.status === 'COMPLETED' && Date.now() - Date.parse(report.createdAt) <= maxReportAgeMs && (!prior || prior === fingerprint);
}

export function reportCountries(report: MarketAnalysis): Set<string> {
  const explicit = countriesInScope(report.scope);
  if (explicit) return explicit;
  const rows = report.analysis['priorityCountries'];
  return new Set(
    Array.isArray(rows)
      ? rows.flatMap((row) => {
          if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
          const code = scopeText(row['countryCode']).toUpperCase();
          return code ? [code] : [];
        })
      : [],
  );
}

const needsSellerEvidence = (report: MarketAnalysis) => !['simulated', 'curated-demo'].includes(report.modelMode);
const productRequired = () => new AppError(409, 'MARKET_PRODUCT_EVIDENCE_REQUIRED', '请补齐本产品及用途的证据，再启动正式买家匹配');

async function currentReportBasis(repository: Repository, p: Principal, companyId: string, report: MarketAnalysis, active = true) {
  const product = scopeText(report.scope['product']);
  if (report.modelMode === 'archived-public' && !glassInsulatorArchiveScope({ product, hsCode: scopeText(report.scope['hsCode']) })) {
    throw new AppError(409, 'ARCHIVE_PRODUCT', '这份归档仅适用玻璃制绝缘子，请按本产品重新研究');
  }
  const facts = await loadBusinessClaims(repository, p, companyId, product || undefined, 'working');
  const fingerprint = marketFactsFingerprint(facts);
  if (!reportIsCurrent(report, fingerprint)) {
    throw new AppError(409, 'MARKET_ANALYSIS_STALE', '报告时效或产品依据已变化，请更新研究后重新选择市场');
  }
  if (active && needsSellerEvidence(report)) {
    const ready = profileReadiness(facts, product);
    if (!ready.hasProduct || !ready.hasUse) throw productRequired();
  }
  return { product, fingerprint };
}

export async function saveMarketSelection(
  repository: Repository,
  p: Principal,
  companyId: string,
  report: MarketAnalysis,
  selection: {
    countryCodes: string[];
    reportVersion?: number | undefined;
    state: 'ACTIVE' | 'PAUSED';
    hsCode?: string | undefined;
    buyerSegments?: string[] | undefined;
    requiredSignals?: string[] | undefined;
  },
) {
  if (selection.reportVersion !== undefined && report.version !== selection.reportVersion) {
    throw new AppError(409, 'TARGET_CHANGED', '市场研究版本已变化，请重新打开报告');
  }
  const codes = [...new Set(selection.countryCodes.map((code) => code.trim().toUpperCase()))];
  if (!codes.length) throw new AppError(400, 'VALIDATION_ERROR', '请选择至少一个目标市场');
  if (codes.some((code) => !directory.some((place) => place.code === code))) {
    throw new AppError(422, 'COUNTRY_UNKNOWN', '请选择目录中的国家或地区');
  }
  const allowed = reportCountries(report);
  if (codes.some((code) => !allowed.has(code))) {
    throw new AppError(422, 'COUNTRY_OUTSIDE_REPORT', '所选国家超出报告范围');
  }
  const { product, fingerprint } = await currentReportBasis(repository, p, companyId, report, selection.state === 'ACTIVE');
  if (selection.state === 'ACTIVE') {
    const blocked = await marketBlocks(repository, p, companyId);
    for (const code of codes) {
      if (blocked.has(code)) throw new AppError(409, 'MARKET_BLOCKED', '国家已暂停或排除，请先核对全球市场设置');
      const blocker = marketMatchBlocker(report, code);
      if (blocker) throw new AppError(blocker.statusCode, blocker.code, code + ' · ' + blocker.message);
    }
  }
  const hsCode = scopeText(report.scope['hsCode']) || selection.hsCode || '';
  const reportSegments = scopeList(report.scope['buyerSegments']);
  const selectedSegments = scopeList(selection.buyerSegments);
  if (reportSegments.length && selectedSegments.some((segment) => !reportSegments.some((item) => buyerTypeMatches(item, segment)))) {
    throw new AppError(422, 'BUYER_SEGMENT_OUTSIDE_REPORT', '买家类型超出报告范围，请先调整市场研究或从已有类型中选择');
  }
  const existing = await repository.listWorkspaceRecords(p, companyId, 'TARGET_MARKET');
  const scopedSelections = new Map(
    existing.filter((record) => record.data['reportId'] === report.id).map((record) => [record.recordKey, record.data]),
  );
  // 跨报告版本续选同一国家时，保留用户之前核定过的买家细分与采购信号，避免重跑市场研究后被静默清空
  const anyVersionSelections = new Map(existing.map((record) => [record.recordKey, record.data]));
  const records = [];
  for (const countryCode of codes) {
    const key = createHash('sha256')
      .update(JSON.stringify([countryCode, product.normalize('NFKC').toLowerCase() || '企业产品', hsCode]))
      .digest('hex');
    const sameVersionPrev = scopedSelections.get(key);
    const previous = sameVersionPrev ?? anyVersionSelections.get(key);
    const requiredSignals = combineSearchTerms(report.scope['requiredSignals'], previous?.['requiredSignals'], selection.requiredSignals);
    const buyerSegments = selectedSegments.length
      ? selectedSegments
      : scopeList(sameVersionPrev?.['buyerSegments'] ?? (reportSegments.length ? reportSegments : previous?.['buyerSegments']));
    records.push(
      await repository.updateWorkspaceRecord(p, companyId, 'TARGET_MARKET', key, {
        countryCode,
        reportId: report.id,
        reportVersion: report.version,
        product,
        hsCode,
        buyerSegments,
        ...(requiredSignals.length ? { requiredSignals } : {}),
        applications: scopeList(report.scope['applications']),
        state: selection.state,
        factFingerprint: fingerprint,
        confirmedBy: p.userId,
        confirmedAt: new Date().toISOString(),
      }),
    );
  }
  await syncReportSelectionToPortfolio(repository, p, companyId, codes, selection.state).catch(() => undefined);
  return { records, countryCodes: codes };
}

export function marketMatchBlocker(report: MarketAnalysis, countryCode: string): AppError | undefined {
  const readiness = report.scope['informationReadiness'];
  if (
    readiness &&
    typeof readiness === 'object' &&
    !Array.isArray(readiness) &&
    (readiness as Record<string, unknown>)['state'] === 'EXPLORATORY' &&
    needsSellerEvidence(report)
  ) {
    return productRequired();
  }
  const priority = report.analysis['priorityCountries'];
  const proof = report.analysis['categoryMarkets'];
  const category =
    Array.isArray(proof) &&
    proof.some(
      (item) =>
        item?.countryCode === countryCode &&
        item.hsCode === report.scope['hsCode'] &&
        item.count > 0 &&
        Date.parse(item.verifiedAt) <= Date.now() &&
        Date.parse(item.latestPeriod) >= Date.now() - 1096 * 86400000,
    );
  const knownProcurement = category || scopeList(report.analysis['publicProcurementMarkets']).includes(countryCode);
  if (
    !knownProcurement &&
    report.modelMode === 'official-statistics' &&
    Array.isArray(priority) &&
    !priority.some(
      (row) =>
        row && typeof row === 'object' && !Array.isArray(row) && row['countryCode'] === countryCode && typeof row['amount'] === 'number',
    )
  ) {
    return new AppError(409, 'MARKET_SOURCE_REQUIRED', '该市场缺少适用口径的进口记录，请补充市场来源后继续');
  }
  if (
    !knownProcurement &&
    ['live', 'public-procurement'].includes(report.modelMode) &&
    (report.analysis['sourceStatus'] === 'TO_CONFIRM' ||
      (Array.isArray(priority) &&
        priority.some((row) => row && typeof row === 'object' && !Array.isArray(row) && typeof row['evidenceStatus'] === 'string') &&
        !priority.some(
          (row) =>
            row &&
            typeof row === 'object' &&
            !Array.isArray(row) &&
            row['countryCode'] === countryCode &&
            row['evidenceStatus'] === 'SOURCE_CHECKED',
        )))
  ) {
    return new AppError(409, 'MARKET_SOURCE_REQUIRED', '该市场的相关原文仍待核对，补充来源后可开始匹配');
  }
  return undefined;
}

export async function matchingTarget(
  repository: Repository,
  p: Principal,
  companyId: string,
  input: {
    id?: string | undefined;
    reportId?: string | undefined;
    countries?: string[] | undefined;
    product?: unknown;
    hsCode?: unknown;
    buyerSegments?: unknown;
    applications?: unknown;
  },
) {
  const records = await repository.listWorkspaceRecords(p, companyId, 'TARGET_MARKET');
  const countries = [...new Set(input.countries?.map((code) => code.trim().toUpperCase()) ?? [])];
  if (countries.length > 1) throw new AppError(422, 'MATCH_ONE_TARGET', '每批买家匹配只能使用一个已选市场');
  const inScope = records.filter(
    ({ data }) =>
      data['state'] === 'ACTIVE' &&
      (!input.reportId || data['reportId'] === input.reportId) &&
      (!countries.length || data['countryCode'] === countries[0]) &&
      (!normal(input.product) || normal(data['product']) === normal(input.product)),
  );
  const target = input.id ? records.find(({ id }) => id === input.id) : inScope.length === 1 ? inScope[0] : undefined;
  if (!target) {
    if (input.id) throw new AppError(404, 'TARGET_MARKET_NOT_FOUND', '目标市场不存在');
    if (inScope.length > 1) throw new AppError(409, 'TARGET_MARKET_AMBIGUOUS', '请选择本次匹配使用的产品和目标市场');
    throw new AppError(409, 'TARGET_MARKET_REQUIRED', '请先在市场报告中选定产品和国家，再开始买家匹配');
  }
  if (input.id && countries.length && countries[0] !== target.data['countryCode']) {
    throw new AppError(422, 'COUNTRY_OUTSIDE_REPORT', '所选国家超出研究版本或已选目标的范围');
  }
  if (!inScope.includes(target)) throw new AppError(409, 'TARGET_CHANGED', '目标市场或研究版本已变更，或与本次产品不一致，请重新选择');
  const reportId = scopeText(target.data['reportId']);
  const countryCode = scopeText(target.data['countryCode']);
  if ((await marketBlocks(repository, p, companyId)).has(countryCode))
    throw new AppError(409, 'MARKET_BLOCKED', '国家已暂停或排除，请先核对全球市场设置');
  const report = reportId ? await repository.getMarketAnalysis(p, companyId, reportId) : null;
  if (!report || report.version !== target.data['reportVersion'] || !reportCountries(report).has(countryCode)) {
    throw new AppError(409, 'TARGET_CHANGED', '目标市场缺少可核对的报告版本，请重新选择');
  }
  const blocker = marketMatchBlocker(report, countryCode);
  if (blocker) throw blocker;
  const { product, fingerprint } = await currentReportBasis(repository, p, companyId, report);
  const hsCode = scopeText(target.data['hsCode']);
  const buyerSegments = scopeList(target.data['buyerSegments']);
  const applications = scopeList(target.data['applications'] ?? report.scope['applications']);
  const buyerTypesWithin = (requested: unknown, allowed: string[]) =>
    scopeList(requested).every((value) => allowed.some((item) => buyerTypeMatches(item, value)));
  const within = (requested: unknown, allowed: string[]) =>
    scopeList(requested).every((value) => allowed.some((item) => normal(item) === normal(value)));
  if (
    !product ||
    normal(product) !== normal(target.data['product']) ||
    (normal(report.scope['hsCode']) && normal(report.scope['hsCode']) !== normal(hsCode)) ||
    (normal(input.hsCode) && normal(input.hsCode) !== normal(hsCode)) ||
    (scopeList(report.scope['buyerSegments']).length > 0 && !buyerTypesWithin(buyerSegments, scopeList(report.scope['buyerSegments']))) ||
    !within(applications, scopeList(report.scope['applications'])) ||
    (buyerSegments.length > 0 && !buyerTypesWithin(input.buyerSegments, buyerSegments)) ||
    !within(input.applications, applications) ||
    (target.data['factFingerprint'] && target.data['factFingerprint'] !== fingerprint)
  ) {
    throw new AppError(409, 'TARGET_CHANGED', '产品、采购场景或事实依据已变化，请重新选择目标市场');
  }
  const requiredSignals = combineSearchTerms(report.scope['requiredSignals'], target.data['requiredSignals']);
  return { target, report, countryCode, product, hsCode, buyerSegments, applications, requiredSignals, fingerprint };
}
