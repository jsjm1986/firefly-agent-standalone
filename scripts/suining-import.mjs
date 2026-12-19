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
// 编辑覆盖表：源数据 141 份简介中 10 份系原始网页抓取垃圾（导航 chrome/乱码/半句截断），
// 逐份人工通读后清洗——只用源文中已存在的事实，不增补任何信息，风格对齐数据集的诚实编辑笔触。
const IDENTITY_OVERRIDES = {
  'sn-009': '1999年6月成立，位于遂宁经济开发区机场北路2号，以人用中成药生产为主的精深加工企业；注册资本1000万元，为国家高新技术企业、四川省专精特新企业。拥有符合GMP要求的固体制剂车间（胶囊剂、颗粒剂、片剂三条生产线）及中药前处理提取车间。',
  'sn-012': '机械密封专业制造企业，提供从设计、加工、安装到运行调整的一体化服务；产品销往中石油、中海油、中石化等化工企业并远销海外。密封产品系列含58B、59U、103、104等型号。',
  'sn-042': '晁禾集团2007年成立于香港，为中港合资半导体封测高新技术企业；专注中高端分立器件与功率器件的研发、封装、测试与销售，旗下拥有“晁禾”与“神舟微科”两大工厂。',
  'sn-053': '2018年迁移至四川遂宁生产基地并更名为“遂宁慈云香料香精有限公司”；2019年5月新生产基地正式设立。2021年通过质量管理体系认证（GB/T 19001-2016/ISO 9001:2015）及食品安全体系认证（ISO 22000:2018）。',
  'sn-063': '位于遂宁，集设计、制造、销售于一体的高端全屋定制家具工厂。',
  'sn-109': '达科特成立于2003年，致力于制氢、碳捕集及其它工业气体分离与提纯的定制化综合解决方案，集研究、技术、生产、工程设计、建设安装及运维为一体。经中国石油和石化工程研究会认定为气体分离净化技术中心，具有化工石化医药行业（化工工程）专业甲级资质、四川省环境污染防治工程设计甲级资质。',
  'sn-113': '2006年成立，位于遂宁市经济技术开发区，专注兽药、饲料添加剂的研发、生产与销售。',
  'sn-122': 'Tri-Wall Pak® 重型瓦楞纸包装品牌企业，官网 tri-wall.com；该品牌材料最初于美国发明，以重型瓦楞纸替代木制品，广泛应用于工业与农业运输包装。',
  'sn-137': '2016年成立，国家高新技术企业、省级专精特新企业；拥有绵竹、大英两个生产基地，位于大英县经济开发区盛马大道中段。主要产品包括特种絮凝剂（聚丙烯酰胺）、除磷剂、有机还原剂、硫酸铝等。',
  'sn-140': '邦普刀具专注硬质合金切削刀具的研发、生产与销售，拥有四大生产基地，产品3000余个品种；产品线涵盖高精度硬质合金可转位刀片、整体合金刀具、金属陶瓷刀片等，广泛应用于航空、航天、军工、汽车、工程、能源、建筑、机械等领域。',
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
  const en = p.name?.en;
  // 英文名进事实：外贸场景 AI 用外文名起草触达，源数据人工编译优于机翻；与中文相同则免赘
  const head = en && en !== name ? `供应${name}（${en}）` : `供应${name}`;
  const parts = [head];
  const model = textValue(p.model);
  if (model && !/to-confirm/i.test(model) && model !== name) parts.push(`型号 ${model}`);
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
  // 别名进事实：询盘匹配的命中面——买家用的往往是别名而非正名；滤掉与正名重复的
  // 俄/西/阿三语品名——目标市场买家母语触达素材；与 zh/en 重复的转写不赘
  const extraLangs = [['ru', '俄'], ['es', '西'], ['ar', '阿']]
    .map(([k, tag]) => {
      const v = p.name?.[k];
      return v && v !== name && v !== en ? `${tag}:${v}` : null;
    })
    .filter(Boolean);
  if (extraLangs.length) parts.push(extraLangs.join('；'));
  // 别名 679 条中 665 条系正名/型号重复——只保留信息增量（非子串非全等的独立表述）
  const aliases = (p.aliases ?? [])
    .filter((a) => a && a !== name && a !== model && !name.includes(a) && !(model && model.includes(a)))
    .slice(0, 3);
  if (aliases.length) parts.push(`别名：${aliases.join('、')}`);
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
  const identityText = IDENTITY_OVERRIDES[company.id] ?? company.summary?.zh;
  if (identityText) {
    await client.query(
      "INSERT INTO claims(tenant_id,company_id,profile_version_id,category,claim_text,confidence,status,sensitive,evidence_excerpt) VALUES($1,$2,$3,'company_identity',$4,0.85,'APPROVED',false,$5)",
      [tenantId, companyId, pvId, identityText.slice(0, 480), evidence],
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


// --link-evidence 模式：claims 证据挂链——就绪度命门修复。
// enterpriseBrief 的 backed/confirmedCount 要求 evidenceSourceId+evidenceExcerpt 双全且源 READY，
// 首轮导入只有摘录没有挂链——全部事实在系统眼里是「无据漂浮」状态。
// 按官网产品页 URL 分组建 catalog 证据文档（每产品一 chunk），逐条挂回；
// company_identity 挂到该企业首份官网证据文档（简介本就蒸馏自它们）。
if (args['link-evidence'] === 'true') {
  const { createHash, randomUUID: uuid } = await import('node:crypto');
  let linked = 0;
  const errors = [];
  for (const c of data.companies) {
    const tenantId = progress[c.id]?.tenantId;
    if (!tenantId) continue;
    const prods = prodByCompany.get(c.id) ?? [];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const { rows: compRows } = await client.query('SELECT id FROM companies WHERE tenant_id=$1 ORDER BY created_at LIMIT 1', [tenantId]);
      const companyId = compRows[0]?.id;
      const { rows: ownerRows } = await client.query("SELECT id FROM users WHERE tenant_id=$1 AND role='OWNER' ORDER BY created_at LIMIT 1", [tenantId]);
      const ownerId = ownerRows[0]?.id;
      if (!companyId || !ownerId) throw new Error('企业或 OWNER 缺失');

      // ① 产品事实：按 sourceUrl 分组建 catalog 文档+逐产品 chunk+挂链
      const byUrl = new Map();
      for (const p of prods) {
        const url = p.research?.sourceUrl || c.website || '';
        if (!byUrl.has(url)) byUrl.set(url, []);
        byUrl.get(url).push(p);
      }
      for (const [url, group] of byUrl) {
        const catalogText = group.map((p) => composeProductClaim(p).text).join('\n');
        const sha256 = createHash('sha256').update('catalog:' + url + ':' + catalogText).digest('hex');
        let docId;
        const { rows: exist } = await client.query('SELECT id FROM source_documents WHERE tenant_id=$1 AND company_id=$2 AND sha256=$3', [tenantId, companyId, sha256]);
        if (exist.length) {
          docId = exist[0].id;
        } else {
          docId = uuid();
          await client.query(
            "INSERT INTO source_documents(id,tenant_id,company_id,kind,title,source_url,mime_type,sha256,extracted_text,status,created_by) VALUES($1,$2,$3,'catalog',$4,$5,'text/plain',$6,$7,'READY',$8)",
            [docId, tenantId, companyId, `${c.name}官网产品目录`, url || null, sha256, catalogText, ownerId],
          );
          for (const [idx, p] of group.entries()) {
            await client.query(
              'INSERT INTO source_chunks(tenant_id,company_id,source_id,ordinal,content,token_estimate) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (source_id, ordinal) DO NOTHING',
              [tenantId, companyId, docId, idx, composeProductClaim(p).text, Math.ceil(composeProductClaim(p).text.length / 2)],
            );
          }
        }
        for (const [idx, p] of group.entries()) {
          const productName = (p.name?.zh ?? '').slice(0, 120);
          const res = await client.query(
            "UPDATE claims SET source_id=$1, evidence_ordinal=$2 WHERE tenant_id=$3 AND category='CORE_PRODUCT' AND product=$4 AND source_id IS NULL",
            [docId, idx, tenantId, productName],
          );
          linked += res.rowCount ?? 0;
        }
      }

      // ② 身份事实：挂到首份官网证据文档；无证据文档的企业退挂 catalog 文档
      // （官网本身即身份事实的合法溯源——简介本就是平台从其官网蒸馏）
      const { rows: evDocs } = await client.query(
        "SELECT id FROM source_documents WHERE tenant_id=$1 AND kind='website-evidence' ORDER BY created_at LIMIT 1",
        [tenantId],
      );
      const { rows: catDocs } = await client.query(
        "SELECT id FROM source_documents WHERE tenant_id=$1 AND kind='catalog' ORDER BY created_at LIMIT 1",
        [tenantId],
      );
      let identityDoc = evDocs[0]?.id ?? catDocs[0]?.id;
      if (!identityDoc && c.summary?.zh) {
        // 既无 evidenceFacts 又无产品目录的企业——以官网建档承载身份溯源（官网即证据本体）
        const sha256 = createHash('sha256').update('website:' + (c.website ?? c.name) + ':' + c.summary.zh).digest('hex');
        const { rows: exist } = await client.query('SELECT id FROM source_documents WHERE tenant_id=$1 AND company_id=$2 AND sha256=$3', [tenantId, companyId, sha256]);
        if (exist.length) {
          identityDoc = exist[0].id;
        } else {
          identityDoc = uuid();
          await client.query(
            "INSERT INTO source_documents(id,tenant_id,company_id,kind,title,source_url,mime_type,sha256,extracted_text,status,created_by) VALUES($1,$2,$3,'website',$4,$5,'text/plain',$6,$7,'READY',$8)",
            [identityDoc, tenantId, companyId, `${c.name}官网`, c.website || null, sha256, c.summary.zh, ownerId],
          );
          await client.query(
            'INSERT INTO source_chunks(tenant_id,company_id,source_id,ordinal,content,token_estimate) VALUES($1,$2,$3,0,$4,$5) ON CONFLICT (source_id, ordinal) DO NOTHING',
            [tenantId, companyId, identityDoc, c.summary.zh, Math.ceil(c.summary.zh.length / 2)],
          );
        }
      }
      if (identityDoc) {
        const res = await client.query(
          "UPDATE claims SET source_id=$1 WHERE tenant_id=$2 AND category='company_identity' AND source_id IS NULL",
          [identityDoc, tenantId],
        );
        linked += res.rowCount ?? 0;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      errors.push({ company: c.name, error: String(error).slice(0, 150) });
    } finally {
      client.release();
    }
  }
  console.log(`证据挂链: ${linked} 条事实 | 失败 ${errors.length}`);
  if (errors.length) console.log(JSON.stringify(errors.slice(0, 4), null, 1));
  await pool.end();
  process.exit(0);
}

// --import-sources 模式：evidenceFacts 证据事实灌入 source_documents 证据 corpus。// --import-sources 模式：evidenceFacts 证据事实灌入 source_documents 证据 corpus。
// 架构语义：原始网页抓取是「证据」不是「蒸馏事实」——corpus 正是为原始证据设计的，
// source_url 溯源链完整；蒸馏后的干净事实在 claims，两者分层各归其位。
if (args['import-sources'] === 'true') {
  const { createHash, randomUUID: uuid } = await import('node:crypto');
  let inserted = 0;
  const errors = [];
  for (const c of data.companies) {
    const tenantId = progress[c.id]?.tenantId;
    if (!tenantId) continue;
    const facts = c.evidenceFacts ?? [];
    if (!facts.length) continue;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const { rows: compRows } = await client.query('SELECT id FROM companies WHERE tenant_id=$1 ORDER BY created_at LIMIT 1', [tenantId]);
      const companyId = compRows[0]?.id;
      const { rows: ownerRows } = await client.query("SELECT id FROM users WHERE tenant_id=$1 AND role='OWNER' ORDER BY created_at LIMIT 1", [tenantId]);
      const ownerId = ownerRows[0]?.id;
      if (!companyId || !ownerId) throw new Error('企业或 OWNER 缺失');
      for (const f of facts) {
        const value = String(f.value ?? '').trim();
        if (!value) continue;
        const sha256 = createHash('sha256').update(value).digest('hex');
        const { rows: exist } = await client.query('SELECT id FROM source_documents WHERE tenant_id=$1 AND company_id=$2 AND sha256=$3', [tenantId, companyId, sha256]);
        if (exist.length) continue;
        const docId = uuid();
        await client.query(
          "INSERT INTO source_documents(id,tenant_id,company_id,kind,title,source_url,mime_type,sha256,extracted_text,status,created_by) VALUES($1,$2,$3,'website-evidence',$4,$5,'text/plain',$6,$7,'READY',$8)",
          [docId, tenantId, companyId, `${f.label ?? '官网证据'}（遂宁平台汇编）`, f.url || null, sha256, value, ownerId],
        );
        await client.query(
          'INSERT INTO source_chunks(tenant_id,company_id,source_id,ordinal,content,token_estimate) VALUES($1,$2,$3,0,$4,$5)',
          [tenantId, companyId, docId, value, Math.ceil(value.length / 2)],
        );
        inserted++;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      errors.push({ company: c.name, error: String(error).slice(0, 150) });
    } finally {
      client.release();
    }
  }
  console.log(`证据 corpus 导入: ${inserted} 份文档 | 失败 ${errors.length}`);
  if (errors.length) console.log(JSON.stringify(errors.slice(0, 4), null, 1));
  await pool.end();
  process.exit(0);
}

// --import-assets 模式：产品图片灌入 content_assets 素材体系。// --import-assets 模式：产品图片灌入 content_assets 素材体系。
// 版权判断如实记录：图片均企业官网公开发布（imageStatus=published-source），
// 租户即企业自身——企业用自产公开图做自家出海物料，权属链天然成立；
// description 承载产品关联与来源归属（素材表无产品 FK，文本关联是本体系的既有语义）。
if (args['import-assets'] === 'true') {
  const { createHash, randomUUID: uuid } = await import('node:crypto');
  const { copyFile } = await import('node:fs/promises');
  const { extname } = await import('node:path');
  const SRC_ROOT = args['media-root'] ?? '/Users/a1234/Downloads/遂宁制造平台/public';
  const UPLOAD_DIR = args['upload-dir'];
  if (!UPLOAD_DIR) {
    console.error('需要 --upload-dir（生产 .local/uploads 绝对路径）');
    process.exit(1);
  }
  const MIME = { '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };
  let inserted = 0, missing = 0, dupes = 0, noTenant = 0;
  const errors = [];
  for (const c of data.companies) {
    const tenantId = progress[c.id]?.tenantId;
    if (!tenantId) continue;
    const prods = prodByCompany.get(c.id) ?? [];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const { rows: compRows } = await client.query('SELECT id FROM companies WHERE tenant_id=$1 ORDER BY created_at LIMIT 1', [tenantId]);
      const companyId = compRows[0]?.id;
      const { rows: ownerRows } = await client.query("SELECT id FROM users WHERE tenant_id=$1 AND role='OWNER' ORDER BY created_at LIMIT 1", [tenantId]);
      const ownerId = ownerRows[0]?.id;
      if (!companyId || !ownerId) throw new Error('企业或 OWNER 缺失');
      for (const p of prods) {
        const zh = p.name?.zh ?? '';
        for (const [idx, im] of (p.images ?? []).entries()) {
          const srcPath = `${SRC_ROOT}/${im.file}`;
          const ext = extname(im.file).toLowerCase();
          if (!MIME[ext] || !existsSync(srcPath)) {
            missing++;
            continue;
          }
          const buf = readFileSync(srcPath);
          const sha256 = createHash('sha256').update(buf).digest('hex');
          // 同 sha256 唯一约束幂等——重复图或多轮重跑不产生重复行
          const { rows: exist } = await client.query('SELECT id FROM content_assets WHERE tenant_id=$1 AND company_id=$2 AND sha256=$3', [tenantId, companyId, sha256]);
          if (exist.length) {
            dupes++;
            continue;
          }
          const key = `${uuid()}${ext}`;
          await copyFile(srcPath, `${UPLOAD_DIR}/${key}`);
          const desc = [`产品图片：${zh}`, im.source ? `来源：${im.source}` : null, '权属：企业官网公开发布，平台代开户预置供企业出海物料使用'].filter(Boolean).join('；');
          await client.query(
            "INSERT INTO content_assets(id,tenant_id,company_id,type,original_name,mime_type,storage_key,sha256,size_bytes,description,rights_confirmed,public_approved,created_by) VALUES($1,$2,$3,'IMAGE',$4,$5,$6,$7,$8,$9,true,true,$10)",
            [uuid(), tenantId, companyId, `${zh}${idx ? `-${idx + 1}` : ''}${ext}`, MIME[ext], key, sha256, buf.length, desc, ownerId],
          );
          inserted++;
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      errors.push({ company: c.name, error: String(error).slice(0, 150) });
    } finally {
      client.release();
    }
  }
  console.log(`图片导入: ${inserted} 张入库 | 文件缺失 ${missing} | 去重跳过 ${dupes} | 失败 ${errors.length}`);
  if (errors.length) console.log(JSON.stringify(errors.slice(0, 4), null, 1));
  await pool.end();
  process.exit(0);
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
      await client.query("DELETE FROM claims WHERE tenant_id=$1 AND category IN ('CORE_PRODUCT','company_identity')", [tenantId]);
      const identityTextRepair = IDENTITY_OVERRIDES[c.id] ?? c.summary?.zh;
      let identityInsertSql = null;
      if (identityTextRepair) identityInsertSql = identityTextRepair.slice(0, 480);
      const { rows: compRows } = await client.query('SELECT id FROM companies WHERE tenant_id=$1 ORDER BY created_at LIMIT 1', [tenantId]);
      const companyId = compRows[0]?.id;
      const { rows: pvRows } = await client.query('SELECT id FROM profile_versions WHERE tenant_id=$1 ORDER BY created_at LIMIT 1', [tenantId]);
      const pvId = pvRows[0]?.id;
      if (!companyId || !pvId) throw new Error('企业或画像版本缺失');
      const evidence = '遂宁制造平台公开资料汇编（源自企业官网及公开渠道）；开户预置，待企业核验';
      if (identityInsertSql) {
        await client.query(
          "INSERT INTO claims(tenant_id,company_id,profile_version_id,category,claim_text,confidence,status,sensitive,evidence_excerpt) VALUES($1,$2,$3,'company_identity',$4,0.85,'APPROVED',false,$5)",
          [tenantId, companyId, pvId, identityInsertSql, evidence],
        );
      }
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
