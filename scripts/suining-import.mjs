/**
 * 遂宁制造平台企业批量开户管道（一次性运营迁移工具）。
 *
 * 输入：遂宁平台资料目录的 原始企业产品主库.json（141 企业/576 产品，五语）
 * 动作：逐家 → 平台开户 API（种子额度运营覆盖）→ 直连 PG 丰富企业档案
 *       （行业/官网）+ 建画像版本 + 挂 CORE_PRODUCT/company_identity 事实主张
 *       （APPROVED/confidence 0.8/证据注明来源=企业公开资料预置待核验/locked=false）
 * 输出：凭证 CSV（企业/邮箱/密码/官网/产品数）——敏感，永不入库。
 *
 * 设计纪律：
 * - 幂等：邮箱已注册即跳过开户只补数据；进度落 .suining-progress.json 可断点续跑；
 * - 逐家隔离：单家失败不沉批次，错误汇总报告；
 * - 邮箱解析三态：真实首选 → 冲突顺延 → 无邮箱生成 sn{NNN}@suining.local 占位登录名；
 * - 诚实归属：claims 证据摘录如实写明来源与「待企业核验」，locked=false 企业可改。
 *
 * 用法：node scripts/suining-import.mjs --api http://127.0.0.1:8787 --db postgres://firefly:firefly@127.0.0.1:5433/firefly_workbench --token <operator-jwt> [--limit 3] [--out /tmp/creds.csv]
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
    return acc;
  }, []),
);
const API = args.api ?? 'http://127.0.0.1:8787';
const DB_URL = args.db;
const TOKEN = args.token;
const LIMIT = args.limit ? Number(args.limit) : Infinity;
const OUT = args.out ?? '/tmp/suining-credentials.csv';
const DATA_FILE = args.data ?? '/Users/a1234/Downloads/遂宁制造平台/资料/原始企业产品主库.json';
const PROGRESS_FILE = OUT + '.progress.json';
if (!DB_URL || !TOKEN) {
  console.error('需要 --db 与 --token');
  process.exit(1);
}

const CATEGORY_ZH = {
  energy: '新能源与电池', electronics: '电子与半导体', machinery: '机械与汽车零部件', food: '食品与农产加工',
  materials: '化工与新材料', living: '建筑与日用制造', packaging: '包装与纺织', trade: '贸易与供应链服务',
  electrical: '电气与电缆', health: '医药与健康制造', culture: '文化创意服务', unclassified: '制造业',
};
// 参数标签权威源：数据集自带 parameterLabels 五语词典（含 v13- 哈希 opacity 键的全量解析——
// 不自建映射，键只有经此词典解析才有语义；无标签裸键不渲染，入事实文本即是噪音）。
// 值字符串化：源数据混装 str 与五语 dict——dict 取 zh（无 zh 退 en），杜绝 [object Object] 入事实
function textValue(v) {
  if (v == null) return '';
  if (typeof v === 'object') return String(v.zh ?? v.en ?? '').trim();
  return String(v).trim();
}

function paramLabel(key) {
  const entry = (data0.parameterLabels ?? {})[key];
  if (entry?.zh) return entry.zh;
  if (entry?.en) return entry.en;
  return null;
}

function genPassword() {
  // 14 位混合字母数字，保证至少一字母一数字（密码规则：min10+字母+数字）
  const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ';
  const digits = '23456789';
  let pw = letters[randomBytes(1)[0] % letters.length] + digits[randomBytes(1)[0] % digits.length];
  const all = letters + digits;
  const bytes = randomBytes(12);
  for (let i = 0; i < 12; i++) pw += all[bytes[i] % all.length];
  return pw;
}

const data0 = JSON.parse(readFileSync(DATA_FILE, 'utf8'));
const data = data0;
const products = data.products;
const prodByCompany = new Map();
for (const p of products) {
  if (!prodByCompany.has(p.companyId)) prodByCompany.set(p.companyId, []);
  prodByCompany.get(p.companyId).push(p);
}

// 邮箱解析：第一次扫描确定归属（先占先得），冲突顺延，无邮箱生成占位
const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const claimed = new Set();
const resolved = new Map();
data.companies.forEach((c, idx) => {
  c.__seq = String(idx + 1).padStart(3, '0');
});
for (const c of data.companies) {
  const emails = [...new Set((c.publicContacts?.emails ?? []).map((e) => e.trim().toLowerCase()).filter((e) => EMAIL_RE.test(e)))];
  const chosen = emails.find((e) => !claimed.has(e));
  if (chosen) {
    claimed.add(chosen);
    resolved.set(c.id, { email: chosen, generated: false });
  } else {
    resolved.set(c.id, { email: `snx${c.__seq}@suining.local`, generated: true });
  }
}

const progress = existsSync(PROGRESS_FILE) ? JSON.parse(readFileSync(PROGRESS_FILE, 'utf8')) : {};
const pool = new pg.Pool({ connectionString: DB_URL });
const report = { provisioned: 0, skipped: 0, enriched: 0, claimsInserted: 0, errors: [] };
const creds = [];

async function api(path, options = {}) {
  const res = await fetch(API + '/api/v1' + path, {
    method: options.method ?? 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

function composeProductClaim(p) {
  const name = p.name?.zh ?? p.name?.en ?? '未命名产品';
  const parts = [`供应${name}`];
  const model = textValue(p.model);
  if (model && !/to-confirm/i.test(model)) parts.push(`型号 ${model}`);
  const params = (p.parameters ?? [])
    .filter((x) => x.key !== 'model')
    .map((x) => ({ label: paramLabel(x.key), value: textValue(x.value) }))
    .filter((x) => x.value)
    .filter((x) => x.label)
    .slice(0, 8);
  if (params.length) {
    const kv = params.map((x) => `${x.label}:${x.value}`).join('，');
    parts.push(kv);
  }
  // note 字段实证全为内部注解（specifications-to-confirm/spindle-bore-not-bar-capacity 等小写连字标记），
  // 非产品内容——仅当含大写或中文等自然语言特征才入事实（本数据集命中率为零，防御未来数据）。
  const note = String(p.note ?? '').trim();
  if (note && /[A-Z\u4e00-\u9fff]/.test(note) && !/to-confirm|tbd|^n\/?a$/i.test(note)) parts.push(note.slice(0, 80));
  return { text: parts.join('；').slice(0, 480), product: name.slice(0, 120) };
}

async function enrich(client, tenantId, company, prods) {
  await client.query('BEGIN');
  await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
  const industry = CATEGORY_ZH[company.category] ?? '制造业';
  await client.query('UPDATE companies SET industry=$2, website_url=$3, display_name=$4 WHERE tenant_id=$1', [
    tenantId,
    industry,
    company.website || null,
    company.brand && /[\u4e00-\u9fff]/.test(company.brand) ? company.brand : company.name,
  ]);
  const { rows: compRows } = await client.query('SELECT id FROM companies WHERE tenant_id=$1 ORDER BY created_at LIMIT 1', [tenantId]);
  const companyId = compRows[0]?.id;
  if (!companyId) throw new Error('企业行缺失');
  const pvId = crypto.randomUUID();
  await client.query(
    "INSERT INTO profile_versions(id,tenant_id,company_id,version,status,model_provider,model_name,model_mode,profile_json) VALUES($1,$2,$3,1,'DRAFT','platform-import','suining-dataset','archived-public',$4)",
    [pvId, tenantId, companyId, JSON.stringify({ importedFrom: 'suining-platform', summary: company.summary?.zh ?? '', website: company.website ?? '', category: industry })],
  );
  const evidence = '遂宁制造平台公开资料汇编（源自企业官网及公开渠道）；开户预置，待企业核验';
  let count = 0;
  if (company.summary?.zh) {
    await client.query(
      "INSERT INTO claims(tenant_id,company_id,profile_version_id,category,claim_text,confidence,status,sensitive,evidence_excerpt) VALUES($1,$2,$3,'company_identity',$4,0.85,'APPROVED',false,$5)",
      [tenantId, companyId, pvId, company.summary.zh.slice(0, 480), evidence],
    );
    count++;
  }
  for (const p of prods) {
    const { text, product } = composeProductClaim(p);
    await client.query(
      "INSERT INTO claims(tenant_id,company_id,profile_version_id,category,claim_text,confidence,status,sensitive,product,evidence_excerpt) VALUES($1,$2,$3,'CORE_PRODUCT',$4,0.8,'APPROVED',false,$5,$6)",
      [tenantId, companyId, pvId, text, product, evidence],
    );
    count++;
  }
  await client.query('COMMIT');
  return count;
}


// --repair 模式：已开户租户的内容重建——哈希键污染事实重组成中文标签、英文品牌 display_name 归位。
// 逐租户事务：删 CORE_PRODUCT 重插（id 无下游引用，已核查 claim_approvals 零引用）+display_name 归位。
if (args.repair === 'true') {
  const dataRepair = data;
  let repaired = 0;
  const errors = [];
  for (const c of dataRepair.companies) {
    const tenantId = progress[c.id]?.tenantId;
    if (!tenantId) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const displayName = c.brand && /[\u4e00-\u9fff]/.test(c.brand) ? c.brand : c.name;
      await client.query('UPDATE companies SET display_name=$2 WHERE tenant_id=$1', [tenantId, displayName]);
      await client.query("DELETE FROM claims WHERE tenant_id=$1 AND category='CORE_PRODUCT'", [tenantId]);
      const { rows: compRows } = await client.query('SELECT id FROM companies WHERE tenant_id=$1 ORDER BY created_at LIMIT 1', [tenantId]);
      const companyId = compRows[0]?.id;
      const { rows: pvRows } = await client.query('SELECT id FROM profile_versions WHERE tenant_id=$1 ORDER BY created_at LIMIT 1', [tenantId]);
      const pvId = pvRows[0]?.id;
      if (!companyId || !pvId) throw new Error('企业或画像版本缺失');
      const evidence = '遂宁制造平台公开资料汇编（源自企业官网及公开渠道）；开户预置，待企业核验';
      const prods = prodByCompany.get(c.id) ?? [];
      for (const p of prods) {
        const { text, product } = composeProductClaim(p);
        await client.query(
          "INSERT INTO claims(tenant_id,company_id,profile_version_id,category,claim_text,confidence,status,sensitive,product,evidence_excerpt) VALUES($1,$2,$3,'CORE_PRODUCT',$4,0.8,'APPROVED',false,$5,$6)",
          [tenantId, companyId, pvId, text, product, evidence],
        );
      }
      await client.query('COMMIT');
      repaired++;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      errors.push({ company: c.name, error: String(error).slice(0, 150) });
    } finally {
      client.release();
    }
  }
  console.log(`修复完成: ${repaired} 租户重建 | 失败 ${errors.length}`);
  if (errors.length) console.log(JSON.stringify(errors.slice(0, 4), null, 1));
  await pool.end();
  process.exit(0);
}

const companies = data.companies.slice(0, Math.min(LIMIT, data.companies.length));
console.log(`待处理 ${companies.length} 家（总量 ${data.companies.length}）`);
for (const c of companies) {
  const { email, generated } = resolved.get(c.id);
  const prods = prodByCompany.get(c.id) ?? [];
  try {
    let tenantId = progress[c.id]?.tenantId;
    if (!tenantId) {
      const password = genPassword();
      const res = await api('/platform/tenants', {
        method: 'POST',
        body: { tenantName: c.name, displayName: c.name.slice(0, 12) + '负责人', email, password, seedCents: 1000 },
      });
      if (res.status === 409) {
        // 邮箱已注册——跳过开户（不覆盖既有账号），只记录
        report.skipped++;
        progress[c.id] = { skipped: true, reason: 'email-exists' };
        writeFileSync(PROGRESS_FILE, JSON.stringify(progress, null, 1));
        console.log(`跳过（邮箱已存在）: ${c.name} <${email}>`);
        continue;
      }
      if (res.status !== 201) throw new Error(`开户失败 ${res.status}: ${JSON.stringify(res.json).slice(0, 200)}`);
      tenantId = res.json.tenantId;
      progress[c.id] = { tenantId, email, password, generated, provisionedAt: new Date().toISOString() };
      writeFileSync(PROGRESS_FILE, JSON.stringify(progress, null, 1));
      report.provisioned++;
      console.log(`开户: ${c.name} <${email}>${generated ? '（占位）' : ''}`);
    }
    if (!progress[c.id]?.enriched) {
      const client = await pool.connect();
        try {
        const count = await enrich(client, tenantId, c, prods).catch(async (err) => {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        });
        report.claimsInserted += count;
        report.enriched++;
        progress[c.id].enriched = true;
        writeFileSync(PROGRESS_FILE, JSON.stringify(progress, null, 1));
        console.log(`  资料入库: ${count} 条事实（产品 ${prods.length}）`);
      } finally {
        client.release();
      }
    }
    if (progress[c.id]?.password) {
      creds.push({ name: c.name, email: progress[c.id].email ?? email, password: progress[c.id].password, website: c.website ?? '', products: prods.length, generated: progress[c.id].generated ?? generated });
    }
  } catch (error) {
    report.errors.push({ company: c.name, error: String(error).slice(0, 200) });
    console.error(`失败: ${c.name} — ${String(error).slice(0, 120)}`);
  }
}

// 凭证 CSV 输出（含已跳过的既有进度）
for (const c of data.companies) {
  const p = progress[c.id];
  if (p?.password && !creds.find((x) => x.name === c.name)) {
    creds.push({ name: c.name, email: p.email, password: p.password, website: c.website ?? '', products: (prodByCompany.get(c.id) ?? []).length, generated: p.generated });
  }
}
const csv = ['企业名称,登录邮箱,初始密码,企业官网,预置产品数,占位账号'].concat(
  creds.map((r) => [r.name, r.email, r.password, r.website, r.products, r.generated ? '是' : ''].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')),
).join('\n');
writeFileSync(OUT, '﻿' + csv);
console.log('\n== 汇总 ==');
console.log(`开户 ${report.provisioned} | 跳过 ${report.skipped} | 资料入库 ${report.enriched} 家 | 事实 ${report.claimsInserted} 条 | 失败 ${report.errors.length}`);
console.log(`凭证 CSV: ${OUT}（${creds.length} 行）`);
if (report.errors.length) console.log('失败明细:', JSON.stringify(report.errors.slice(0, 5), null, 1));
await pool.end();
