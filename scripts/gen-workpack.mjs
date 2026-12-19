// 16 户试点任务包生成器：核验清单+澄清问题+邮箱指引+市场引导
// 问题组级生成（品类归组），平台顾问携包入户，业主最低负担。
import pg from 'pg';
import { writeFileSync, readFileSync } from 'node:fs';
const SEMANTIC_GROUPS = JSON.parse(readFileSync(process.env.GROUPS_JSON ?? '/tmp/pilot/groups.json', 'utf8'));
const pool = new pg.Pool({ connectionString: 'postgres://firefly:firefly@127.0.0.1:5433/firefly' });

// MX 预侦察（前序情报）
const MX = {
  久大: {
    mx: 'QQ企业邮',
    domain: 'jdgrp.com',
    guide: 'QQ 企业邮箱：登录 exmail.qq.com 管理后台 → 成员账号开启 SMTP → 生成授权码（非登录密码）',
  },
  舍得: { mx: 'QQ企业邮', domain: 'tuopai.biz', guide: 'QQ 企业邮箱：同上路径' },
  奕东: { mx: 'QQ企业邮', domain: 'ydet.com', guide: 'QQ 企业邮箱：同上路径' },
  之江: {
    mx: '阿里企业邮',
    domain: 'zriverchem.com',
    guide: '阿里企业邮箱：mail.aliyun.com 后台 → 账户与安全 → 开启 SMTP 并生成客户端授权码',
  },
  英创力: { mx: '阿里企业邮', domain: 'iqpcb.com', guide: '阿里企业邮箱：同上路径' },
  鸿鹏: { mx: '阿里企业邮', domain: 'hpxcl.cn', guide: '阿里企业邮箱：同上路径' },
  宏明华瓷: {
    mx: '万网/阿里企业邮（mxhichina 实测通）',
    domain: 'chinocera.com',
    guide: '万网企业邮箱：mail.aliyun.com 或万网会员中心 → 邮箱管理 → 开启 SMTP 并生成客户端授权码',
  },
  海英: { mx: '网易企业邮', domain: '163系', guide: '网易企业邮箱：qiye.163.com 后台 → 客户端授权码开启' },
  晁禾: { mx: 'global-mail.cn', domain: '全球邮', guide: 'global-mail.cn（三五互联系）：需联系邮箱管理员开通 SMTP 并索取客户端密码' },
  铭泰顺: { mx: 'global-mail.cn', domain: '全球邮', guide: '同上' },
  利普芯: { mx: 'yunyou.top', domain: '云邮', guide: 'yunyou.top：需联系邮箱服务商开通 SMTP 服务' },
  联恺: {
    mx: '集团自托管（mx1.leedarson.com 实测通）',
    domain: 'leedarson.com',
    guide:
      '**集团依赖预警**：邮箱在母公司立达信集团域下且为集团自托管系统——必须集团 IT 开通 SMTP 权限+专用账号，建议入户前先电话确认 IT 联系人，否则此幕必然卡壳',
  },
  王力: {
    mx: '万网/阿里企业邮（mxhichina 实测通）',
    domain: 'wangligroup.com',
    guide: '万网企业邮箱：mail.aliyun.com 后台开启 SMTP+授权码。注意：贵司邮箱在集团域 wangligroup.com 下，若无独立权限需集团 IT 配合',
  },
  飞亚: {
    mx: '163 免费邮（非企业邮）',
    domain: '163.com',
    guide:
      '**预警**：当前登记的是 163 免费邮箱。可用但须手机验证开授权码（smtp.163.com:465 实测连通）；免费邮日发量受限且冷邮件易进垃圾箱——试点初期可用，若日发超 30 封建议升级企业邮箱',
  },
  大英新代: { mx: '163 免费邮（非企业邮）', domain: '163.com', guide: '**预警**：同飞亚——163 免费邮授权码路径开通，日发量受限' },
  南大: { mx: '163 免费邮（非企业邮）', domain: '163.com', guide: '**预警**：同飞亚——163 免费邮授权码路径开通，日发量受限' },
};

