/**
 * 模型原生提取架构行为锁：
 *
 * 1. validateExtractedContacts 裁判闸——幻觉物理拒收（证据非逐字）、跨域拒收、
 *    噪声拒收、位数校验、张冠李戴防护（证据不含值本体）。
 * 2. T2 探针主备互斥——extractor 在场用 AI 结果（语义分类优先），
 *    extractor 失败/缺席降级 regex 兜底；prefilter 失败零调用（成本节俭）。
 * 3. 预算闸——单探针 AI 调用 ≤3 次，成本闭环。
 */
import { describe, expect, it } from 'vitest';
import type { BuyerWebsiteReader } from '../src/intelligence/buyer-authority.js';
import { probeBuyerAuthoritativeSources } from '../src/intelligence/buyer-authority.js';
import {
  filterTemplateResidueEmails,
  TEMPLATE_RESIDUE_EMAIL_RE,
  phonesEquivalent,
  dedupePhonesByEquivalence,
  compressPageForExtraction,
  prefilterHasContactSignals,
  validateExtractedContacts,
} from '../src/intelligence/contact-extraction.js';

const DOMAIN = 'acme-corp.vn';

describe('validateExtractedContacts 裁判闸', () => {
  const pageText = 'Liên hệ kinh doanh: sales@acme-corp.vn hoặc Zalo 0903 123 456. Tuyển dụng: hr@acme-corp.vn';

  it('合法邮箱+电话通过（证据逐字锚定）', () => {
    const out = validateExtractedContacts(
      [
        { type: 'EMAIL', value: 'sales@acme-corp.vn', evidence: 'Liên hệ kinh doanh: sales@acme-corp.vn', role: '销售部公开邮箱' },
        { type: 'ZALO', value: '0903123456', evidence: 'Zalo 0903 123 456', role: 'Zalo 商务号' },
      ],
      pageText,
      DOMAIN,
    );
    expect(out).toHaveLength(2);
    expect(out[0]?.kind).toBe('EMAIL');
    expect(out[1]?.kind).toBe('ZALO');
  });

  it('防幻觉核心：证据非页面逐字原文→物理拒收', () => {
    const out = validateExtractedContacts(
      [{ type: 'EMAIL', value: 'sales@acme-corp.vn', evidence: '这段证据根本不在页面上', role: 'x' }],
      pageText,
      DOMAIN,
    );
    expect(out).toEqual([]);
  });

  it('跨域邮箱拒收——与 regex 时代纪律一致', () => {
    const text = 'contact partner@gmail.com for deals';
    const out = validateExtractedContacts(
      [{ type: 'EMAIL', value: 'partner@gmail.com', evidence: 'partner@gmail.com', role: 'x' }],
      text,
      DOMAIN,
    );
    expect(out).toEqual([]);
  });

  it('张冠李戴防护：证据不含邮箱本体→拒收', () => {
    const out = validateExtractedContacts(
      [{ type: 'EMAIL', value: 'sales@acme-corp.vn', evidence: 'Zalo 0903 123 456', role: 'x' }],
      pageText,
      DOMAIN,
    );
    expect(out).toEqual([]);
  });

  it('模型判定噪声（招聘/HR）→尊重分类拒收', () => {
    const out = validateExtractedContacts(
      [{ type: 'EMAIL', value: 'hr@acme-corp.vn', evidence: 'Tuyển dụng: hr@acme-corp.vn', role: '招聘', isNoise: true }],
      pageText,
      DOMAIN,
    );
    expect(out).toEqual([]);
  });

  it('noreply 等语言中立通用噪声兜底拒收', () => {
    const text = 'noreply@acme-corp.vn system generated';
    const out = validateExtractedContacts(
      [{ type: 'EMAIL', value: 'noreply@acme-corp.vn', evidence: 'noreply@acme-corp.vn system', role: 'x' }],
      text,
      DOMAIN,
    );
    expect(out).toEqual([]);
  });

  it('电话位数越界拒收（<7 或 >15 位）', () => {
    const text = 'ext 123456 internal, or +84 903 123 456 789 0123 too long';
    const out = validateExtractedContacts(
      [
        { type: 'PHONE', value: '123456', evidence: 'ext 123456 internal', role: 'x' },
        { type: 'PHONE', value: '+849031234567890123', evidence: '+84 903 123 456 789 0123 too long', role: 'x' },
      ],
      text,
      DOMAIN,
    );
    expect(out).toEqual([]);
  });

  it('电话证据数字序列必须同源——防拼接幻觉', () => {
    const text = 'call +84 28 3915 4567 office line';
    const out = validateExtractedContacts(
      [{ type: 'PHONE', value: '+84999999999', evidence: 'call +84 28 3915 4567 office line', role: 'x' }],
      text,
      DOMAIN,
    );
    expect(out).toEqual([]);
  });
});

