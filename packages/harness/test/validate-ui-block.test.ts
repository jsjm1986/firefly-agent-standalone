/**
 * validateUiBlock 正例/反例 + 注册表完整性（契约 5.1 组件清单）。
 */
import { describe, expect, it } from 'vitest';
import { componentRegistry, validateUiBlock } from '@firefly/shared';

describe('组件注册表完整性', () => {
  it('契约 5.1 的组件全部注册', () => {
    const expected = [
      // 通用 14（基础 11 + 跨行业通用决策/图表/行内编辑 3）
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
      'ComparisonMatrix',
      'ChartBlock',
      'EditableTable',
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
      'ComparisonMatrix',
      'EditableTable',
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
    const passive = [
      'MarkdownText',
      'KeyValueGrid',
      'MetricRow',
      'Notice',
      'DataTable',
      'ChartBlock',
      'CompanyProfileSummary',
      'MarketComparisonTable',
    ];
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
      {
        id: 'b5',
        component: 'ComparisonMatrix',
        props: {
          title: '三种出口报价方案对比',
          options: [
            { key: 'a', title: '方案 A · EXW 模具单列', recommended: true },
            { key: 'b', title: '方案 B · FOB 模具摊销' },
          ],
          criteria: [{ key: 'pay', label: '回款安全', values: { a: '高（30%+70%）', b: '中（OA 30天）' }, highlightOptionKey: 'a' }],
          selectAction: 'agent-choice',
        },
      },
      {
        id: 'b6',
        component: 'ChartBlock',
        props: {
          title: '目标国年度进口额',
          chartType: 'horizontal_bar',
          unit: '万美元',
          series: [
            { label: '德国', value: 4200, highlight: true },
            { label: '墨西哥', value: 2650 },
          ],
        },
      },
      {
        id: 'b7',
        component: 'EditableTable',
        props: {
          title: '询盘型号底价核对',
          columns: [
            { key: 'sku', title: '型号', editable: false },
            { key: 'price', title: 'EXW 单价 (USD)', editable: true, type: 'number' },
            { key: 'ready', title: '有现货', editable: true, type: 'checkbox' },
          ],
          rows: [{ sku: 'U120B', price: 15.6, ready: true }],
          submitAction: 'agent-table-submit',
        },
      },
      {
        id: 'b8',
        component: 'SchemaForm',
        props: {
          title: '目标国准入认证核对',
          fields: [
            {
              name: 'certs',
              label: '已持有认证',
              type: 'multiselect',
              options: [
                { value: 'CE', label: 'CE (欧盟)' },
                { value: 'UL', label: 'UL (北美)' },
              ],
              defaultValue: ['CE'],
            },
          ],
          submitAction: 'agent-form-submit',
        },
      },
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
