import { describe, expect, it } from 'vitest';
import { AppError, validateUiBlock } from '@firefly/shared';
import { createServerTools } from '../src/tools/index.js';
import { auth, createTestApp, registerUser } from './helpers/app.js';

describe('跨行业动态 AI2UI（present_interactive_ui + 通用回流闭环）', () => {
  it('present_interactive_ui 支持对比矩阵/图表/可编辑表/多选表单并自动补全安全动作名', async () => {
    const tools = new Map(createServerTools().map((t) => [t.name, t] as const));
    const tool = tools.get('present_interactive_ui');
    expect(tool).toBeTruthy();

    const result = await tool!.execute({} as never, {
      summary: '跨行业多国准入与报价参数对比',
      blocks: [
        {
          component: 'ComparisonMatrix',
          props: {
            title: '德国 vs 马来西亚切入方案',
            options: [
              { key: 'de', title: '德国（高毛利）', recommended: true, actionLabel: '选择德国', payload: { country: 'DE' } },
              { key: 'my', title: '马来西亚（首单快）', actionLabel: '选择马来', payload: { country: 'MY' } },
            ],
            criteria: [
              { key: 'cert', label: '准入认证', values: { de: 'CE / VDE', my: 'SIRIM / ST' } },
              { key: 'cycle', label: '首单周期', values: { de: '4–6 月', my: '1–2 月' }, highlightOptionKey: 'my' },
            ],
          },
        },
        {
          component: 'ChartBlock',
          props: {
            title: '重点市场综合契合度评分',
            chartType: 'radar',
            unit: '分',
            maxValue: 100,
            series: [
              { label: '需求规模', value: 86 },
              { label: '认证门槛', value: 62 },
              { label: '利润空间', value: 84 },
              { label: '物流时效', value: 75 },
            ],
          },
        },
        {
          component: 'EditableTable',
          props: {
            title: '批量核对出厂底价与 MOQ',
            columns: [
              { key: 'model', title: '型号', editable: false },
              { key: 'fobUsd', title: 'FOB 单价(USD)', editable: true, type: 'number' },
              { key: 'moq', title: 'MOQ', editable: true, type: 'number' },
            ],
            rows: [
              { model: 'U160BL', fobUsd: 24.5, moq: 500 },
              { model: 'U210B', fobUsd: 31.2, moq: 300 },
            ],
            allowAddRow: true,
          },
        },
      ],
    });

    expect(result.ui).toHaveLength(3);
    for (const block of result.ui ?? []) {
      expect(validateUiBlock(block)).toEqual({ ok: true });
    }
    // ComparisonMatrix 自动补全 selectAction = 'agent-choice'
    expect(result.ui?.[0]?.props['selectAction']).toBe('agent-choice');
    // EditableTable 自动补全 submitAction = 'agent-table-submit'
    expect(result.ui?.[2]?.props['submitAction']).toBe('agent-table-submit');

    // SchemaForm + ActionBar 自动补全 submitAction / action
    const formResult = await tool!.execute({} as never, {
      blocks: [
        {
          component: 'SchemaForm',
          props: {
            title: '医疗器械准入信息补齐',
            description: '请勾选现有国际认证',
            fields: [
              {
                name: 'certs',
                label: '已有认证',
                type: 'multiselect',
                options: [
                  { value: 'CE', label: 'CE MDR' },
                  { value: 'FDA', label: 'FDA 510(k)' },
                ],
              },
            ],
          },
        },
        {
          component: 'ActionBar',
          props: {
            actions: [{ label: '先看东南亚经销商', style: 'primary' }],
          },
        },
      ],
    });
    expect(formResult.ui?.[0]?.props['submitAction']).toBe('agent-form-submit');
    const firstAction = (formResult.ui?.[1]?.props['actions'] as Array<Record<string, unknown>>)[0];
    expect(firstAction?.['action']).toBe('agent-choice');
    expect((firstAction?.['payload'] as Record<string, unknown>)?.['choiceLabel']).toBe('先看东南亚经销商');

    // 模型常见同义词字段（columns/rows/label/description、type、options: string[]）应一次归一化并通过严格校验
    const aliasResult = await tool!.execute({} as never, {
      blocks: [
        {
          component: 'ComparisonMatrix',
          props: {
            title: '同义词兼容矩阵',
            columns: [
              { key: 'a', label: '方案 A', description: '稳健', recommended: true },
              { key: 'b', label: '方案 B', description: '激进' },
            ],
            rows: [{ key: 'risk', title: '风控', values: { a: '低', b: '高' } }],
          },
        },
        {
          component: 'ChartBlock',
          props: {
            title: '同义词图表',
            type: 'hbar',
            data: [
              { name: '德国', score: '88' },
              { name: '马来', score: '76' },
            ],
          },
        },
        {
          component: 'EditableTable',
          props: {
            title: '同义词编辑表',
            columns: [
              { key: 'sku', label: '型号' },
              { key: 'term', label: '条款', editable: true, type: 'select', options: ['FOB', 'CIF'] },
            ],
            rows: [{ sku: 'U160BL', term: 'FOB' }],
          },
        },
      ],
    });
    expect(aliasResult.ui).toHaveLength(3);
    for (const block of aliasResult.ui ?? []) {
      expect(validateUiBlock(block)).toEqual({ ok: true });
    }
  });

  it('present_interactive_ui 遇到非法 props 时返回清晰中文校验错误，阻止不合规卡片入流', async () => {
    const tools = new Map(createServerTools().map((t) => [t.name, t] as const));
    const tool = tools.get('present_interactive_ui')!;

    await expect(
      tool.execute({} as never, {
        blocks: [
          {
            component: 'ComparisonMatrix',
            props: {
              title: '只有一个选项的非法矩阵',
              options: [{ key: 'only', title: '唯一选项' }],
              criteria: [{ key: 'a', label: '价格', values: { only: '100' } }],
            },
          },
        ],
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_UI_BLOCK',
    });

    // Schema 层面限制最多 3 块且拒绝未注册组件
    const invalidInput = tool.inputSchema.safeParse({
      blocks: [{ component: 'RawHtmlWidget', props: { html: '<script>alert(1)</script>' } }],
    });
    expect(invalidInput.success).toBe(false);
    expect(AppError).toBeDefined();
  });

  it('ui-actions 通用闭环（agent-form-submit / agent-choice / agent-table-submit）落回执、写审计并自动触发续跑', async () => {
    const { app, repository } = await createTestApp();
    try {
      const user = await registerUser(app, 'ai2ui-loop@example.com', '跨行业闭环测试公司');
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/threads',
        headers: auth(user.token),
        payload: { companyId: user.company.id, title: '跨行业动态卡片测试' },
      });
      expect(created.statusCode).toBe(201);
      const threadId = created.json().thread.id as string;

      // 1) agent-form-submit
      const formRes = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          threadId,
          blockId: 'form-block-1',
          action: 'agent-form-submit',
          payload: {
            formTitle: '行业认证与交期确认',
            fieldLabels: { certs: '现有认证', leadTimeDays: '标准交期（天）' },
            certs: ['CE', 'ISO13485'],
            leadTimeDays: 25,
          },
        },
      });
      expect(formRes.statusCode).toBe(200);
      const formBody = formRes.json();
      expect(formBody.ok).toBe(true);
      expect(formBody.followUpRun?.runId).toBeTruthy();
      expect(formBody.updates?.[0]?.block?.component).toBe('KeyValueGrid');
      expect(formBody.updates?.[0]?.replaceBlockId).toBe('form-block-1');

      // 空表单值应返回 400
      const emptyFormRes = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          threadId,
          action: 'agent-form-submit',
          payload: { formTitle: '空表单' },
        },
      });
      expect(emptyFormRes.statusCode).toBe(400);

      // 2) agent-choice
      const choiceRes = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          threadId,
          blockId: 'matrix-block-1',
          action: 'agent-choice',
          payload: {
            matrixTitle: '出口方案对比',
            choiceKey: 'plan_b',
            choiceLabel: '方案 B · 分摊模具费 + 30% 预付',
            incoterm: 'FOB Shanghai',
          },
        },
      });
      expect(choiceRes.statusCode).toBe(200);
      const choiceBody = choiceRes.json();
      expect(choiceBody.ok).toBe(true);
      expect(choiceBody.followUpRun?.runId).toBeTruthy();
      expect(choiceBody.updates?.[0]?.block?.component).toBe('Notice');

      // 3) agent-table-submit
      const tableRes = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(user.token),
        payload: {
          threadId,
          blockId: 'table-block-1',
          action: 'agent-table-submit',
          payload: {
            title: '询盘型号底价核对表',
            columns: [
              { key: 'sku', title: '型号' },
              { key: 'price', title: 'FOB 单价' },
              { key: 'ready', title: '现货' },
            ],
            rows: [
              { sku: 'U160BL', price: 24.5, ready: true },
              { sku: 'U210B', price: 32, ready: false },
            ],
          },
        },
      });
      expect(tableRes.statusCode).toBe(200);
      const tableBody = tableRes.json();
      expect(tableBody.ok).toBe(true);
      expect(tableBody.followUpRun?.runId).toBeTruthy();
      expect(tableBody.updates?.[0]?.block?.component).toBe('DataTable');
      expect(tableBody.updates?.[0]?.replaceBlockId).toBe('table-block-1');

      // 校验线程事件中既有回执 ui_block，也有回流 user_message
      const events = await app.runtime.listEvents(threadId);
      expect(events.some((e) => e.type === 'ui_block' && e.payload['replaceBlockId'] === 'form-block-1')).toBe(true);
      expect(events.some((e) => e.type === 'ui_block' && e.payload['replaceBlockId'] === 'table-block-1')).toBe(true);
      expect(events.filter((e) => e.type === 'user_message').length).toBeGreaterThanOrEqual(3);

      // 校验审计日志全部留痕
      const audits = await repository.listAudit({ ...user.principal, role: 'OWNER' }, 30);
      const actions = audits.map((a) => a.action);
      expect(actions).toContain('UI_ACTION_AGENT_FORM_SUBMITTED');
      expect(actions).toContain('UI_ACTION_AGENT_CHOICE_SELECTED');
      expect(actions).toContain('UI_ACTION_AGENT_TABLE_SUBMITTED');

      // 校验 RBAC：VIEWER 无权提交交互动作
      const viewerToken = app.jwt.sign({ ...user.principal, role: 'VIEWER' });
      const viewerRes = await app.inject({
        method: 'POST',
        url: '/api/v1/ui-actions',
        headers: auth(viewerToken),
        payload: {
          threadId,
          action: 'agent-choice',
          payload: { choiceLabel: '方案 A' },
        },
      });
      expect(viewerRes.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});