// 品类归组：剥型号前缀（拉丁/数字/连字符），取中文名词尾归类
function categoryOf(product) {
  const stripped = product.replace(/[A-Za-z0-9\-_.·\s（）()]+/g, ' ').trim();
  if (!stripped) return product.slice(0, 12);
  // 取尾部名词（2-6字）
  const tail = stripped.replace(/型|类|系列/g, '').slice(-6);
  return tail || stripped.slice(0, 8);
}
function groupProducts(products) {
  const groups = new Map();
  for (const p of products) {
    const cat = categoryOf(p);
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(p);
  }
  // 小组合并：单成员组若品类词≤2字，归入「其他产品」
  const merged = new Map(),
    other = [];
  for (const [cat, list] of groups) {
    if (list.length === 1 && cat.length <= 2) other.push(...list);
    else merged.set(cat, list);
  }
  if (other.length) merged.set('其他产品', [...(merged.get('其他产品') ?? []), ...other]);
  return merged;
}

const tenants = (
  await pool.query(`
  SELECT id, name FROM tenants WHERE name ~ '宏明华瓷|联恺|鸿鹏|飞亚|久大|英创力|大英新代|利普芯|王力安防|铭泰顺|南大|奕东|之江|晁禾|海英|舍得' ORDER BY name`)
).rows;

