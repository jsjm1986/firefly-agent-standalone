/**
 * 遂宁试点企业用途事实深层提取（安全终审 Wave 1 数据补救）。
 *
 * 背景：批次开户只搬运了顶层 products 数组（CORE_PRODUCT）——独立的用途事实全库
 * 为零，141 户无一达到系统自身就绪链。但源数据深层躺着未搬运矿藏：
 * portrait.productionFacts（42 户有「产品与应用」条目）与 marketInsightV23（按产品
 * 的用途洞察）。本脚本把这些事实提取为 APPLICATION 类 claims——
 *
 * 纪律（与批次导入同一诚实标准，且更进一步）：
 * - 一律 DRAFT 状态待人核——绝不出生即 APPROVED（审查教训：零审批记录的 APPROVED
 *   是语义污染）。企业在澄清闭环中确认即转正，负担从「逐产品回答」降为「确认即可」；
 * - 证据摘录逐字引用源文并注明出处——满足系统逐字锚定纪律，不加一字增补；
 * - 幂等：同租户同文本已存在即跳过，可重复执行；
 * - 默认干跑（dry-run）出报告，--apply 才落库。
 *
 * 通道：机械规则（productionFacts/marketInsightV23 明确用途句）+ 模型辅助
 * （DeepSeek 通读该户全量源材料抽取用途事实——每条必须逐字引用源文作证据，
 * 落库前机械校验引文确为源料子串，通不过校验的一律丢弃并记数）。
 *
 * 用法：
 *   node scripts/suining-application-extract.mjs --db postgres://... [--apply] [--only sn-002,sn-021] [--model]
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
    return acc;
  }, []),
);
const DB_URL = args.db;
const APPLY = Boolean(args.apply);
const ONLY = args.only ? new Set(String(args.only).split(',')) : null;
const DATA_FILE = args.data ?? '/Users/a1234/Downloads/遂宁制造平台/资料/原始企业产品主库.json';
if (!DB_URL) {
  console.error('需要 --db');
  process.exit(1);
}

// 16 户第一梯队试点（产品≥10 且真实邮箱）——源数据 id
const PILOT_IDS = [
  'sn-002',
  'sn-065',
  'sn-085',
  'sn-001',
  'sn-021',
  'sn-026',
  'sn-035',
  'sn-036',
  'sn-037',
  'sn-042',
  'sn-045',
  'sn-046',
  'sn-093',
  'sn-112',
  'sn-119',
  'sn-141',
];

// 用途承载标记（对齐 profile-readiness 的 explicitUse 纪律：用于/适合/配套/服务场景）
const USE_MARK =
  /用于|适合|适用|配套|服务于|广泛应用|主要应用|用来|面向|应用(?:方向|领域|范围|场景|行业)?(?:包括|涵盖|覆盖|为)|(?:广泛)?(?:应用|服务|覆盖)(?:于|范围|领域)|覆盖.{0,6}(?:行业|领域|市场|场景)|\bfor\b|used in/i;
// 排除：纯产能/工艺/资质描述不是用途
const NON_USE = /生产能力|年产|注册资本|成立|占地|员工|获得.{0,4}认证|通过.{0,4}认证|GB\/T|ISO\d/;

/** 把多语种条目的中文正文按句切分，筛出承载用途的独立分句。 */
function useClauses(text) {
  if (!text) return [];
  return text
    .split(/[。；;\n]/)
    .map((s) => s.trim().replace(/^[，,、]+|[，,、]+$/g, ''))
    .filter(
      (s) =>
        s.length >= 6 &&
        s.length <= 120 &&
        USE_MARK.test(s) &&
        !NON_USE.test(s) &&
        // 元叙述剔除：编辑对网站的描述不是企业事实（「官网介绍其…」「页面列有…」），
        // 且存疑标注语境（「暂不据此确定」「本条仅采用」）整句回避——机械通道无能力分辨。
        !/官网介绍|网站介绍|页面列有|本条仅|据此确定|官网提供|目录展示|设置.{0,4}入口/.test(s),
    );
}

