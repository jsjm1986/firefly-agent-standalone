import { chromium } from 'playwright-core';
import { readFileSync } from 'fs';
const pw = readFileSync('/tmp/ff-load/pw.txt', 'utf8').trim();
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
await page.goto('http://127.0.0.1:8787/login', { waitUntil: 'load' });
await page.waitForSelector('input', { timeout: 10000 });
const inputs = await page.$$('input');
await inputs[0].fill('egoint');
await inputs[1].fill(pw);
await page.click('button[type="submit"], button.ant-btn-primary');
await page.waitForTimeout(3500);
await page.goto('http://127.0.0.1:8787/discovery', { waitUntil: 'load' });
await page.waitForTimeout(4000);
// 扫描全部行（含分页）寻找三态样本
const scan = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('table tbody tr')];
  const found = { enrichBtn: 0, deepChecked: 0, pending: 0, samples: [] };
  for (const row of rows) {
    const text = row.textContent ?? '';
    if (row.querySelector('.ch-enrich-btn')) {
      found.enrichBtn++;
      if (found.samples.length < 3) found.samples.push({ type: '可补全', name: row.querySelector('td:nth-child(2)')?.textContent?.slice(0, 26) });
    } else if (text.includes('已深查·官网未公开')) {
      found.deepChecked++;
      if (found.samples.length < 3) found.samples.push({ type: '已深查', name: row.querySelector('td:nth-child(2)')?.textContent?.slice(0, 26) });
    } else if (text.includes('待补充')) {
      found.pending++;
    }
  }
  found.totalRows = rows.length;
  return found;
});
console.log('三态扫描:', JSON.stringify(scan, null, 1));
// 若找到补全按钮——点击测试其行为（只对第一个，验证端点可用性）
if (scan.enrichBtn > 0) {
  const clicked = await page.evaluate(() => {
    const btn = document.querySelector('.ch-enrich-btn');
    if (btn) { btn.click(); return true; }
    return false;
  });
  if (clicked) {
    await page.waitForTimeout(2500);
    const after = await page.evaluate(() => ({
      btnTextNow: document.querySelector('.ch-enrich-btn')?.textContent?.trim() ?? '(已消失/已变化)',
      anyToast: document.querySelector('.ant-message')?.textContent?.slice(0, 80) ?? null,
    }));
    console.log('点击后状态:', JSON.stringify(after));
    await page.screenshot({ path: '/tmp/ff-f5-action.png' });
  }
}
await browser.close();
