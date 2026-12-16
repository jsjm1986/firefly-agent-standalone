import { describe, expect, it } from 'vitest';
import { analyzeTenderQuantities, analyzeTenderScopeAndConditions } from '../src/intelligence/tender-analyzer.js';

describe('analyzeTenderQuantities', () => {
  it('multiplies string/set counts by explicit per-assembly factors across languages', () => {
    const r = analyzeTenderQuantities([
      { itemNo: '1', packageCount: 124, description: 'Chuỗi cách điện đơn bằng thủy tinh 110kV 70KN (1x9 bát U70 BP) kèm phụ kiện' },
      { itemNo: '2', packageCount: 42, description: 'Chuỗi cách điện kép 120KN (2x10 bát U120 BP) kèm phụ kiện' },
      { itemNo: '3', packageCount: 99, description: 'Chuỗi cách điện kép 70KN (2x9 bát U70 BP) kèm phụ kiện' },
    ]);
    expect(r.grandTotalUnits).toBe(3738);
    expect(r.bySpec['U70 BP']).toBe(2898);
    expect(r.bySpec['U120 BP']).toBe(840);
    expect(r.hasBundledScope).toBe(true);
  });

  it('works for non-electrical goods and never invents quantities', () => {
    const r = analyzeTenderQuantities([
      { description: 'Valve kit 500 sets (12 pcs/set) with accessories, model VK-200' },
      { description: 'Office chairs, specification to be confirmed' },
      { description: 'Isolador 3.100 pç' },
    ]);
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]!.totalUnits).toBe(6000);
    expect(r.lines[1]!.totalUnits).toBe(3100);
  });
});

describe('analyzeTenderScopeAndConditions', () => {
  it('detects consent, technical, domestic and duration terms in Portuguese and Vietnamese', () => {
    const pt = analyzeTenderScopeAndConditions(
      'PRAZO DE VIGÊNCIA 05 (cinco) meses. 17.2. A CONTRATADA não poderá subcontratar total ou parcialmente o objeto, SEM A PRÉVIA COMUNICAÇÃO E ANUÊNCIA DA CONTRATANTE. A aprovação ficará sujeita a avaliação dos ensaios fornecidos pelo fabricante.',
    );
    expect(pt.conditions.map((c) => c.gate).sort()).toEqual(['PRIOR_CONSENT', 'TECHNICAL']);
    expect(pt.contractDuration).toContain('cinco');
    const vn = analyzeTenderScopeAndConditions('Trong nước / Quốc tế: Trong nước. Hàng hóa hoặc tương đương.');
    expect(vn.domesticOnly).toBe(true);
    expect(vn.conditions.map((c) => c.gate)).toContain('ALTERNATIVES');
  });

  it('returns no gates for neutral text', () => {
    expect(analyzeTenderScopeAndConditions('We sell coffee machines worldwide.').conditions).toEqual([]);
  });
});
