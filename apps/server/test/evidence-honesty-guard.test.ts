/**
 * 证据诚实守卫（安全终审 Wave 2）：模型未引用事实时，系统不得自动补挂
 * 第一条无关 claim 冒充草稿「依据」——复核人看到的依据必须是模型真实用过的。
 *
 * 事故背景：autopilot 回信/冷邮件两车道曾有
 * `evidenceIds.length ? evidenceIds : [scopedClaims[0]!.id]`——模型零引用时
 * 捏造依据，人在环复核的「看清楚再批」根基被掏空。
 *
 * 静态守卫 + 行为契约双保险：静态扫全仓禁止回潮；行为契约由
 * assertCurrentClaimBasis 空数组早退与 draftEvidenceIds undefined→[] 语义承载。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { draftEvidenceIds } from '../src/db/profile-facts.js';

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (full.endsWith('.ts') && !full.includes('/test/')) yield full;
  }
}

describe('证据诚实守卫', () => {
  it('全仓不存在「零引用补挂首条 claim」的污染回潮', () => {
    const srcDir = join(__dirname, '../src');
    const offenders: string[] = [];
    for (const file of walk(srcDir)) {
      const content = readFileSync(file, 'utf8');
      // 污染指纹：evidence 空数组回退为某集合首元素
      if (/evidenceIds\.length\s*\?\s*evidenceIds\s*:\s*\[/.test(content)) offenders.push(file);
      if (/evidenceClaimIds:\s*[^\n]*\?\s*[^\n]*:\s*\[\w*[Cc]laims?\[0\]/.test(content)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it('行为契约：模型未给依据时 draftEvidenceIds 产出空数组而非捏造', () => {
    expect(draftEvidenceIds(undefined, [{ id: 'c1' }])).toEqual([]);
  });

  it('行为契约：引用不在授权集合内即拒（不得宽容收敛）', () => {
    expect(() => draftEvidenceIds(['not-allowed'], [{ id: 'c1' }])).toThrowError(/依据/);
  });
});
