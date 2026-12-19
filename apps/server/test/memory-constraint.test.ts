/** 范围约束强制执行检测器回归：禁止命中、许可覆盖、时间新近优先、噪声不误判。 */
import { describe, expect, it } from 'vitest';
import { detectAutoImportConstraint, extractDeterministicMemoryCandidates } from '../src/workflows/company-memory.js';

const item = (content: string, updatedAt: string) => ({
  id: content.slice(0, 8),
  category: 'learned_rule' as const,
  content,
  source: 'USER_EXPLICIT' as const,
  updatedAt,
});

describe('detectAutoImportConstraint', () => {
  it('明示禁止命中（12-18 事故原话形态）', () => {
    for (const text of ['不要自动入池', '不要入池，先放在候选池里我自己看', '禁止自动入池', '先别入池', '不入池']) {
      const hit = detectAutoImportConstraint([item(text, '2026-12-18T00:00:00Z')]);
      expect(hit?.prohibited, `应命中：${text}`).toBe(true);
      expect(hit?.rule).toBe(text);
    }
  });

  it('较新的许可覆盖较旧的禁止（用户改口）', () => {
    const items = [item('不要自动入池', '2026-12-18T00:00:00Z'), item('可以恢复自动入池了', '2026-12-19T00:00:00Z')];
    const hit = detectAutoImportConstraint(items);
    expect(hit?.prohibited).toBe(false);
  });

  it('较旧的禁止不被忽略时间正序欺骗', () => {
    const items = [item('可以先自动入池', '2026-12-17T00:00:00Z'), item('不要自动入池', '2026-12-18T00:00:00Z')];
    expect(detectAutoImportConstraint(items)?.prohibited).toBe(true);
  });

  it('无关记忆不误判', () => {
    const items = [
      item('报价一律报 FOB 上海', '2026-12-18T00:00:00Z'),
      item('优先开发东南亚市场', '2026-12-18T00:00:00Z'),
      item('入池后要核验邮箱再发信', '2026-12-18T00:00:00Z'), // 含「入池」但非禁止
    ];
    expect(detectAutoImportConstraint(items)).toBeNull();
  });

  it('记忆抽取器确实能捕获事故原话（端到端前提）', () => {
    const extracted = extractDeterministicMemoryCandidates(['先不要自动入池，等我确认后再说']);
    expect(extracted.length).toBeGreaterThan(0);
    expect(detectAutoImportConstraint(extracted.map((e, i) => item(e.content, `2026-12-18T00:00:0${i}Z`)))?.prohibited).toBe(true);
  });
});
