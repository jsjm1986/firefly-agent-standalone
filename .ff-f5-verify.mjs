// F5 三态单元格浏览器实证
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
// 导航到精准获客页
await page.goto('http://127.0.0.1:8787/discovery', { waitUntil: 'load' }).catch(()=>null);
await page.waitForTimeout(3500);
const recon = await page.evaluate(() => ({
  url: location.href,
  tables: document.querySelectorAll('table').length,
  rows: document.querySelectorAll('table tbody tr').length,
  navLinks: [...document.querySelectorAll('a, [role=menuitem]')].map(e=>e.textContent?.trim()).filter(t=>t&&t.length<12).slice(0,20),
}));
console.log('侦察:', JSON.stringify(recon).slice(0, 400));
const states = await page.evaluate(() => {
  const rows = [...document.querySelectorAll('table tbody tr')].slice(0, 12);
  return rows.map((row) => {
    const text = row.textContent ?? '';
    return {
      hasEnrichBtn: !!row.querySelector('.ch-enrich-btn'),
      btnText: row.querySelector('.ch-enrich-btn')?.textContent?.trim() ?? null,
      hasDeepChecked: text.includes('已深查'),
      hasPending: text.includes('待补充'),
      hasPills: row.querySelectorAll('.ch-pill').length,
    };
  });
});
const summary = {
  totalRows: states.length,
  withEnrichBtn: states.filter((s) => s.hasEnrichBtn).length,
  withDeepChecked: states.filter((s) => s.hasDeepChecked).length,
  withPending: states.filter((s) => s.hasPending).length,
  sampleBtnTexts: states.filter((s) => s.btnText).slice(0, 3).map((s) => s.btnText),
};
console.log('F5 三态分布:', JSON.stringify(summary, null, 1));
await page.screenshot({ path: '/tmp/ff-f5-buyers.png', fullPage: false });
await browser.close();
