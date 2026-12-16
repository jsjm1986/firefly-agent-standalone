import { expect, it, vi } from 'vitest';
import type { ProcurementFinding, SupplyCandidate } from '@firefly/shared';
import type { CustomerChannel, ConversationMessage } from '../src/db/types.js';
import { assessContactMail, inspectContactAssurance } from '../src/workflows/contact-assurance.js';

const now = Date.now(),
  day = 86_400_000;
const ago = (days: number) => new Date(now - days * day).toISOString();
const origin = 'https://acme.co.uk/';
const staff = origin + 'purchasing-team/';
const other = origin + 'en/corporate-structure/';
const proof: ProcurementFinding = {
  name: 'Léon Jones',
  role: 'Head of Purchasing',
  email: 'leon@acme.co.uk',
  kind: 'PERSON_EMAIL',
  authority: 'PURCHASING_HEAD',
  tenure: 'CURRENT_DIRECTORY',
  mx: 'FOUND',
  sourceUrl: staff,
  anchorUrl: origin,
  checkedAt: ago(1),
  countryCode: 'GB',
  sourceExcerpt: 'Léon Jones · Head of Purchasing · leon@acme.co.uk',
};
const company = (rows = [proof]): SupplyCandidate => ({
  company: 'ACME PLC',
  country: 'GB',
  identityChecked: true,
  website: origin,
  findings: rows,
  priority: 'CHECK',
  next: '',
  reason: '',
  evidence: [],
});
function pages(second = 'Mr. LEON JONES\nPurchasing Manager', redirect?: string) {
  return {
    fetch: vi.fn(async (url: string) => ({
      canonicalUrl: url === other && redirect ? redirect : url,
      title: 'Company',
      warnings: [],
      text: url === origin ? 'ACME PLC' : url === staff ? proof.sourceExcerpt : url === other ? second : 'English',
      links:
        url === origin
          ? [
              { url: origin + 'en/', label: 'English' },
              { url: 'https://elsewhere.org/team', label: 'Our team' },
              { url: origin + 'team?id=abc', label: 'Our team' },
            ]
          : url === origin + 'en/'
            ? [{ url: other, label: 'Leadership' }]
            : [],
    })),
  };
}
const inspect = (c = company(), reader = pages()) => inspectContactAssurance(c, reader, AbortSignal.timeout(2000));

it('官网多语人员目录交叉核实，忽略其他域名和带查询参数的链接，MX 仅证明域名', async () => {
  const reader = pages();
  expect(await inspect(company(), reader)).toMatchObject([
    { job: 'CORROBORATED', mail: 'DOMAIN', email: proof.email, urls: [staff, other] },
  ]);
  expect(reader.fetch.mock.calls.map(([url]) => url)).toEqual([origin, staff, origin + 'en/', other]);
  expect((await inspect(company(), pages(proof.sourceExcerpt)))[0]?.job).toBe('LISTED');
  expect((await inspect(company(), pages('Leon Jones\nPurchasing Manager', 'https://unrelated.com/team')))[0]?.job).toBe('LISTED');
});

it('离任描述、历史记录与同一邮箱多个署名覆盖现任推断', async () => {
  expect((await inspect(company(), pages('Leon Jones left the company')))[0]?.job).toBe('CONFLICT');
  const archived = { ...proof, tenure: 'HISTORICAL' as const, sourceUrl: origin + 'former-staff' };
  expect((await inspect(company([proof, archived])))[0]?.job).toBe('CONFLICT');
  const otherName = { ...proof, name: 'Pat Hill', sourceExcerpt: 'Pat Hill · Head of Purchasing · leon@acme.co.uk' };
  const results = await inspect(company([proof, otherName]));
  expect(results.every((r) => r.job === 'CONFLICT' && !r.email && r.mail === 'UNKNOWN')).toBe(true);
});

