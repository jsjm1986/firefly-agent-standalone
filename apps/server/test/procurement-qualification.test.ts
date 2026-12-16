import { it, expect } from 'vitest';
import type { ProcurementClue, ProcurementFinding } from '@firefly/shared';
import type { ConversationMessage, CustomerChannel } from '../src/db/types.js';
import { assessNotice, verifiedResponse, refreshPurchasingTeams } from '../src/workflows/procurement-qualification.js';

const today = '2026-12-12',
  stamp = today + 'T01:00:00.000Z',
  now = Date.parse(stamp);
const sourceUrl = 'https://buyer.example/procurement/team';
const head: ProcurementFinding = {
  kind: 'PERSON_EMAIL',
  name: 'June Smith',
  role: 'Head of Procurement',
  email: 'june.smith@buyer.example',
  countryCode: 'GB',
  authority: 'PURCHASING_HEAD',
  tenure: 'CURRENT_DIRECTORY',
  sourceUrl,
  anchorUrl: sourceUrl,
  checkedAt: stamp,
  sourceExcerpt: 'June Smith · Head of Procurement · june.smith@buyer.example',
  mx: 'FOUND',
};
const notice: ProcurementClue = {
  reportId: 'report',
  buyer: 'Buyer',
  product: 'Pumps',
  url: 'https://buyer.example/bids',
  provider: 'UK',
  title: 'Supply of pumps',
  country: 'GB',
  stage: 'deadline',
  deadline: '2027-01-01',
  published: '2026-12-04',
  checked: today,
  note: '近期核对',
  excerpt: 'Supply of pumps',
  details: [head, { ...head, kind: 'PERSON' }],
};
const email = head.email!;
const channel: CustomerChannel = {
  id: 'a',
  tenantId: 'tenant',
  companyId: 'company',
  customerId: 'buyer',
  contactId: null,
  type: 'EMAIL',
  scope: 'CONTACT',
  address: email,
  displayName: 'June',
  verificationStatus: 'VERIFIED',
  sourceUrl,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: stamp,
};
const message: ConversationMessage = {
  id: 'm',
  tenantId: 'tenant',
  companyId: 'company',
  customerId: 'buyer',
  conversationId: 'c',
  channelId: 'a',
  channelType: 'EMAIL',
  direction: 'INBOUND',
  origin: 'ZOHO_API_SYNC',
  originalText: 'Please quote for 12 pumps.',
  chineseText: '询价',
  externalReference: 'zoho:234',
  occurredAt: stamp,
  createdAt: stamp,
  createdBy: 'owner',
};

it('公开岗位和域名不能证明邮箱有效，同一名采购负责人去重，按市场、时效和资格判断', () => {
  const ok = new Set([email]);
  expect(assessNotice(notice, true, new Set(), today)).toMatchObject({ currentHeads: 1, matchedReply: false, qualified: false });
  expect(assessNotice(notice, true, ok, today).qualified).toBe(true);
  expect(assessNotice(notice, false, ok, today).qualified).toBe(false);
  expect(assessNotice(notice, true, ok, today, true).qualified).toBe(false);
  for (const change of [
    { bidScope: 'DOMESTIC' },
    { provider: 'VIETNAM' },
    { stage: 'context' },
    { deadline: today },
    { checked: '2026-12-01' },
  ] as const)
    expect(assessNotice({ ...notice, ...change }, true, ok, today).qualified).toBe(false);
  for (const change of [
    { tenure: 'HISTORICAL' },
    { authority: 'PROJECT_CONTACT' },
    { purpose: 'PROJECT_ONLY' },
    { mx: 'NONE' },
    { countryCode: 'BR' },
    { kind: 'ROLE_EMAIL' },
    { checkedAt: '2026-01-01T00:00:00Z' },
  ] as const)
    expect(assessNotice({ ...notice, details: [{ ...head, ...change }] }, true, ok, today).qualified).toBe(false);
});
it('仅近期同客户同一经确认渠道的同步来信可证明往来，退信和退订不计', () => {
  expect(verifiedResponse(channel, [message], now)).toBe(true);
  for (const change of [
    { channelId: 'other' },
    { companyId: 'other' },
    { customerId: 'other' },
    { tenantId: 'other' },
    { direction: 'OUTBOUND' },
    { origin: 'MANUAL_IMPORT' },
    { externalReference: null },
    { occurredAt: '2026-01-03T00:00:00Z' },
    { originalText: 'Unsubscribe' },
    { originalText: 'Out of office' },
    { originalText: 'Address not found' },
  ])
    expect(verifiedResponse(channel, [{ ...message, ...change }], now)).toBe(false);
  expect(verifiedResponse({ ...channel, verificationStatus: 'UNVERIFIED' }, [message], now)).toBe(false);
});