describe('决策人姓名锚定（rich contacts 语义链）', () => {
  const personPage =
    'Contact our sales team: Thomas Weber, Purchasing Manager, thomas.weber@acme-corp.vn or call +49 30 1234567. General: info@acme-corp.vn';

  it('姓名逐字落在证据切片内→随通道带出', () => {
    const out = validateExtractedContacts(
      [
        {
          type: 'EMAIL',
          value: 'thomas.weber@acme-corp.vn',
          evidence: 'Thomas Weber, Purchasing Manager, thomas.weber@acme-corp.vn',
          role: '采购经理直线',
          name: 'Thomas Weber',
        },
      ],
      personPage,
      DOMAIN,
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.name).toBe('Thomas Weber');
  });

  it('姓名不在证据切片内→姓名剥离但通道保留（锚定独立成立）', () => {
    const out = validateExtractedContacts(
      [
        {
          type: 'EMAIL',
          value: 'thomas.weber@acme-corp.vn',
          evidence: 'thomas.weber@acme-corp.vn or call',
          role: '采购经理直线',
          name: 'Thomas Weber',
        },
      ],
      personPage,
      DOMAIN,
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.name).toBeUndefined();
    expect(out[0]?.value).toBe('thomas.weber@acme-corp.vn');
  });

  it('凭空编造的姓名（页面根本不存在）→姓名剥离', () => {
    const out = validateExtractedContacts(
      [
        {
          type: 'EMAIL',
          value: 'info@acme-corp.vn',
          evidence: 'General: info@acme-corp.vn',
          role: '公开邮箱',
          name: 'Hans Mueller',
        },
      ],
      personPage,
      DOMAIN,
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.name).toBeUndefined();
  });

  it('电话通道同样携带锚定姓名', () => {
    const out = validateExtractedContacts(
      [
        {
          type: 'PHONE',
          value: '+49 30 1234567',
          evidence: 'Thomas Weber, Purchasing Manager, thomas.weber@acme-corp.vn or call +49 30 1234567',
          role: '直线',
          name: 'Thomas Weber',
        },
      ],
      personPage,
      DOMAIN,
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.name).toBe('Thomas Weber');
  });
});

describe('mergeProspectContacts 并集合并（并发不丢语义）', () => {
  it('按 kind+value 归并、先见为基体、后来补空缺、异值并存', async () => {
    const { mergeProspectContacts } = await import('../src/intelligence/contact-extraction.js');
    const a = [
      { kind: 'EMAIL' as const, value: 'sales@x.com', role: '销售部', sourceUrl: 'https://a' },
      { kind: 'EMAIL' as const, value: 'info@x.com', sourceUrl: 'https://a' },
    ];
    const b = [
      { kind: 'EMAIL' as const, value: 'sales@x.com', name: 'Thomas Weber', sourceUrl: 'https://b' },
      { kind: 'PHONE' as const, value: '+84903123456', name: 'Nguyen Van A' },
    ];
    const merged = mergeProspectContacts(a, b);
    expect(merged).toHaveLength(3);
    const sales = merged.find((c) => c.value === 'sales@x.com')!;
    // 先见者（a 侧）为基体：role/sourceUrl 不被覆盖；空缺 name 由后来者补齐
    expect(sales.role).toBe('销售部');
    expect(sales.name).toBe('Thomas Weber');
    expect(sales.sourceUrl).toBe('https://a');
  });

  it('封顶 8 条防膨胀', async () => {
    const { mergeProspectContacts } = await import('../src/intelligence/contact-extraction.js');
    const many = Array.from({ length: 12 }, (_, i) => ({ kind: 'EMAIL' as const, value: `p${i}@x.com`, name: `Person ${i}` }));
    expect(mergeProspectContacts(many)).toHaveLength(8);
  });
});

