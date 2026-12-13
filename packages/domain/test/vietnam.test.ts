import { describe, expect, it } from 'vitest';
import { createPublicProcurement } from '../src/intelligence/public-procurement.js';
import { inspectVietnam } from '../src/intelligence/vietnam.js';

const base = 'https://dauthau.huesoft.vn/tenders';
const now = () => Date.parse('2026-12-12T07:00:00Z'); // 14:00 in Vietnam
const scope = { countryCode: 'VN', product: '钢化玻璃绝缘子' };
function item(n: number, title: string, status = 'Chưa đóng thầu', deadline = '12/12/2026 14:01') {
  const url = base + '/bbbbaaaa-aaaa-4aaa-8aaa-' + String(n).padStart(12, '0');
  const id = 'IB26' + String(n).padStart(8, '0');
  const buyer = 'Công ty số ' + n;
  const card =
    '<span>' +
    id +
    '</span><!-- Status --><span>' +
    status +
    '</span><a href="' +
    url +
    '">' +
    title +
    '</a><p>Chủ đầu tư</p><p>' +
    buyer +
    '</p>';
  const field = (k: string, v: string) => '<div class="flex infomation__content__title">' + k + '</div>\n<div>' + v + '</div>';
  const page =
    '<link rel="canonical" href="' +
    url +
    '">' +
    field('Mã TBMT', id) +
    field('Ngày đăng tải', '01/12/2026 16:01') +
    field('Chủ đầu tư', buyer) +
    field('Tên gói thầu', title) +
    field('Thời điểm đóng\nthầu', deadline) +
    field('Thời điểm mở thầu', '25/12/2026 09:00') +
    field('Bên mời thầu', 'Independent tender service');
  return { url, id, title, buyer, page, card };
}

function fixture(items: ReturnType<typeof item>[], total = items.length) {
  const requested: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    expect(init?.redirect).toBe('error');
    requested.push(String(url));
    if (String(url).startsWith(base + '?')) {
      return new Response('Tìm thấy <span class="font-bold">' + total + '</span> kết quả' + items.map((r) => r.card).join('\n'));
    }
    const found = items.find((row) => row.url === String(url));
    return found ? new Response(found.page) : new Response('Unexpected', { status: 404 });
  };
  return { requested, fetcher, reader: createPublicProcurement(fetcher, now) };
}

