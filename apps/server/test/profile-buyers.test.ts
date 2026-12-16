import { describe, expect, it } from 'vitest';
import type { Claim } from '../src/db/types.js';
import { generateAiDemandBlueprint, type CompanyDiscoveryDossier } from '../src/workflows/ai-demand-discovery.js';
import { documentedSegments, profileBuyerGroups } from '../src/workflows/profile-buyers.js';
const art = '专业画材套装',
  service = '企业流程咨询服务';
const fact = (product: string, category: string, claimText: string) =>
  ({ product, category, claimText, evidenceSourceId: 's', evidenceExcerpt: claimText, status: 'APPROVED', sensitive: false }) as Claim;
const approved = (name: string) => [fact(name, 'CORE_PRODUCT', name), fact(name, 'APPLICATION', '用于客户日常工作')];
const route = {
  product: art,
  channel: '课程供应',
  targets: ['课程供应商'],
  roles: ['采购员'],
  cooperation: '学期备货',
  rationale: '教学活动需要套装',
  verify: '查校采清单',
  relationship: 'BUYER',
  priority: 'A',
};
describe('profile buyer hypotheses', () => {
  it('expands old art profiles across commercial and adjacent channels', () => {
    const g = profileBuyerGroups({}, [art], approved(art), '教育与培训', [], [])[0]!;
    expect(g.ready).toBe(true);
    expect(g.rows.map((r) => r.channel)).toEqual(
      expect.arrayContaining([
        '品牌与定制',
        '进口与代理',
        '批发与分销',
        '专业零售',
        '商超与综合零售',
        '电商渠道商',
        '礼品与文创',
        '教育与培训',
      ]),
    );
    expect(g.rows.find((r) => r.channel === '礼品与文创')?.priority).toBe('C');
  });
  it('keeps service buyers separate and preserves old unscoped hints', () => {
    const groups = profileBuyerGroups(
      { buyerRoutes: [route], idealBuyers: [{ segment: '区域服务中心' }] },
      [art, service],
      [...approved(art), ...approved(service)],
      '',
      [],
      [],
    );
    const s = groups.find((g) => g.product === service)!;
    expect(JSON.stringify(s)).not.toMatch(/课程供应|零售|代理商|区域服务中心/);
    expect(s.rows.some((r) => r.relationship === 'PARTNER')).toBe(true);
    expect(groups.at(-1)).toMatchObject({ product: '企业整体', ready: false });
  });
  it('enforces exclusions even for preferred groups and drops unsafe rows', () => {
    const g = profileBuyerGroups(
      { buyerRoutes: [route, { ...route, targets: ['a@b.com'] }, {}] },
      [art],
      approved(art),
      '',
      ['课程供应商', '连锁书店'],
      ['课程供应商', '电商', '礼品'],
    )[0]!;
    expect(JSON.stringify(g)).not.toMatch(/课程供应商|电商|礼品|a@b/);
    expect(g.rows.find((r) => r.basis === 'PREFERENCE')).toMatchObject({ priority: 'A', targets: ['连锁书店'] });
  });
  it('asks for missing evidence and prevents urgent targeting until ready', () => {
    const g = profileBuyerGroups({ buyerRoutes: [route] }, [art], approved(art).slice(0, 1), '', [], [])[0]!;
    expect(g.ready).toBe(false);
    expect(g.question).toBeTruthy();
    expect(g.rows.some((r) => r.priority === 'A')).toBe(false);
  });
  it('retains the ninth channel, deduplicates and never prioritizes a specifier as a direct buyer', () => {
    const routes = Array.from({ length: 9 }, (_, i) => ({ ...route, channel: '定制场景' + i }));
    const g = profileBuyerGroups(
      { buyerRoutes: [...routes, routes[0], { ...route, relationship: 'INFLUENCER' }] },
      [art],
      approved(art),
      '',
      [],
      [],
    )[0]!;
    expect(g.rows).toHaveLength(10);
    expect(g.rows.at(-1)).toMatchObject({ relationship: 'INFLUENCER', priority: 'C' });
  });
  it('distinguishes integration from local complementary supply', () => {
    const product = '线路部件';
    const g = profileBuyerGroups({}, [product], approved(product), '设备', [], [])[0]!;
    expect(g.rows.find((r) => r.channel === '本地配套')?.relationship).toBe('PARTNER');
    expect(g.rows.find((r) => r.channel === '生产与配套')?.relationship).toBe('BUYER');
  });
});

it('does not attach enterprise capability opportunities or unrelated evidence to a product', () => {
  const facts = [...approved(art), fact(art, 'BUYER_PROFILE', '课程供应商'), fact(service, 'BUYER_PROFILE', '区域服务中心')];
  expect(documentedSegments(facts, art, ['课程供应商', '区域服务中心'])).toEqual(['课程供应商']);
  const groups = profileBuyerGroups(
    { buyerRoutes: [{ ...route, product: '企业整体', targets: ['跨行业包装品牌'] }] },
    [art],
    facts,
    '',
    [],
    [],
  );
  expect(groups.at(-1)).toMatchObject({ product: '企业整体', ready: false, rows: [{ priority: 'B', targets: ['跨行业包装品牌'] }] });
  expect(JSON.stringify(groups[0])).not.toContain('跨行业包装品牌');
});
it('keeps eight independent buyer types for the selected country', async () => {
  const buyerArchetypes = Array.from({ length: 8 }, (_, i) => ({
    roleName: '分销渠道' + i,
    category: 'DISTRIBUTOR_IMPORTER',
    whyTheyBuy: '渠道补货',
    outreachAngle: '询问新季选品',
    nativeSearchQueries: ['channel ' + i],
  }));
  const result = await generateAiDemandBlueprint(
    {
      async chat() {
        return {
          content: JSON.stringify({ companyPositioningSummary: '专业画材', demandChainSummary: '下游分销', buyerArchetypes }),
          toolCalls: [],
        };
      },
    },
    { digestText: '画材', profileFingerprint: 'a' } as CompanyDiscoveryDossier,
    { countryCode: 'DE', countryNameZh: '德国', countryNameEn: 'Germany', languageName: 'German' },
  );
  expect(result?.buyerArchetypes).toHaveLength(8);
});

it('resolves an omitted 型 in a series name only if the existing catalog is unambiguous', () => {
  const base = { family: '水泵', label: '节能', name: '节能水泵', product: '节能水泵', sourceId: 'src', excerpt: '节能水泵' };
  const body = { productSeries: [base], buyerRoutes: [{ ...route, product: base.product }] };
  const groups = profileBuyerGroups(body, ['节能型水泵'], [], '', [], []);
  expect(groups).toHaveLength(1);
  expect(groups[0]).toMatchObject({ product: '节能型水泵', series: { count: 1 } });
  expect(profileBuyerGroups(body, ['节能型水泵', '节能水泵'], [], '', [], [])).toHaveLength(2);
  const sameSource = [base.product, '节能型水泵'].map((product) => ({
    ...fact(product, 'CORE_PRODUCT', product),
    evidenceSourceId: 'src',
    evidenceExcerpt: base.excerpt,
  }));
  expect(profileBuyerGroups(body, ['节能型水泵', '节能水泵'], sameSource, '', [], [])).toHaveLength(1);
});
