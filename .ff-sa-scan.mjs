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
await page.waitForTimeout(4500);
// 用搜索框过滤沙特企业
const sb = await page.$('input[aria-label="搜索客户"]');
if (sb) {
  await sb.fill('Mansour');
  await page.waitForTimeout(1800);
}
const r1 = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('table tbody tr')];
  return {
    rows: rows.length,
    first: rows[0] ? {
      name: rows[0].querySelector('td:nth-child(2)')?.textContent?.trim().slice(0, 30),
      enrichBtn: !!rows[0].querySelector('.ch-enrich-btn'),
      cell: rows[0].querySelector('td:nth-child(4)')?.textContent?.trim().slice(0, 50),
    } : null,
  };
});
console.log('Mansour 搜索:', JSON.stringify(r1, null, 1));
if (!r1.rows) {
  // 换搜索 mtcp / Al-Haitam
  await sb?.fill('Al-Haitam');
  await page.waitForTimeout(1800);
  const r2 = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('table tbody tr')];
    return {
      rows: rows.length,
      first: rows[0] ? {
        name: rows[0].querySelector('td:nth-child(2)')?.textContent?.trim().slice(0, 30),
        enrichBtn: !!rows[0].querySelector('.ch-enrich-btn'),
        cell: rows[0].querySelector('td:nth-child(4)')?.textContent?.trim().slice(0, 50),
      } : null,
    };
  });
  console.log('Al-Haitam 搜索:', JSON.stringify(r2, null, 1));
}
await browser.close();
