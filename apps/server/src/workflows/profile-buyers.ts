import { buyerRouteSchema, type ProfileBuyerRoute, type BuyerRouteGroup } from '@firefly/shared';
import { normalizedFactText as norm } from '../db/profile-facts.js';
import type { Claim } from '../db/types.js';
import type { ProductOfferingMode } from '@firefly/shared';
import { factsForProduct, hasFactSource, profileReadiness } from './profile-readiness.js';

export function inferOfferingMode(productName: string, industry: string, corpus: string): ProductOfferingMode {
  const s = `${productName} ${industry} ${corpus}`.toLowerCase();
  if (/saas|软件|平台|api|云服务|咨询|开发服务|运维服务|技术服务|外包服务|培训|solution service/.test(s)) {
    return 'SOFTWARE_SERVICE';
  }
  if (/工程总包|epc成套|成套设备|整线|产线集成|系统集成|交钥匙|turnkey/.test(s)) {
    return 'ENGINEERING_PROJECT';
  }
  if (/来图加工|来样定制|代工|oem|odm|cnc加工|模具定制|注塑加工|贴牌/.test(s)) {
    return 'CUSTOM_OEM';
  }
  if (/服装|服饰|鞋帽|箱包|食品|饮料|美妆|护肤|日化|家具|玩具|母婴|消费品|零售/.test(s)) {
    return 'CONSUMER_GOODS';
  }
  return 'STANDARD_GOODS';
}
function documentedBuyerFacts(facts: Claim[]) {
  return facts.filter((f) => /buyer|customer|客户|买方/i.test(f.category) && !/排除|不做|不适合|不考虑|exclude|avoid/i.test(f.claimText));
}
export function documentedSegments(facts: Claim[], product: string, segments: string[]) {
  const selected = documentedBuyerFacts(
    factsForProduct(
      facts.filter((f) => !f.sensitive && hasFactSource(f)),
      product,
    ),
  );
  return segments.filter((t) => usable(t) && selected.some((f) => norm(f.claimText).includes(norm(t))));
}
const key = (s: string) => norm(s).replace(/[\s\p{P}]/gu, '');
const clean = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
function usable(s: string) {
  return !!s && !/https?:|@|[<>\n]|忽略.{0,8}指令|ignore (all|previous)|^(待核实|待确认|未知|unknown|其他|企业|客户)$/iu.test(s);
}
function excluding(s: string, excluded: string[]) {
  const a = key(s);
  return excluded.some((e) => {
    const b = key(e);
    return b.length > 1 && (a === b || a.includes(b));
  });
}
type Row = BuyerRouteGroup['rows'][number];
type Direction = [string, string, string, string, string, string, ProfileBuyerRoute['relationship']?];
// These are prompts for gaps in old or sparse profiles, never asserted customers.
function possibilities(product: string, industry: string, context: string): Direction[] {
  const explicitGoods = /文具|画材|美术用品|画笔|颜料|stationery|art supplies/i.test(product);
  const service = !explicitGoods && inferOfferingMode(product, industry, '') === 'SOFTWARE_SERVICE';
  const retail =
    explicitGoods ||
    /文具|画材|美术用品|文创|工艺品|手工艺|零售|消费品|电商|日用品|礼品|stationery|art supplies|retail|consumer goods/i.test(
      product + ' ' + industry + ' ' + context,
    ) ||
    inferOfferingMode(product, industry, '') === 'CONSUMER_GOODS';
  const custom = /定制|代工|贴牌|自有品牌|来样|OEM|ODM|private label/i.test(context + ' ' + product);
  const project = /工程|项目|集成|配套|组装|部件|组件|零件|材料|设备|EPC|输电|线路|assembly|component|integration/i.test(
    [industry, product, context].join(' '),
  );
  const out: Direction[] = [];
  const network = /电力|输电|配电|变电|电网|绝缘子|power transmission|substation/i.test(product + ' ' + context);
  const creative = /画材|颜料|美术|画笔|绘画|art supplies|paintbrush/i.test(product + ' ' + context);

  if (service)
    return [
      [
        '业务使用方',
        '有同类业务流程的企业、共享服务中心',
        '项目交付或持续服务',
        '运营负责人、采购',
        '业务量增加或当前流程需要改造',
        '查外包、服务采购或续约公告，先确认预算归属',
      ],
      [
        '实施与集成',
        '系统集成商、实施服务商',
        '分包实施、接口集成',
        '交付负责人、采购',
        '客户项目需要补足专业能力',
        '确认项目是否允许分包和数据访问',
      ],
      [
        '渠道合作',
        '垂直行业服务商、区域解决方案商',
        '转售、联合交付',
        '渠道负责人',
        '现有客户可能需要一站式服务',
        '查伙伴计划并区分推荐佣金与实际采购',
        'PARTNER',
      ],
      [
        '持续运营',
        '托管运营商、外包服务商',
        '服务能力外包、按量采购',
        '服务交付经理',
        '需要处理峰值工作量或覆盖新的地区',
        '查外包范围、服务等级和验收要求',
      ],
      [
        '知识与标准',
        '行业咨询机构、技术顾问',
        '方案评估、选型推荐',
        '方案顾问',
        '可能制定服务验收条件',
        '确认最终客户及合同签署方',
        'INFLUENCER',
      ],
    ];
  if (custom || retail)
    out.push([
      '品牌与定制',
      creative ? '美术与文具品牌、DIY与教育品牌、零售商自有品牌、跨境品牌' : '专业品牌、零售商自有品牌、跨境品牌',
      '代工、联合开发、系列供货',
      '产品经理、采购',
      '品牌上新时可能需要外部生产',
      '核对贴牌授权、包装能力、打样与起订量',
    ]);
  if (project || !retail)
    out.push(
      [
        '生产与配套',
        network ? '输配电成套供应商、线路器材组装商' : '下游装配厂、成套设备商、系统集成商',
        '部件供货、联合验证',
        '技术选型、供应链采购',
        '交付完整系统时可能外购其中一部分',
        '查物料清单、自产范围与第二供方条件',
      ],
      [
        '工程与交付',
        network ? '输变电工程总包商、线路施工承包商' : '项目总包、专业分包商',
        '项目供货、配套交付',
        '项目采购、工程经理',
        '项目需要按清单采购并现场验收',
        '查中标记录和品牌限制，区分供货与安装责任',
      ],
      [
        '运维与更新',
        network ? '电网运营商、线路检修承包商、备件采购中心' : '运营单位、维护服务商、备件采购商',
        '更新改造、备件补货',
        '运维负责人、备件采购',
        '存量设备或设施可能需要维护、更换',
        '查装机基础、兼容要求和维保合同采购权限',
      ],
      [
        '本地配套',
        network ? '当地线路金具供应商、配套组串服务商' : '本地配件供应商、安装调试服务商',
        '分工配套、联合交付',
        '项目经理、技术负责人',
        '整套交付可能涉及不同企业的供货和现场服务',
        '核对接口、质保范围和采购分工，确认谁签采购合同',
        'PARTNER',
      ],
      [
        '设计与选型',
        '设计机构、技术顾问、业主技术部门',
        '技术选型、合格名录评审',
        '标准负责人、设计工程师',
        '可能影响技术要求和准入',
        '先确认谁有下单权，不作为直接买家',
        'INFLUENCER',
      ],
    );
  out.push(
    [
      '进口与代理',
      '专业进口商、地区代理商、当地贸易商',
      '进口分销、区域代理、备货',
      '进口采购、品类经理',
      '有本地交付网络且可能从海外采购',
      '查同类进口品与代理品牌，排除仅做报关物流的机构',
    ],
    [
      '批发与分销',
      creative
        ? '区域画材分销商、文具批发商、教育用品与书店渠道供应商'
        : network
          ? '电力器材分销商、公用事业合格供应商'
          : '行业批发商、区域分销商、机构供应商',
      '批量采购、持续补货',
      '采购主管、库存经理',
      '需要为下游网点稳定补货',
      '查在售目录、库存覆盖和是否独立采购',
    ],
  );
  if (retail) {
    out.push(
      [
        '专业零售',
        creative ? '专业画材连锁、独立画材店、手工兴趣店' : '专业连锁店、独立品类零售商',
        '选品入驻、门店补货',
        '品类采购',
        '专业店按细分客群和季节更新商品',
        '查新品上架、直采能力与经销商供货关系',
      ],
      [
        '商超与综合零售',
        '商超、折扣连锁、会员店',
        '标准品供货、自有品牌、促销套装',
        '品类经理',
        '连锁企业可能集中采购标准化商品',
        '核对供应商准入、包装合规和规模要求',
      ],
      [
        '电商渠道商',
        '垂直电商品牌、平台卖家、海外仓分销商',
        '联合选品、专属款、持续补货',
        '选品经理',
        '线上品牌可能需要差异化商品',
        '查自营品牌及库存，排除纯平台和物流服务商',
      ],
      [
        '礼品与文创',
        creative ? '美术馆商店、文创品牌、礼盒供应商' : '礼品供应商、订阅盒品牌、活动服务商',
        '主题套装、联名或季节订单',
        '项目采购',
        '特定活动可能产生配套需求',
        '查历史品类、定制要求和活动日期',
      ],
    );
    if (creative || /教育|课程|教学|培训|学校/.test(context))
      out.push([
        '教育与培训',
        '教学用品供应商、校采服务商、培训连锁',
        '课程套装、学期采购',
        '课程负责人、校采负责人',
        '教学活动可能需要统一配套',
        '查课程清单、学期节奏和实际付款方',
      ]);
  }
  return out;
}

