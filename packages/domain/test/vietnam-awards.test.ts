import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  inspectVietnamAwards,
  inspectWorldBankAwards,
  parseVietnamAwardPage,
  parseVietnamAwardPages,
} from '../src/intelligence/vietnam-awards.js';
import type { AwardQuery } from '../src/intelligence/award-types.js';

const buyer = 'Công ty Điện lực Thành phố - Chi nhánh A';
const title = 'Gói thầu số 9: Mua sắm chuỗi cách điện và phụ kiện';
const id = 'IB2600000142-02';
const bid = 'https://dauthau.anovatech.vn/goi-thau/' + id;
const result = 'https://dauthau.asia/ketqua/luachon-nhathau/mua-sam-chuoi-cach-dien-1234567.html';
const opening = 'https://dauthau.asia/ketquamothau/mua-sam-chuoi-cach-dien-' + id + '.html';
const query: AwardQuery = {
  country: 'VN',
  buyer,
  product: '钢化玻璃绝缘子',
  keyword: '',
  noticeId: 'IB2600000239',
  signal: new AbortController().signal,
};
const minutes = [
  '<h1>' + title + '</h1>',
  'Số thông báo',
  id,
  'Chủ đầu tư',
  buyer,
  'Trạng thái',
  'Đang xét thầu',
  'Mở thầu',
  '21:00 10/11/2026',
  'Biên bản mở thầu',
  'Mã định danh: vn0101111111 · Tên nhà thầu: CÔNG TY TNHH NHÀ MÁY AB · Giá dự thầu (VND): 12000000',
  'Mã định danh: vn0402222222 · Tên nhà thầu: CÔNG TY CỔ PHẦN NHÀ MÁY CD · Giá dự thầu (VND): 11000000',
  'Hồ sơ mời thầu',
  'Mã định danh: vn0400000000 · Tên nhà thầu: CÔNG TY CCC · Giá dự thầu (VND): 100',
].join('\n');
const approved = [
  'Mã TBMT',
  id,
  'Tên gói thầu',
  title,
  'Chủ đầu tư',
  buyer,
  'Hình thức dự thầu',
  'Đấu thầu qua mạng',
  'Ngày phê duyệt',
  '10/12/2026',
  'Kết quả đấu thầu',
  'Có nhà thầu trúng thầu',
  'Danh sách nhà thầu trúng thầu',
  '1 | vn0101111111 | 0101111111 | | CÔNG TY TNHH NHÀ MÁY AB | 12.000.000 VND',
  '2 | vn0403333333 | 0406666666 | | CÔNG TY SAI MÃ | 12.000.000 VND',
  '3 | vn0405555555 | 0405555555 | Liên danh | CÔNG TY EF | 12.000.000 VND',
  'Danh sách nhà thầu không trúng thầu:',
  '1 | vn0402222222 | 0402222222 | | CÔNG TY CỔ PHẦN NHÀ MÁY CD | 11.000.000 VND',
].join('\n');

function history(blocked = false) {
  const url = 'https://dauthau.huesoft.vn/tenders/11111111-2222-3333-4444-555555555555';
  const card = (number: string, principal: string, state: string) =>
    '<span>' + number + '</span><span>' + state + '</span><a href="' + url + '">' + title + '</a><p>Chủ đầu tư</p><p>' + principal + '</p>';
  const list =
    'Tìm thấy <span>3</span> kết quả' +
    card(query.noticeId!, buyer, 'Chưa đóng thầu') +
    card('IB2600000003', buyer + ' Khác', 'Đã đóng thầu') +
    card(id.split('-')[0]!, buyer, 'Đã đóng thầu');
  const field = (k: string, v: string) => '<div class="infomation__content__title">' + k + '</div><div>' + v + '</div>';
  const detail =
    '<link rel="canonical" href="' +
    url +
    '">' +
    field('Mã TBMT', id.split('-')[0]!) +
    field('Chủ đầu tư', buyer) +
    field('Tên gói thầu', title) +
    field('Ngày đăng tải', '03/11/2026 13:30') +
    field('Thời điểm đóng thầu', '10/11/2026 14:00') +
    field('Phiên bản thay đổi', '<select><option>02</option></select>');
  const urls: string[] = [];
  const fetcher: typeof fetch = async (address, init) => {
    expect(init?.redirect).toBe('error');
    const value = String(address);
    if (value.startsWith('https://search.worldbank.org/')) return Response.json({ procnotices: [] });
    urls.push(value);
    if (value.startsWith('https://dauthau.huesoft.vn/tenders?')) return new Response(list);
    if (value === url) return new Response(detail);
    if (value === bid) return blocked ? new Response('Verification required', { status: 403 }) : new Response(minutes);
    throw new Error('unexpected URL');
  };
  return { fetcher, urls };
}