describe('prefilterHasContactSignals 节俭前置筛', () => {
  it('@ 或长数字串或 mailto/tel 链接触发', () => {
    expect(prefilterHasContactSignals({ text: 'mail us a@b.com', url: 'https://x' })).toBe(true);
    expect(prefilterHasContactSignals({ text: 'call +84 903 123 456 now', url: 'https://x' })).toBe(true);
    expect(prefilterHasContactSignals({ text: 'plain text no signals', url: 'https://x', links: [{ url: 'tel:+84903' }] })).toBe(true);
  });

  it('联系页 URL 本身即信号（多语种）', () => {
    expect(prefilterHasContactSignals({ text: 'nothing here', url: 'https://x.vn/lien-he' })).toBe(true);
    expect(prefilterHasContactSignals({ text: 'nothing here', url: 'https://x.de/kontakt' })).toBe(true);
  });

  it('纯文本无信号→不触发（零成本跳过）', () => {
    expect(prefilterHasContactSignals({ text: 'Welcome to our homepage about products', url: 'https://x.vn/' })).toBe(false);
  });
});

describe('compressPageForExtraction', () => {
  it('短文本原样通过，长文本首尾保留', () => {
    expect(compressPageForExtraction('short text')).toBe('short text');
    const long = 'A'.repeat(5000) + 'B'.repeat(5000);
    const out = compressPageForExtraction(long, 3000);
    expect(out.length).toBeLessThan(3100);
    expect(out.startsWith('A')).toBe(true);
    expect(out.endsWith('B')).toBe(true);
    expect(out).toContain('…');
  });
});

/* ---------- T2 探针主备互斥集成测试 ---------- */

const okDns = {
  resolveMx: async () => [{ exchange: 'mx.acme-corp.vn', priority: 10 }],
  resolveTxt: async () => [['v=spf1 -all']],
};
// 探针并发调用大量公开 API（GLEIF/Wikidata 等）——测试里全部 404 快速短路
const deadFetch = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;

function makeReader(
  text: string,
  extra?: Partial<
    Parameters<typeof probeBuyerAuthoritativeSources>[0] extends never ? never : { links: Array<{ label: string; url: string }> }
  >,
): BuyerWebsiteReader {
  return {
    fetch: async (url) => ({
      canonicalUrl: String(url),
      title: 'Acme Corp Vietnam',
      text,
      links: [],
      ...extra,
    }),
  };
}

describe('T2 探针模型提取主路径与 regex 兜底互斥', () => {
  const textWithSignals = 'Liên hệ: sales@acme-corp.vn. Zalo 0903 123 456. Hotline +84 28 3915 4567';

  it('extractor 在场且成功→AI 语义结果为主（角色标注来自模型）', async () => {
    const res = await probeBuyerAuthoritativeSources({
      legalName: 'Acme Corp',
      countryCode: 'VN',
      domain: DOMAIN,
      fetchFn: deadFetch,
      dnsResolver: okDns,
      websiteReader: makeReader(textWithSignals),
      contactExtractor: async () => [
        { type: 'EMAIL', value: 'sales@acme-corp.vn', evidence: 'sales@acme-corp.vn', role: '销售部公开邮箱' },
        { type: 'ZALO', value: '0903123456', evidence: 'Zalo 0903 123 456', role: 'Zalo 商务直线' },
      ],
    });
    const emails = res.discoveredContacts.filter((c) => c.channelType === 'EMAIL');
    const phones = res.discoveredContacts.filter((c) => c.channelType === 'PHONE');
    expect(emails.some((c) => c.email === 'sales@acme-corp.vn')).toBe(true);
    expect(emails[0]?.role).toBe('销售部公开邮箱');
    expect(phones.some((c) => c.phone === '0903123456')).toBe(true);
  });

  it('extractor 返回 null（失败）→regex 兜底路径生效', async () => {
    const res = await probeBuyerAuthoritativeSources({
      legalName: 'Acme Corp',
      countryCode: 'VN',
      domain: DOMAIN,
      fetchFn: deadFetch,
      dnsResolver: okDns,
      websiteReader: makeReader(textWithSignals),
      contactExtractor: async () => null,
    });
    expect(res.discoveredContacts.some((c) => c.email === 'sales@acme-corp.vn')).toBe(true);
    expect(res.discoveredContacts.some((c) => c.phone === '0903123456')).toBe(true);
  });

  it('extractor 缺席→regex 兜底路径生效', async () => {
    const res = await probeBuyerAuthoritativeSources({
      legalName: 'Acme Corp',
      countryCode: 'VN',
      domain: DOMAIN,
      fetchFn: deadFetch,
      dnsResolver: okDns,
      websiteReader: makeReader(textWithSignals),
    });
    expect(res.discoveredContacts.some((c) => c.email === 'sales@acme-corp.vn')).toBe(true);
  });

  it('prefilter 失败页面零 AI 调用——成本节俭硬约束', async () => {
    let calls = 0;
    await probeBuyerAuthoritativeSources({
      legalName: 'Acme Corp',
      countryCode: 'VN',
      domain: DOMAIN,
      fetchFn: deadFetch,
      dnsResolver: okDns,
      websiteReader: makeReader('Welcome to our product showcase. No contact info whatsoever here.'),
      contactExtractor: async () => {
        calls += 1;
        return [];
      },
    });
    expect(calls).toBe(0);
  });

  it('预算闸：页面再多 AI 调用封顶 3 次', async () => {
    let calls = 0;
    const manyLinks = Array.from({ length: 6 }, (_, i) => ({ label: 'Contact', url: `https://www.acme-corp.vn/contact-${i}` }));
    await probeBuyerAuthoritativeSources({
      legalName: 'Acme Corp',
      countryCode: 'VN',
      domain: DOMAIN,
      fetchFn: deadFetch,
      dnsResolver: okDns,
      websiteReader: makeReader(textWithSignals, { links: manyLinks }),
      contactExtractor: async () => {
        calls += 1;
        return [];
      },
    });
    expect(calls).toBeLessThanOrEqual(3);
    expect(calls).toBeGreaterThan(0);
  });

  it('AI 幻觉产出被裁判闸拦截——零污染入库', async () => {
    const res = await probeBuyerAuthoritativeSources({
      legalName: 'Acme Corp',
      countryCode: 'VN',
      domain: DOMAIN,
      fetchFn: deadFetch,
      dnsResolver: okDns,
      websiteReader: makeReader(textWithSignals),
      contactExtractor: async () => [
        // 编造证据（页面没有这段原文）
        { type: 'EMAIL', value: 'ghost@acme-corp.vn', evidence: 'invented evidence not on page', role: 'x' },
        // 跨域邮箱
        { type: 'EMAIL', value: 'friend@gmail.com', evidence: 'friend@gmail.com', role: 'x' },
      ],
    });
    expect(res.discoveredContacts.some((c) => c.email === 'ghost@acme-corp.vn')).toBe(false);
    expect(res.discoveredContacts.some((c) => c.email === 'friend@gmail.com')).toBe(false);
  });
});

