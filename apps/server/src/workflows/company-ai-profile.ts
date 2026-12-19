/**
 * 企业画像 AI 作业契约（COMPANY_AI_PROFILE）引擎：
 * 把原本散落且在下游被裁掉的 17 节画像文本，收口为给 AI 直接消费的「企业级作业契约」：
 * - 企业定位 / 核心可引用卖点 / 出口与交付能力 / 目标与剔除买方 / 对外沟通边界 / 严禁承诺红线 / 核准公开检索词；
 * - 支持人工在线修订并按字段锁定（userEditedFields），重跑企业画像绝不覆盖；
 * - 提供「所见即 AI 所读」完整预览与紧凑喂模摘要。
 */
import { profileBuyerGroups } from './profile-buyers.js';
import { AppError, type BuyerRouteGroup, type CompanyAiProfile, type CompanyAiProfilePatch, type Principal } from '@firefly/shared';
import type { Claim, Repository } from '../db/types.js';
import { enterpriseBrief, enterpriseSource } from './enterprise-brief.js';
import { researchState } from './business-state.js';
import { hasFactSource } from './profile-readiness.js';
import { PUBLIC_SEARCH_TERM } from './procurement-evidence.js';
import { getCompanyMemory } from './company-memory.js';

export const COMPANY_AI_PROFILE_KIND = 'COMPANY_AI_PROFILE';
const COMPANY_AI_PROFILE_KEY = 'default';

const uniqueStrings = (values: Array<string | undefined | null>, max = 20): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
};

export function formatCompanyAiProfileForAi(profile: CompanyAiProfile): string {
  const lines = [
    '# 企业画像 AI 作业契约',
    `- AI 企业定位：${profile.aiIdentity || '待补充（请先上传企业资料或直接修订）'}`,
    `- 出口与交付能力：${profile.exportCapabilitySummary || '待核定'}`,
    '',
    '## 1. 可对外引用的核心优势',
    ...(profile.coreAdvantages.length ? profile.coreAdvantages.map((v) => `- ${v}`) : ['- 暂无已核准优势，请核对事实或手动补充']),
    '',
    '## 2. 买方筛选口径',
    `- 优先目标买家：${profile.preferredBuyerSegments.join('、') || '待补'}`,
    `- 明确不做的买家：${profile.excludedBuyerSegments.join('、') || '暂无'}`,
    ...(profile.publicSearchTerms.length ? [`- 已核准公开检索词：${profile.publicSearchTerms.join('、')}`] : []),
    '',
    '## 3. 对外沟通边界与严禁红线',
    // BE-11 窄路三修复：基线边界来自画像自动抽取、未经人工核准时如实标注——
    // 它们只可作收紧性约束参考，不得视为已核实的企业意志；人工修订锁定后转为正式边界。
    ...(profile.communicationBoundaries.length
      ? profile.communicationBoundaries.map((b) =>
          profile.userEditedFields.includes('communicationBoundaries')
            ? `- [沟通边界] ${b}`
            : `- [沟通边界·待核准] ${b}（抽取自资料，未经人工核准，仅作收紧性参考）`,
        )
      : ['- [沟通边界] 仅依据已核准事实与资料原文作答，未核定项明确说明需内部核实']),
    ...(profile.forbiddenClaims.length
      ? profile.forbiddenClaims.map((r) => `- [严禁承诺] ${r}`)
      : ['- [严禁承诺] 不得编造未核准认证、产能、账期或客户案例']),
  ];
  return lines.join('\n');
}

export function formatCompanyAiProfileCompact(profile: CompanyAiProfile): string {
  const parts: string[] = [];
  if (profile.aiIdentity) parts.push(`企业定位：${profile.aiIdentity.slice(0, 140)}`);
  if (profile.exportCapabilitySummary) parts.push(`出口能力：${profile.exportCapabilitySummary.slice(0, 120)}`);
  if (profile.preferredBuyerSegments.length) {
    parts.push(
      `目标买方：${profile.preferredBuyerSegments.slice(0, 4).join('、')}${profile.excludedBuyerSegments.length ? `｜不做：${profile.excludedBuyerSegments.slice(0, 3).join('、')}` : ''}`,
    );
  }
  if (profile.forbiddenClaims.length) {
    parts.push(`企业级禁说红线：${profile.forbiddenClaims.slice(0, 3).join('；')}`);
  }
  return parts.join('\n').slice(0, 520);
}