describe('越南历史开标和中标证据', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it('从采购人和品名找已关闭的同类项目，交叉核对真实版本，报价排名不能当成中标', async () => {
    const { fetcher, urls } = history();
    const answer = await inspectVietnamAwards(query, fetcher);
    expect(urls).toHaveLength(3);
    expect(urls[2]).toBe(bid);
    expect(new URL(urls[0]!).searchParams.get('investor')).toBe(buyer);
    expect(answer.links).toMatchObject([
      {
        role: 'BIDDER',
        companyId: '0101111111',
        companyCountry: 'VN',
        buyer,
        title,
        url: bid,
        noticeId: id,
        date: '2026-11-10',
        match: 'CATEGORY',
      },
      { role: 'BIDDER', companyId: '0402222222', match: 'CATEGORY' },
    ]);
  });
  it('授标仅采纳明确的中标栏，排除落选者、联合体成员和税号冲突', async () => {
    const response = await inspectVietnamAwards({ ...query, noticeId: result }, async () => new Response(approved));
    expect(response.links).toMatchObject([{ role: 'WINNER', companyId: '0101111111', date: '2026-12-10', url: result }]);
    expect(parseVietnamAwardPage(query, result, approved.replace('Có nhà thầu trúng thầu', 'Không có nhà thầu trúng thầu'))).toEqual([]);
  });
  it('综合标包从获奖清单核对具体品类', () => {
    const page = approved.replace(title, 'Gói 1 tập trung') + '\nBảng giá dự thầu của hàng hóa:\n1 | Chuỗi đỡ đơn thủy tinh loại 70kN | 3';
    expect(parseVietnamAwardPage(query, result, page)).toMatchObject([{ role: 'WINNER', companyId: '0101111111', match: 'CATEGORY' }]);
  });
  it('保留明确的开标参与关系，支持其他行业', () => {
    const page = [
      'Mã TBMT',
      id,
      'Trạng thái',
      'Hoàn thành mở thầu',
      'Tên gói thầu',
      'Mua giấy in A4',
      'Chủ đầu tư',
      buyer,
      'Loại',
      'Hàng hóa',
      'Mở thầu vào',
      '14:00 10/11/2026',
      'Thông tin nhà thầu tham dự:',
      '#1 CÔNG TY TNHH NHÀ MÁY AB',
      'Thêm so sánh',
      'Mã định danh (theo MSC mới)',
      'vn0101111111',
    ].join('\n');
    expect(parseVietnamAwardPage({ ...query, product: 'giấy in A4' }, opening, page)).toMatchObject([
      { role: 'BIDDER', companyId: '0101111111', match: 'PRODUCT' },
    ]);
    expect(parseVietnamAwardPage(query, opening, page)).toEqual([]);
  });
  it('结果站拒绝访问时只给人工核实入口，禁止重试、跳转和任意链接', async () => {
    const { fetcher, urls } = history(true);
    expect(await inspectVietnamAwards(query, fetcher)).toMatchObject({ links: [], partial: true, sources: [{ url: bid }] });
    expect(urls.filter((url) => url === bid)).toHaveLength(1);
    const spoof = bid.replace('.vn/', '.vn.other.test/');
    expect((await inspectVietnamAwards({ ...query, noticeId: spoof }, fetcher)).links).toEqual([]);
    expect(urls).toHaveLength(3);
    expect(parseVietnamAwardPage(query, spoof, minutes)).toEqual([]);
  });
  it('不混用分支机构、招标版本或未来记录，脚本内容和无登记号的个人不能成为企业关系', () => {
    for (const wrong of [
      minutes.replace(buyer, buyer + 'B'),
      minutes.replace(id, 'IB2600000142-01'),
      minutes.replace('10/11/2026', '10/11/2099'),
      minutes.replaceAll(/vn\d+/g, '无'),
      '<script>' + minutes + '</script>',
      minutes.replace('Đang xét thầu', 'Đã hủy thầu'),
      minutes.replaceAll(/CÔNG TY [^·]+/g, 'Nguyễn A'),
    ]) {
      expect(parseVietnamAwardPage(query, bid, wrong)).toEqual([]);
    }
  });

  it('逐份核验已获授权的结果原文，坏页不覆盖成功页，冲突登记号不参与决策', () => {
    const x = parseVietnamAwardPages(query, [
      { url: bid, text: minutes },
      { url: opening, text: '不可用' },
      { url: result, text: approved },
      { url: bid, text: minutes },
      { url: 'https://invalid.example', text: minutes },
    ]);
    expect(x.partial).toBe(true);
    expect(x.links.map((n) => n.role)).toEqual(['BIDDER', 'BIDDER', 'WINNER']);
    expect(x.sources).toHaveLength(2);
    const conflict = parseVietnamAwardPages(query, [
      { url: bid, text: minutes },
      { url: result, text: approved.replace('NHÀ MÁY AB', 'NHÀ MÁY XX') },
    ]);
    expect(conflict.links.map((n) => n.companyId)).toEqual(['0402222222']);
  });
});

