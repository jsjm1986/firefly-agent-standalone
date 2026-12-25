/**
 * 跨档案冲突自动体检（detectAiDossierConflicts）与半自动/全自动就绪度评估引擎（evaluateFullAutoReadiness）：
 * - 当企业资料、产品 AI 说明书、分国打法、企业邮箱尚未齐备，或存在严重跨档案冲突 / 出口管制红线时，
 *   系统明确引导采用「半自动 · 人工批示放行」并指出缺口；
 * - 当资料信息足够且所有硬门槛就绪时，开放并提示一键切换「全自动托管」，同时明确永远保留人工拍板的红线兜底。
 */
import type { AiDossierConflict, FullAutoReadiness, FullAutoReadinessItem, Principal } from '@firefly/shared';
import type { Repository } from '../db/types.js';
import { enterpriseBrief } from './enterprise-brief.js';
import { listProductAiSpecs } from './product-ai-spec.js';
import { listMarketAiPlaybooks } from './market-ai-playbook.js';
import { getCompanyAiProfile } from './company-ai-profile.js';
import { getCompanyMemory } from './company-memory.js';
import { getAssessmentAiDirectives } from './assessment-ai-directives.js';
import { getGlobalMarketPortfolio } from './global-market-portfolio.js';
import { BUYER_AI_BRIEF_KIND } from './buyer-ai-brief.js';
import { loadStoredSmtpMailbox } from '../mail/smtp-imap.js';

const CATALOG_KIND = 'PRICE_CATALOG';
const CATALOG_KEY = 'items';

const extractCertTokens = (text: string): string[] => {
  const matches =
    text.match(
      /\b(?:IEC\s*\d{4,5}(?:-\d+)?|ISO\s*\d{4,5}(?::\d{4})?|CE|UL|FDA|ROHS|REACH|CBAM|SIRIM|SNI|ASME|API\s*\d+|ASTM|ANSI|BS\s*\d+|EN\s*\d+)\b/gi,
    ) ?? [];
  return [...new Set(matches.map((m) => m.replace(/\s+/g, ' ').trim().toUpperCase()))];
};

const extractCountryExclusionsFromMemory = (texts: string[]): string[] => {
  const out: string[] = [];
  const countries = [
    '越南',
    '马来西亚',
    '印尼',
    '印度尼西亚',
    '泰国',
    '菲律宾',
    '印度',
    '美国',
    '欧盟',
    '德国',
    '巴西',
    '沙特',
    '阿联酋',
    '俄罗斯',
    '伊朗',
  ];
  for (const text of texts) {
    for (const c of countries) {
      if (new RegExp(`(?:暂不|不做|不参与|排除|放弃|避开)[^，。；]{0,12}${c}`).test(text)) {
        out.push(c);
      }
    }
  }
  return [...new Set(out)];
};

const extractIncotermPreference = (texts: string[]): string | null => {
  for (const text of texts) {
    const m = text.match(/(?:统一|一律|只报|默认)[^，。；]{0,8}\b(FOB|EXW|CIF|CFR|FCA|DDP)\b/i);
    if (m?.[1]) return m[1].toUpperCase();
  }
  return null;
};

