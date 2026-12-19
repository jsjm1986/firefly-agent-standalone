// 语义归组：DeepSeek 将产品清单归为 3-6 个买家视角品类，输出 JSON 供复核
import pg from 'pg';
import { writeFileSync } from 'node:fs';
const pool = new pg.Pool({ connectionString: 'postgres://firefly:firefly@127.0.0.1:5433/firefly' });
const KEY = process.env.DEEPSEEK_API_KEY;
if (!KEY) {
  console.error('缺 DEEPSEEK_API_KEY');
  process.exit(1);
}

const tenants = (
  await pool.query(`
  SELECT id, name FROM tenants WHERE name ~ '宏明华瓷|联恺|鸿鹏|飞亚|久大|英创力|大英新代|利普芯|王力安防|铭泰顺|南大|奕东|之江|晁禾|海英|舍得' ORDER BY name`)
).rows;
const out = {};
for (const t of tenants) {
  const products = (
    await pool.query(
      `SELECT DISTINCT product FROM claims WHERE tenant_id=$1 AND category='CORE_PRODUCT' AND status='APPROVED' AND product IS NOT NULL ORDER BY product`,
      [t.id],
    )
  ).rows.map((r) => r.product);
  const resp = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model: 'deepseek-chat',
      temperature: 0,
      messages: [
        {
          role: 'system',
          content:
            '你是外贸产品归类专家。把企业产品型号清单归并成 3-6 个「买家视角」品类：同一品类的产品有相同的下游用途和采购方。纯型号（如 DP10010D3）按型号前缀与半导体/元器件常识归类；英文品类名按语义家族归并。只输出 JSON，无任何其他文字。',
        },
        {
          role: 'user',
          content: `企业：${t.name}\n产品清单：\n${products.join('\n')}\n\n输出 JSON 格式：{"groups":[{"category":"品类中文名","products":["原始产品名，逐字"]}]}\n纪律：每个产品必须恰好出现一次；不得发明清单外的产品名；category 用中文，可带简短英文对照。`,
        },
      ],
    }),
  });
  const data = await resp.json();
  const text = data.choices?.[0]?.message?.content ?? '';
  try {
    const parsed = JSON.parse(text.replace(/^```json?\s*|\s*```$/g, '').trim());
    // 校验：覆盖完备性
    const flat = parsed.groups.flatMap((g) => g.products);
    const missing = products.filter((p) => !flat.includes(p));
    const invented = flat.filter((p) => !products.includes(p));
    out[t.name] = { groups: parsed.groups, missing, invented, productCount: products.length };
    console.log(`${t.name.slice(0, 12)}: ${parsed.groups.length} 组, 遗漏${missing.length}, 虚构${invented.length}`);
  } catch (e) {
    out[t.name] = { error: text.slice(0, 200) };
    console.log(`${t.name.slice(0, 12)}: JSON 解析失败`);
  }
}
writeFileSync(process.env.GROUPS_JSON ?? '/tmp/pilot/groups.json', JSON.stringify(out, null, 2));
await pool.end();