it('IMAP 只认正确来源、本人正文和唯一最新往来，主题、系统退信、退订及引用不能当回复', () => {
  const imap = {
    ...message,
    origin: 'IMAP_SYNC',
    externalReference: 'imap:<m1@buyer.com>',
    originalText: 'Subject: Re: Offer\n\nPlease quote 12 pumps.',
  };
  expect(verifiedResponse(channel, [imap], now)).toBe(true);
  for (const originalText of [
    'Subject: RFQ',
    'Subject: RFQ\n\n> Previous quote',
    'Subject: Re: RFQ\n\nSTOP',
    '550 5.1.1 User unknown',
    '[Delivery Status Notification / 系统退信通知，原收件人 ab@company.com]',
    'Automatic reply',
  ]) {
    expect(verifiedResponse(channel, [{ ...imap, originalText }], now)).toBe(false);
  }
  expect(verifiedResponse(channel, [imap, message], now)).toBe(false);
  expect(verifiedResponse(channel, [{ ...imap, externalReference: 'zoho:123' }], now)).toBe(false);
  expect(assessNotice({ ...notice, reviewReasons: ['限指定品牌'] }, true, new Set([email]), today).qualified).toBe(false);
});
it('从公告网站核实主体并追到同站目录，冲突网站和其他主体均不能归属', async () => {
  const item = (): ProcurementClue => ({
    ...notice,
    details: [],
    buyer: 'Muster Industrial GmbH',
    country: 'DE',
    provider: 'TED',
    noticeId: '123-2026',
    url: 'https://ted.europa.eu/en/notice/-/detail/123-2026',
    buyerWebsite: 'https://www.muster.de/',
  });
  const repo = { searchDiscoveryLeads: async () => [] } as never;
  let count = 0;
  const reader = {
    fetch: async (url: string) => {
      count++;
      return {
        canonicalUrl: url,
        title: url.endsWith('/team') ? 'Procurement Team' : 'Company',
        text: url.endsWith('/team') ? 'Lena Braun, Leiterin Einkauf' : 'Muster Industrial GmbH',
        warnings: [],
        links: [{ label: 'Meet our procurement team', url: '/contact/team' }],
      };
    },
  };
  const n = item();
  await refreshPurchasingTeams(repo, {} as never, 'seller', [n], reader);
  expect(n.websiteChecked).toBe(true);
  expect(n.details).toContainEqual(
    expect.objectContaining({ name: 'Lena Braun', authority: 'PURCHASING_HEAD', tenure: 'CURRENT_DIRECTORY' }),
  );
  const uncertain = item();
  await refreshPurchasingTeams(repo, {} as never, 'seller', [uncertain], {
    fetch: async (url) => ({ ...(await reader.fetch(url)), title: 'Team' }),
  });
  expect(uncertain.details?.some((f) => f.tenure === 'CURRENT_DIRECTORY')).toBe(false);
  count = 0;
  const conflict = await refreshPurchasingTeams(
    repo,
    {} as never,
    'seller',
    [item(), { ...item(), buyerWebsite: 'https://www.another.de/' }],
    reader,
  );
  expect(count).toBe(0);
  expect(conflict.join()).toContain('冲突');
  const other = item();
  await refreshPurchasingTeams(repo, {} as never, 'seller', [other], {
    fetch: async (url: string) => ({ ...(await reader.fetch(url)), canonicalUrl: 'https://othersite.com/' }),
  });
  expect(other.websiteChecked).not.toBe(true);
  expect(other.details).toEqual([]);
});

it('轮查保留最近截止的买方，其余买方按轮次获得复核', async () => {
  const signals = Array.from({ length: 7 }, (_, i) => ({ ...notice, buyer: 'Company ' + i, deadline: '2027-01-0' + (i + 1) }));
  const seen: string[] = [];
  const repo = {
    searchDiscoveryLeads: async (_p: unknown, _id: string, input: { query: string }) => {
      seen.push(input.query);
      return [];
    },
  } as never;
  await refreshPurchasingTeams(
    repo,
    {} as never,
    'seller',
    signals,
    {
      fetch: async () => {
        throw Error();
      },
    },
    1,
  );
  expect(seen).toEqual(['Company 0', 'Company 4', 'Company 5', 'Company 6']);
});

