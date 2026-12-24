import { createHash } from 'node:crypto';
import type { Claim, CreateClaimInput, Customer, ProfileVersion, Repository } from './types.js';
import { AppError, type Principal } from '@firefly/shared';

export const normalizedFactText = (value: string): string => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const textKey = (claim: CreateClaimInput): string =>
  JSON.stringify([normalizedFactText(claim.category), normalizedFactText(claim.product ?? ''), normalizedFactText(claim.claimText)]);
const slotKey = (claim: CreateClaimInput): string | undefined =>
  claim.factKey ? JSON.stringify([normalizedFactText(claim.product ?? ''), normalizedFactText(claim.factKey)]) : undefined;

export function sameFactSlot(a: CreateClaimInput, b: CreateClaimInput): boolean {
  const slot = slotKey(a);
  return Boolean(slot && slot === slotKey(b));
}

export function inheritedReview(prior: Claim[], claim: CreateClaimInput): Claim | undefined {
  const normExcerpt = (v?: string | null) => normalizedFactText(v ?? '');
  const key = textKey(claim);
  const previous = prior.find((item) => textKey(item) === key);
  if (
    previous &&
    ['APPROVED', 'REJECTED'].includes(previous.status) &&
    previous.evidenceSourceId === claim.evidenceSourceId &&
    normExcerpt(previous.evidenceExcerpt) === normExcerpt(claim.evidenceExcerpt) &&
    previous.expiresOn === claim.expiresOn &&
    slotKey(previous) === slotKey(claim) &&
    previous.sensitive === claim.sensitive
  ) {
    return previous;
  }
  // 人工锁定的事实优先按同槽位（factKey）继承，防止重跑画像因模型换词而丢失核准或锁定
  const slot = slotKey(claim);
  if (slot) {
    const lockedMatch = prior.find((item) => item.locked && slotKey(item) === slot);
    if (lockedMatch) return lockedMatch;
  }
  // 新建画像版本时（例如补充一条新资料重跑全量抽取），对来源文档与核验摘录未发生实质变化的既有 APPROVED 事实自动继承核准状态，
  // 避免用户此前已核准的全部条目因模型微调措辞重新退回 DRAFT 待审核。
  if (claim.evidenceSourceId) {
    const claimExc = normExcerpt(claim.evidenceExcerpt);
    const claimCat = normalizedFactText(claim.category);
    const claimProd = normalizedFactText(claim.product ?? '');
    const slotRejected = slot
      ? prior.some((item) => item.status === 'REJECTED' && slotKey(item) === slot && item.evidenceSourceId === claim.evidenceSourceId)
      : false;
    if (!slotRejected) {
      const sameSourceApproved = prior.find((item) => {
        if (item.status !== 'APPROVED') return false;
        if (item.evidenceSourceId !== claim.evidenceSourceId) return false;
        // 若新版本将原本非敏感事实升级标为敏感，则不自动继承，留给用户复核；其余情况（同敏感度或已核准敏感事实）可安全继承
        if (claim.sensitive && !item.sensitive) return false;
        if (item.expiresOn !== claim.expiresOn) return false;
        const itemExc = normExcerpt(item.evidenceExcerpt);
        const excerptConsistent =
          claimExc.length >= 12 &&
          itemExc.length >= 12 &&
          (itemExc === claimExc || itemExc.includes(claimExc) || claimExc.includes(itemExc));
        if (slot && slotKey(item) === slot && (excerptConsistent || (!claimExc && !itemExc))) {
          return true;
        }
        const itemProd = normalizedFactText(item.product ?? '');
        const productCompatible = !claimProd || !itemProd || itemProd === claimProd;
        // 同一来源文档的同一原文摘录，即便模型在重建画像时在中英文 category 标签间切换（如「产能」↔ CAPACITY），也视为同一已核准事实
        if (excerptConsistent && (normalizedFactText(item.category) === claimCat || productCompatible)) {
          return true;
        }
        return false;
      });
      if (sameSourceApproved) return sameSourceApproved;
    }
  }
  return undefined;
}

