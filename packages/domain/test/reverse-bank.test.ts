import { describe, expect, it, vi } from 'vitest';
import { reverseBank } from '../src/intelligence/reverse-bank.js';

const input = { country: 'KE', product: 'broadband', keyword: 'broadband', signal: new AbortController().signal };
const shared = {
  project_ctry_name: 'Kenya',
  project_id: 'P170941',
  notice_status: 'Published',
  bid_reference_no: 'KE-ICTA-478571-NC-RFB',
  bid_description: 'Framework Agreement for Provision of Broadband Internet Capacity',
};
const original = {
  ...shared,
  id: 'OP00373739',
  notice_type: 'Invitation for Bids',
  submission_date: '2023-08-18',
  contact_organization: 'ICT Authority',
};
const raw =
  '<b>Scope of Contract:</b>Broadband Internet Capacity for Rural Areas<br/><b>Notice Version No:</b>0' +
  '<br/><b>Date Notification of Award Issued</b><br/>(YYYY/MM/DD)<br/>2024/12/01<br/>' +
  '<b>Awarded Bidder(s):</b><div><b>NETWORK COMPANY LIMITED (12345)</b><br/>Country: Kenya<br/></div>' +
  '<div>Evaluated Bid Price<br/>KES 100000</div><div>Signed Contract price<br/>KES 3239856.00</div>' +
  '<div>Rejected Bidder(s):</div><div><b>OTHER COMPANY LIMITED (12346)</b><br/>Country: Kenya<br/></div>';
const award = { ...shared, id: 'OP00486860', notice_type: 'Contract Award', notice_text: raw, submission_date: '2024-12-10' };
function run(a: unknown[] = [award], o: unknown[] = [original], params = input) {
  const fetcher = vi.fn(async (url: Parameters<typeof fetch>[0]) => {
    const args = new URL(String(url)).searchParams;
    return Response.json({
      procnotices: args.get('qterm') === shared.bid_reference_no ? [...o, ...a] : args.get('qterm') === 'glass insulator' ? o : a,
    });
  });
  return reverseBank(params, fetcher);
}
describe('世行历史采购从产品反查买方', () => {
  it('无当前招标时仍可回读原标采购机构，区分已授标和实际签约，不取评标价及未中标企业', async () => {
    const out = await run([award, award]);
    expect(out.rows).toMatchObject([
      {
        kind: 'AWARD',
        ref: award.id,
        buyer: 'ICT Authority',
        supplier: 'NETWORK COMPANY LIMITED',
        date: '2024-12-01',
        amount: 3239856,
        currency: 'KES',
        scope: 'PRODUCT',
        origin: 'PUBLIC',
        identityUrl: 'https://projects.worldbank.org/en/projects-operations/procurement-detail/' + original.id,
      },
    ]);
    const contract = await run([
      { ...award, notice_text: raw.replace('<b>Awarded', 'Contract Signature Date (YYYY/MM/DD) 2024/12/03<br/><b>Awarded') },
    ]);
    expect(contract.rows).toMatchObject([{ kind: 'CONTRACT', date: '2024-12-03' }]);
  });
  it.each([
    { contact_organization: '' },
    { project_id: 'P100009' },
    { project_ctry_name: 'Viet Nam' },
    { bid_description: 'Other procurement' },
    { bid_reference_no: 'KE-ICTA-4' },
    { notice_status: 'Cancelled' },
    { submission_date: '2025-01-05' },
  ])('拒绝缺少买方、跨国、跨项目或时序错误的原标 %o', async (change) => {
    expect((await run([award], [{ ...original, ...change }])).rows).toEqual([]);
  });
  it('同一采购包的主体互相冲突时不选任意买方；拒绝混用同批其他标段', async () => {
    expect((await run([award], [original, { ...original, id: 'OP00373740', contact_organization: 'Another Authority' }])).rows).toEqual([]);
    const otherLot = raw.replace('Broadband Internet Capacity for Rural Areas', 'Lot 2: laptops');
    expect((await run([{ ...award, notice_text: otherLot }])).rows).toEqual([]);
  });
  it('拒绝无效签约日，联合体和多币种金额均不可拆分给单个企业', async () => {
    const invalid = raw.replace('<b>Awarded', 'Contract Signature Date (YYYY/MM/DD) 2024/02/31<br/><b>Awarded');
    expect((await run([{ ...award, notice_text: invalid }])).rows).toEqual([]);
    const currency = raw.replace('3239856.00', '3239856.00; USD 100.00');
    expect((await run([{ ...award, notice_text: currency }])).rows[0]?.amount).toBeUndefined();
    const many = raw.replace('Evaluated Bid Price', '<b>CO NETWORK COMPANY LIMITED (12388)</b>Country: Kenya</div>Evaluated Bid Price');
    expect((await run([{ ...award, notice_text: many }])).rows).toEqual([]);
  });
  it('原标列多个可选材料且跨语言，旧授标只按公告日和混合标包整体留痕', async () => {
    const title = 'Supply of electrical equipment and materials for Tan Uyen sub-project';
    const sharedVN = { project_ctry_name: 'Viet Nam', bid_description: title };
    const vn = {
      ...award,
      ...sharedVN,
      notice_text:
        'Scope of Contract: ' +
        title +
        ' Duration of Contract: 42 Weeks Contract Signature Date: ' +
        'Evaluation Currency: VND Awarded Bidder(s): Name: TEST COMPANY LIMITED Address: Hanoi Country: Vietnam ' +
        'Evaluated Bid Price: VND 25,500.00 Contract Price: VND 35,000.00 Rejected Bidder(s): Name: ANOTHER LTD',
    };
    const invite = { ...original, ...sharedVN, notice_text: 'Supply of ceramic/glass/polymer insulator strings for conductors.' };
    const out = await run([vn], [invite], { ...input, country: 'VN', product: '玻璃绝缘子', keyword: 'EVN glass disc insulator' });
    expect(out.rows).toMatchObject([
      { kind: 'AWARD', scope: 'CATEGORY', supplier: 'TEST COMPANY LIMITED', date: '2024-12-10', amount: 35000, currency: 'VND' },
    ]);
    expect(out.gaps.join('')).toContain('公告发布日期');
  });
  it('中止后不查询，无效来源不伪造交易', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 503 }));
    expect((await reverseBank({ ...input, signal: AbortSignal.abort() }, fetcher)).rows).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
    const out = await reverseBank(input, fetcher);
    expect(out.rows).toEqual([]);
    expect(out.gaps.join('')).toContain('未能回读');
  });
  it('同一公告号出现互斥的主体或包号时不沿用任何一个版本', async () => {
    const out = await run([award], [original, { ...original, contact_organization: 'Unrelated Authority' }]);
    expect(out.rows).toEqual([]);
    expect(out.gaps.join('')).toContain('冲突');
  });
  it('旧式英文签约日期可识别，估算价或多币种计价不冒充已签金额', async () => {
    const legacy = raw
      .replace('Date Notification of Award Issued</b><br/>(YYYY/MM/DD)<br/>2024/12/01', 'Contract Signature Date:</b> 02-Dec-2024')
      .replace('Signed Contract price', 'Estimated Contract Price');
    const out = await run([{ ...award, notice_text: legacy }]);
    expect(out.rows).toMatchObject([{ kind: 'CONTRACT', date: '2024-12-02' }]);
    expect(out.rows[0]?.amount).toBeUndefined();
  });
});
