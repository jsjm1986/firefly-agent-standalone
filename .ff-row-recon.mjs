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
const rows = await page.evaluate(() => {
  return [...document.querySelectorAll('table tbody tr')].slice(0, 6).map((row) => {
    const cells = [...row.querySelectorAll('td')];
    return {
      name: cells[1]?.textContent?.trim().slice(0, 40),
      contactCell: cells[3]?.textContent?.trim().slice(0, 60),
      contactCellHTML: cells[3]?.innerHTML?.slice(0, 200),
    };
  });
});
console.log(JSON.stringify(rows, null, 1));
await browser.close();
