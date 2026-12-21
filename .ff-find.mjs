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
const probe = await page.evaluate(() => {
  const bodyText = document.body.textContent ?? '';
  // 待补充行的父级行内容分析
  const pendingRows = [...document.querySelectorAll('table tbody tr')].filter((r) => r.textContent?.includes('待补充'));
  return {
    hasStesso: bodyText.includes('Stesso'),
    hasKUATROSG: bodyText.includes('KUATROSG'),
    hasJaniking: bodyText.includes('Janiking'),
    pendingRowSamples: pendingRows.slice(0, 3).map((r) => r.querySelector('td:nth-child(2)')?.textContent?.trim().slice(0, 50)),
    totalCount: (document.body.textContent.match(/已载入\s*(\d+)\s*家/) ?? [])[1] ?? '?',
    filterInfo: document.querySelector('.wb-muted')?.textContent?.slice(0, 40) ?? null,
  };
});
console.log(JSON.stringify(probe, null, 1));
await browser.close();
