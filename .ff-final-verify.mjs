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
// 搜索 MX 池企业 Stesso
const searchBox = await page.$('input[aria-label="搜索客户"]');
if (searchBox) {
  await searchBox.fill('Stesso');
  await page.waitForTimeout(1500);
}
const result = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('table tbody tr')];
  const out = { rowCount: rows.length, states: [] };
  for (const row of rows.slice(0, 5)) {
    out.states.push({
      name: row.querySelector('td:nth-child(2)')?.textContent?.trim().slice(0, 24),
      enrichBtn: !!row.querySelector('.ch-enrich-btn'),
      deepChecked: row.textContent?.includes('已深查'),
      pending: row.textContent?.includes('待补充'),
    });
  }
  return out;
});
console.log('Stesso 过滤结果:', JSON.stringify(result, null, 1));
// 无搜索结果就直扫全部（含翻页按钮点击）
if (!result.states.some((s) => s.enrichBtn)) {
  // 直接全盘扫描——翻页遍历
  for (let pg = 0; pg < 3; pg++) {
    const scan = await page.evaluate(() => ({
      enrich: [...document.querySelectorAll('.ch-enrich-btn')].length,
      deepChecked: (document.body.textContent.match(/已深查·官网未公开/g) ?? []).length,
    }));
    console.log(`第${pg + 1}页扫描:`, JSON.stringify(scan));
    if (scan.enrich > 0) break;
    const next = await page.$('.ant-pagination-next:not(.ant-pagination-disabled) button, li.ant-pagination-next:not(.ant-pagination-disabled)');
    if (!next) break;
    await next.click().catch(() => null);
    await page.waitForTimeout(1500);
  }
}
await page.screenshot({ path: '/tmp/ff-f5-final.png' });
await browser.close();
