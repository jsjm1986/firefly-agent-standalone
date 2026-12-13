/**
 * validateUiBlock 正例/反例 + 注册表完整性（契约 5.1 组件清单）。
 */
import { describe, expect, it } from 'vitest';
import { componentRegistry, validateUiBlock } from '@firefly/shared';

describe('组件注册表完整性', () => {
  it('契约 5.1 的组件全部注册', () => {
    const expected = [
      // 通用 11
      'MarkdownText',
      'KeyValueGrid',
      'MetricRow',
      'Notice',
      'ProgressSteps',
      'WorkflowProgress',
      'ApprovalCard',
      'ErrorRecoveryCard',
      'ActionBar',
      'DataTable',
      'SchemaForm',
      // 业务
      'CompanyProfileSummary',
      'ClaimReviewList',
      'EvidenceList',
      'MarketComparisonTable',
      'TargetMarketSelector',
      'LeadTable',
      'CustomerCard',
      'CustomerTable',
      'CustomerDetailPanel',
      'ConversationTimeline',
      'OutreachDraftEditor',
      'FollowUpList',
      'OpportunityChecklist',
      'QuotationIssues',
      'DocumentChecklist',
      'ContentProjectCard',
      'ReviewReportCard',
      'IntegrationStatusList',
      'TaskChecklist',
      'SourceIntake',
      'ProfileClarification',
    ];
    expect(componentRegistry.size).toBe(expected.length);
    for (const name of expected) {
      const def = componentRegistry.get(name);
      expect(def, `缺少组件 ${name}`).toBeDefined();
      // description 必须是给模型看的中文决策性描述
      expect(def?.description.length).toBeGreaterThan(10);
    }
  });

  it('interactive 标注符合设计：审批/表单/动作类可交互，展示类不可交互', () => {
    const interactive = [
      'ApprovalCard',
      'ErrorRecoveryCard',
      'ActionBar',
      'SchemaForm',
      'ClaimReviewList',
      'TargetMarketSelector',
      'LeadTable',
      'CustomerTable',
      'OutreachDraftEditor',
      'FollowUpList',
      'TaskChecklist',
      'SourceIntake',
      'ProfileClarification',
    ];
    const passive = ['MarkdownText', 'KeyValueGrid', 'MetricRow', 'Notice', 'DataTable', 'CompanyProfileSummary', 'MarketComparisonTable'];
    for (const name of interactive) {
      expect(componentRegistry.get(name)?.interactive, `${name} 应为 interactive`).toBe(true);
    }
    for (const name of passive) {
      expect(componentRegistry.get(name)?.interactive, `${name} 不应为 interactive`).toBe(false);
    }
  });
});

describe('validateUiBlock', () => {
  it('正例：合法 Notice / MetricRow / CustomerTable 通过', () => {
    const cases = [
      { id: 'b1', component: 'Notice', props: { level: 'warning', content: '注意' } },
      { id: 'b2', component: 'MetricRow', props: { metrics: [{ label: '客户', value: 42 }] } },
      {
        id: 'b3',
        component: 'CustomerTable',
        props: { customers: [{ customerId: 'c1', companyName: 'X', stage: 'FOLLOW' }] },
      },
      { id: 'b4', component: 'MarkdownText', props: { content: '# 标题' } },
    ];
    for (const block of cases) {
      const result = validateUiBlock(block);
      expect(result, `${block.component} 应通过`).toEqual({ ok: true });
    }
  });

  it('反例：非对象 / 缺 id / 缺 component', () => {
    expect(validateUiBlock(null).ok).toBe(false);
    expect(validateUiBlock('string').ok).toBe(false);
    expect(validateUiBlock({ component: 'Notice', props: {} }).ok).toBe(false);
    expect(validateUiBlock({ id: 'x', props: {} }).ok).toBe(false);
    const r = validateUiBlock({ id: 'x', component: 'Notice', props: 'not-object' });
    expect(r.ok).toBe(false);
  });

  it('反例：未注册组件被拒绝（防 HTML/任意代码注入的第一道门）', () => {
    const result = validateUiBlock({
      id: 'x',
      component: 'RawHtml',
      props: { html: '<script>alert(1)</script>' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('未在注册表中登记');
    }
  });

  it('反例：props 校验失败给出中文字段路径', () => {
    const result = validateUiBlock({
      id: 'x',
      component: 'Notice',
      props: { level: 'bad', content: 'x' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('props 校验失败');
      expect(result.error).toContain('level');
    }
  });

  it('反例：必填数组为空被拒', () => {
    const result = validateUiBlock({ id: 'x', component: 'MetricRow', props: { metrics: [] } });
    expect(result.ok).toBe(false);
  });
});