function finalize(raw: Omit<CompanyAiProfile, 'aiPromptPreview'>): CompanyAiProfile {
  return { ...raw, aiPromptPreview: formatCompanyAiProfileForAi(raw) };
}

function parseStored(companyId: string, data: Record<string, unknown> | undefined): Partial<CompanyAiProfile> | null {
  if (!data || typeof data !== 'object') return null;
  const arr = (v: unknown) => (Array.isArray(v) ? uniqueStrings(v.filter((x): x is string => typeof x === 'string')) : []);
  return {
    companyId,
    ...(typeof data['aiIdentity'] === 'string' ? { aiIdentity: data['aiIdentity'] } : {}),
    ...(Array.isArray(data['coreAdvantages']) ? { coreAdvantages: arr(data['coreAdvantages']) } : {}),
    ...(typeof data['exportCapabilitySummary'] === 'string' ? { exportCapabilitySummary: data['exportCapabilitySummary'] } : {}),
    ...(Array.isArray(data['preferredBuyerSegments']) ? { preferredBuyerSegments: arr(data['preferredBuyerSegments']) } : {}),
    ...(Array.isArray(data['excludedBuyerSegments']) ? { excludedBuyerSegments: arr(data['excludedBuyerSegments']) } : {}),
    ...(Array.isArray(data['communicationBoundaries']) ? { communicationBoundaries: arr(data['communicationBoundaries']) } : {}),
    ...(Array.isArray(data['forbiddenClaims']) ? { forbiddenClaims: arr(data['forbiddenClaims']) } : {}),
    ...(Array.isArray(data['publicSearchTerms']) ? { publicSearchTerms: arr(data['publicSearchTerms']) } : {}),
    version: typeof data['version'] === 'number' ? data['version'] : 1,
    updatedAt: typeof data['updatedAt'] === 'string' ? data['updatedAt'] : new Date().toISOString(),
    userEditedFields: arr(data['userEditedFields']),
  };
}

function deriveFromFacts(
  companyName: string,
  industry: string,
  products: string[],
  approvedFacts: Claim[],
  hints: { boundaries: string[] },
  searchTerms: string[],
  memoryRules: string[],
): Omit<CompanyAiProfile, 'companyId' | 'version' | 'updatedAt' | 'userEditedFields' | 'aiPromptPreview'> {
  const publicFacts = approvedFacts.filter((f) => !f.sensitive);
  const sensitiveFacts = approvedFacts.filter((f) => f.sensitive);

  const aiIdentity =
    [
      `${companyName}${industry ? `（${industry}）` : ''}`,
      products.length ? `主营 ${products.slice(0, 5).join('、')}` : '主营产品待核对',
      publicFacts.length ? `已核准 ${publicFacts.length} 条可对外引用事实` : '暂未完成事实核准',
    ].join('，') + '。';

  const coreAdvantages = uniqueStrings(
    publicFacts
      .filter((f) => /cert|cap|adv|proof|spec|qual|认证|资质|产能|优势|专利/i.test(f.category))
      .map((f) => f.claimText.slice(0, 140)),
    8,
  );

  const exportCapLines = uniqueStrings(
    publicFacts.filter((f) => /export|cap|deliver|moq|trade|出口|产能|交期|贸易/i.test(f.category)).map((f) => f.claimText.slice(0, 120)),
    4,
  );
  const exportCapabilitySummary = exportCapLines.join('；') || '待在企业资料或外贸能力评估中补充产能、交期与出口资质说明';

  const communicationBoundaries = uniqueStrings(
    [...hints.boundaries, ...memoryRules.filter((r) => /风格|口吻|礼貌|邮件|回复|格式/.test(r))],
    10,
  );

  const forbiddenClaims = uniqueStrings(
    [
      ...memoryRules.filter((r) => /不|严禁|禁止|底价|账期|OA|红线|免责/.test(r)),
      ...sensitiveFacts.slice(0, 4).map((f) => `仅限内部参考、不得对外透露：${f.claimText.slice(0, 90)}`),
    ],
    12,
  );

  return {
    aiIdentity,
    coreAdvantages,
    exportCapabilitySummary,
    preferredBuyerSegments: [],
    excludedBuyerSegments: [],
    communicationBoundaries,
    forbiddenClaims,
    publicSearchTerms: uniqueStrings(searchTerms, 20),
  };
}

