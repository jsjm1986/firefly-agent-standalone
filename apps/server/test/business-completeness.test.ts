import { draftEvidenceIds } from '../src/db/profile-facts.js';
import { requestsNoContact } from '../src/db/contact-policy.js';
import { noticeClue } from '../src/workflows/customer-development.js';
import { marketMatchBlocker } from '../src/workflows/market-selection.js';
import type { MarketAnalysis } from '../src/db/types.js';
import type { ProcurementNotice } from '@firefly/domain';
import { describe, expect, it } from 'vitest';
import { profilePassages } from '../src/workflows/profile-passages.js';
import { businessDate } from '../src/routes/trade-orders.js';
import { clarificationResponse } from '../src/workflows/profile-clarification.js';

describe('画像补查与履约日期', () => {
  it('60 份长文件兼顾每份首尾和另一产品的中段用途', () => {
    const chunks = Array.from({ length: 60 }, (_, n) =>
      Array.from({ length: 10 }, (_, i) => ({
        sourceId: 'source-' + n,
        ordinal: i,
        content: 'x'.repeat(2800) + (i === 9 && n === 58 ? '证书 ISO 9001 有效期 2028' : i === 3 && n === 22 ? '第二产品用于海上风电' : ''),
      })),
    ).flat();
    const parts = profilePassages(chunks, ['第二产品']);
    expect(new Set(parts.filter((p) => p.ordinal === 0).map((p) => p.sourceId)).size).toBe(60);
    expect(new Set(parts.filter((p) => p.ordinal === 9).map((p) => p.sourceId)).size).toBe(60);
    expect(parts.some((p) => p.ordinal === 9 && p.content.includes('ISO 9001'))).toBe(true);
    expect(parts.some((p) => p.ordinal === 3 && p.content.includes('海上风电'))).toBe(true);
    expect(parts.reduce((n, p) => n + p.content.length, 0)).toBeLessThanOrEqual(240000);
    expect(clarificationResponse.safeParse({ type: 'answer', text: '风电', revision: 0 }).success).toBe(true);
  });
  it('短资料超过 100 段但仍在预算内时保留全部内容，混合长短文件不浪费预算', () => {
    const short = Array.from({ length: 120 }, (_, ordinal) => ({ sourceId: 's', ordinal, content: '正文' }));
    expect(profilePassages(short, [])).toHaveLength(120);
    const mixed = profilePassages([{ sourceId: 'a', ordinal: 0, content: 'x'.repeat(1000) }, short[0]!], [], 500);
    expect(mixed.reduce((n, p) => n + p.content.length, 0)).toBe(500);
  });
  it('企业本地日期跨年、月底和当地零点', () => {
    expect(businessDate(new Date('2026-12-31T16:00:00Z'))).toBe('2027-01-01');
    expect(businessDate(new Date('2026-11-30T15:59:59Z'))).toBe('2026-11-30');
    expect(businessDate(new Date('2026-11-30T16:00:00Z'))).toBe('2026-12-01');
    expect(businessDate(new Date('2026-12-01T01:00:00Z'), 'America/New_York')).toBe('2026-11-30');
  });
});

describe('长期客户经营的证据和限制', () => {
  it('采购原文区分有效期、状态与品类，不能从检索日期推断采购意向', () => {
    const notice: ProcurementNotice = {
      provider: 'PNCP',
      id: '1',
      countryCode: 'BR',
      buyerName: 'Empresa',
      title: '公开采购',
      publishedAt: '2026-10-31',
      checkedAt: '2026-11-10T00:00:00Z',
      sourceUrl: 'https://pncp.gov.br/aviso/1',
      sourceExcerpt: '采购设备',
      stage: 'NOTICE',
      relevance: 'PRODUCT',
    };
    const check = (patch: Partial<ProcurementNotice>) => noticeClue({ ...notice, ...patch }, 'report', '泵', '2026-11-10')?.stage;
    expect(check({})).toBe('context');
    expect(check({ submissionDeadline: '2026-11-09' })).toBe('closed');
    expect(check({ submissionDeadline: '2026-11-10' })).toBe('context');
    expect(check({ submissionDeadline: '2026-11-11' })).toBe('deadline');
    expect(check({ submissionDeadline: '2026-11-11', stage: 'CANCELLED' })).toBe('closed');
    expect(check({ submissionDeadline: '2026-11-11', relevance: 'CATEGORY' })).toBe('context');
    expect(check({ sourceUrl: 'javascript:invalid' })).toBeUndefined();
    expect(check({ sourceExcerpt: '' })).toBeUndefined();
  });
  it('退订按原文判断，排除邮件页脚与被引用的旧来信', () => {
    for (const text of [
      '取消接收，请勿再联系。',
      'Please remove me from your mailing list.',
      'Cancelar',
      'Não me envie mais mensagens.',
      'Unsubscribe',
    ])
      expect(requestsNoContact(text), text).toBe(true);
    for (const text of [
      'Click here to unsubscribe',
      'Please send us a catalog.\n> Do not contact me',
      '请继续沟通。\n发件人：ABC\n退订',
      'We have no budget yet.',
    ])
      expect(requestsNoContact(text), text).toBe(false);
  });
  it('拒绝被过滤后只剩空列表或部分合法的草稿引用', () => {
    const basis = [{ id: 'allowed' }];
    expect(draftEvidenceIds([], basis)).toEqual([]);
    expect(draftEvidenceIds(['allowed', 'allowed'], basis)).toEqual(['allowed']);
    expect(() => draftEvidenceIds(['private'], basis)).toThrow(/未授权/);
    expect(() => draftEvidenceIds(['allowed', 'wrong-product'], basis)).toThrow(/未授权/);
  });
  it('真实归档探索报告也要先补齐产品用途', () => {
    const report = { modelMode: 'archived-public', scope: { informationReadiness: { state: 'EXPLORATORY' } } } as unknown as MarketAnalysis;
    expect(marketMatchBlocker(report, 'BR')?.code).toBe('MARKET_PRODUCT_EVIDENCE_REQUIRED');
  });
});