describe('模板残留过滤（review 加固：Al-Haitam john/jane/jdoe/doej 噪声实证）', () => {
  it('doe 族个体滤除：jdoe/doej/john.doe/裸 doe 永不收录', () => {
    expect(TEMPLATE_RESIDUE_EMAIL_RE.test('jdoe@x.com')).toBe(true);
    expect(TEMPLATE_RESIDUE_EMAIL_RE.test('doej@x.com')).toBe(true);
    expect(TEMPLATE_RESIDUE_EMAIL_RE.test('john.doe@x.com')).toBe(true);
    expect(TEMPLATE_RESIDUE_EMAIL_RE.test('doe@x.com')).toBe(true);
    expect(TEMPLATE_RESIDUE_EMAIL_RE.test('whistleblowing@x.com')).toBe(true);
    expect(TEMPLATE_RESIDUE_EMAIL_RE.test('sales@x.com')).toBe(false);
    expect(TEMPLATE_RESIDUE_EMAIL_RE.test('johnny@x.com')).toBe(false);
  });

  it('簇规则：doe 族与裸 john/jane 同集共现——签名对一并剔除', () => {
    const out = filterTemplateResidueEmails(['info@x.com', 'john@x.com', 'jane@x.com', 'jdoe@x.com']);
    expect(out).toEqual(['info@x.com']);
  });

  it('簇规则边界：单发裸 john 无 doe 族共存——不动（真人名保护）', () => {
    const out = filterTemplateResidueEmails(['info@x.com', 'john@x.com']);
    expect(out).toEqual(['info@x.com', 'john@x.com']);
  });

  it('validateExtractedContacts 集成：同页模板簇整体剔除', () => {
    const page = 'Contact us: info@acme.com or john@acme.com jane@acme.com jdoe@acme.com for details';
    const raw = ['info@acme.com', 'john@acme.com', 'jane@acme.com', 'jdoe@acme.com'].map((v) => ({
      type: 'EMAIL',
      value: v,
      evidence: v,
    }));
    const out = validateExtractedContacts(raw, page, 'acme.com');
    expect(out.map((o) => o.value)).toEqual(['info@acme.com']);
  });

  it('电话证据反向包含加固：零数字证据不得借壳放行（investigate 同洞）', () => {
    const page = 'Call our office for any inquiries and questions today';
    const raw = [{ type: 'PHONE', value: '+44999999999', evidence: 'for any inquiries' }];
    const out = validateExtractedContacts(raw, page, 'acme.com');
    expect(out).toEqual([]);
  });

  it('电话正道：完整数字序列在证据中即过闸', () => {
    const page = 'Hotline: +84 962 775 187 for business';
    const raw = [{ type: 'PHONE', value: '+84 962 775 187', evidence: '+84 962 775 187' }];
    const out = validateExtractedContacts(raw, page, 'acme.com');
    expect(out.length).toBe(1);
  });
});