export async function getCompanyAiProfile(
  repo: Repository,
  principal: Principal,
  companyId: string,
): Promise<{
  buyerGroups: BuyerRouteGroup[];
  contract: CompanyAiProfile;
  claims: Claim[];
  sourceTitles: Record<string, string>;
}> {
  const company = await repo.getCompany(principal, companyId);
  if (!company) throw new AppError(404, 'COMPANY_NOT_FOUND', '企业不存在');

  const [brief, state, sourceIndex, storedList, searchTermsRecs, memory] = await Promise.all([
    enterpriseBrief(repo, principal, companyId),
    researchState(repo, principal, companyId),
    repo.listSourceIndex(principal, companyId),
    repo.listWorkspaceRecords(principal, companyId, COMPANY_AI_PROFILE_KIND),
    repo.listWorkspaceRecords(principal, companyId, PUBLIC_SEARCH_TERM).catch(() => []),
    getCompanyMemory(repo, principal, companyId).catch(() => ({ items: [], lastDreamAt: null, updatedAt: null })),
  ]);

  const sourceTitles: Record<string, string> = {};
  for (const s of sourceIndex.filter(enterpriseSource)) sourceTitles[s.id] = s.title;

  const approvedBacked = state.facts.filter((f) => hasFactSource(f) && Boolean(sourceTitles[f.evidenceSourceId!]));
  const latestClaims = state.profile
    ? state.history.filter((c) => c.profileVersionId === state.profile!.id && c.status !== 'SUPERSEDED')
    : state.facts;

  const authorizedTerms = searchTermsRecs
    .map((r) => {
      const val = r.data['text'] ?? r.data['term'];
      return typeof val === 'string' ? val.trim() : '';
    })
    .filter(Boolean);
  const memoryRules = memory.items.map((i) => i.content);

  // BE-11 窄路二修复：契约身份行只由已核准产品构成——pending 产品（画像抽取待人工确认）
  // 不得混入「主营」身份陈述，避免未核实产品在对外语境被当成既定事实引用。
  const confirmedProducts = brief.products.filter((p) => p.confirmed).map((p) => p.name);
  const baseline = deriveFromFacts(
    brief.company.name,
    brief.company.industry ?? '',
    confirmedProducts,
    approvedBacked,
    { boundaries: brief.hints.boundaries },
    authorizedTerms,
    memoryRules,
  );

  const stored = parseStored(companyId, storedList.find((r) => r.recordKey === COMPANY_AI_PROFILE_KEY)?.data);
  const edited = new Set(stored?.userEditedFields ?? []);

  const merged: Omit<CompanyAiProfile, 'aiPromptPreview'> = {
    companyId,
    aiIdentity: edited.has('aiIdentity') && stored?.aiIdentity !== undefined ? stored.aiIdentity : baseline.aiIdentity,
    coreAdvantages: edited.has('coreAdvantages') && stored?.coreAdvantages ? stored.coreAdvantages : baseline.coreAdvantages,
    exportCapabilitySummary:
      edited.has('exportCapabilitySummary') && stored?.exportCapabilitySummary !== undefined
        ? stored.exportCapabilitySummary
        : baseline.exportCapabilitySummary,
    preferredBuyerSegments:
      edited.has('preferredBuyerSegments') && stored?.preferredBuyerSegments
        ? stored.preferredBuyerSegments
        : baseline.preferredBuyerSegments,
    excludedBuyerSegments:
      edited.has('excludedBuyerSegments') && stored?.excludedBuyerSegments ? stored.excludedBuyerSegments : baseline.excludedBuyerSegments,
    communicationBoundaries:
      edited.has('communicationBoundaries') && stored?.communicationBoundaries
        ? stored.communicationBoundaries
        : baseline.communicationBoundaries,
    forbiddenClaims: edited.has('forbiddenClaims') && stored?.forbiddenClaims ? stored.forbiddenClaims : baseline.forbiddenClaims,
    publicSearchTerms: edited.has('publicSearchTerms') && stored?.publicSearchTerms ? stored.publicSearchTerms : baseline.publicSearchTerms,
    version: stored?.version ?? 1,
    updatedAt: stored?.updatedAt ?? new Date().toISOString(),
    userEditedFields: [...edited],
  };

  return {
    buyerGroups: profileBuyerGroups(
      state.profile?.profile ?? {},
      brief.products.map((p) => p.name),
      approvedBacked,
      brief.company.industry ?? '',
      merged.preferredBuyerSegments,
      merged.excludedBuyerSegments,
    ),
    contract: finalize(merged),
    claims: latestClaims,
    sourceTitles,
  };
}