it('项目联系人、错国或过期记录不能升级，采购公邮不归属个人', async () => {
  expect(await inspect(company([{ ...proof, purpose: 'PROJECT_ONLY' }]))).toEqual([]);
  expect(await inspect(company([{ ...proof, countryCode: 'US' }]))).toEqual([]);
  expect((await inspect(company([{ ...proof, checkedAt: ago(32) }])))[0]?.job).toBe('UNVERIFIED');
  expect(
    (
      await inspect(
        company([{ ...proof, email: 'purchasing@acme.co.uk', sourceExcerpt: proof.sourceExcerpt.replace('leon@', 'purchasing@') }]),
      )
    )[0]?.email,
  ).toBeUndefined();
});

const scope = { customerId: 'buyer', tenantId: 'tenant', companyId: 'seller' };
const channel: CustomerChannel = {
  ...scope,
  id: 'email',
  address: proof.email!,
  type: 'EMAIL',
  displayName: 'Contact',
  contactId: 'leon',
  scope: 'CONTACT',
  verificationStatus: 'VERIFIED',
  sourceUrl: null,
  createdAt: ago(200),
  updatedAt: ago(3),
};
const msg = (patch: Partial<ConversationMessage> = {}): ConversationMessage => ({
  ...scope,
  id: 'inbound',
  conversationId: 'thread',
  channelId: 'email',
  channelType: 'EMAIL',
  createdAt: ago(5),
  occurredAt: ago(5),
  createdBy: 'owner',
  originalText: 'Please quote for industrial pumps',
  chineseText: '',
  externalReference: 'zoho:received',
  direction: 'INBOUND',
  origin: 'ZOHO_API_SYNC',
  ...patch,
});
async function crm() {
  const c = company();
  c.assurance = await inspect(c);
  const run = (messages: ConversationMessage[], channels = [channel]) =>
    assessContactMail(c, { ...scope, channels, messages }, Date.now())[0]!;
  return { c, run };
}
it('只认原始同步来信，排除人工导入、自动回复、旧消息、串租户和含混地址', async () => {
  const { c, run } = await crm();
  expect(run([msg()]).mail).toBe('REPLIED');
  const synced = msg({ origin: 'IMAP_SYNC', externalReference: 'imap:<real@buyer.com>' });
  expect(run([synced]).mail).toBe('REPLIED');
  expect(run([synced, { ...synced, occurredAt: ago(1), originalText: '550 5.1.1 User unknown' }]).mail).toBe('BOUNCED');
  for (const patch of [
    { origin: 'MANUAL_IMPORT' },
    { direction: 'OUTBOUND' },
    { originalText: 'Auto reply' },
    { occurredAt: ago(91) },
    { occurredAt: ago(-2) },
    { externalReference: null },
    { tenantId: 'another' },
    { companyId: 'other' },
    { customerId: 'different' },
  ]) {
    expect(run([msg(patch)]).mail).toBe('DOMAIN');
  }
  expect(run([msg()], [channel, { ...channel, customerId: 'different' }]).mail).toBe('DOMAIN');
  expect(run([msg()], [{ ...channel, verificationStatus: 'UNVERIFIED' }]).mail).toBe('DOMAIN');
  expect(c.assurance?.[0]?.mail).toBe('DOMAIN');
});
it('同一邮箱后续退信覆盖历史回复，引用的旧退信和别的渠道不影响当前结果', async () => {
  const { run, c } = await crm();
  const bounce = msg({ id: 'bounce', occurredAt: ago(2), originalText: '550 5.1.1 User unknown' });
  expect(run([bounce, msg()]).mail).toBe('BOUNCED');
  expect(run([msg(), { ...bounce, channelId: 'other' }]).mail).toBe('REPLIED');
  expect(run([msg(), bounce, msg({ occurredAt: ago(1), originalText: 'Please quote\n> 550 5.1.1 User unknown' })]).mail).toBe('REPLIED');
  c.assurance![0]!.job = 'CONFLICT';
  expect(run([msg()]).mail).not.toBe('REPLIED');
});