function freshSignal(): ProcurementClue {
  const checkedAt = new Date().toISOString();
  return {
    ...notice,
    checked: checkedAt.slice(0, 10),
    deadline: new Date(Date.now() + 864000000).toISOString().slice(0, 10),
    websiteChecked: true,
    buyerWebsite: 'https://buyer.example',
    details: [{ ...head, checkedAt }],
  };
}
it('将公告买方纳入单次核验，保留核验时间，技术检查通过也不等于真实来信', async () => {
  const { attachNoticeChecks } = await import('../src/workflows/procurement-qualification.js');
  const { eligibleAddresses, verifyAddresses } = await import('../src/workflows/mailbox-check.js');
  const item = freshSignal();
  const valid = { provider: 'Hunter', checkedAt: new Date().toISOString(), status: 'VALID' } as const;
  expect([...eligibleAddresses([], [item])]).toEqual([email]);
  const checks = await verifyAddresses([], ['other@buyer.example', email, email], async () => valid, [item]);
  expect([...checks.keys()]).toEqual([email]);
  attachNoticeChecks([item], [], checks);
  expect(item.mailboxChecks?.[0]?.check).toEqual(valid);
  expect(assessNotice(item, true, new Set(), item.checked)).toMatchObject({ matchedReply: false, qualified: false });
  const fresh = freshSignal();
  attachNoticeChecks([fresh], [item], new Map());
  expect(fresh.mailboxChecks).toEqual(item.mailboxChecks);
  attachNoticeChecks([fresh], [item], new Map([[email, { ...valid, status: 'INVALID' }]]));
  expect(assessNotice(fresh, true, new Set([email]), fresh.checked).qualified).toBe(false);
  expect(eligibleAddresses([], [fresh]).size).toBe(0);
  const moved = { ...freshSignal(), buyer: 'Another buyer' };
  attachNoticeChecks([moved], [item], new Map());
  expect(moved.mailboxChecks).toBeUndefined();
  expect(eligibleAddresses([], [item, moved]).size).toBe(0);
});
it('项目咨询、异域、经历冲突、非本人来信及过期证据不能进入有效名单', async () => {
  const { eligibleAddresses } = await import('../src/workflows/mailbox-check.js');
  const n = freshSignal(),
    row = n.details![0]!;
  for (const change of [
    { websiteChecked: false },
    { buyerWebsite: 'https://other.example' },
    { stage: 'closed' as const },
    { checked: '2020-01-01' },
    { details: [{ ...row, purpose: 'PROJECT_ONLY' as const }] },
    { details: [row, { ...row, tenure: 'HISTORICAL' as const }] },
    { details: [row, { ...row, name: 'Another Person' }] },
  ])
    expect(eligibleAddresses([], [{ ...n, ...change }]).size).toBe(0);
  expect(verifiedResponse(channel, [{ ...message, originalText: '[同企业同事发来回复：other@buyer.example]\nPlease quote.' }], now)).toBe(
    false,
  );
  expect(verifiedResponse(channel, [{ ...message, originalText: 'Recipient not found 5.1.0' }], now)).toBe(false);
});
it('显式核验前再次读取当前企业客户暂停政策和退信', async () => {
  const { noticeVerificationScope } = await import('../src/workflows/procurement-qualification.js');
  const { eligibleAddresses } = await import('../src/workflows/mailbox-check.js');
  const n = freshSignal();
  const buyer = { ...channel, id: 'buyer', legalName: n.buyer, countryCode: 'GB', status: 'ACTIVE', domain: 'buyer.example' };
  const allowed = async (stop = false, bounced = false) =>
    eligibleAddresses(
      [],
      await noticeVerificationScope(
        {
          listCustomers: async () => [buyer],
          listCompanyChannels: async () => [channel],
          listConversations: async () => [{ ...channel, id: 'c' }],
          listRecentConversationMessages: async () =>
            new Map([['c', { messages: bounced ? [{ ...message, originalText: 'Delivery failed' }] : [] }]]),
          listContactOptOuts: async () => new Map(),
          listWorkspaceRecords: async () => (stop ? [{ recordKey: buyer.id, data: { action: 'stop' } }] : []),
        } as never,
        { tenantId: 'tenant' } as never,
        'company',
        [n],
      ),
    );
  expect((await allowed()).has(email)).toBe(true);
  expect((await allowed(true)).size).toBe(0);
  expect((await allowed(false, true)).size).toBe(0);
});