describe('电话等价类去重（E2E 实证病灶：+84 与 0 前缀同号并存）', () => {
  it('国际↔本地同号识别：剥前导零后缀匹配', () => {
    expect(phonesEquivalent('(+84) 962 775 187', '0962 775 187')).toBe(true);
    expect(phonesEquivalent('0084962775187', '+84 962775187')).toBe(true);
    expect(phonesEquivalent('+49 30 12345678', '030 12345678')).toBe(true);
  });

  it('真异号不误并', () => {
    expect(phonesEquivalent('+84 962 775 187', '+84 962 775 188')).toBe(false);
    expect(phonesEquivalent('+49 30 12345678', '+49 30 12345679')).toBe(false);
  });

  it('短号退化为精确相等——后缀碰撞保护', () => {
    expect(phonesEquivalent('1234567', '00841234567')).toBe(false);
    expect(phonesEquivalent('1234567', '1234567')).toBe(true);
  });

  it('dedupePhonesByEquivalence 保留先出现完整形态', () => {
    const out = dedupePhonesByEquivalence(['(+84) 962 775 187', '0962 775 187', '+84 901 222 333']);
    expect(out).toEqual(['(+84) 962 775 187', '+84 901 222 333']);
  });
});

describe('掩码/格式文档邮箱拦截（12-29 获客实测病灶）', () => {
  const page = 'Contact us: xxxxxxxx@acme.com or see format first.last@acme.com, write sales@acme.com today';

  it('纯 x 掩码串物理拒收——官网防抓遮蔽永非真实邮箱', () => {
    const raw = [{ type: 'EMAIL', value: 'xxxxxxxx@acme.com', evidence: 'xxxxxxxx@acme.com' }];
    expect(validateExtractedContacts(raw, page, 'acme.com')).toEqual([]);
  });

  it('格式文档字面 token 物理拒收——first.last/last.first/firstlast', () => {
    for (const local of ['first.last', 'last.first', 'firstlast', 'first_last', 'firstname.lastname']) {
      const em = `${local}@acme.com`;
      const raw = [{ type: 'EMAIL', value: em, evidence: em }];
      expect(validateExtractedContacts(raw, page.replace('first.last@acme.com', em), 'acme.com'), `${local} 应被拒`).toEqual([]);
    }
  });

  it('f.last 单独过闸——与真人不可区分，只有簇共现才构成格式枚举签名', () => {
    const em = 'f.last@acme.com';
    const raw = [{ type: 'EMAIL', value: em, evidence: em }];
    expect(validateExtractedContacts(raw, `${em} is here`, 'acme.com').length).toBe(1);
  });

  it('真人邮箱不受误伤——first.name 系真人、xavier/xenia 系 x 开头真名', () => {
    for (const em of ['xavier@acme.com', 'xy@acme.com', 'sales@acme.com', 'mark.baake@acme.com']) {
      const raw = [{ type: 'EMAIL', value: em, evidence: em }];
      expect(validateExtractedContacts(raw, `${em} is here`, 'acme.com').length, `${em} 不应误伤`).toBe(1);
    }
  });

  it('filterTemplateResidueEmails 簇规则：first.last 实锤同页裸 f.last/last/first 一并剔除', () => {
    const out = filterTemplateResidueEmails([
      'first.last@acme.com',
      'f.last@acme.com',
      'last@acme.com',
      'perezc@acme.com',
      'mark.baake@acme.com',
    ]);
    expect(out).toEqual(['perezc@acme.com', 'mark.baake@acme.com']);
  });

  it('无 first.last 实锤时裸 last/first 不动——真姓氏 Last 误伤代价高于漏判', () => {
    const out = filterTemplateResidueEmails(['last@acme.com', 'perezc@acme.com']);
    expect(out).toEqual(['last@acme.com', 'perezc@acme.com']);
  });

  it('掩码剔除不连带误伤 john——doe 簇规则的触发只认 doe 族实锤', () => {
    const out = filterTemplateResidueEmails(['xxxxxxxx@acme.com', 'john@acme.com']);
    expect(out).toEqual(['john@acme.com']);
  });
});