/** 扫描 6 套 AI 作业档案，识别互相打架的规则冲突，供界面预警与对话一键定调。 */
export async function detectAiDossierConflicts(repo: Repository, principal: Principal, companyId: string): Promise<AiDossierConflict[]> {
  const [companyProf, specRes, pbRes, memory, directives, buyerBriefRecs, customers] = await Promise.all([
    getCompanyAiProfile(repo, principal, companyId).catch(() => null),
    listProductAiSpecs(repo, principal, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
    listMarketAiPlaybooks(repo, principal, companyId).catch(() => ({ playbooks: [], activeTargets: [] })),
    getCompanyMemory(repo, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
    getAssessmentAiDirectives(repo, principal, companyId).catch(() => null),
    repo.listWorkspaceRecords(principal, companyId, BUYER_AI_BRIEF_KIND).catch(() => []),
    repo.listCustomers(principal, companyId).catch(() => []),
  ]);

  const conflicts: AiDossierConflict[] = [];

  // 1) 外贸评估合规红线拦截（高危）
  if (directives?.complianceGate.enforceApprovalMode) {
    conflicts.push({
      id: 'compliance-redline',
      severity: 'HIGH',
      code: 'COMPLIANCE_REDLINE_ACTIVE',
      title: '外贸评估合规红线生效，已强制禁止全自动直发',
      detail: directives.complianceGate.note,
      fixRoute: `/assessment?company=${encodeURIComponent(companyId)}`,
      fixPrompt: '帮我核查一下外贸评估里的合规红线，确认是否需要保持强制人工批示',
    });
  }

  // 2) 企业画像「仅内部敏感事实」vs「产品说明书/分国打法要求对外引用」冲突（高危）
  // 排除「主营产品/应用场景」定义类已核准事实（如产品型号中自带 API 608 / ISO 5211 / ASTM 等标准号），避免把正常产品名误报为敏感证书冲突
  if (companyProf) {
    const isProductNamingCategory = (cat: string) =>
      /^(?:core_product|application|主营产品|核心产品|产品|应用场景|用途)$/i.test(cat.trim());
    const sensitiveClaims = companyProf.claims.filter(
      (c) => c.status === 'APPROVED' && c.sensitive && !isProductNamingCategory(c.category),
    );
    const externalUsageCorpus = [
      ...specRes.specs.flatMap((s) => [
        s.aiDefinition,
        ...s.proofAndRedlines.verifiedProofs.map((p) => `${p.label} ${p.detail}`),
        ...s.dynamicSpecs.filter((d) => d.verifiable && !d.aiUsage.includes('INTERNAL_ONLY')).map((d) => `${d.label} ${d.value}`),
      ]),
      ...pbRes.playbooks.flatMap((pb) => [pb.entryStrategy, ...pb.complianceGates.map((g) => g.standard)]),
    ].join('\n');
    const externalCertTokens = new Set(extractCertTokens(externalUsageCorpus));

    for (const claim of sensitiveClaims) {
      const tokens = extractCertTokens(claim.claimText);
      const hit = tokens.find(
        (tok) => externalCertTokens.has(tok) || [...externalCertTokens].some((et) => et.startsWith(tok) || tok.startsWith(et)),
      );
      if (hit) {
        conflicts.push({
          id: `sensitive-vs-external-${claim.id}`,
          severity: 'HIGH',
          code: 'SENSITIVE_FACT_CONFLICT',
          title: `「${hit}」权限打架：画像标为仅内部，但产品/市场打法要对外引用`,
          detail: `企业事实「${claim.claimText.slice(0, 60)}」当前标为「仅内部参考」，但 AI 产品说明书或分国打法中引用了 ${hit} 用于对外沟通/预审。请定调：是否允许对外引用？`,
          fixRoute: `/library?company=${encodeURIComponent(companyId)}&tab=profile`,
          fixPrompt: `帮我定调冲突：企业事实里的「${hit}」是允许对外引用（注明实际范围），还是继续限内部并从对外打法中去掉？`,
        });
      }
    }
  }

  // 3) 评估优先区域 vs 长期记忆明确排除的国家（中危）
  const memTexts = memory.items.map((i) => i.content);
  const excludedCountries = extractCountryExclusionsFromMemory(memTexts);
  if (directives && excludedCountries.length > 0) {
    const priorityText = directives.marketSteering.priorityRegions.join('、');
    const overlapping = excludedCountries.filter((c) => priorityText.includes(c));
    if (overlapping.length > 0) {
      conflicts.push({
        id: `region-pref-${overlapping.join('-')}`,
        severity: 'MEDIUM',
        code: 'REGION_PREFERENCE_CONFLICT',
        title: `目标区域冲突：评估优先区域含「${overlapping.join('、')}」，但长期记忆已排除`,
        detail: `外贸评估护栏当前优先拓展区域写着「${priorityText}」，但企业长期经营记忆已明确暂不做「${overlapping.join('、')}」。建议同步收口，避免选国导向打架。`,
        fixRoute: `/assessment?company=${encodeURIComponent(companyId)}`,
        fixPrompt: `把外贸评估执行护栏里的优先拓展区域去掉「${overlapping.join('、')}」，只保留我们重点开发的市场`,
      });
    }
  }

  // 4) 单客报价条款覆盖 vs 企业全局锁定条款冲突（中危提示）
  const globalIncoterm = extractIncotermPreference(memTexts);
  if (globalIncoterm && buyerBriefRecs.length > 0) {
    const customerMap = new Map(customers.map((c) => [c.id, c.legalName]));
    for (const rec of buyerBriefRecs) {
      const po = rec.data['pricingOverride'] as Record<string, unknown> | undefined;
      const buyerTerm = typeof po?.['incoterm'] === 'string' ? po['incoterm'].trim().toUpperCase().split('/')[0] : '';
      if (buyerTerm && buyerTerm !== globalIncoterm) {
        const name = customerMap.get(rec.recordKey) ?? String(rec.data['legalName'] ?? '客户');
        conflicts.push({
          id: `buyer-term-${rec.recordKey}`,
          severity: 'MEDIUM',
          code: 'BUYER_TERM_CONFLICT',
          title: `单客条款差异：「${name}」覆盖为 ${buyerTerm}（全局锁定 ${globalIncoterm}）`,
          detail: `企业全局记忆约定报价统一用 ${globalIncoterm}，但「${name}」单客档案覆盖了 ${buyerTerm}。如属该客专属特批可保留，否则建议统一口径。`,
          fixRoute: `/portfolio?company=${encodeURIComponent(companyId)}`,
          fixPrompt: `确认一下「${name}」的 ${buyerTerm} 条款是专属例外还是改回全局 ${globalIncoterm}`,
        });
      }
    }
  }

  return conflicts.slice(0, 8);
}

/** 评估企业当前是否具备开启「全自动托管」的完整资料与护栏条件，生成透明可读的体检清单。 */
export async function evaluateFullAutoReadiness(repo: Repository, principal: Principal, companyId: string): Promise<FullAutoReadiness> {
  const [brief, specRes, pbRes, directives, conflicts, smtp, zoho, catalogRecs, frontierRecs, oppRecs, marketPortfolio] = await Promise.all(
    [
      enterpriseBrief(repo, principal, companyId),
      listProductAiSpecs(repo, principal, companyId).catch(() => ({ specs: [], companyName: '', industry: '' })),
      listMarketAiPlaybooks(repo, principal, companyId).catch(() => ({ playbooks: [], activeTargets: [] })),
      getAssessmentAiDirectives(repo, principal, companyId).catch(() => null),
      detectAiDossierConflicts(repo, principal, companyId),
      loadStoredSmtpMailbox(repo, principal, companyId).catch(() => null),
      repo.getEmailConnection(principal, companyId).catch(() => null),
      repo.listWorkspaceRecords(principal, companyId, CATALOG_KIND, CATALOG_KEY).catch(() => []),
      repo.listWorkspaceRecords(principal, companyId, 'DISCOVERY_FRONTIER').catch(() => []),
      repo.listWorkspaceRecords(principal, companyId, 'AI_MARKET_OPPORTUNITIES').catch(() => []),
      getGlobalMarketPortfolio(repo, principal, companyId).catch(() => null),
    ],
  );

  const catalogItems = Array.isArray(catalogRecs[0]?.data?.['items']) ? (catalogRecs[0]!.data['items'] as unknown[]) : [];
  const hasReadyProduct = brief.products.some((p) => p.ready) && brief.confirmedCount >= 2;
  const bestSpecScore = specRes.specs.reduce((max, s) => Math.max(max, s.readiness.score), 0);
  const specNeedsMarket = specRes.specs.some(
    (s) =>
      s.readiness.score >= 70 &&
      brief.products.some((row) => row.ready && row.name.toLowerCase().trim() === s.productName.trim().toLowerCase()),
  );
  const compiledSpecCount = specRes.specs.filter(
    (s) =>
      s.readiness.score >= 70 &&
      brief.markets.some((m) => m.selected && m.product.trim().toLowerCase() === s.productName.trim().toLowerCase()) &&
      brief.products.some((row) => row.ready && row.name.toLowerCase().trim() === s.productName.trim().toLowerCase()),
  ).length;
  const activePlaybooks = pbRes.playbooks.filter((p) => p.targetState === 'ACTIVE');
  const portfolioActive = (marketPortfolio?.entries ?? []).filter((e) => e.status === 'ACTIVE');
  const portfolioGlobalAuto = marketPortfolio?.rolloutMode === 'GLOBAL_AUTO';
  const activeFrontiers = frontierRecs
    .map((r) => r.data as { countryNameZh?: string; countryCode?: string; totalRounds?: number; aiBlueprint?: unknown })
    .filter((f) => Boolean(f.countryCode && ((f.totalRounds ?? 0) > 0 || f.aiBlueprint)));
  const aiRecommendedMarkets = oppRecs.flatMap((r) =>
    Array.isArray(r.data['recommendedMarkets'])
      ? (r.data['recommendedMarkets'] as Array<{ countryNameZh?: string; countryCode?: string }>)
      : [],
  );
  const marketTargetReady =
    portfolioActive.length > 0 || portfolioGlobalAuto || activePlaybooks.length > 0 || brief.markets.some((m) => m.selected);
  const mailOk = Boolean(
    (zoho && zoho.status === 'CONNECTED') || (smtp && smtp.enabled && smtp.status === 'READY' && smtp.lastTestedAt && !smtp.circuitOpen),
  );
  const highConflicts = conflicts.filter((c) => c.severity === 'HIGH');
  const complianceClear = !directives?.complianceGate.enforceApprovalMode && highConflicts.length === 0;
  const priceCatalogReady = brief.products.some((p) => p.readiness?.quotation);

  const checks: FullAutoReadinessItem[] = [
    {
      key: 'profile_ready',
      label: '企业画像与主营产品核准',
      passed: hasReadyProduct,
      requiredForFullAuto: true,
      summary: hasReadyProduct
        ? `已核准 ${brief.confirmedCount} 条可查事实，${brief.products.filter((p) => p.ready).length} 条产品线可研究`
        : '需至少核准 1 条主营产品与应用场景事实（建议一键核对资料）',
      fixRoute: `/library?company=${encodeURIComponent(companyId)}&tab=profile`,
      fixLabel: '核对企业画像',
    },
    {
      key: 'product_specs_ready',
      label: '给 AI 用的产品作业说明书',
      passed: compiledSpecCount > 0,
      requiredForFullAuto: true,
      summary:
        compiledSpecCount > 0
          ? `已就绪 ${compiledSpecCount} 条已选定市场的产品 AI 说明书（最高就绪度 ${bestSpecScore}/100）`
          : specNeedsMarket
            ? '已有产品说明书，请为同一产品补查或更新市场依据，再确认允许开发的国家。'
            : `当前最高就绪度 ${bestSpecScore}/100，需先编译产品 AI 说明书（≥70 分，含防偏词与红线）`,
      fixRoute:
        specNeedsMarket && !compiledSpecCount
          ? `/market?company=${encodeURIComponent(companyId)}`
          : `/library?company=${encodeURIComponent(companyId)}&tab=specs`,
      fixLabel: specNeedsMarket && !compiledSpecCount ? '核对产品与市场' : '编译产品说明书',
    },
    {
      key: 'target_market_ready',
      label: '目标出口国与分国 AI 打法',
      passed: marketTargetReady,
      requiredForFullAuto: true,
      summary: portfolioGlobalAuto
        ? portfolioActive.length > 0
          ? `已开启全球自动滚动拓展（当前重点 ${portfolioActive.length} 国：${portfolioActive
              .slice(0, 3)
              .map((e) => e.countryNameZh)
              .join('、')}，饱和后自动扩圈）`
          : '已开启全球自动滚动拓展（面向全球按需求梯队自动选国与拓客）'
        : portfolioActive.length > 0
          ? `已选定 ${portfolioActive.length} 个主攻国家（${portfolioActive
              .slice(0, 4)
              .map((e) => e.countryNameZh)
              .join('、')}${portfolioActive.length > 4 ? ' 等' : ''}）`
          : activePlaybooks.length > 0
            ? `已选定 ${activePlaybooks.length} 个主攻国家（${activePlaybooks
                .slice(0, 3)
                .map((p) => p.countryName)
                .join('、')}）`
            : brief.markets.some((m) => m.selected)
              ? '已确认目标市场 ' +
                brief.markets
                  .filter((m) => m.selected)
                  .map((m) => m.country)
                  .slice(0, 3)
                  .join('、')
              : activeFrontiers.length > 0
                ? `已建立 ${activeFrontiers.length} 个 AI 需求勘探图谱（${activeFrontiers
                    .slice(0, 3)
                    .map((f) => f.countryNameZh || f.countryCode)
                    .join('、')}）`
                : aiRecommendedMarkets.length > 0
                  ? `已生成 AI 跨行业推荐出口国（${aiRecommendedMarkets
                      .slice(0, 3)
                      .map((m) => m.countryNameZh || m.countryCode)
                      .join('、')}）`
                  : '尚未选定目标出口国或开启全球滚动拓展，可在全球市场页从 249 国自由添加或一键采纳 AI 推荐',
      fixRoute: `/market?company=${encodeURIComponent(companyId)}`,
      fixLabel: '选定目标市场',
    },
    {
      key: 'mail_ready',
      label: '企业收发邮箱接通且状态健康',
      passed: mailOk,
      requiredForFullAuto: true,
      summary: mailOk
        ? zoho?.status === 'CONNECTED'
          ? '已接通 Zoho 企业邮箱，状态健康'
          : `已接通企业邮箱（${smtp?.senderEmail}），未触发自动停发`
        : smtp?.circuitOpen
          ? `发信邮箱已触发自动停发（${smtp.circuitReason ?? '请核查'}）`
          : '请绑定邮箱并通过连接测试，修改配置后需重新测试',
      fixRoute: `/settings?tab=mail&company=${encodeURIComponent(companyId)}`,
      fixLabel: '配置企业邮箱',
    },
    {
      key: 'compliance_clear',
      label: '无高危合规红线与严重档案冲突',
      passed: complianceClear,
      requiredForFullAuto: true,
      summary: complianceClear
        ? conflicts.length > 0
          ? `无高危阻断（另有 ${conflicts.length} 条一般口径差异建议核对）`
          : '全部 6 套 AI 档案口径一致，无合规红线阻断'
        : `存在 ${highConflicts.length} 项高危冲突/合规红线，须先定调后才可开启全自动`,
      fixRoute: highConflicts[0]?.fixRoute ?? `/library?company=${encodeURIComponent(companyId)}&tab=profile`,
      fixLabel: '处理高危冲突',
    },
    {
      key: 'price_catalog_ready',
      label: '产品出厂底价表（询盘自动试算）',
      passed: priceCatalogReady,
      requiredForFullAuto: false,
      summary: priceCatalogReady
        ? `已录入 ${catalogItems.length} 项产品底价，收到询盘可自动预填报价试算`
        : '建议录入出厂底价（未录时收到询盘会自动转人工确认，不会瞎报价）',
      fixRoute: `/quotation?view=catalog&company=${encodeURIComponent(companyId)}`,
      fixLabel: '录入底价表',
    },
  ];

  const weights: Record<FullAutoReadinessItem['key'], number> = {
    profile_ready: 20,
    product_specs_ready: 20,
    target_market_ready: 20,
    mail_ready: 20,
    compliance_clear: 10,
    price_catalog_ready: 10,
  };
  const score = checks.reduce((acc, item) => acc + (item.passed ? weights[item.key] : 0), 0);
  const missingHard = checks.filter((c) => c.requiredForFullAuto && !c.passed);
  const eligibleForFullAuto = missingHard.length === 0;
  const recommendedMode: FullAutoReadiness['recommendedMode'] =
    eligibleForFullAuto && priceCatalogReady && conflicts.length === 0 ? 'L3_FULL_AUTO' : 'L1_DRAFT_REVIEW';

  const headline = !eligibleForFullAuto
    ? `当前建议先用「我批了才发（L1）」：还差 ${missingHard.length} 项核心条件（${missingHard.map((m) => m.label).join('、')}）齐备后即可解锁全自动（L3）。`
    : conflicts.length > 0
      ? `核心资料已齐备，可开启「全自动（L3）」；建议顺手定调下方 ${conflicts.length} 条口径提示，让自动拟稿更精准。`
      : !priceCatalogReady
        ? '核心资料已齐备，可一键开启「全自动（L3）」（建议顺手录入出厂底价表，以便收到询盘时自动算价）。'
        : '全部资料、AI 作业说明书、分国打法与发信邮箱均已齐备，可一键切换「全自动（L3）」。';

  return {
    score,
    eligibleForFullAuto,
    recommendedMode,
    headline,
    modeComparison: {
      semiAutoSummary:
        '半自动（人工批示）：AI 后台自动找买家、补邮箱、收信分诊并写好开发信与报价草稿，汇总到「今日批示包」等你一键确认后发出。适合资料还在打磨或新开市场阶段。',
      fullAutoSummary: '全自动托管：在资料与红线齐备后，AI 按买家当地工作时段自动发出常规开发信、多步跟进与常规要资料回复，彻底解放双手。',
      alwaysHumanGuardrails: [
        '高意向正式询盘与对外报价（RFQ）永远保留人工拍板，不自动报出底价',
        '单客 AI 档案标为「VIP 强制人工批示」或「仅人工跟进」的客户永远不自动直发',
        '退信超阈值自动停发保护、出口管制/合规红线自动降级人工批示',
      ],
    },
    checks,
    conflicts,
    capacityCap:
      directives && (directives.assessmentVersion !== null || directives.userEditedFields.includes('capacityThrottle'))
        ? directives.capacityThrottle.recommendedDailySendCap
        : null,
  };
}