const stripFactChars = (value: string): string => normalizedFactText(value).replace(/[\s\p{P}\p{S}]+/gu, '');

const numericTokens = (value: string): string[] => (normalizedFactText(value).match(/\d+(?:\.\d+)?/g) ?? []).sort();

/**
 * 变体判重：重建画像版本时模型常以不同措辞与不同 factKey 重复抽取同一条已决事实
 * （实证：「月产能 5 万件」↔「CNC 精密加工零件的月产能为 5 万件」↔ capability.monthly_output
 * 与 monthly_capacity_pieces 三套键并存），文本键/槽位键/摘录一致性均无法命中，导致同一事实
 * 反复回到待审队列、人工闸被变体自我吞噬（审批漩涡根因）。
 *
 * 判据刻意保守，宁可漏判（用户多见到一条重复草稿）不可误判（静默吞掉新信息）：
 *  1. 数字 token 两侧完全一致——「5 万件」与「8 万件」绝不混淆；
 *  2. 草稿去空白标点后的字符集须被既有已决事实完全覆盖——含有任何新字符即视为携带新信息放行；
 *  3. 去装饰后长度不少于 5 字符——避免极短通用句被任意长文本吸收。
 * 命中即返回正本（APPROVED/REJECTED 皆可），调用方以 SUPERSEDED 落库并指回正本：
 * 不消耗人工复核，正本在 effectiveClaims 全历史扫描中继续生效，事实链不丢。
 */
export function duplicateOfDecided(prior: Claim[], claim: CreateClaimInput): Claim | undefined {
  const draftChars = stripFactChars(claim.claimText);
  if (draftChars.length < 5) return undefined;
  const draftNumbers = numericTokens(claim.claimText);
  const draftCharSet = new Set(draftChars);
  return prior.find((item) => {
    if (!['APPROVED', 'REJECTED'].includes(item.status)) return false;
    const canonChars = stripFactChars(item.claimText);
    if (canonChars.length < 5) return false;
    const canonNumbers = numericTokens(item.claimText);
    if (canonNumbers.length !== draftNumbers.length) return false;
    if (!canonNumbers.every((n, i) => n === draftNumbers[i])) return false;
    const canonCharSet = new Set(canonChars);
    for (const ch of draftCharSet) {
      if (!canonCharSet.has(ch)) return false;
    }
    return true;
  });
}

/** 输入按画像版本从新到旧排序。草稿保留既有可用事实，确认后的同一事实可被更新或撤回。 */
export function effectiveClaims(history: Claim[], today = new Date().toISOString().slice(0, 10)): Claim[] {
  const decided = new Set<string>();
  const filled = new Set<string>();
  const result: Claim[] = [];
  for (const claim of history) {
    if (!['APPROVED', 'REJECTED', 'SUPERSEDED'].includes(claim.status)) continue;
    const text = textKey(claim);
    if (decided.has(text)) continue;
    decided.add(text);
    if (claim.status !== 'APPROVED') continue;
    const slot = slotKey(claim);
    if (slot && filled.has(slot)) continue;
    if (slot) filled.add(slot);
    if (claim.expiresOn && claim.expiresOn < today) continue;
    result.push(claim);
  }
  return result;
}

/**
 * 内部推理级事实集（信任模型倒置 · 重构计划 4.1）。
 *
 * 与 effectiveClaims（对外承诺级）的差异：放行 DRAFT/PENDING——内部推理（就绪判定/市场研究/
 * 找客/资格研判）最坏代价是浪费算力，不应被摄入时确认阻塞；REJECTED 永远尊重（业主已否决）。
 * 同文本冲突时 APPROVED 优先于未决版本；证据要求不下放——各消费点按自身判据
 * （如 hasFactSource）继续把关，本函数只解决「审批状态不应阻塞内部理解」。
 */