describe('越南采购公告镜像', () => {
  it('交叉核对招标编号、采购主体及原文，区分钢化、玻璃和附件；去除修订重复和关键词噪声', async () => {
    const tempered = item(1, 'Mua sắm chuỗi cách điện thủy tinh cường lực 110 kV');
    const glass = item(2, 'Chuỗi cách điện thủy tinh', 'Chưa đóng thầu', '12/12/2026 14:00');
    const accessory = item(3, 'Phụ kiện cho chuỗi cách điện thủy tinh cường lực');
    const { reader, requested } = fixture([tempered, glass, glass, accessory, item(4, 'Phân bón cho cây chuối')]);
    const result = await reader.inspect({ ...scope, product: '110kV钢化玻璃绝缘子' });
    expect(result).toMatchObject({
      provider: 'VIETNAM',
      status: 'FOUND',
      notices: [
        {
          id: tempered.id,
          buyerName: tempered.buyer,
          relevance: 'PRODUCT',
          sourceUrl: tempered.url,
          sourceExcerpt: tempered.title,
          stage: 'NOTICE',
          publishedAt: '2026-12-01',
          submissionDeadline: '2026-12-12',
        },
        { id: glass.id, relevance: 'CATEGORY', stage: 'CLOSED' },
        { id: accessory.id, relevance: 'CATEGORY' },
      ],
    });
    expect(new URL(requested[0]!).searchParams.get('search')).toBe('chuỗi');
    expect(requested).toHaveLength(4);
    expect((await reader.inspect({ ...scope, product: '220kV钢化玻璃绝缘子' })).notices[0]?.relevance).toBe('CATEGORY');
  });

  it('接受跨行业的越南语关键词，只从采购标题匹配，保留公告取消状态及结果上限', async () => {
    const paper = item(5, 'Mua giấy in văn phòng', 'Đã hủy thầu');
    const { reader } = fixture([paper, item(6, 'Thiết bị phòng họp')], 103);
    expect(await reader.inspect({ countryCode: 'VN', product: '打印纸', procurementKeyword: 'giấy in' })).toMatchObject({
      status: 'PARTIAL',
      query: 'giấy in',
      notices: [{ id: paper.id, stage: 'CANCELLED', relevance: 'PRODUCT' }],
    });
  });

  it('线上询价取结束时间和匹配货物原文，不把别行的数量、规格错归给当前品名', async () => {
    const paper = item(1, 'Mua giấy in văn phòng');
    paper.page =
      paper.page.replace('Thời điểm đóng\nthầu', 'Thời điểm kết thúc chào giá trực tuyến') +
      '<thead><tr><th>Danh mục hàng hóa</th><th>Đơn vị tính</th><th>Khối lượng</th><th>Thông số kỹ thuật</th></tr></thead>' +
      '<tbody><tr class="row-parent"><td>Bút</td><td>Cái</td><td>500</td><td>Xanh</td></tr>' +
      '<tr class="row-parent"><td>Giấy in A4</td><td>Ram</td><td>20</td><td>210 x 297 mm</td></tr></tbody>';
    const { notices } = await fixture([paper]).reader.inspect({ countryCode: 'VN', product: '打印纸', procurementKeyword: 'giấy in' });
    expect(notices[0]).toMatchObject({ stage: 'NOTICE', submissionDeadline: '2026-12-12' });
    expect(notices[0]!.sourceExcerpt).toContain('Giấy in A4 · 20 Ram · 210 x 297 mm');
    expect(notices[0]!.sourceExcerpt).not.toMatch(/500|Xanh/);
  });

  it('依公告明示区分国内与国际招标；在线递交入口、投诉邮箱不能当作营销联系人', async () => {
    const rows = ['Trong nước', 'Quốc tế', '待确认'].map((label, i) => {
      const row = item(i, 'Mua sắm chuỗi cách điện');
      row.page +=
        '<div class="infomation__content__title">Trong nước / Quốc\ntế</div><div>' +
        label +
        '</div>' +
        '<div class="infomation__content__title">Hình thức dự thầu</div><div>Qua mạng</div>' +
        '<div class="infomation__content__title">Địa điểm nhận e-HSDT</div><div>Website: https://muasamcong.mof.gov.vn</div>' +
        '<div class="infomation__content__title">Kiến nghị</div><div>complaint@example.test</div>';
      return row;
    });
    const { notices } = await fixture(rows).reader.inspect(scope);
    expect(notices.map((n) => n.bidScope)).toEqual(['DOMESTIC', 'INTERNATIONAL', undefined]);
    expect(notices[0]!.sourceExcerpt).toContain('Trong nước / Quốc tế: Trong nước');
    expect(notices[0]!.sourceExcerpt).toContain('https://muasamcong.mof.gov.vn');
    expect(notices.every((n) => !n.contact && !n.projectContacts && !n.sourceExcerpt.includes('@'))).toBe(true);
  });

  it('拒绝伪造地址、跨采购主体和编号的详情、无效日期，不采信脚本中的数据', async () => {
    const spoof = item(1, 'Chuỗi cách điện');
    spoof.card = spoof.card.replace(base, base.replace('.vn', '.vn.attacker.test'));
    const wrongBuyer = item(2, 'Chuỗi cách điện');
    wrongBuyer.page = wrongBuyer.page.replace(wrongBuyer.buyer, 'Sai');
    const wrongId = item(3, 'Chuỗi cách điện');
    wrongId.page = wrongId.page.replace(wrongId.id, 'IB2699999999') + '<script>' + wrongId.page + '</script>';
    const date = item(4, 'Chuỗi cách điện', 'Chưa đóng thầu', '31/02/2027 14:01');
    const valid = item(5, 'Chuỗi cách điện');
    const { reader, requested } = fixture([spoof, wrongBuyer, wrongId, date, valid]);
    expect(await reader.inspect(scope)).toMatchObject({ status: 'PARTIAL', issue: 'FORMAT', notices: [{ id: valid.id }] });
    expect(requested.some((url) => url.includes('attacker'))).toBe(false);
  });

  it('区分空结果、缺少检索词、网页结构改变和访问受限，不尝试其他入口', async () => {
    const { reader, requested } = fixture([]);
    expect((await reader.inspect({ countryCode: 'VN', product: '工业打印纸' })).status).toBe('KEYWORD_REQUIRED');
    expect(requested).toHaveLength(0);
    expect((await reader.inspect(scope)).status).toBe('EMPTY');
    for (const [status, issue] of [
      [403, 'HTTP'],
      [200, 'FORMAT'],
    ] as const) {
      let calls = 0;
      const result = await inspectVietnam(
        scope,
        async () => {
          calls++;
          return new Response('Access unavailable', { status });
        },
        now,
        () => null,
      );
      expect(result).toMatchObject({ status: 'UNAVAILABLE', issue, notices: [] });
      expect(calls).toBe(1);
    }
  });
});
