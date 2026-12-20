import type { Buyer, Snapshot } from './state';
import { geoDirectory } from '../utils/geography';
import type { ProductOfferingMode } from '@firefly/shared';
const manufacturing: [string, RegExp][] = [
  [
    '厂房与核心装备',
    /厂房|生产基地|生产线|工厂面积|(?:生产|厂内|加工|检测|试验|核心|拥有|配备)(?:设备|装备)|车间|factory|manufacturing (?:plant|facility|equipment)|production (?:line|equipment|site)|our machinery/i,
  ],
  ['月产能与起订量', /产能|月产|起订|最低订|capacity|\bmoq\b|minimum order/i],
  ['打样与大货交期', /打样|交期|寄样|交付周期|lead time|delivery time|sample time/i],
  ['核心出口资质', /资质|认证|合规|许可证|certificate|certification|ISO\s?\d+/i],
];
const services: [string, RegExp][] = [
  ['服务内容与应用', /主营|产品|应用|服务内容|适用|CORE_PRODUCT|APPLICATION|service scope/i],
  ['部署与服务范围', /部署|本地化|服务区域|云端|并发|支持语言|覆盖国家|implementation|deployment|hosting|on.premise/i],
  ['实施周期与保障', /实施周期|交付|上线|响应|运维|SLA|support|delivery|onboarding/i],
  ['合规与客户案例', /案例|认证|合规|资质|数据保护|case study|compliance|ISO\s?\d+|GDPR|certification/i],
];
const general: [string, RegExp][] = [
  ['核心产品与服务', /主营|产品|服务内容|CORE_PRODUCT|service scope/i],
  ['应用与客户', /客户|案例|应用|APPLICATION|case study/i],
  ['交付与保障', /交付|交期|实施|售后|服务区域|SLA|delivery|support/i],
  ['资质与认证', manufacturing[3]![1]],
];
export function profileMetrics(data: Snapshot, mode?: ProductOfferingMode, product?: string) {
  const defs = mode === 'SOFTWARE_SERVICE' ? services : mode && mode !== 'ENGINEERING_PROJECT' ? manufacturing : general;
  const sources = new Map(data.sources.filter((s) => s.status === 'READY').map((s) => [s.id, s]));
  return defs.map(([label, pattern]) => {
    const facts = data.facts.filter(
      (f) =>
        f.evidenceSourceId &&
        sources.has(f.evidenceSourceId) &&
        !(label === manufacturing[0]![0] && /理想客户|客户画像|买方|目标客户|IDEAL_CUSTOMER|BUYER|^ICP$/i.test(f.category)) &&
        (!product || !f.product || f.product === product) &&
        pattern.test(f.claimText + ' ' + f.category),
    );
    const own = product ? facts.filter((f) => f.product === product) : [];
    const items = (own.length ? own : facts).map((f) => ({ ...f, source: sources.get(f.evidenceSourceId!)! }));
    return { label, items };
  });
}
export function shipmentMarkets(data: Snapshot) {
  const rows = new Map<string, { countryCode: string; countryNameZh: string; continent: string; note: string; count: number }>();
  const customers = new Map(data.customers.filter((c) => !c.isExercise).map((c) => [c.id, c]));
  for (const order of data.orders) {
    if (!order.shipped) continue;
    const code = customers.get(order.customerId)?.countryCode;
    const place = geoDirectory.find((g) => g.code === code);
    if (!place) continue;
    const count = (rows.get(place.code)?.count ?? 0) + 1;
    rows.set(place.code, {
      countryCode: place.code,
      countryNameZh: place.name,
      continent: place.continent,
      note: count + ' 笔已完成出运的订单',
      count,
    });
  }
  return [...rows.values()];
}
export const evidenceFilters = [
  '年营收 ≥ 5,000 万美元（原文）',
  '近 12 个月有进口记录',
  '官网可访问且有 LEI',
  '公开招采 / 项目中标',
  '海关 / 提单线索',
  '有企业规模信息',
];
export function evidenceSignals(c: Buyer, now = Date.now()) {
  if (c.modelMode === 'fake' || c.modelMode === 'simulated' || c.isExercise) return [];
  const rows = (c.evidence ?? []).filter((e) => e.sourceUrl?.startsWith('https://'));
  const tags = new Set<string>();
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  const site = Date.parse(c.websiteVerifiedAt ?? '');
  if (c.domain && /^[A-Z0-9]{18}\d{2}$/.test(c.lei ?? '') && site <= now && site >= now - 30 * 86400000) tags.add(evidenceFilters[2]!);
  for (const e of rows) {
    const excerpt = e.sourceExcerpt ?? '';
    const text = excerpt || e.claim;
    if (/未发现|没有|暂无|未核实|no evidence|not found|no (?:recent |known )?(?:imports?|tender|shipment)|unknown/i.test(text)) continue;
    if (/招标|中标|招采|tender|procurement award|contract award/i.test(text)) tags.add(evidenceFilters[3]!);
    if (/海关|提单|customs|shipment/i.test(text)) tags.add(evidenceFilters[4]!);
    if (/员工|营收|营业收入|revenue|employees/i.test(text)) tags.add(evidenceFilters[5]!);
    const checked = Date.parse(e.verifiedAt ?? '');
    if (!(checked <= now) || !c.legalName.trim() || !excerpt || !excerpt.toLowerCase().includes(c.legalName.trim().toLowerCase())) continue;
    if (!/预估|预计|预测|估算|低于|最高|不到|estimated|forecast|less than|up to|projected|could|target|range/i.test(excerpt)) {
      const money = excerpt.match(
        /(?:年营收|年营业收入|annual revenue|yearly revenue)[\s:：为]*(?:of |was |is )?(?:US\$|USD\s*)(\d+(?:,\d{3})*(?:\.\d+)?)\s*(million|billion|[mb]\b|万|亿)?/i,
      );
      if (money) {
        const unit = money[2]?.toLowerCase();
        const scale = unit === '万' ? 1e4 : unit === '亿' ? 1e8 : unit?.startsWith('m') ? 1e6 : unit?.startsWith('b') ? 1e9 : 1;
        const amount = Number(money[1]!.replaceAll(',', '')) * scale;
        if (Number.isFinite(amount) && amount >= 50e6) tags.add(evidenceFilters[0]!);
      }
    }
    const date = excerpt.match(/(?:进口日期|import date|shipment date|imported on)[\s:：为]*(20\d\d-\d\d-\d\d)\b/i)?.[1];
    if (
      date &&
      /进口|import(?:ed|er| date)/i.test(excerpt) &&
      Date.parse(date) >= cutoff.valueOf() &&
      Date.parse(date) <= now &&
      new Date(date).toISOString().startsWith(date)
    )
      tags.add(evidenceFilters[1]!);
  }
  return [...tags];
}