describe('世行授标与原招标双重核对', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const q = { ...query, product: 'laboratory equipment', keyword: '', country: 'IN', buyer: 'University Consortium' };
  const record = {
    project_ctry_name: 'India',
    project_id: 'P123456',
    notice_status: 'Published',
    bid_reference_no: 'SUP-9.2',
    bid_description: 'Supply of laboratory equipment',
    submission_date: '2026-11-28T00:00:00Z',
  };
  const award = {
    ...record,
    id: 'OP00123456',
    notice_type: 'Contract Award',
    notice_text:
      '<b>Date Notification of Award Issued</b><br/>(YYYY/MM/DD)<br/>2026/11/26<br/>' +
      '<u><b>Awarded Bidder(s):</b></u><div><b>LAB EQUIPMENT COMPANY LIMITED (1234567)</b><br/>Private address<br/>Country: Viet Nam<br/></div>' +
      '<div><b>Private Person (1011111)</b><br/>Country: India<br/></div>' +
      '<div><b>Beneficial Ownership Details</b></div><div><b>PRIVATE COMPANY (1234568)</b>Country: India</div>' +
      '<div><b>Evaluated Bidder(s):</b></div><div><b>OTHER COMPANY (1234569)</b>Country: India</div>',
  };
  const invitation = {
    ...record,
    id: 'OP00111111',
    notice_type: 'Invitation for Bids',
    submission_date: '2026-08-08T00:00:00Z',
    contact_organization: q.buyer,
    contact_email: 'private@example.test',
  };
  const bank =
    (patch = {}): typeof fetch =>
    async (url) => {
      const loc = new URL(String(url));
      if (loc.hostname !== 'search.worldbank.org' || loc.searchParams.get('qterm') === 'BROKEN')
        return new Response('Unavailable', { status: 503 });
      return Response.json({
        procnotices: loc.searchParams.has('notice_type')
          ? [{ ...award, bid_reference_no: 'BROKEN' }, award]
          : [{ ...invitation, ...patch }],
      });
    };
  it('一个包查询失败后仍保留其他已核实企业，剔除自然人、内部编号、地址、所有人和其他评审企业', async () => {
    const result = await inspectWorldBankAwards(q, bank());
    expect(result.links).toMatchObject([
      {
        company: 'LAB EQUIPMENT COMPANY LIMITED',
        companyCountry: 'VN',
        role: 'WINNER',
        noticeId: award.id,
        date: '2026-11-26',
        match: 'PRODUCT',
        buyer: q.buyer,
      },
    ]);
    expect(result.sources).toHaveLength(2);
    expect(JSON.stringify(result)).not.toMatch(/private|1234567|@|OTHER COMPANY|companyId/i);
  });
  it('国家、采购人、项目、标包、日期或原始品名不符合即剔除，不以项目名称代替采购人', async () => {
    for (const patch of [
      { project_ctry_name: 'Kenya' },
      { contact_organization: 'Other University' },
      { project_id: 'P123457' },
      { bid_reference_no: 'SUP-9.3' },
      { bid_description: 'Unrelated goods' },
      { submission_date: '2027-01-01' },
    ]) {
      expect((await inspectWorldBankAwards(q, bank(patch))).links).toEqual([]);
    }
  });
  it('越南本地索引不可用时保留世行独立核实的结果', async () => {
    const fetcher: typeof fetch = async (url, init) => {
      const response = await bank()(url, init);
      if (!response.ok) return response;
      return new Response((await response.text()).replaceAll('India', 'Viet Nam'));
    };
    expect(await inspectVietnamAwards({ ...q, country: 'VN' }, fetcher)).toMatchObject({
      partial: true,
      links: [{ role: 'WINNER', buyer: q.buyer }],
    });
  });
});

it('keeps matched item quantities and split origin only for a sole unambiguous winner', () => {
  const single = approved
    .split('\n')
    .filter((l) => !/^\d+ \| vn040/.test(l))
    .join('\n')
    .replace(title, 'Mua sắm giấy in');
  const q = { ...query, product: 'printing paper', keyword: 'giấy in' };
  const table =
    '\nBảng giá dự thầu của hàng hóa:\nSTT | Danh mục hàng hóa | Khối lượng | Đơn vị tính | Xuất xứ | Giá/Đơn giá\n1 | Giấy in A4 | 1.500 | Hộp | Giấy: Pháp + Hộp: Việt Nam | 15.000 |\n2 | Bút bi | 20 | Bộ | Trung Quốc | 2.000 |';
  const items = parseVietnamAwardPage(q, result, single + table)[0]?.itemOrigins;
  expect(items).toEqual([{ item: 1, description: 'Giấy in A4', quantity: '1.500', unit: 'Hộp', origin: 'Giấy: Pháp + Hộp: Việt Nam' }]);
  expect(parseVietnamAwardPage(q, result, single + table.replace('Xuất xứ', 'Nhãn hiệu'))[0]?.itemOrigins).toBeUndefined();
  expect(parseVietnamAwardPage(q, result, approved.replace(title, 'Mua sắm giấy in') + table)[0]?.itemOrigins).toBeUndefined();
});