export async function updateCompanyAiProfile(
  repo: Repository,
  principal: Principal,
  companyId: string,
  patch: CompanyAiProfilePatch,
): Promise<CompanyAiProfile> {
  const { contract: existing } = await getCompanyAiProfile(repo, principal, companyId);
  const edited = new Set(existing.userEditedFields);
  const next: Omit<CompanyAiProfile, 'aiPromptPreview'> = {
    companyId,
    aiIdentity: patch.aiIdentity !== undefined ? patch.aiIdentity : existing.aiIdentity,
    coreAdvantages: patch.coreAdvantages !== undefined ? uniqueStrings(patch.coreAdvantages, 12) : existing.coreAdvantages,
    exportCapabilitySummary: patch.exportCapabilitySummary !== undefined ? patch.exportCapabilitySummary : existing.exportCapabilitySummary,
    preferredBuyerSegments:
      patch.preferredBuyerSegments !== undefined ? uniqueStrings(patch.preferredBuyerSegments, 12) : existing.preferredBuyerSegments,
    excludedBuyerSegments:
      patch.excludedBuyerSegments !== undefined ? uniqueStrings(patch.excludedBuyerSegments, 12) : existing.excludedBuyerSegments,
    communicationBoundaries:
      patch.communicationBoundaries !== undefined ? uniqueStrings(patch.communicationBoundaries, 16) : existing.communicationBoundaries,
    forbiddenClaims: patch.forbiddenClaims !== undefined ? uniqueStrings(patch.forbiddenClaims, 16) : existing.forbiddenClaims,
    publicSearchTerms: patch.publicSearchTerms !== undefined ? uniqueStrings(patch.publicSearchTerms, 24) : existing.publicSearchTerms,
    version: existing.version + 1,
    updatedAt: new Date().toISOString(),
    userEditedFields: [],
  };

  const track = <K extends keyof CompanyAiProfilePatch>(key: K, nextVal: unknown, prevVal: unknown) => {
    if (patch[key] !== undefined && JSON.stringify(nextVal) !== JSON.stringify(prevVal)) {
      edited.add(String(key));
    }
  };
  track('aiIdentity', next.aiIdentity, existing.aiIdentity);
  track('coreAdvantages', next.coreAdvantages, existing.coreAdvantages);
  track('exportCapabilitySummary', next.exportCapabilitySummary, existing.exportCapabilitySummary);
  track('preferredBuyerSegments', next.preferredBuyerSegments, existing.preferredBuyerSegments);
  track('excludedBuyerSegments', next.excludedBuyerSegments, existing.excludedBuyerSegments);
  track('communicationBoundaries', next.communicationBoundaries, existing.communicationBoundaries);
  track('forbiddenClaims', next.forbiddenClaims, existing.forbiddenClaims);
  track('publicSearchTerms', next.publicSearchTerms, existing.publicSearchTerms);

  if (patch.unlockFields?.length) {
    for (const f of patch.unlockFields) edited.delete(f);
  }
  next.userEditedFields = [...edited];

  await repo.updateWorkspaceRecord(principal, companyId, COMPANY_AI_PROFILE_KIND, COMPANY_AI_PROFILE_KEY, next);
  await repo.appendAudit(principal, {
    action: 'COMPANY_AI_PROFILE_UPDATED',
    entityType: 'company',
    entityId: companyId,
    after: { version: next.version, editedFields: next.userEditedFields },
  });

  // 如果解锁了某些字段，重新读取即可立即恢复基线值
  if (patch.unlockFields?.length) {
    return (await getCompanyAiProfile(repo, principal, companyId)).contract;
  }
  return finalize(next);
}
