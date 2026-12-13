import { describeProcurement, readProcurementFindings } from '@firefly/shared';
/**
 * 市场报告可打印 HTML 构建器 —— 简化移植自旧前端 `firefly-webapp/src/reports/marketReports.ts`。
 *
 * 与旧前端版本的差异（简化点）：
 * - 国别数据直接取已保存分析版本的 priorityCountries（评分/依据原样），
 *   不做旧前端 marketRows 与 WITS 历史序列的页面级合并；
 * - 范围口径直接使用已保存 scope，不支持页面临时筛选覆盖（旧报告本身亦声明不使用未保存条件）；
 * - 五种报告类型、封面/依据区/打印按钮/排版样式与中文文案原样保留。
 */

export type MarketReportType = 'EXECUTIVE' | 'COUNTRY_PRIORITY' | 'BUYER_ICP' | 'MARKET_ENTRY' | 'COMPETITIVE_POSITIONING';

export const marketReportTypes: readonly MarketReportType[] = [
  'EXECUTIVE',
  'COUNTRY_PRIORITY',
  'BUYER_ICP',
  'MARKET_ENTRY',
  'COMPETITIVE_POSITIONING',
];

interface ReportDefinition {
  readonly type: MarketReportType;
  readonly title: string;
  readonly shortTitle: string;
  readonly audience: string;
  readonly purpose: string;
}

const catalog: readonly ReportDefinition[] = [
  {
    type: 'EXECUTIVE',
    title: '全球市场综合分析报告',
    shortTitle: '全球市场综合分析',
    audience: '老板、外贸总监、经营管理层',
    purpose: '用一份总报告完整回答市场机会、国家优先级、目标买方、进入策略与主要风险。',
  },
  {
    type: 'COUNTRY_PRIORITY',
    title: '优先国家选择与比较报告',
    shortTitle: '国家优先级',
    audience: '外贸总监、区域负责人、市场研究人员',
    purpose: '逐国对比需求信号、准入门槛、风险和企业适配度。',
  },
  {
    type: 'BUYER_ICP',
    title: '目标买方 ICP 与决策链报告',
    shortTitle: 'ICP 与买方',
    audience: '获客团队、外贸业务员、运营人员',
    purpose: '定义应该找什么企业、找哪些角色、核验哪些信号。',
  },
  {
    type: 'MARKET_ENTRY',
    title: '市场进入与 90 天获客行动报告',
    shortTitle: '市场进入行动',
    audience: '外贸团队、运营、内容与渠道负责人',
    purpose: '把市场判断转成渠道、资料、候选池和 30/60/90 天任务。',
  },
  {
    type: 'COMPETITIVE_POSITIONING',
    title: '竞争格局与差异化定位报告',
    shortTitle: '竞争格局与定位',
    audience: '外贸总监、销售团队、品牌与内容负责人',
    purpose: '明确在目标市场与同类供应商竞争时，应该突出什么、避免什么、补齐什么。',
  },
];

export interface MarketReportInput {
  readonly type: MarketReportType;
  readonly companyName: string;
  readonly companyLegalName: string;
  readonly companyPositioning: string;
  readonly companySummary: string;
  readonly coreProducts: readonly string[];
  readonly profileVersion: number | null;
  readonly approvedClaimCount: number;
  readonly reportVersion: number;
  readonly modelMode: string;
  readonly scope: Record<string, unknown>;
  readonly analysis: Record<string, unknown>;
  readonly evidence: readonly Record<string, unknown>[];
}

const rec = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const records = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? (value as Array<Record<string, unknown>>) : []);
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const text = (value: unknown): string => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character,
  );
}

