import { describe, it, expect } from 'vitest';
import { buyerNext, buyerStage, type SupplyCandidate } from '@firefly/shared';
import { buyerCount, candidates, type Buyer, type Snapshot } from './state';
import { evidenceSignals, evidenceFilters, profileMetrics, shipmentMarkets } from './insights';
const buyer: Buyer = {
  id: 'a',
  legalName: 'Alpha Ltd',
  countryCode: 'BR',
  domain: 'www.alpha.example',
  buyerType: '采购商',
  contacts: [],
  status: 'OPEN',
  product: 'A',
};
describe('工作台跨行业事实与行动边界', () => {
  it('同一买方跨来源合并，同产品保留原文，不跨产品混合资料或吞掉冲突主体', () => {
    const data = {
      leads: [buyer, { ...buyer, id: 'b', product: 'B' }],
      customers: [],
      pools: [{ product: 'A', key: 'key', items: [{ ...buyer, id: 'c', domain: 'ALPHA.example', evidenceExcerpt: 'A only' }] }],
    } as unknown as Snapshot;
    const rows = candidates(data);
    expect(rows).toHaveLength(2);
    expect(buyerCount(rows)).toBe(1);
    expect(rows[0]).toMatchObject({ sourceCount: 2, evidence: [{ claim: 'A only' }] });
    expect(rows[1]?.evidence).toBeUndefined();
    expect(
      buyerCount([
        { ...buyer, lei: '1' },
        { ...buyer, lei: '2' },
      ]),
    ).toBe(2);
  });
  it('数值及日期要求已核原文和对应企业，过滤预测、否定、过时、无关和演练信息', () => {
    const now = Date.parse('2026-12-16');
    const run = (sourceExcerpt: string, verifiedAt = '2026-12-01', modelMode = 'live') =>
      evidenceSignals(
        { ...buyer, modelMode, evidence: [{ claim: '', sourceExcerpt, verifiedAt, sourceUrl: 'https://alpha.example' }] },
        now,
      );
    const text = 'Alpha Ltd annual revenue USD 50 million, imported on 2026-01-02';
    expect(run(text)).toEqual(expect.arrayContaining(evidenceFilters.slice(0, 2)));
    for (const tags of [
      run(text, ''),
      run(text, '2026-01-01', 'simulated'),
      run('Beta Ltd annual revenue USD 95 million'),
      run('Alpha Ltd estimated annual revenue USD 200 million'),
      run('Alpha Ltd annual revenue USD 49.99 million, imported on 2025-10-01'),
      run('Alpha Ltd no imports imported on 2026-12-01'),
    ]) {
      expect(tags).not.toContain(evidenceFilters[0]);
      expect(tags).not.toContain(evidenceFilters[1]);
    }
    expect(evidenceSignals({ ...buyer, websiteVerifiedAt: '2026-12-15', lei: '5493001KJTIIGC8Y1R12' }, now)).toContain(evidenceFilters[2]);
  });
  it('画像根据行业与产品取可追溯资料，排除未完成出运与演练订单', () => {
    const data = {
      sources: [
        { id: '1', status: 'READY' },
        { id: '2', status: 'FAILED' },
      ],
      facts: [
        { evidenceSourceId: '1', product: 'A', claimText: '生产线 8 条' },
        { evidenceSourceId: '1', product: 'B', claimText: '云端部署' },
        { evidenceSourceId: '1', product: 'B', claimText: '主要买方为电力设备进口商' },
        { evidenceSourceId: '1', product: 'B', category: '理想客户', claimText: '面向有生产线的工厂' },
        { evidenceSourceId: '2', product: 'B', claimText: '工厂设备' },
      ],
      customers: [buyer, { ...buyer, id: 'b', isExercise: true }],
      orders: [
        { customerId: 'a', shipped: true },
        { customerId: 'a', shipped: false },
        { customerId: 'b', shipped: true },
      ],
    } as unknown as Snapshot;
    expect(profileMetrics(data, 'STANDARD_GOODS', 'A')[0]?.items).toHaveLength(1);
    expect(profileMetrics(data, 'STANDARD_GOODS', 'B')[0]?.items).toHaveLength(0);
    expect(profileMetrics(data, 'SOFTWARE_SERVICE', 'B')[1]?.items).toHaveLength(1);
    const plant = { evidenceSourceId: '1', category: '企业概况', claimText: '生产基地超过16000平方米' };
    data.facts.push(plant);
    expect(profileMetrics(data, 'STANDARD_GOODS', 'B')[0]?.items).toMatchObject([plant]);
    expect(profileMetrics(data, 'STANDARD_GOODS', 'A')[0]?.items).toMatchObject([{ claimText: '生产线 8 条' }]);
    expect(shipmentMarkets(data)).toMatchObject([{ countryCode: 'BR', count: 1 }]);
  });
  it('首联仅为待审，域名、历史联系及暂停状态均不能替代本人有效回复', () => {
    const c = {
      identityChecked: true,
      review: { demand: 'CURRENT', fit: 'POTENTIAL', missing: [] },
      buyerLink: { evidence: 'RFQ', people: [{ email: 'a@alpha.example', mail: 'CHECKED' }] },
    } as unknown as SupplyCandidate;
    expect(buyerStage(c)).toBe('FIRST');
    expect(buyerNext(c)).toContain('审批');
    expect(buyerStage({ ...c, priorConversation: true })).toBe('DEMAND');
    expect(buyerStage(c, true)).toBe('HOLD');
    c.buyerLink!.people[0]!.mail = 'DOMAIN';
    expect(buyerStage(c)).toBe('DEMAND');
    c.buyerLink!.people[0]!.mail = 'REPLIED';
    c.buyerLink!.contactable = true;
    expect(buyerStage(c)).toBe('REPLIED');
  });
});