const summary = [];
for (const t of tenants) {
  const products = (
    await pool.query(
      `SELECT DISTINCT product FROM claims WHERE tenant_id=$1 AND category='CORE_PRODUCT' AND status='APPROVED' AND product IS NOT NULL ORDER BY product`,
      [t.id],
    )
  ).rows.map((r) => r.product);
  const pending = (
    await pool.query(
      `SELECT product, claim_text, evidence_excerpt FROM claims WHERE tenant_id=$1 AND category='APPLICATION' AND status='DRAFT' ORDER BY created_at`,
      [t.id],
    )
  ).rows;
  const mxKey = Object.keys(MX).find((k) => t.name.includes(k));
  const mx = mxKey ? MX[mxKey] : { mx: '待侦察', guide: '标准路径：确认邮箱服务商后按对应指引起步' };
  const sg = SEMANTIC_GROUPS[t.name];
  const groups = new Map();
  if (sg?.groups) {
    for (const g of sg.groups) groups.set(g.category, g.products);
  } else {
    for (const [cat, list] of groupProducts(products)) groups.set(cat, list);
  }

  let md = `# ${t.name} · 试点核验任务包\n\n`;
  md += `> 生成时间：${new Date().toISOString().slice(0, 10)} ｜ 平台实施顾问携此包入户，目标一次到访完成全部核验。\n\n`;
  md += `## 现状\n\n`;
  md += `- 已建档产品：**${products.length}** 个\n`;
  md += `- 待核验用途事实：**${pending.length}** 条（平台已从公开资料预提取，逐字锚定原文）\n`;
  md += `- 外贸邮箱：未配置 ｜ 目标市场：未选定\n\n`;
  md += `---\n\n## 第一幕 · 用途事实核验（约 ${Math.max(3, pending.length * 2)} 分钟）\n\n`;
  if (pending.length) {
    md += `以下事实由平台从贵司公开资料自动提取，**登录系统 → 打开本企业资料库 → 企业画像页签 → 「核准与锁改台账」区**，逐条点「核准」或「驳回/改写」。证据原文随条附示，所见即所批：\n\n`;
    for (const [i, f] of pending.entries()) {
      md += `### ${i + 1}. ${f.product ? `【${f.product}】` : '【企业级】'}${f.claim_text}\n\n`;
      md += `> 原文证据：${(f.evidence_excerpt ?? '（无）').slice(0, 120)}\n\n`;
      md += `- 属实 → 点「核准」\n- 有偏差 → 点「改写」修正后核准\n- 不属实 → 点「驳回」\n\n`;
    }
  } else {
    md += `贵司暂无预提取的用途事实——公开资料中用途信息诚实地稀缺。直接进入第二幕口头澄清，**这是最重要的一幕**。\n\n`;
  }
  md += `---\n\n## 第二幕 · 口头澄清（约 15 分钟，最关键）\n\n`;
  md += `按产品品类归组提问，业主的每句话都会被如实记录为待核验事实：\n\n`;
  for (const [cat, list] of groups) {
    md += `### ${cat}（${list.length} 项）\n\n`;
    md += `覆盖产品：${list.slice(0, 6).join('、')}${list.length > 6 ? ` 等 ${list.length} 个` : ''}\n\n`;
    md += `1. 这类产品**用在什么场景**？（越具体越好：用在谁的什么设备/工程/产品上）\n`;
    md += `2. **谁来采购**？（工厂采购部/经销商/工程总包/外贸公司……）\n`;
    md += `3. 有没有**不能用在哪**的边界？\n\n`;
  }
  md += `**录入纪律**：业主答完一组，顾问当场在系统主对话窗（登录后首页）以原话告诉 AI 助手（如「我们的肖特基二极管主要用在电源适配器和充电桩的整流电路里，采购方是电源厂的研发部」）——系统会自动提取为待核验事实，业主在界面逐条确认即完成闭环。\n\n`;
  md += `---\n\n## 第三幕 · 外贸邮箱配置（约 10 分钟）\n\n`;
  md += `预侦察：${mx.mx}${mx.domain ? `（${mx.domain}）` : ''}\n\n`;
  md += `${mx.guide}\n\n`;
  md += `拿到授权码后：系统 → 设置 → 邮箱连接 → 填入邮箱地址+授权码 → 点「测试连接」。\n`;
  md += `**若失败**：页面会出现大白话诊断和「复制诊断信息」按钮——复制后发萤火实施群，不要自己反复试。\n\n`;
  md += `---\n\n## 第四幕 · 目标市场选择（约 5 分钟）\n\n`;
  md += `系统 → 托管获客 → 选择目标市场。原则：**先窄后宽**——选 1-2 个贵司已有出口经验或最想突破的国家/地区，跑通后再扩。\n\n`;
  md += `---\n\n## 完成标准（顾问自查）\n\n`;
  md += `- [ ] 待核验事实全部处理完（核准/改写/驳回，无遗留 DRAFT）\n`;
  md += `- [ ] 口头澄清内容已录入系统并核验\n`;
  md += `- [ ] 邮箱测试连接通过\n`;
  md += `- [ ] 目标市场已选定\n`;
  md += `- [ ] 托管获客已启动首轮\n`;
  const file = `/Users/a1234/Downloads/遂宁制造平台/试点任务包/${t.name}.md`;
  md += `---

## 附录 · 生产彩排实证的操作节奏（2026-12-19 全链实证）

`;
  md += `平台已在生产环境用测试企业完整走过一遍本条链路，节奏如下：

`;
  md += `1. **录入即审批**：顾问在主对话粘贴业主原话后，AI 助手会立刻请求「保存资料并分析」的审批——**点一下「批准」即可**，这是正常流程不是故障。
`;
  md += `2. **分析约 1-2 分钟**：批准后系统提取事实，偶尔模型返回不合规会自动重试（约 90 秒自愈）——**等待是正常的，不要重复粘贴**。
`;
  md += `3. **提取质量实证**：业主说「我们的电源有防水型号，专供户外工程，质保三年」，系统提出的事实是「对话口径中防水型号提供三年质保（**适用范围与免责条件未说明**）」——注意它如实标注了信息边界。这正是需要业主核验的原因：机器提取谨慎，业主确认才算数。
`;
  md += `4. **系统会主动追问**：首轮分析后，对话里会自动出现下一个补缺问题（如「优先开发哪项产品，主要用在哪个场景」）——让业主直接回答，逐轮补齐。
`;
  writeFileSync(file, md);
  summary.push(`${t.name.slice(0, 12)}|${products.length}品|待核${pending.length}|${groups.size}组`);
}
console.log(summary.join('\n'));
console.log('\n生成完毕 → ~/Downloads/遂宁制造平台/试点任务包/');
await pool.end();