function safeHttpUrl(value: unknown): string {
  try {
    const url = new URL(String(value ?? ''));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

function bulletList(items: readonly string[]): string {
  return items.length ? `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : '<p class="muted">暂无可用内容。</p>';
}

function strategyLabel(value: unknown): string {
  return value === 'FOCUS' ? '重点市场深挖' : value === 'BROAD' ? '全球机会扫描' : '按理想客户筛选';
}

function fileName(value: string): string {
  return value.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_');
}

/** 构建可打印市场报告 HTML。返回标题、建议文件名与完整 HTML 文档。 */
export function buildMarketReportHtml(input: MarketReportInput): { title: string; filename: string; html: string } {
  const definition = catalog.find((item) => item.type === input.type) ?? catalog[0]!;
  const countries = records(input.analysis['priorityCountries']);
  const buyerSegments = records(input.analysis['buyerSegments']);
  const acquisitionPlan = records(input.analysis['acquisitionPlan']);
  const limitations = strings(input.analysis['limitations']);
  const regions = strings(input.scope['regions']);
  const targetBuyers = strings(input.scope['buyerSegments']);

  const countryRows = countries
    .map(
      (item, index) =>
        `<tr><td>${index + 1}</td><td>${escapeHtml(text(item['countryNameZh']) || text(item['countryCode']))} (${escapeHtml(text(item['countryCode']))})</td><td><strong>${escapeHtml(text(item['score']))}</strong></td><td>${escapeHtml(text(item['rationale']))}</td><td>${escapeHtml(strings(item['demandSignals']).join('；') || '待补证据')}</td><td>${escapeHtml(strings(item['entryRequirements']).join('；') || '待核验')}</td><td>${escapeHtml(strings(item['risks']).join('；') || '待核验')}</td></tr>`,
    )
    .join('');
  const buyerRows = buyerSegments
    .map(
      (item) =>
        `<tr><td>${escapeHtml(text(item['segment']))}</td><td>${escapeHtml(strings(item['roles']).join('、'))}</td><td>${escapeHtml(strings(item['buyingScenarios']).join('、'))}</td><td>主体真实性、业务角色、当前信号、决策职能与可用渠道</td></tr>`,
    )
    .join('');
  const planRows = acquisitionPlan
    .map(
      (item) =>
        `<tr><td>${escapeHtml(text(item['market']))}</td><td>${escapeHtml(text(item['targetCount']) || '待确定')}</td><td>${escapeHtml(strings(item['channels']).join('、'))}</td><td>${escapeHtml(text(item['firstAction']))}</td></tr>`,
    )
    .join('');
  const evidenceRows = input.evidence
    .map((item, index) => {
      const sourceUrl = safeHttpUrl(item['sourceUrl']);
      const title = text(item['sourceTitle']) || text(item['title']) || '未命名来源';
      const confidence = Number(item['confidence'] ?? 0);
      return `<tr><td>${index + 1}</td><td>${sourceUrl ? `<a href="${escapeHtml(sourceUrl)}" target="_blank" rel="noreferrer">${escapeHtml(title)}</a>` : escapeHtml(title)}</td><td>${escapeHtml(text(item['sourceTier']) || '待分级')}</td><td>${escapeHtml(text(item['publishedAt']) || '日期未公开')}</td><td>${confidence ? `${Math.round(confidence * 100)}%` : '待评估'}</td><td>${escapeHtml(text(item['claim']) || text(item['summary']))}</td></tr>`;
    })
    .join('');

  const reportBody: Record<MarketReportType, string> = {
    EXECUTIVE: executiveBody(input, countries, countryRows, limitations),
    COUNTRY_PRIORITY: countryBody(countries, countryRows),
    BUYER_ICP: buyerBody(buyerRows, targetBuyers),
    MARKET_ENTRY: entryBody(countries, planRows),
    COMPETITIVE_POSITIONING: competitiveBody(input, countries, evidenceRows, limitations),
  };
  const findings = readProcurementFindings(input.analysis['procurementResearch']);
  const appendix = findings.length
    ? '<h2>采购原文、岗位与联系入口</h2>' +
      '<p>请核对公告变更和现任职责。公开邮箱仅为线索，发送前需另行确认用途和联系权限。</p>' +
      findings
        .map((f) => {
          const url = safeHttpUrl(f.sourceUrl);
          return (
            '<section class="country"><strong>' +
            escapeHtml(f.countryCode + ' · ' + describeProcurement(f)) +
            '</strong><p>' +
            escapeHtml(f.sourceExcerpt) +
            '</p>' +
            (url ? '<a href="' + escapeHtml(url) + '" rel="noreferrer" target="_blank">查看原文</a>' : '') +
            ' · 核对日期 ' +
            escapeHtml(f.checkedAt.slice(0, 10)) +
            '</section>'
          );
        })
        .join('')
    : '';
  const generatedAt = new Date().toLocaleString('zh-CN');
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(input.companyName)}_${escapeHtml(definition.title)}</title>${reportStyles}</head><body><button class="print" onclick="window.print()">打印 / 另存为 PDF</button><main><section class="cover"><small>FIREFLY AI · GLOBAL MARKET INTELLIGENCE</small><h1>${escapeHtml(definition.title)}</h1><p>${escapeHtml(input.companyName)} · 报告 V${input.reportVersion} · ${escapeHtml(generatedAt)}</p></section><section class="basis"><div><small>报告用途</small><strong>${escapeHtml(definition.purpose)}</strong></div><div><small>主要使用人</small><strong>${escapeHtml(definition.audience)}</strong></div><div><small>企业画像</small><strong>V${input.profileVersion ?? '—'} · ${input.approvedClaimCount} 条已确认事实</strong></div><div><small>市场研究口径</small><strong>${escapeHtml(strategyLabel(input.scope['strategy']))} · ${escapeHtml(regions.join('、') || '全球')}</strong></div><div><small>目标买方</strong><strong>${escapeHtml(targetBuyers.join('、') || '以已确认画像为准')}</strong></div><div><small>模型与证据</small><strong>${escapeHtml(input.modelMode)} · ${input.evidence.length} 条外部来源</strong></div></section><div class="notice"><strong>数据边界：</strong>本报告来自已保存的市场分析 V${input.reportVersion}，不使用页面上尚未重新运行的临时筛选条件。市场报告不等于客户名单；候选企业必须在“基于报告进入精准获客”后单独生成。</div>${reportBody[input.type]}${appendix}<footer>本报告由萤火 AI 根据当前企业画像、已确认事实、已保存研究条件和外部证据生成。重要市场决策与对外行动必须人工复核。</footer></main></body></html>`;
  return {
    title: definition.title,
    filename: `${fileName(input.companyName)}_${fileName(definition.shortTitle)}_V${input.reportVersion}.html`,
    html,
  };
}

function executiveBody(
  input: MarketReportInput,
  countries: Array<Record<string, unknown>>,
  countryRows: string,
  limitations: readonly string[],
): string {
  const total = countries.reduce((sum, item) => sum + Math.max(Number(item['score']) || 0, 0), 0) || 1;
  const allocation = countries
    .slice(0, 5)
    .map(
      (item) =>
        `<tr><td>${escapeHtml(text(item['countryNameZh']) || text(item['countryCode']))}</td><td>${escapeHtml(text(item['score']))}</td><td>${Math.round(((Number(item['score']) || 0) / total) * 100)}%</td><td>${escapeHtml(text(item['rationale']))}</td></tr>`,
    )
    .join('');
  return `<h2>1. 经营执行摘要</h2><div class="summary">${escapeHtml(text(input.analysis['executiveSummary']) || '暂无执行摘要')}</div><h2>2. 企业能力边界</h2><p><strong>${escapeHtml(input.companyLegalName)}</strong>：${escapeHtml(input.companyPositioning || '待根据企业资料确认')}</p><p>${escapeHtml(input.companySummary || '暂无企业摘要')}</p><p>本轮使用的核心产品/服务：${escapeHtml(input.coreProducts.join('、') || '待确认')}。</p><h2>3. 市场决策看板</h2><table><thead><tr><th>#</th><th>市场</th><th>评分</th><th>适配判断</th><th>需求信号</th><th>进入门槛</th><th>风险</th></tr></thead><tbody>${countryRows}</tbody></table><h2>4. 前期研究资源建议</h2><p class="muted">以下仅是按当前适配评分计算的前期研究占比，不是销售额预测。</p><table><thead><tr><th>市场</th><th>当前评分</th><th>研究资源建议</th><th>决策理由</th></tr></thead><tbody>${allocation}</tbody></table><h2>5. 管理层待确认决策</h2><ol><li>确定首批要进入精准获客的 1–3 个市场。</li><li>确定每个市场的候选企业数量与人工核验能力。</li><li>确定进入市场前必须补齐的资质、案例、交付与本地化材料。</li></ol><h2>6. 关键限制</h2>${bulletList(limitations)}`;
}

function countryBody(countries: Array<Record<string, unknown>>, countryRows: string): string {
  const detail = countries
    .map(
      (item, index) =>
        `<article class="country"><h3>${index + 1}. ${escapeHtml(text(item['countryNameZh']) || text(item['countryCode']))} <span>${escapeHtml(text(item['score']))}/100</span></h3><p>${escapeHtml(text(item['rationale']))}</p><div class="three"><div><small>需求/机会信号</small>${bulletList(strings(item['demandSignals']))}</div><div><small>进入门槛</small>${bulletList(strings(item['entryRequirements']))}</div><div><small>主要风险</small>${bulletList(strings(item['risks']))}</div></div></article>`,
    )
    .join('');
  return `<h2>1. 国家选择方法</h2><p>用企业能力适配、需求场景、进入门槛、渠道可达性与风险对市场排序。评分是研究优先级，不是市场规模或成交概率。</p><h2>2. 国家横向比较</h2><table><thead><tr><th>#</th><th>市场</th><th>评分</th><th>适配判断</th><th>需求信号</th><th>进入门槛</th><th>风险</th></tr></thead><tbody>${countryRows}</tbody></table><h2>3. 逐国进入判断</h2>${detail}<h2>4. 使用方式</h2><p>选定国家后，再在系统中以该国为范围生成候选企业池。本报告本身不包含已核验客户名单。</p>`;
}

function buyerBody(buyerRows: string, targetBuyers: readonly string[]): string {
  return `<h2>1. ICP 定义</h2><p>本轮目标买方：<strong>${escapeHtml(targetBuyers.join('、') || '以企业画像为准')}</strong>。ICP 是“应该找谁”的研究条件，不是已发现的企业名单。</p><h2>2. 买方类型、决策角色与采购场景</h2><table><thead><tr><th>买方类型</th><th>关键决策角色</th><th>典型采购场景</th><th>入库前必查</th></tr></thead><tbody>${buyerRows}</tbody></table><h2>3. 候选企业评分逻辑</h2><table><thead><tr><th>维度</th><th>回答的问题</th><th>不允许混淆的情况</th></tr></thead><tbody><tr><td>客户匹配</td><td>该企业是否真的符合 ICP 与应用场景？</td><td>不能因为有联系人就判定高匹配。</td></tr><tr><td>采购/业务信号</td><td>近期是否存在值得跟进的公开场景？</td><td>不能把长期业务范围写成实时需求。</td></tr><tr><td>可触达度</td><td>是否存在经核验的官方或个人入口？</td><td>联系人缺失可先保留企业级线索，不得伪造。</td></tr></tbody></table><h2>4. 从 ICP 到精准获客</h2><ol><li>确认本报告中的买方类型和决策角色。</li><li>选择国家、候选数量和必需信号。</li><li>生成候选企业池，再逐家审核证据和客户画像。</li></ol>`;
}

function entryBody(countries: Array<Record<string, unknown>>, planRows: string): string {
  const requirements = [...new Set(countries.flatMap((item) => strings(item['entryRequirements'])))];
  return `<h2>1. 市场进入与获客计划</h2><table><thead><tr><th>市场</th><th>建议候选池</th><th>渠道</th><th>首要行动</th></tr></thead><tbody>${planRows}</tbody></table><h2>2. 进入前资料与准入检查</h2>${bulletList(requirements)}<h2>3. 30 / 60 / 90 天执行路线</h2><table><thead><tr><th>阶段</th><th>主要任务</th><th>交付结果</th><th>停止/调整条件</th></tr></thead><tbody><tr><td>0–30 天</td><td>建立优先市场候选池，核验主体、场景、决策链和渠道。</td><td>可人工复核的候选企业与客户画像。</td><td>主体不真实、场景不匹配或证据不足。</td></tr><tr><td>31–60 天</td><td>按买方场景准备资料和多渠道个性化触达。</td><td>真实执行记录、客户回复和跟进任务。</td><td>重复打扰、无有效入口或客户明确拒绝。</td></tr><tr><td>61–90 天</td><td>复盘市场、ICP、渠道、内容与商机转化。</td><td>下一阶段资源分配和市场调整决定。</td><td>无有效信号或投入与回复不匹配。</td></tr></tbody></table><h2>4. 渠道执行原则</h2><p>Email、LinkedIn、Facebook、WhatsApp 和官网表单必须按客户的已核验入口选择；不因系统支持某渠道就默认客户可通过该渠道触达。</p>`;
}

function competitiveBody(
  input: MarketReportInput,
  countries: Array<Record<string, unknown>>,
  evidenceRows: string,
  limitations: readonly string[],
): string {
  const risks = [...new Set(countries.flatMap((item) => strings(item['risks'])))];
  const requirements = [...new Set(countries.flatMap((item) => strings(item['entryRequirements'])))];
  return `<h2>1. 企业当前竞争定位</h2><p><strong>${escapeHtml(input.companyLegalName)}</strong>：${escapeHtml(input.companyPositioning || '待根据企业资料确认')}</p><p>${escapeHtml(input.companySummary || '暂无企业摘要')}</p><p>核心产品/服务：${escapeHtml(input.coreProducts.join('、') || '待确认')}。</p><h2>2. 买方选择供应商时的关键比较维度</h2><table><thead><tr><th>比较维度</th><th>买方会核验什么</th><th>对外表达原则</th></tr></thead><tbody><tr><td>产品与场景适配</td><td>产品参数、应用边界、环境条件与项目经验</td><td>用具体型号、参数和场景证据表达，不使用空泛优势。</td></tr><tr><td>准入与可信度</td><td>标准、认证、试验报告、审厂和供应商注册</td><td>只陈述已确认资质；缺失项进入补齐计划。</td></tr><tr><td>交付与服务</td><td>产能、交期、包装、贸易条款、本地支持与售后</td><td>按目标市场实际交付条件形成差异化承诺。</td></tr><tr><td>商业与合作方式</td><td>价格结构、样品、经销政策、项目支持与长期稳定性</td><td>根据买方类型分别设计直供、项目与渠道合作主张。</td></tr></tbody></table><h2>3. 目标市场必须满足的竞争门槛</h2>${bulletList(requirements)}<h2>4. 差异化信息架构</h2><ol><li><strong>核心主张：</strong>一句话说明最适合服务哪类买方和采购场景。</li><li><strong>能力证明：</strong>用参数、认证、案例、试验和交付记录支撑主张。</li><li><strong>市场适配：</strong>针对不同国家准入、语言、渠道和服务要求调整表达。</li><li><strong>行动入口：</strong>把资料索取、技术确认、样品或项目评估设为明确下一步。</li></ol><h2>5. 竞争风险与禁止夸大的内容</h2>${bulletList(risks)}<h2>6. 证据附录</h2>${evidenceRows ? `<table><thead><tr><th>#</th><th>来源</th><th>等级</th><th>日期</th><th>置信度</th><th>支持结论</th></tr></thead><tbody>${evidenceRows}</tbody></table>` : '<div class="warning">当前没有可导出的外部证据，差异化判断必须先人工核验。</div>'}<h2>7. 数据限制</h2>${bulletList(limitations)}`;
}

const reportStyles = `<style>body{font-family:Arial,"Microsoft YaHei",sans-serif;color:#202521;margin:0;background:#f1f2ed}main{max-width:1120px;margin:28px auto;padding:48px;background:#fff}h1{font-size:30px;margin:8px 0}h2{font-size:20px;margin-top:36px;padding-bottom:9px;border-bottom:2px solid #a95f43}h3{font-size:16px}.cover{padding:32px;background:#1e2923;color:#fff}.cover small{color:#e0a27e}.basis{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:18px 0}.basis div{border:1px solid #dfe1db;padding:12px}.basis small,.three small{display:block;color:#70776f;margin-bottom:5px}.notice,.summary,.warning{padding:16px;margin:18px 0;background:#f7f2eb;border-left:4px solid #b66749;line-height:1.7}.warning{background:#fff4e7;border-color:#c58a32}.muted{color:#70776f}p,li{line-height:1.72}table{width:100%;border-collapse:collapse;margin:14px 0;font-size:13px}tr{page-break-inside:avoid}th,td{padding:10px;border:1px solid #dfe1db;text-align:left;vertical-align:top}th{background:#f3f2ed}.country{page-break-inside:avoid;border:1px solid #dfe1db;padding:16px;margin:14px 0}.country h3{display:flex;justify-content:space-between}.country h3 span{color:#a95f43}.three{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}.three>div{background:#f6f7f3;padding:12px}footer{margin-top:40px;padding-top:14px;border-top:1px solid #dfe1db;color:#737a73;font-size:12px;line-height:1.65}.print{position:fixed;right:24px;top:24px;border:0;border-radius:8px;padding:12px 18px;background:#b56345;color:#fff;font-weight:700;cursor:pointer}@media print{body{background:#fff}main{margin:0;max-width:none;padding:20px}.print{display:none}.cover{-webkit-print-color-adjust:exact;print-color-adjust:exact}}@media(max-width:760px){main{margin:0;padding:20px}.basis,.three{grid-template-columns:1fr}}</style>`;
