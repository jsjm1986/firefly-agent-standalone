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

export function applicableClaims(claims: Claim[], product?: string): Claim[] {
  return product ? claims.filter((claim) => !claim.product || normalizedFactText(claim.product) === normalizedFactText(product)) : claims;
}

export function businessProfile(profile: ProfileVersion, claims: Claim[]): ProfileVersion {
  return {
    ...profile,
    profile: {
      approvedFacts: claims.map(({ id, category, product, claimText, evidenceSourceId, evidenceExcerpt, expiresOn, sensitive }) => ({
        id,
        category,
        product,
        claimText,
        evidenceSourceId,
        evidenceExcerpt,
        expiresOn,
        sensitive,
      })),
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

export async function loadBusinessClaims(
  repository: Repository,
  principal: Principal,
  companyId: string,
  product?: string,
): Promise<Claim[]> {
  return applicableClaims(effectiveClaims(await repository.listCompanyClaims(principal, companyId)), product);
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
