import { chromium } from 'playwright-core';
import { readFileSync } from 'fs';
const pw = readFileSync('/tmp/ff-load/pw.txt', 'utf8').trim();
const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext()).newPage();
await page.goto('http://127.0.0.1:8787/login', { waitUntil: 'load' });
await page.waitForSelector('input', { timeout: 10000 });
const inputs = await page.$$('input');
await inputs[0].fill('egoint');
await inputs[1].fill(pw);
await page.click('button[type="submit"], button.ant-btn-primary');
await page.waitForTimeout(3000);
const probe = await page.evaluate(async () => {
  const token = localStorage.getItem('firefly.token') ?? localStorage.getItem('token') ?? Object.keys(localStorage).map((k) => (k.includes('token') ? localStorage.getItem(k) : null)).find(Boolean);
  // 从 session 接口拿 company
  const meRes = await fetch('/api/v1/auth/session', { headers: { authorization: 'Bearer ' + token } }).catch(() => null);
  let companyId = null;
  if (meRes?.ok) {
    const me = await meRes.json();
    companyId = me.companies?.[0]?.id ?? me.companyId ?? null;
  }
  if (!companyId) {
    const lr = await fetch('/api/v1/companies', { headers: { authorization: 'Bearer ' + token } });
    const lj = await lr.json();
    companyId = (lj.companies ?? lj)?.[0]?.id;
  }
  const snap = await fetch('/api/v1/companies/' + companyId + '/workbench', { headers: { authorization: 'Bearer ' + token } });
  const data = await snap.json();
  const poolItems = (data.pools ?? []).flatMap((g) => g.items.map((it) => ({ ...it, _key: g.key })));
  const enrichable = poolItems.filter((it) => it.status === 'NEW' && !it.enrichedAt && !(it.discoveredEmails ?? []).length);
  return {
    companyId,
    poolsCount: (data.pools ?? []).length,
    poolItemsTotal: poolItems.length,
    enrichableCount: enrichable.length,
    sample: enrichable.slice(0, 3).map((it) => ({ name: it.legalName?.slice(0, 24), key: it._key, status: it.status })),
    leadsTotal: data.leadTotal ?? (data.leads ?? []).length,
  };
});
console.log(JSON.stringify(probe, null, 1));
await browser.close();
