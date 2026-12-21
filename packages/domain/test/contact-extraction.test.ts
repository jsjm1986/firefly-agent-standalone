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
