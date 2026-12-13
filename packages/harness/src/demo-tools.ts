/**
 * createDemoTools —— 内置演示工具集（内存数据，安玻案例语义）。
 *
 * 用于测试与 demo：配合 FakeChatProvider 可演示完整工具循环与审批流。
 * 正式环境的工具集由 apps/server 基于 repository/durable 实现（契约第 8 节），
 * 这里的实现不接任何真实数据。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ToolDefinition, UiBlock } from '@firefly/shared';

function block(component: string, props: Record<string, unknown>, intent: string): UiBlock {
  return { id: randomUUID(), component, props, intent };
}

/** 创建演示工具集。ctx 不使用，故类型为 unknown。 */
export function createDemoTools(): ToolDefinition<unknown>[] {
  return [
    {
      name: 'workspace_get_overview',
      description: '读取工作台概览：今日待办、客户总数、待复核断言、活跃商机等核心数字。用户问「今天该做什么」时先调它。',
      inputSchema: z.object({}),
      riskLevel: 'read',
      approval: 'never',
      async execute() {
        return {
          output: {
            customerTotal: 42,
            pendingFollowUps: 5,
            pendingClaims: 3,
            activeOpportunities: 2,
            unreadReplies: 1,
          },
          summary: '工作台概览：客户 42 家，待跟进 5 项，待复核断言 3 条，活跃商机 2 个',
          ui: [
            block(
              'MetricRow',
              {
                metrics: [
                  { label: '工作台客户', value: 42 },
                  { label: '待跟进', value: 5, trend: 'up', hint: '其中 2 项已逾期' },
                  { label: '待复核断言', value: 3 },
                  { label: '活跃商机', value: 2 },
                ],
              },
              '展示今日工作台核心指标',
            ),
          ],
        };
      },
    },
    {
      name: 'customer_get_queue',
      description: '读取今日优先客户队列（按阶段与优先级排序）。用户问「今天该做什么/先联系谁」时调用。',
      inputSchema: z.object({}),
      riskLevel: 'read',
      approval: 'never',
      async execute() {
        return {
          output: {
            customers: [
              { customerId: 'demo-c-1', companyName: 'VoltGrid GmbH', country: '德国', stage: 'REPLY', priority: 95 },
              { customerId: 'demo-c-2', companyName: 'Andes Power SA', country: '智利', stage: 'FOLLOW', priority: 80 },
              { customerId: 'demo-c-3', companyName: 'Nordisk Energi AS', country: '挪威', stage: 'FIRST_TOUCH', priority: 66 },
            ],
          },
          summary: '今日优先队列 3 家：VoltGrid GmbH（德国，有回复）最优先',
          ui: [
            block(
              'CustomerTable',
              {
                title: '今日优先队列',
                customers: [
                  {
                    customerId: 'demo-c-1',
                    companyName: 'VoltGrid GmbH',
                    country: '德国',
                    stage: 'REPLY',
                    priority: 95,
                    lastActivity: '昨天回复询价，询问 70kN 玻璃绝缘子交期',
                    nextAction: '今日内回复报价与交期',
                  },
                  {
                    customerId: 'demo-c-2',
                    companyName: 'Andes Power SA',
                    country: '智利',
                    stage: 'FOLLOW',
                    priority: 80,
                    lastActivity: '首封开发信已发 5 天未回复',
                    nextAction: '发送第一封跟进邮件',
                  },
                  {
                    customerId: 'demo-c-3',
                    companyName: 'Nordisk Energi AS',
                    country: '挪威',
                    stage: 'FIRST_TOUCH',
                    priority: 66,
                    nextAction: '生成并发送首次触达开发信',
                  },
                ],
              },
              '呈现今日优先客户队列',
            ),
          ],
        };
      },
    },
    {
      name: 'market_start_research',
      description: '启动目标市场研究（长任务，写操作）：分析各候选市场进口规模、增长与竞争格局。启动后需等待工作流完成。',
      inputSchema: z.object({
        mode: z.enum(['official', 'live']).optional().describe('研究模式：official 官方数据 / live 实时检索'),
      }),
      riskLevel: 'write',
      approval: 'always',
      async execute(_ctx, input) {
        const mode = (input as { mode?: string }).mode ?? 'official';
        return {
          output: { researchRunId: randomUUID(), mode, status: 'started' },
          summary: `市场研究已启动（${mode === 'live' ? '实时检索' : '官方数据'}模式）`,
          ui: [
            block(
              'WorkflowProgress',
              {
                workflow: 'market_research',
                status: 'running',
                currentStep: '拉取贸易数据',
                detail: '正在分析候选市场，完成后会通知你',
              },
              '展示市场研究工作流进度',
            ),
          ],
        };
      },
    },
    {
      name: 'discovery_start',
      description: '启动获客任务（长任务，写操作）：在已选定目标市场寻找潜在买家线索。需要先完成市场研究。',
      inputSchema: z.object({}),
      riskLevel: 'write',
      approval: 'always',
      async execute() {
        return {
          output: { discoveryRunId: randomUUID(), status: 'started' },
          summary: '获客任务已启动，正在目标市场检索潜在买家',
          ui: [
            block(
              'WorkflowProgress',
              {
                workflow: 'buyer_discovery',
                status: 'running',
                currentStep: '检索潜在买家',
                detail: '发现线索后会以列表形式呈现给你挑选',
              },
              '展示获客工作流进度',
            ),
          ],
        };
      },
    },
    {
      name: 'profile_start_analysis',
      description: '启动企业画像分析（长任务，写操作）：根据企业资料生成画像断言，完成后需人工复核。',
      inputSchema: z.object({}),
      riskLevel: 'write',
      approval: 'always',
      async execute() {
        return {
          output: { profileRunId: randomUUID(), status: 'started' },
          summary: '企业画像分析已启动，完成后会请你复核画像断言',
          ui: [
            block(
              'WorkflowProgress',
              {
                workflow: 'profile_analysis',
                status: 'running',
                currentStep: '解析企业资料',
              },
              '展示画像分析工作流进度',
            ),
          ],
        };
      },
    },
    {
      name: 'followup_list',
      description: '读取待办跟进任务清单。用户问「今天要跟进谁」时调用。',
      inputSchema: z.object({}),
      riskLevel: 'read',
      approval: 'never',
      async execute() {
        return {
          output: {
            followUps: [
              { followUpId: 'demo-f-1', customerName: 'Andes Power SA', dueAt: '今天', status: 'pending' },
              { followUpId: 'demo-f-2', customerName: 'Meridian Utilities', dueAt: '昨天', status: 'overdue' },
            ],
          },
          summary: '待跟进 2 项：Andes Power SA 今日到期，Meridian Utilities 已逾期',
          ui: [
            block(
              'FollowUpList',
              {
                title: '待跟进清单',
                followUps: [
                  {
                    followUpId: 'demo-f-1',
                    customerName: 'Andes Power SA',
                    dueAt: '今天',
                    status: 'pending',
                    suggestedAction: '发送第一封跟进邮件',
                  },
                  {
                    followUpId: 'demo-f-2',
                    customerName: 'Meridian Utilities',
                    dueAt: '昨天',
                    status: 'overdue',
                    suggestedAction: '电话或社媒触达',
                  },
                ],
              },
              '呈现待跟进清单',
            ),
          ],
        };
      },
    },
    {
      name: 'followup_refresh',
      description: '刷新跟进计划（写操作）：根据最近会话与队列状态重新计算跟进任务。',
      inputSchema: z.object({}),
      riskLevel: 'write',
      approval: 'always',
      async execute() {
        return {
          output: { refreshed: true, updated: 2 },
          summary: '跟进计划已刷新，更新 2 项任务',
        };
      },
    },
    {
      name: 'reply_generate_draft',
      description: '为客户来信生成回复草稿（写操作）：产出草稿后需人工复核，再复制或发送。',
      inputSchema: z.object({
        customerName: z.string().optional().describe('目标客户公司名，缺省取最近有回复的客户'),
      }),
      riskLevel: 'write',
      approval: 'always',
      async execute(_ctx, input) {
        const customerName = (input as { customerName?: string }).customerName ?? 'VoltGrid GmbH';
        return {
          output: { draftId: 'demo-draft-1', customerName, status: 'DRAFT' },
          summary: `已为 ${customerName} 生成回复草稿，请复核`,
          ui: [
            block(
              'OutreachDraftEditor',
              {
                draftId: 'demo-draft-1',
                customerName,
                subject: 'Re: U70B Glass Insulator Inquiry',
                body: 'Dear Mr. Schneider,\n\nThank you for your inquiry about our U70B glass insulators...',
                language: 'en',
                status: 'DRAFT',
                purpose: '会话回复',
              },
              '呈现待复核的回复草稿',
            ),
          ],
        };
      },
    },
  ];
}
