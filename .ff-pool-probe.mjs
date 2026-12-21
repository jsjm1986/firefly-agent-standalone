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
// 直接探 workbench snapshot API 的 pools 数据成分
const probe = await page.evaluate(async () => {
  const token = localStorage.getItem('token') ?? document.cookie.match(/token=([^;]+)/)?.[1];
  const companyId = new URLSearchParams(location.search).get('company');
  // 从全局状态拿 company id——先试 store，再走页面已知路径
  const res = await fetch('/api/v1/companies', { headers: { authorization: 'Bearer ' + token } });
  const companies = await res.json();
  const cid = companies.companies?.[0]?.id ?? companies[0]?.id;
  const snap = await fetch('/api/v1/companies/' + cid + '/workbench', { headers: { authorization: 'Bearer ' + token } });
  const data = await snap.json();
  return {
    poolsCount: data.pools?.length ?? -1,
    poolKeys: (data.pools ?? []).map((p) => p.key).slice(0, 8),
    firstPoolItems: (data.pools?.[0]?.items ?? []).slice(0, 3).map((it) => ({
      name: it.legalName?.slice(0, 20),
      status: it.status,
      enrichedAt: it.enrichedAt ?? null,
      emails: it.discoveredEmails?.length ?? 0,
    })),
    leadsCount: data.leads?.length ?? -1,
  };
});
console.log('快照成分:', JSON.stringify(probe, null, 1));
await browser.close();