const data = JSON.parse(readFileSync(DATA_FILE, 'utf8'));
const companies = data.companies ?? [];
const products = data.products ?? [];
const zh = (v) => (typeof v === 'string' ? v : (v?.zh ?? ''));

const pool = new pg.Pool({ connectionString: DB_URL, max: 2 });
const report = { matched: 0, unmatched: [], extracted: [], skippedExisting: 0, inserted: 0, errors: [] };

for (const snId of PILOT_IDS) {
  if (ONLY && !ONLY.has(snId)) continue;
  const src = companies.find((c) => c.id === snId);
  if (!src) {
    report.unmatched.push(`${snId}: 源数据缺失`);
    continue;
  }
  const name = zh(src.name);
  // 租户定位：法定名包含匹配（源数据名多为全称核心段）
  const tenantRows = await pool.query(
    `SELECT t.id AS tenant_id, c.id AS company_id, c.legal_name FROM tenants t
     JOIN companies c ON c.tenant_id = t.id
     WHERE c.legal_name LIKE $1 OR $2 LIKE '%' || c.legal_name || '%' LIMIT 2`,
    [`%${name.replace(/^(四川|遂宁)/, '').slice(0, 6)}%`, name],
  );
  if (tenantRows.rows.length !== 1) {
    report.unmatched.push(`${snId} ${name}: 生产库匹配 ${tenantRows.rows.length} 户——需人工核对`);
    continue;
  }
  const { tenant_id: tenantId, company_id: companyId, legal_name: legalName } = tenantRows.rows[0];
  report.matched += 1;

  // 画像版本：用途主张挂最新画像版本（与既有 claims 一致）
  const pv = await pool.query(`SELECT id FROM profile_versions WHERE tenant_id=$1 AND company_id=$2 ORDER BY version DESC LIMIT 1`, [
    tenantId,
    companyId,
  ]);
  const profileVersionId = pv.rows[0]?.id ?? null;

  // ---- 提取通道 1：productionFacts[products] 企业级用途分句 ----
  const facts = src.portrait?.productionFacts ?? [];
  const candidates = [];
  for (const fact of facts) {
    if (fact.key !== 'products') continue;
    for (const clause of useClauses(zh(fact.value))) {
      candidates.push({ product: null, text: clause, basis: 'portrait.productionFacts' });
    }
  }
  // ---- 提取通道 2：officialOverviewV28.intro 编辑蒸馏文的用途句 ----
  const intro = src.officialOverviewV28?.intro ?? '';
  for (const clause of useClauses(intro)) {
    candidates.push({ product: null, text: clause, basis: 'officialOverviewV28' });
  }
  // ---- 提取通道 3：marketInsightV23 产品级用途洞察 ----
  for (const p of products.filter((x) => x.companyId === snId && x.marketInsightV23)) {
    const insight = p.marketInsightV23;
    const prodName = zh(p.name);
    for (const clause of useClauses(zh(insight.overview))) {
      candidates.push({ product: prodName || null, text: clause, basis: 'marketInsightV23' });
    }
  }
  // 去重（同文本）
  const seen = new Set();
  const unique = candidates.filter((c) => {
    const k = `${c.product}|${c.text}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  for (const cand of unique) {
    const excerpt = cand.text; // 同上纪律：证据=逐字原文
    // 幂等：同租户同类同文本已存在（任意状态）即跳过
    const exists = await pool.query(`SELECT 1 FROM claims WHERE tenant_id=$1 AND category='APPLICATION' AND claim_text=$2 LIMIT 1`, [
      tenantId,
      cand.text,
    ]);
    if (exists.rows.length) {
      report.skippedExisting += 1;
      continue;
    }
    report.extracted.push({ snId, legalName, product: cand.product, text: cand.text });
    if (APPLY) {
      try {
        const srcRow = await pool.query(
          `SELECT id FROM source_documents WHERE tenant_id=$1 AND company_id=$2 AND kind IN ('catalog','website-evidence') ORDER BY CASE kind WHEN 'catalog' THEN 0 ELSE 1 END LIMIT 1`,
          [tenantId, companyId],
        );
        const sourceId = srcRow.rows[0]?.id ?? null;
        await pool.query(
          `INSERT INTO claims(tenant_id,company_id,profile_version_id,source_id,category,claim_text,confidence,status,sensitive,product,evidence_excerpt,evidence_ordinal,locked)
           VALUES($1,$2,$3,$4,'APPLICATION',$5,0.7,'DRAFT',false,$6,$7,0,false)`,
          [tenantId, companyId, profileVersionId, sourceId, cand.text, cand.product, excerpt],
        );
        report.inserted += 1;
      } catch (err) {
        report.errors.push(`${legalName}: ${err.message.slice(0, 100)}`);
      }
    }
  }
}

// ---- 提取通道 4（--model）：DeepSeek 模型辅助抽取 ----
// 机械规则只能捕捉明写出来的用途句；模型通道通读该户全部源材料（productionFacts
// 全量/overview/产品名清单/marketInsight），凭语义判断哪些句子承载用途事实，
// 且能分辨源编辑的存疑标注（如王力「地方产品线暂不据此确定」即不提取）。
// 诚实硬闸：每条事实必须带逐字引文，且引文必须是提供给模型的源料原文子串——
// 校验不过的条目落不了库，模型无法编造证据。
// 机械通道候选灌入去重台账——模型同义句不再重复
globalThis.__snormdup = new Set();
for (const x of report.extracted) {
  const nk = x.text.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').slice(0, 30);
  globalThis.__snormdup.add(`normdup:${x.snId}:${nk}`);
}

if (args.model) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  const baseUrl = process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1';
  if (!apiKey) {
    console.error('--model 需要环境变量 DEEPSEEK_API_KEY');
    process.exit(1);
  }
  console.log('\n模型辅助通道启动（逐户通读源材料）…');
  for (const snId of PILOT_IDS) {
    if (ONLY && !ONLY.has(snId)) continue;
    const src = companies.find((c) => c.id === snId);
    if (!src) continue;
    const name = zh(src.name);
    // 复用前面的租户定位
    const tenantRows = await pool.query(
      `SELECT t.id AS tenant_id, c.id AS company_id, c.legal_name FROM tenants t
       JOIN companies c ON c.tenant_id = t.id
       WHERE c.legal_name LIKE $1 OR $2 LIKE '%' || c.legal_name || '%' LIMIT 2`,
      [`%${name.replace(/^(四川|遂宁)/, '').slice(0, 6)}%`, name],
    );
    if (tenantRows.rows.length !== 1) continue;
    const { tenant_id: tenantId, company_id: companyId, legal_name: legalName } = tenantRows.rows[0];
    const pv = await pool.query(`SELECT id FROM profile_versions WHERE tenant_id=$1 AND company_id=$2 ORDER BY version DESC LIMIT 1`, [
      tenantId,
      companyId,
    ]);
    const profileVersionId = pv.rows[0]?.id ?? null;

    // 装配该户全量源料（ bounded——catalogue 产品名截前 60 条）
    const prods = products.filter((x) => x.companyId === snId);
    const factsText = (src.portrait?.productionFacts ?? []).map((f) => `【${f.key}】${zh(f.value)}`).join('\n');
    const ov28 = src.officialOverviewV28 ?? {};
    const overview = ov28.intro ?? '';
    // 二轮拓宽（首轮盲点）：结构化 applications/capabilities 数组才是最富用途矿脉——
    // intro 只是编辑蒸馏文；scopeNote 携带归属纪律必须一并给模型看。
    const ovApps = (ov28.applications ?? []).length ? `【官网应用方向】\n${ov28.applications.join('\n')}` : '';
    const ovCaps = (ov28.capabilities ?? []).length ? `【官网能力】\n${ov28.capabilities.join('\n')}` : '';
    const ovScope = ov28.scopeNote ? `【编辑归属说明】\n${ov28.scopeNote}` : '';
    const ovProds = (ov28.products ?? []).length ? `【官网产品方向】\n${ov28.products.join('\n')}` : '';
    const prodNames = prods
      .map((x) => zh(x.name))
      .filter(Boolean)
      .slice(0, 60)
      .join('、');
    const insights = prods
      .filter((x) => x.marketInsightV23?.overview)
      .map((x) => `【${zh(x.name)}】${zh(x.marketInsightV23.overview)}`)
      .join('\n');
    const prodNotes = prods
      .filter((x) => x.research?.availabilityNote && x.research?.evidenceQuote)
      .slice(0, 30)
      .map((x) => `【${zh(x.name)}】${x.research.availabilityNote}`)
      .join('\n');
    const corpus = [
      `企业：${legalName}`,
      factsText && `【生产事实】\n${factsText}`,
      overview && `【官网概述】\n${overview}`,
      ovApps,
      ovCaps,
      ovProds,
      ovScope,
      prodNames && `【产品名录】\n${prodNames}`,
      insights && `【产品洞察】\n${insights}`,
      prodNotes && `【产品说明】\n${prodNotes}`,
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 12_000);
    if (corpus.length < 200) continue;

    const prompt = `你是外贸资料提取员。以下是遂宁企业「${legalName}」的公开源材料。请提取**产品用途/应用方向**类事实——即「什么产品用于什么场景/行业/设备」的陈述。

纪律：
1. 只提取源材料中真实存在的事实，每条必须附**逐字摘录**（evidence）——从你阅读的材料原文中逐字复制，不得改写一个字；
2. 源材料编辑明确标注存疑/未确定的内容（如「暂不据此确定」「未明确」「不代表」「需单独确认」）一律不提取；
2b. 归属铁律：材料中属于集团/总部/异地法人/品牌方的能力与用途，**不得**归入该遂宁本地主体——除非原文明确说明该能力/产线位于遂宁或属于该本地公司。【编辑归属说明】段是最高优先级判据；企业服务类能力（如封测、代工、定制生产）若原文定位于本地，可作为「为哪类客户提供什么服务」的用途事实提取；
3. 提取的是用途事实，不是产能/资质/工艺/公司介绍；
4. 若能判断所属具体产品，给出 product 字段（产品名必须与材料名录一致）；企业通用级则 product 为 null；
5. claim 字段：把事实改写为一句通顺的中文用途陈述（20-80 字），但 evidence 必须逐字；
6. 禁止循环废话：「X用于X场景」这类仅复述产品名的陈述一文不值——用途必须给出产品名之外的新信息（行业/设备/场景/对象）；
6b. 禁止采购咨询腔：「采购时需关注…」「选型要按…」「采购用途与X不同」这类采购建议/选型指南**不是用途事实**——用途事实只陈述产品应用于什么行业/设备/场景/对象，不陈述怎么采购；
6. 最多提取 8 条最有价值的；材料确实没有用途信息就返回空数组。

输出严格 JSON（不要任何其他文字）：{"facts":[{"claim":"...","evidence":"...","product":null}]}

源材料：
${corpus}`;

    try {
      const resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
          temperature: 0,
        }),
        signal: AbortSignal.timeout(90_000),
      });
      if (!resp.ok) {
        report.errors.push(`${legalName}: 模型接口 ${resp.status}`);
        continue;
      }
      const payload = await resp.json();
      const text = payload.choices?.[0]?.message?.content ?? '{}';
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        report.errors.push(`${legalName}: 模型输出非 JSON`);
        continue;
      }
      const items = Array.isArray(parsed.facts) ? parsed.facts : [];
      let accepted = 0;
      let rejected = 0;
      for (const item of items.slice(0, 8)) {
        const claim = String(item.claim ?? '').trim();
        const evidence = String(item.evidence ?? '').trim();
        const product = item.product ? String(item.product).trim() : null;
        // 逐字锚定硬校验：引文必须是源料原文子串（归一化空白后比对）
        const normCorpus = corpus.replace(/\s+/g, '');
        if (!claim || claim.length < 10 || !evidence || evidence.length < 8 || !normCorpus.includes(evidence.replace(/\s+/g, ''))) {
          rejected += 1;
          continue;
        }
        // 采购咨询腔过滤：用途事实不教采购
        if (/采购时|采购需|选型|采购用途/.test(claim)) {
          rejected += 1;
          continue;
        }
        // 循环废话过滤：剥除产品名后用途增量不足 6 字=仅复述产品名（如「X用于X场景」）
        const stripped = product ? claim.replaceAll(product, '') : claim;
        const novelty = stripped.replace(/用于|自控|场景|类|型|的|，|。|、|\s/g, '');
        if (novelty.length < 6) {
          rejected += 1;
          continue;
        }
        // 跨通道近似去重：归一化后前 30 字撞车即弃（机械通道同义句已在库/在途）
        const normKey = claim.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').slice(0, 30);
        const seenKey = `normdup:${snId}:${normKey}`;
        if (globalThis.__snormdup?.has(seenKey)) {
          rejected += 1;
          continue;
        }
        (globalThis.__snormdup ??= new Set()).add(seenKey);
        const exists = await pool.query(`SELECT 1 FROM claims WHERE tenant_id=$1 AND category='APPLICATION' AND claim_text=$2 LIMIT 1`, [
          tenantId,
          claim,
        ]);
        if (exists.rows.length) {
          report.skippedExisting += 1;
          continue;
        }
        // 证据字段只承载逐字原文（系统 isUseFact 要求证据自证用途，元叙述封套会毒化判定）；溯源归属由 source_id 链承担。
        const excerpt = evidence;
        report.extracted.push({ snId, legalName, product, text: claim });
        accepted += 1;
        if (APPLY) {
          // 溯源链修复（首轮缺陷）：hasFactSource 要求 source_id+excerpt 双全——
          // 链接该户 catalog/website-evidence 源文档，否则事实核验后仍对就绪链隐形。
          const srcRow = await pool.query(
            `SELECT id FROM source_documents WHERE tenant_id=$1 AND company_id=$2 AND kind IN ('catalog','website-evidence') ORDER BY CASE kind WHEN 'catalog' THEN 0 ELSE 1 END LIMIT 1`,
            [tenantId, companyId],
          );
          const sourceId = srcRow.rows[0]?.id ?? null;
          await pool.query(
            `INSERT INTO claims(tenant_id,company_id,profile_version_id,source_id,category,claim_text,confidence,status,sensitive,product,evidence_excerpt,evidence_ordinal,locked)
             VALUES($1,$2,$3,$4,'APPLICATION',$5,0.7,'DRAFT',false,$6,$7,0,false)`,
            [tenantId, companyId, profileVersionId, sourceId, claim, product, excerpt],
          );
          report.inserted += 1;
        }
      }
      console.log(`  ${legalName}: 采纳 ${accepted} 条，锚定校验拒 ${rejected} 条`);
    } catch (err) {
      report.errors.push(`${legalName}: ${err.message?.slice(0, 90) ?? err}`);
    }
  }
}

console.log(`\n==== 用途事实提取报告（${APPLY ? '落库模式' : '干跑模式'}）====`);
console.log(`租户匹配: ${report.matched} 户; 未匹配: ${report.unmatched.length}`);
for (const u of report.unmatched) console.log(`  ⚠ ${u}`);
console.log(
  `提取候选: ${report.extracted.length} 条; 幂等跳过: ${report.skippedExisting}; ${APPLY ? `落库: ${report.inserted}` : '（干跑未落库）'}`,
);
if (report.errors.length) {
  console.log('错误:');
  for (const e of report.errors) console.log(`  ✗ ${e}`);
}
const byCompany = {};
for (const x of report.extracted) {
  byCompany[x.legalName] = (byCompany[x.legalName] ?? 0) + 1;
}
console.log('\n分户明细:');
for (const [name, n] of Object.entries(byCompany).sort((a, b) => b[1] - a[1])) console.log(`  ${name}: ${n} 条`);
if (!APPLY) console.log('\n样本（前 8 条）:');
for (const x of report.extracted.slice(0, 8)) console.log(`  [${x.product ?? '企业级'}] ${x.text}`);
await pool.end();