export function workingClaims(history: Claim[], today = new Date().toISOString().slice(0, 10)): Claim[] {
  // 批次 A-3：时间与撤销语义——同一事实按时间及审批历史确定当前有效状态。
  // history 输入约定为按画像版本新到旧：同一文本最新终态（APPROVED/REJECTED）决定事实命运——
  // REJECTED 最新即否决，旧批准版本不得复活（「先批准再驳回仍读旧值」的用户纠正失效缺陷即源于
  // 此前 APPROVED 无条件优先的重排）；APPROVED 最新终态时未决新版本不覆盖批准值（继承语义）；
  // 仅无终态记录的事实取最新未决版本（信任模型倒置：内部推理不被摄入确认阻塞）。
  const decided = new Set<string>();
  const filled = new Set<string>();
  const result: Claim[] = [];
  // 第一遍：终态按时间序——同一文本最新版本占位即决定事实命运：
  // 最新为 REJECTED 即否决（旧批准版本因占位被挡不得复活——用户纠正有效）；
  // 最新为 APPROVED 即取批准版本（未决新版本在第二遍被 decided 挡——继承语义）。
  for (const claim of history) {
    if (!['APPROVED', 'REJECTED'].includes(claim.status)) continue;
    const text = textKey(claim);
    if (decided.has(text)) continue;
    decided.add(text);
    if (claim.status !== 'APPROVED') continue;
    const slot = slotKey(claim);
    if (slot && filled.has(slot)) continue;
    if (slot) filled.add(slot);
    if (claim.expiresOn && claim.expiresOn < today) continue;
    result.push(claim);
  }
  // 第二遍：无终态记录的事实取最新未决版本（DRAFT/PENDING）
  for (const claim of history) {
    if (!['DRAFT', 'PENDING'].includes(claim.status)) continue;
    const text = textKey(claim);
    if (decided.has(text)) continue;
    decided.add(text);
    const slot = slotKey(claim);
    if (slot && filled.has(slot)) continue;
    if (slot) filled.add(slot);
    if (claim.expiresOn && claim.expiresOn < today) continue;
    result.push(claim);
  }
  return result;
}

export function applicableClaims(claims: Claim[], product?: string): Claim[] {
  return product ? claims.filter((claim) => !claim.product || normalizedFactText(claim.product) === normalizedFactText(product)) : claims;
}

export function businessProfile(profile: ProfileVersion, claims: Claim[]): ProfileVersion {
  return {
    ...profile,
    profile: {
      approvedFacts: claims.map(
        ({ id, category, product, claimText, evidenceSourceId, evidenceExcerpt, expiresOn, sensitive, status }) => ({
          id,
          category,
          product,
          claimText,
          evidenceSourceId,
          evidenceExcerpt,
          expiresOn,
          sensitive,
          status,
        }),
      ),
    },
  };
}

export function factsFingerprint(claims: Claim[]): string {
  const values = claims
    .map((claim) =>
      JSON.stringify([textKey(claim), slotKey(claim), claim.evidenceSourceId, claim.evidenceExcerpt, claim.expiresOn, claim.sensitive]),
    )
    .sort();
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

// 市场研究与目标市场的事实指纹不含 sensitive：是否可对外披露不影响市场需求与匹配，
// 披露范围在拟稿时按事实选取另行控制。sensitive 只影响对外措辞，不应让研究与市场授权失效。
export function marketFactsFingerprint(claims: Claim[]): string {
  const values = claims
    .map((claim) => JSON.stringify([textKey(claim), slotKey(claim), claim.evidenceSourceId, claim.evidenceExcerpt, claim.expiresOn]))
    .sort();
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

/**
 * 事实加载总闸（信任模型倒置 · 重构计划 4.1）。
 * tier 语义：
 *   commitment（缺省）——对外承诺级：仅 APPROVED。用于开发信引用/报价参数/客户可见内容。
 *   working——内部推理级：证据事实不论审批状态。用于就绪判定/市场研究/找客/资格研判/澄清缺口分析。
 * 迁移纪律：调用点不改 tier 则行为与重构前逐字节一致；内部点须显式声明 'working' 并留分类依据。
 */
export async function loadBusinessClaims(
  repository: Repository,
  principal: Principal,
  companyId: string,
  product?: string,
  tier: 'commitment' | 'working' = 'commitment',
): Promise<Claim[]> {
  const history = await repository.listCompanyClaims(principal, companyId);
  return applicableClaims(tier === 'working' ? workingClaims(history) : effectiveClaims(history), product);
}

export function linkedProducts(customer: Pick<Customer, 'profile'>): string[] {
  const out: string[] = [];
  const origins = customer.profile['researchOrigins'];
  if (Array.isArray(origins)) {
    for (const entry of origins) {
      if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>)['product'] === 'string') {
        const prod = String((entry as Record<string, unknown>)['product']).trim();
        if (prod) out.push(normalizedFactText(prod));
      }
    }
  }
  for (const key of ['linkedProducts', 'aiLinkedProducts'] as const) {
    const list = customer.profile[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) out.push(normalizedFactText(item));
      }
    }
  }
  return [...new Set(out)];
}