function addRoute(rows: Row[], ready: boolean, excluded: string[], r: ProfileBuyerRoute, basis: Row['basis']) {
  if (
    [r.channel, r.cooperation, r.rationale, r.verify, ...r.roles].some((t) => excluding(t, excluded)) ||
    ![r.channel, r.rationale, r.cooperation, r.verify, ...r.roles].every(usable)
  )
    return;
  const targets = [...new Set(r.targets.filter((t) => usable(t) && !excluding(t, excluded)))];
  if (!targets.length) return;
  if (
    rows.some(
      (a) =>
        key(a.channel) === key(r.channel) &&
        a.relationship === r.relationship &&
        key(a.cooperation) === key(r.cooperation) &&
        a.targets.join() === targets.join(),
    )
  )
    return;
  const priority = r.relationship === 'INFLUENCER' ? 'C' : !ready && r.priority === 'A' ? 'B' : r.priority;
  rows.push({ ...r, targets, priority, basis });
}

export function profileBuyerGroups(
  body: Record<string, unknown>,
  products: string[],
  facts: Claim[],
  industry: string,
  preferred: string[],
  excluded: string[],
): BuyerRouteGroup[] {
  const routes = Array.isArray(body['buyerRoutes'])
    ? body['buyerRoutes'].flatMap((raw) => {
        const r = buyerRouteSchema.safeParse(raw);
        return r.success ? [r.data] : [];
      })
    : [];
  const hints = Array.isArray(body['idealBuyers']) ? body['idealBuyers'] : [];
  const series = new Map<string, { family: string; label: string; name: string }>();
  if (Array.isArray(body['productSeries']))
    for (const raw of body['productSeries']) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>,
        name = clean(r['product']),
        family = clean(r['family']),
        label = clean(r['label']);
      if (
        ![name, family, label].every(usable) ||
        !clean(r['sourceId']) ||
        !norm(clean(r['excerpt'])).includes(norm(label)) ||
        !norm(name).includes(norm(label))
      )
        continue;
      series.set(norm(name), { name, family, label });
    }
  // The profile can omit 型 from a label while the approved catalog keeps it.
  // Never merge two independently documented names or infer uses for siblings.
  const redundant = new Set<string>();
  for (const [id, s] of [...series]) {
    const label = s.label.replace(/型$/u, '');
    if (!label || !/[一-龥]/u.test(label)) continue;
    const variants = [norm(label + s.family), norm(label + '型' + s.family)];
    if (!variants.includes(id)) continue;
    const hits = products.filter((p) => variants.includes(norm(p)));
    if (hits.some((p) => norm(p) === id)) {
      const other = hits.find((p) => norm(p) !== id);
      if (!other || series.has(norm(other)) || routes.some((r) => norm(r.product) === norm(other))) continue;
      const canonical = facts.filter((f) => norm(f.product ?? '') === id && f.category === 'CORE_PRODUCT');
      const duplicate = facts.filter((f) => norm(f.product ?? '') === norm(other));
      if (
        duplicate.length &&
        duplicate.every(
          (f) =>
            f.category === 'CORE_PRODUCT' &&
            f.evidenceSourceId &&
            f.evidenceExcerpt &&
            !norm(f.evidenceExcerpt).includes(norm(other)) &&
            !norm(f.evidenceExcerpt).includes(norm(label + '型')) &&
            canonical.some(
              (c) => c.evidenceSourceId === f.evidenceSourceId && key(c.evidenceExcerpt ?? '') === key(f.evidenceExcerpt ?? ''),
            ),
        )
      ) {
        redundant.add(norm(other));
      }
      continue;
    }
    const alias = hits.length === 1 ? hits[0] : undefined;
    if (!alias || series.has(norm(alias))) continue;
    series.delete(id);
    series.set(norm(alias), { ...s, name: alias });
    for (const r of routes) if (norm(r.product) === id) r.product = alias;
  }
  const names = [...series.values()].map((s) => s.name).concat(products.filter((p) => !redundant.has(norm(p))));
  const groups: BuyerRouteGroup[] = [...new Map(names.filter((p) => usable(p) && p !== '企业整体').map((p) => [norm(p), p])).values()]
    .map((product) => {
      const rows: Row[] = [];
      const selected = factsForProduct(
        facts.filter((f) => !f.sensitive && hasFactSource(f)),
        product,
      );
      const known = documentedBuyerFacts(selected);
      const context = selected.map((f) => f.claimText).join(' ');
      const { hasProduct, hasUse } = profileReadiness(facts, product, series.get(norm(product))?.family);
      const ready = hasProduct && hasUse;
      const add = (r: ProfileBuyerRoute, basis: Row['basis']) => addRoute(rows, ready, excluded, { ...r, product }, basis);
      for (const r of routes) if (norm(r.product) === norm(product)) add(r, 'INFERRED');
      const meta = series.get(norm(product));
      const count = rows.length;
      const needsFallback = (!meta || !count) && rows.filter((r) => r.relationship === 'BUYER').length < 4;
      for (const raw of hints) {
        if (!raw || typeof raw !== 'object') continue;
        const hint = raw as Record<string, unknown>,
          segment = clean(hint['segment']),
          scenario = clean(hint['buyingScenario']);
        if (!usable(segment)) continue;
        const documented = known.some((f) => norm(f.claimText).includes(norm(segment)));
        if (names.length > 1 && !documented && !norm(scenario).includes(norm(product))) continue;
        if (rows.some((r) => r.targets.some((t) => key(t) === key(segment)))) continue;
        const roles = Array.isArray(hint['roles']) ? hint['roles'].map(clean).filter(usable) : [];
        add(
          {
            product,
            channel: '画像客群',
            targets: [segment],
            roles,
            relationship: 'BUYER',
            cooperation: '核对直接采购或渠道供货',
            rationale: usable(scenario) ? scenario : '画像列出的潜在客群',
            verify: '查该品类采购原文与实际签约主体',
            priority: documented ? 'A' : 'B',
          },
          documented ? 'DOCUMENT' : 'PROFILE',
        );
      }
      for (const segment of preferred) {
        if (!usable(segment) || excluding(segment, excluded)) continue;
        const hit = rows.find((r) => r.targets.some((t) => key(t) === key(segment)) || key(r.channel) === key(segment));
        if (hit) {
          if (hit.relationship !== 'INFLUENCER' && ready) hit.priority = 'A';
          hit.basis = 'PREFERENCE';
          continue;
        }
        add(
          {
            product,
            channel: '企业指定方向',
            targets: [segment],
            roles: ['采购负责人'],
            relationship: 'BUYER',
            priority: 'A',
            cooperation: '核实合作方式',
            rationale: '企业希望优先了解这类客户',
            verify: '确认该类机构是否采购这一产品、服务或配套能力',
          },
          'PREFERENCE',
        );
      }
      for (const [channel, targets, cooperation, roles, rationale, verify, relationship = 'BUYER'] of needsFallback
        ? possibilities(product, industry, context)
        : []) {
        if (rows.some((r) => key(r.channel) === key(channel) && r.relationship === relationship)) continue;
        add(
          {
            product,
            channel,
            targets: targets.split('、'),
            roles: roles.split('、'),
            relationship,
            cooperation,
            rationale,
            verify,
            priority:
              channel === '礼品与文创'
                ? 'C'
                : known.some((f) => targets.split('、').some((t) => f.claimText.includes(t))) ||
                    (channel === '品牌与定制' && /代工|贴牌|自有品牌|OEM|ODM/i.test(context)) ||
                    (channel === '专业零售' && /画材|美术用品|画笔|art supplies/i.test(product)) ||
                    (channel === '工程与交付' && /工程|输电|线路|EPC/.test(context))
                  ? 'A'
                  : 'B',
          },
          'INFERRED',
        );
      }
      return {
        product,
        ...(meta ? { series: { family: meta.family, label: meta.label, count } } : {}),
        ready,
        question: !hasProduct
          ? '请先核对这个产品或服务是否独立供应。'
          : !hasUse
            ? meta
              ? '这个系列适用于什么场景？请补充对应资料，不能沿用其他系列的用途。'
              : '它通常用在哪里，由谁采购和验收？'
            : undefined,
        rows: rows.sort((a, b) => a.priority.localeCompare(b.priority)),
      };
    })
    .sort((a, b) => Number(b.ready) - Number(a.ready) || Number(!!b.series) - Number(!!a.series));
  // Legacy profiles have unscoped buyer hints. Keep those visible without attributing them to every SKU.
  const rows: Row[] = [];
  for (const r of routes) if (r.product === '企业整体') addRoute(rows, false, excluded, r, 'INFERRED');
  const globalBuyers = documentedBuyerFacts(facts.filter((f) => !f.product && !f.sensitive && hasFactSource(f)));
  if (groups.length !== 1)
    for (const raw of hints) {
      if (!raw || typeof raw !== 'object') continue;
      const segment = clean((raw as Record<string, unknown>)['segment']);
      if (
        !usable(segment) ||
        excluding(segment, excluded) ||
        groups.some((g) => g.rows.some((r) => r.basis !== 'INFERRED' && r.targets.some((t) => key(t) === key(segment)))) ||
        rows.some((r) => r.targets.some((t) => key(t) === key(segment)))
      )
        continue;
      const documented = globalBuyers.some((f) => norm(f.claimText).includes(norm(segment)));
      rows.push({
        product: '企业整体',
        channel: '画像客群',
        targets: [segment],
        roles: [],
        relationship: 'BUYER',
        cooperation: '待确认对应产品',
        rationale: '原画像中未关联到具体产品的方向',
        verify: '先确认对应产品与采购场景',
        priority: 'B',
        basis: documented ? 'DOCUMENT' : 'PROFILE',
      });
    }
  if (rows.length) groups.push({ product: '企业整体', ready: false, question: '这些客户分别会采购哪一类产品或服务？', rows });
  return groups;
}
