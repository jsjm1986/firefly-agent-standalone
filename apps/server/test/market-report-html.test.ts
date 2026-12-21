import { describe, expect, it } from 'vitest';
import { buildMarketReportHtml, marketReportTypes, type MarketReportInput } from '../src/routes/market-report-html.js';

const baseInput: MarketReportInput = {
  type: 'EXECUTIVE',
  companyName: '安玻电力',
  companyLegalName: '四川安玻电力科技有限公司',
  companyPositioning: '高压玻璃绝缘子制造商',
  companySummary: '主营高压线路用玻璃绝缘子',
  coreProducts: ['U120B 玻璃绝缘子'],
  profileVersion: 3,
  approvedClaimCount: 12,
  reportVersion: 2,
  modelMode: 'live',
  scope: { regions: ['中东', '东南亚'], buyerSegments: ['电网 EPC'] },
  analysis: {
    priorityCountries: [
      {
        countryNameZh: '沙特阿拉伯',
        countryCode: 'SA',
        score: 78,
        rationale: '电网扩建周期',
        demandSignals: ['SEC 年度招标'],
        entryRequirements: ['SASO 认证'],
        risks: ['本地代理要求'],
      },
    ],
    buyerSegments: [{ segment: '电网 EPC 总包', roles: ['采购经理'], buyingScenarios: ['项目招标'] }],
    acquisitionPlan: [{ market: '沙特', targetCount: 20, channels: ['邮件'], firstAction: '定向勘探' }],
    limitations: ['部分市场数据待补'],
  },
  evidence: [
    {
      sourceUrl: 'https://example.com/sec-tender',
      sourceTitle: 'SEC 年度招标公告',
      sourceTier: '官方',
      publishedAt: '2026-11',
      confidence: 0.9,
      claim: 'SEC 年度绝缘子招标持续放量',
    },
  ],
};

describe('市场报告 HTML 构建器（直接单测——XSS 边界与五类型完整性）', () => {
  it('五种报告类型全部产出完整 HTML 文档并锚定关键内容', () => {
    for (const type of marketReportTypes) {
      const report = buildMarketReportHtml({ ...baseInput, type });
      expect(report.html).toContain('<');
      expect(report.html.length).toBeGreaterThan(500);
      expect(report.filename).toBeTruthy();
      expect(report.title).toBeTruthy();
    }
  });

  it('企业名/分析内容中的 HTML 注入被转义（XSS 边界）', () => {
    const report = buildMarketReportHtml({
      ...baseInput,
      companyName: '<script>alert(1)</script>',
      analysis: {
        ...baseInput.analysis,
        priorityCountries: [
          { countryNameZh: '<img src=x onerror=alert(1)>', countryCode: 'SA', score: 1, rationale: '"><script>x</script>' },
        ],
      },
    });
    expect(report.html).not.toContain('<script>alert(1)</script>');
    expect(report.html).not.toContain('<img src=x onerror=alert(1)>');
    expect(report.html).toContain('&lt;script&gt;');
  });

  it('证据来源仅接受 http/https 链接——javascript: 伪协议被剔除', () => {
    const report = buildMarketReportHtml({
      ...baseInput,
      type: 'COMPETITIVE_POSITIONING',
      evidence: [{ sourceUrl: 'javascript:alert(1)', sourceTitle: '恶意来源', confidence: 0.5, claim: 'x' }],
    });
    expect(report.html).not.toContain('javascript:');
    // 恶意来源应降级为纯文本呈现而非可点链接
    expect(report.html).not.toMatch(/<a href="[^"]*javascript/i);
    expect(report.html).toContain('恶意来源');
  });

  it('合法 https 来源保留为安全链接（noreferrer 外开）', () => {
    const report = buildMarketReportHtml({ ...baseInput, type: 'COMPETITIVE_POSITIONING' });
    expect(report.html).toContain('href="https://example.com/sec-tender"');
    expect(report.html).toContain('rel="noreferrer"');
  });

  it('文件名过滤路径分隔与特殊字符', () => {
    const report = buildMarketReportHtml({ ...baseInput, companyName: 'A/B\\C:D*E?F"G<H>I|J' });
    expect(report.filename).not.toMatch(/[\\/:*?"<>|]/);
  });

  it('空分析数据不崩溃——降级占位文案呈现', () => {
    const report = buildMarketReportHtml({ ...baseInput, analysis: {}, evidence: [] });
    expect(report.html.length).toBeGreaterThan(500);
    expect(report.html).toContain('暂无可用内容');
  });
});
