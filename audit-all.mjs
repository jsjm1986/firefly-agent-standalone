import { chromium } from 'playwright-core';
const browser = await chromium.launch({
  executablePath: process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1148/chrome-mac/headless_shell',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message.slice(0, 90)));
await page.goto('http://127.0.0.1:8791/login', { waitUntil: 'domcontentloaded' });
await page.fill('input[autocomplete="username"]', 'egoint');
await page.fill('input[type="password"]', 'testpass123');
await page.click('button[type="submit"]');
await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 10000 });
await page.waitForTimeout(2500);
await page.goto('http://127.0.0.1:8791/?guide=1&thread=67948982-01db-43f9-ae69-a02d3281e2c7', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(4500);
// 展开全部历史 + 全部折叠卡 + 全部组
const hist = await page.$('.stream-history-fold button');
if (hist) { await hist.click(); await page.waitForTimeout(1500); }
for (let round = 0; round < 3; round++) {
  await page.evaluate(() => {
    for (const btn of document.querySelectorAll('.cardfold:not(.cardfold-open) > .cardfold-line')) btn.click();
    for (const btn of document.querySelectorAll('.cardfold-group:not(.cardfold-group-open) > .cardfold-group-line')) btn.click();
  });
  await page.waitForTimeout(700);
}
await page.waitForTimeout(1200);

// 按组件类型收集每种第一张展开卡，元素级截图
const types = await page.evaluate(() => {
  const seen = new Map();
  for (const fold of document.querySelectorAll('.cardfold-open')) {
    const type = fold.querySelector('.cardfold-type')?.textContent?.trim() ?? '?';
    if (!seen.has(type)) {
      fold.setAttribute('data-audit-idx', seen.size);
      seen.set(type, true);
    }
  }
  return [...seen.keys()];
});
console.log('覆盖组件类型:', types.length, types.join('/'));
for (let i = 0; i < types.length; i++) {
  const el = await page.$(`[data-audit-idx="${i}"]`);
  if (!el) continue;
  try {
    await el.scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    const box = await el.boundingBox();
    if (box && box.height < 3000) await el.screenshot({ path: `/tmp/ui-audit/t${String(i).padStart(2, '0')}-${types[i]}.png` });
    else if (box) {
      // 超高卡只截视口内部分
      await page.screenshot({ path: `/tmp/ui-audit/t${String(i).padStart(2, '0')}-${types[i]}-partial.png` });
    }
  } catch { /* 元素不可截跳过 */ }
}
console.log('JS错误:', errors.length ? errors.slice(0, 3) : '无');
await browser.close();