export function claimsForCustomer(claims: Claim[], customer: Customer, requestedProduct?: string): Claim[] {
  if (requestedProduct) return applicableClaims(claims, requestedProduct);
  const products = new Set(linkedProducts(customer));
  if (!products.size) for (const claim of claims) if (claim.product) products.add(normalizedFactText(claim.product));
  if (products.size > 1) return claims.filter((claim) => !claim.product);
  return applicableClaims(claims, products.values().next().value);
}

// 未引用事实的需求询问可以拟稿，任何明确引用都必须属于本次传给模型的可用事实。
export function draftEvidenceIds(raw: unknown, allowed: ReadonlyArray<{ id: string }>): string[] {
  if (raw === undefined) return [];
  const ids = new Set(allowed.map((c) => c.id));
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string' || !ids.has(v)))
    throw new AppError(409, 'DRAFT_EVIDENCE_INVALID', '草稿引用了未授权或与本次产品不符的依据，请核对后重新拟稿。');
  return [...new Set(raw as string[])];
}

export async function assertCurrentClaimBasis(
  repository: Repository,
  principal: Principal,
  companyId: string,
  ids: string[],
  forExternalUse = false,
): Promise<void> {
  if (!ids.length) return;
  const history = await repository.listCompanyClaims(principal, companyId);
  const active = new Set(effectiveClaims(history).map((claim) => factsFingerprint([claim])));
  const lookup = new Map(history.map((claim) => [claim.id, claim]));
  if (
    ids.some((id) => {
      const claim = lookup.get(id);
      return !claim || (forExternalUse && claim.sensitive) || !active.has(factsFingerprint([claim]));
    })
  )
    throw new AppError(409, 'DRAFT_EVIDENCE_CHANGED', '草稿引用的事实已变更、过期或仅限内部使用，请基于当前依据重新拟稿');
}

export async function changedBusinessBasis(repository: Repository, principal: Principal, claim: Claim) {
  const [facts, reports, customers] = await Promise.all([
    loadBusinessClaims(repository, principal, claim.companyId),
    repository.listMarketAnalyses(principal, claim.companyId),
    repository.listCustomers(principal, claim.companyId),
  ]);
  const affected = reports.filter((report) => {
    const scoped = typeof report.scope['product'] === 'string' ? report.scope['product'] : undefined;
    if (claim.product && scoped && normalizedFactText(scoped) !== normalizedFactText(claim.product)) return false;
    return (
      typeof report.scope['factFingerprint'] === 'string' &&
      report.scope['factFingerprint'] !== marketFactsFingerprint(applicableClaims(facts, scoped))
    );
  });
  const product = claim.product ? normalizedFactText(claim.product) : null;
  return {
    product: claim.product ?? null,
    reports: affected.map(({ id, version }) => ({ id, version })),
    customers: customers
      .filter((customer) => (product ? linkedProducts(customer).includes(product) : linkedProducts(customer).length > 0))
      .map(({ id, legalName }) => ({ id, legalName })),
  };
}
