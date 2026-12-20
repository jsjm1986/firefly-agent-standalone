import { describe, expect, it } from 'vitest';
import {
  classifyInboundIntent,
  effectiveDailySendCap,
  evaluateBounceCircuit,
  isBuyerWorkHours,
  nextBuyerWorkSlot,
  prefillQuoteFromRfq,
  renderTradeDocumentPdf,
} from '../src/index.js';

describe('全自动外贸托管领域纯逻辑（时区 / 预热 / 熔断 / 意图 / 报价预填 / PDF 单证）', () => {
  it('按目标买家国家时区计算工作时段与下一个工作日发信窗口', () => {
    // 2026-12-14 是周一；UTC 02:00 对新加坡/马来西亚 (UTC+8) 是 10:00（工作时段），对美国东部 (UTC-5) 是周日 21:00（非工作时段）
    const mondayUtc02 = new Date('2026-12-14T02:00:00.000Z');
    expect(isBuyerWorkHours('MY', mondayUtc02)).toBe(true);
    expect(isBuyerWorkHours('US', mondayUtc02)).toBe(false);
    const nextUs = nextBuyerWorkSlot('US', mondayUtc02);
    expect(isBuyerWorkHours('US', new Date(nextUs))).toBe(true);
  });

  it('新邮箱 14 天渐进预热上限按段爬坡且不超过用户配置上限（文档 4.3 定版 5/15/30）', () => {
    expect(effectiveDailySendCap({ dailySendCap: 80, warmupEnabled: true, warmupStartDate: '2026-12-01' }, '2026-12-03')).toBe(5);
    expect(effectiveDailySendCap({ dailySendCap: 80, warmupEnabled: true, warmupStartDate: '2026-12-01' }, '2026-12-07')).toBe(15);
    expect(effectiveDailySendCap({ dailySendCap: 80, warmupEnabled: true, warmupStartDate: '2026-12-01' }, '2026-12-12')).toBe(30);
    expect(effectiveDailySendCap({ dailySendCap: 80, warmupEnabled: true, warmupStartDate: '2026-12-01' }, '2026-12-15')).toBe(80);
    expect(effectiveDailySendCap({ dailySendCap: 4, warmupEnabled: true, warmupStartDate: '2026-12-01' }, '2026-12-02')).toBe(4);
    expect(effectiveDailySendCap({ dailySendCap: 80, warmupEnabled: false, warmupStartDate: '2026-12-01' }, '2026-12-02')).toBe(80);
  });

  it('硬退信率熔断：样本不足 10 封不误熔断，达阈值立即熔断（滚动 50 封 3% 预警 / 5% 停发）', () => {
    expect(evaluateBounceCircuit(5, 2, 8).tripped).toBe(false);
    const tripped = evaluateBounceCircuit(20, 2, 8);
    expect(tripped.tripped).toBe(true);
    expect(tripped.bounceRatePct).toBe(10);
    expect(tripped.reason).toContain('自动熔断');
    // 预警带：20 封 1 退 = 5% 停发；需 3%-5% 区间——50 封 2 退 = 4% 仅预警
    const warn = evaluateBounceCircuit(50, 2, 8);
    expect(warn.tripped).toBe(false);
    expect(warn.warning).toBe(true);
  });

  it('多语种来信意图精准分流：退信 / 退订 / 休假+返工日 / 转介联系人 / RFQ / 目录索取', () => {
    expect(classifyInboundIntent('Delivery Status Notification: 550 5.1.1 user unknown').intent).toBe('HARD_BOUNCE');
    expect(classifyInboundIntent('Please unsubscribe our email and stop contacting us.').intent).toBe('OPT_OUT');

    const ooo = classifyInboundIntent('Automatic reply: I am out of the office until 2026-12-22.');
    expect(ooo.intent).toBe('OOO_AUTO_REPLY');
    expect(ooo.returnDate).toBe('2026-12-22');

    const ref = classifyInboundIntent('Please contact Maria Silva at maria.silva@gridpower.com.br who is in charge of purchasing.');
    expect(ref.intent).toBe('REFERRAL');
    expect(ref.referralEmail).toBe('maria.silva@gridpower.com.br');

    const rfq = classifyInboundIntent('Please send us your best quotation for 5,000 pcs U120B glass insulator CIF Santos.');
    expect(rfq.intent).toBe('RFQ_INQUIRY');
    expect(rfq.rfq?.quantity).toBe('5000');
    expect(rfq.rfq?.term).toBe('CIF');

    expect(classifyInboundIntent('Could you send us your product catalog and ISO 9001 certificate?').intent).toBe('CATALOG_INQUIRY');
  });

  it('RFQ 命中企业基础价目表时调用确定性 BigInt 引擎生成 EXW 基准试算', () => {
    const prefill = prefillQuoteFromRfq(
      [
        {
          id: 'cat-1',
          productName: 'Tempered Glass Insulator U120B',
          hsCode: '854610',
          currency: 'USD',
          unit: 'pcs',
          exwUnitPrice: '10',
          defaultMarginPct: '20',
          moq: 500,
          leadTime: '30 days',
          paymentTerms: '30% T/T',
          unitsPerPackage: 10,
          packageGrossKg: '22',
          packageNetKg: '20',
          packageCbm: '0.05',
          loadingPort: 'Shanghai',
          attachmentSourceIds: [],
        },
      ],
      'Need quotation for 1000 pcs Tempered Glass Insulator U120B CIF Santos',
      '11111111-1111-4111-8111-111111111111',
      '2026-12-13',
      { quantity: '1000', unit: 'pcs', term: 'CIF', destination: 'Santos' },
    );
    expect(prefill).not.toBeNull();
    // 成本 10 / (1 - 0.20) = 12.50，1000 件 = USD 12500.00（精确 BigInt 核算）
    expect(prefill!.estimatedTotal).toBe('12500.00');
    expect(prefill!.term).toBe('EXW');
    expect(prefill!.input.route).toMatchObject({ origin: '', loadingPort: 'Shanghai', handover: '' });
  });

  it('正式外贸单证 PDF 生成有效 A4 PDF 字节流', async () => {
    const pdf = await renderTradeDocumentPdf({
      document: { id: 'doc-12345678', type: 'QUOTATION', createdAt: '2026-12-13T08:00:00Z' },
      version: {
        revision: 2,
        seller: { name: 'Anbo Power Glass Co., Ltd.' },
        customer: { name: 'Grid Energy Sdn Bhd' },
        input: {
          simulation: false,
          currency: 'USD',
          term: 'FOB',
          validUntil: '2026-12-30',
          route: { loadingPort: 'Shanghai' },
          conditions: { payment: '30% T/T deposit', leadTime: '25 days' },
        },
        result: {
          computedTotal: '12500.00',
          items: [
            { description: 'Tempered Glass Insulator U120B', quantity: '1000', unit: 'pcs', unitPrice: '12.500000', amount: '12500.00' },
          ],
        },
      },
    });
    expect(pdf.byteLength).toBeGreaterThan(800);
    expect(Buffer.from(pdf.slice(0, 5)).toString('ascii')).toBe('%PDF-');
  });
});
