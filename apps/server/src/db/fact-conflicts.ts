/**
 * BE-11 · 跨档案事实冲突自动列出。
 *
 * factKey 槽位机制是现成桥梁：同一（产品, factKey）槽位代表同一事实主题。
 * 当槽位内存活的非驳回事实出现分歧文本（多份资料说法不一、或新抽取与已核准事实冲突），
 * 该槽位即「冲突」——核准链已保证未核准事实不被引用（阻断天生成立），
 * 本模块负责另一半：让分歧在核准队列顶部自动列出，人工裁决前不被快速批准滑过。
 *
 * 冲突分级：
 * - APPROVED_DIVERGED：已核准事实与同槽分歧事实并存——新抽取 contradicts 已核准，最重；
 * - PENDING_DIVERGED：多个待审事实同槽分歧——资料间互相矛盾，需人工择优。
 */
import type { Claim } from './types.js';
import { normalizedFactText } from './profile-facts.js';

export type FactConflictValue = {
  claimId: string;
  text: string;
  status: string;
  sensitive: boolean;
  sourceId?: string;
};

export type FactConflict = {
  product: string;
  factKey: string;
  kind: 'APPROVED_DIVERGED' | 'PENDING_DIVERGED';
  values: FactConflictValue[];
};

const ACTIVE = new Set(['DRAFT', 'PENDING', 'APPROVED']);

/** 检测槽位分歧。输入应为最新画像版本的全部事实（核准继承机制保证跨版本已核准事实在最新版本内在场）。 */
export function detectFactConflicts(
  claims: Array<Pick<Claim, 'id' | 'claimText' | 'status' | 'sensitive' | 'factKey' | 'product' | 'evidenceSourceId'>>,
): FactConflict[] {
  const slots = new Map<string, Array<(typeof claims)[number]>>();
  for (const claim of claims) {
    if (!claim.factKey || !ACTIVE.has(claim.status)) continue;
    const key = JSON.stringify([normalizedFactText(claim.product ?? ''), normalizedFactText(claim.factKey)]);
    const bucket = slots.get(key) ?? [];
    bucket.push(claim);
    slots.set(key, bucket);
  }
  const conflicts: FactConflict[] = [];
  for (const bucket of slots.values()) {
    // 同槽按归一化文本去重——同义不同措辞的重复抽取不视为冲突（措辞差异由人工判断，文本完全一致肯定不是冲突）
    const byText = new Map<string, Array<(typeof claims)[number]>>();
    for (const claim of bucket) {
      const norm = normalizedFactText(claim.claimText);
      const rows = byText.get(norm) ?? [];
      rows.push(claim);
      byText.set(norm, rows);
    }
    if (byText.size < 2) continue;
    const values: FactConflictValue[] = [...byText.values()]
      .map((rows) => {
        // 同一文本多行时取核准状态最高者作代表
        const repr = rows.find((r) => r.status === 'APPROVED') ?? rows[0]!;
        return {
          claimId: repr.id,
          text: repr.claimText,
          status: repr.status,
          sensitive: repr.sensitive,
          ...(repr.evidenceSourceId ? { sourceId: repr.evidenceSourceId } : {}),
        };
      })
      .sort((a, b) => Number(b.status === 'APPROVED') - Number(a.status === 'APPROVED'));
    const first = bucket[0]!;
    conflicts.push({
      product: first.product ?? '',
      factKey: first.factKey!,
      kind: values.some((v) => v.status === 'APPROVED') ? 'APPROVED_DIVERGED' : 'PENDING_DIVERGED',
      values,
    });
  }
  return conflicts.sort((a, b) => Number(b.kind === 'APPROVED_DIVERGED') - Number(a.kind === 'APPROVED_DIVERGED'));
}

export function conflictingClaimIds(claims: Claim[]) {
  const slot = (row: { product?: string; factKey?: string }) =>
    JSON.stringify([normalizedFactText(row.product ?? ''), normalizedFactText(row.factKey ?? '')]);
  const conflicts = new Set(detectFactConflicts(claims).map(slot));
  return new Set(claims.filter((c) => conflicts.has(slot(c))).map((c) => c.id));
}
export function batchReviewIds(claims: Claim[], day = new Date().toISOString().slice(0, 10)) {
  const conflicts = conflictingClaimIds(claims);
  return claims
    .filter(
      (c) =>
        ['DRAFT', 'PENDING'].includes(c.status) &&
        !c.sensitive &&
        !conflicts.has(c.id) &&
        (!c.expiresOn || c.expiresOn >= day) &&
        c.evidenceSourceId &&
        c.evidenceExcerpt?.trim(),
    )
    .map((c) => c.id);
}
