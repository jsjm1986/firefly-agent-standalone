/**
 * 通用 UI 组件注册表条目（契约 5.1，v1）。
 *
 * 每个组件的 description 是给模型看的决策性中文描述：什么时候用、什么时候不用。
 * props 字段注释中文化，schema 即服务端权威校验。
 */
import { z } from 'zod';
import type { ComponentDef } from '../ui.js';

/** MarkdownText：渲染一段 markdown 文本。适合解释说明、总结分析、引导语；不适合展示结构化数据（用表格/键值组件）。 */
const markdownText: ComponentDef = {
  name: 'MarkdownText',
  description:
    '渲染一段 Markdown 格式的中文文本。用于解释、总结、分析结论、操作引导等自由文本场景。不要用它展示结构化数据（表格用 DataTable 或业务表格，键值信息用 KeyValueGrid）。',
  propsSchema: z.object({
    /** Markdown 文本内容，支持标题、列表、加粗等基础语法。 */
    content: z.string().describe('Markdown 文本内容'),
    /** 视觉色调：default 正文；muted 次要说明。 */
    tone: z.enum(['default', 'muted']).optional().describe('视觉色调，muted 表示次要说明'),
  }),
  interactive: false,
};

/** KeyValueGrid：键值对网格。 */
const keyValueGrid: ComponentDef = {
  name: 'KeyValueGrid',
  description:
    '以键值对网格展示一组只读信息。适合公司信息、客户档案摘要、报价参数等「字段名+字段值」场景。不适合长文本（用 MarkdownText）或列表数据（用 DataTable）。',
  propsSchema: z.object({
    /** 可选标题，如「企业基本信息」。 */
    title: z.string().optional().describe('可选标题'),
    /** 键值对列表。 */
    items: z
      .array(
        z.object({
          /** 字段名（中文），如「成立年份」。 */
          label: z.string().describe('字段名（中文）'),
          /** 字段值，已格式化好的展示文本。 */
          value: z.string().describe('字段值展示文本'),
          /** 可选补充说明，以小字显示。 */
          hint: z.string().optional().describe('可选补充说明'),
        }),
      )
      .min(1),
    /** 每行展示的列数，默认 2。 */
    columns: z.number().int().min(1).max(4).optional().describe('每行列数，默认 2'),
  }),
  interactive: false,
};

/** MetricRow：一行核心指标。 */
const metricRow: ComponentDef = {
  name: 'MetricRow',
  description:
    '横向一排核心数字指标（大数字+标签）。适合工作台概览：今日待办数、活跃客户数、待复核断言数等。指标不宜超过 6 个，更多细节用表格。',
  propsSchema: z.object({
    /** 指标列表，建议 2-6 个。 */
    metrics: z
      .array(
        z.object({
          /** 指标名（中文），如「待跟进客户」。 */
          label: z.string().describe('指标名（中文）'),
          /** 指标值（数字或已格式化文本）。 */
          value: z.union([z.string(), z.number()]).describe('指标值'),
          /** 变化趋势（可选）。 */
          trend: z.enum(['up', 'down', 'flat']).optional().describe('变化趋势'),
          /** 可选补充说明，如「较昨日 +2」。 */
          hint: z.string().optional().describe('可选补充说明'),
        }),
      )
      .min(1)
      .max(8),
  }),
  interactive: false,
};

/** Notice：提示条。 */
const notice: ComponentDef = {
  name: 'Notice',
  description: '展示一条醒目的提示/警告/错误/成功信息。用于需要用户注意的结论或状态，如「数据已过期」「集成未配置」。不要用于大段正文。',
  propsSchema: z.object({
    /** 级别：info 普通提示；success 成功；warning 警告；error 错误。 */
    level: z.enum(['info', 'success', 'warning', 'error']).describe('提示级别'),
    /** 可选标题。 */
    title: z.string().optional().describe('可选标题'),
    /** 提示正文（中文）。 */
    content: z.string().describe('提示正文'),
  }),
  interactive: false,
};

/** ProgressSteps：线性步骤进度。 */
const progressSteps: ComponentDef = {
  name: 'ProgressSteps',
  description:
    '展示线性多步骤流程的进度，如「企业画像分析：收集资料→生成断言→人工复核」。适合静态展示流程状态；实时工作流进度用 WorkflowProgress。',
  propsSchema: z.object({
    /** 步骤列表，按顺序。 */
    steps: z
      .array(
        z.object({
          /** 步骤唯一标识。 */
          key: z.string().describe('步骤唯一标识'),
          /** 步骤名（中文）。 */
          label: z.string().describe('步骤名（中文）'),
          /** 状态：pending 未开始；active 进行中；done 已完成；failed 失败。 */
          status: z.enum(['pending', 'active', 'done', 'failed']).describe('步骤状态'),
          /** 可选补充说明。 */
          detail: z.string().optional().describe('可选补充说明'),
        }),
      )
      .min(1),
  }),
  interactive: false,
};

/** WorkflowProgress：工作流实时进度。 */
const workflowProgress: ComponentDef = {
  name: 'WorkflowProgress',
  description: '展示一个持久化工作流的实时进度（对应 durable 引擎的 run）。启动市场研究、获客、画像分析等长任务后用它让用户看到进展。',
  propsSchema: z.object({
    /** 工作流名，如 market_research。 */
    workflow: z.string().describe('工作流名'),
    /** 工作流 run id（可选，便于排查）。 */
    runId: z.string().optional().describe('工作流 run id'),
    /** 运行状态。 */
    status: z.enum(['queued', 'running', 'sleeping', 'waiting', 'completed', 'failed', 'cancelled']).describe('工作流运行状态'),
    /** 当前正在执行的步骤名（可选）。 */
    currentStep: z.string().optional().describe('当前步骤名'),
    /** 已完成步骤名列表（可选）。 */
    completedSteps: z.array(z.string()).optional().describe('已完成步骤名列表'),
    /** 中文进度说明，如「正在拉取 UN Comtrade 数据」。 */
    detail: z.string().optional().describe('中文进度说明'),
  }),
  interactive: false,
};

/** ApprovalCard：审批卡片（interactive）。 */
const approvalCard: ComponentDef = {
  name: 'ApprovalCard',
  description:
    '展示一个等待人工审批的操作，用户可批准或拒绝。写操作与外部副作用默认走审批门。一般不需要主动输出——审批请求由系统自动渲染；仅在需要重新展示历史审批时使用。',
  propsSchema: z.object({
    /** 审批 id，用户决策时回传。 */
    approvalId: z.string().describe('审批 id'),
    /** 审批标题（中文），如「发送开发信给 ABC GmbH」。 */
    title: z.string().describe('审批标题（中文）'),
    /** 审批内容说明（中文），解释将执行什么、有什么影响。 */
    description: z.string().describe('审批内容说明（中文）'),
    /** 风险级别：write 内部写操作；external 对外副作用（如发邮件）。 */
    riskLevel: z.enum(['write', 'external']).describe('风险级别'),
    /** 可选：待审批内容的预览文本（如草稿正文摘要）。 */
    payloadPreview: z.string().optional().describe('待审批内容预览文本'),
  }),
  interactive: true,
};

/** ErrorRecoveryCard：错误恢复卡（interactive）。 */
const errorRecoveryCard: ComponentDef = {
  name: 'ErrorRecoveryCard',
  description:
    '任务失败或系统出错时展示，给出中文原因与恢复入口。可重试的错误提供重试按钮（发出 UiAction）。用于模型供应商超时、工作流失败等场景。',
  propsSchema: z.object({
    /** 错误标题（中文）。 */
    title: z.string().describe('错误标题（中文）'),
    /** 中文错误说明，面向用户、已脱敏。 */
    message: z.string().describe('中文错误说明'),
    /** 机器可读错误码（可选），如 MODEL_PROVIDER_TIMEOUT。 */
    code: z.string().optional().describe('机器可读错误码'),
    /** 是否可重试。 */
    retryable: z.boolean().describe('是否可重试'),
    /** 重试按钮发出的 UiAction 名（可重试时必填），如 'retry-workflow'。 */
    retryAction: z.string().optional().describe('重试动作名'),
    retryPayload: z.record(z.string(), z.unknown()).optional(),
  }),
  interactive: true,
};

/** ActionBar：动作按钮组（interactive）。 */
const actionBar: ComponentDef = {
  name: 'ActionBar',
  description:
    '一组动作按钮，点击发出 UiAction。用于给用户提供明确的下一步选择，如「开始市场研究」「生成触达草稿」。每个动作应语义明确，不超过 4 个。',
  propsSchema: z.object({
    /** 按钮列表。 */
    actions: z
      .array(
        z.object({
          /** 动作名（发出 UiAction 的 action 字段），如 'start-research'。 */
          action: z.string().describe('动作名'),
          /** 按钮文案（中文）。 */
          label: z.string().describe('按钮文案（中文）'),
          /** 按钮样式。 */
          style: z.enum(['primary', 'default', 'danger']).optional().describe('按钮样式'),
          /** 随动作回传的固定负载（可选）。 */
          payload: z.record(z.string(), z.unknown()).optional().describe('随动作回传的固定负载'),
        }),
      )
      .min(1)
      .max(6),
  }),
  interactive: true,
};

/** DataTable：通用数据表格。 */
const dataTable: ComponentDef = {
  name: 'DataTable',
  description:
    '通用只读表格，展示规则的行列数据。没有专用业务组件时用它；有专用组件（LeadTable/CustomerTable 等）优先用专用的。不适合需要行内操作的场景。',
  propsSchema: z.object({
    /** 可选标题。 */
    title: z.string().optional().describe('可选标题'),
    /** 列定义。 */
    columns: z
      .array(
        z.object({
          /** 列 key，对应 rows 中的字段名。 */
          key: z.string().describe('列 key'),
          /** 列标题（中文）。 */
          title: z.string().describe('列标题（中文）'),
        }),
      )
      .min(1),
    /** 数据行，每个对象的 key 与 columns 对应。 */
    rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
    /** 空数据时的中文提示。 */
    emptyText: z.string().optional().describe('空数据提示'),
  }),
  interactive: false,
};

/** SchemaForm：声明式表单（interactive）。 */
const schemaForm: ComponentDef = {
  name: 'SchemaForm',
  description:
    '声明式表单：按 fields 渲染输入控件（支持文本、多行文本、数字、单选、多选框组、日期、开关），用户提交后发出 UiAction（action = submitAction，payload 为表单值）。用于需要用户补充跨行业结构化信息的场景（如行业认证自查、非标技术澄清、报价参数补全）。简单单选确认用 ActionBar。',
  propsSchema: z.object({
    /** 可选表单标题。 */
    title: z.string().optional().describe('可选表单标题'),
    /** 可选补充说明。 */
    description: z.string().optional().describe('表单背景或填写说明'),
    /** 字段定义列表。 */
    fields: z
      .array(
        z.object({
          /** 字段名（提交 payload 的 key）。 */
          name: z.string().describe('字段名'),
          /** 字段标签（中文）。 */
          label: z.string().describe('字段标签（中文）'),
          /** 控件类型。 */
          type: z.enum(['text', 'textarea', 'number', 'select', 'multiselect', 'date', 'switch']).describe('控件类型'),
          /** 是否必填。 */
          required: z.boolean().optional().describe('是否必填'),
          /** select / multiselect 类型的选项列表。 */
          options: z
            .array(z.object({ value: z.string(), label: z.string() }))
            .optional()
            .describe('select 或 multiselect 选项列表'),
          /** 占位提示文本。 */
          placeholder: z.string().optional().describe('占位提示文本'),
          /** 默认值。 */
          defaultValue: z
            .union([z.string(), z.number(), z.boolean(), z.array(z.string())])
            .optional()
            .describe('默认值'),
          /** 字段帮助说明（中文）。 */
          help: z.string().optional().describe('字段帮助说明'),
        }),
      )
      .min(1),
    /** 提交时发出的 UiAction 名（默认可填 agent-form-submit 由助手接续处理）。 */
    submitAction: z.string().describe('提交动作名'),
    /** 提交按钮文案（中文），默认「提交」。 */
    submitLabel: z.string().optional().describe('提交按钮文案'),
    /** 透传的上下文标识（如主题、国家、客户/产品名），提交时自动附带给服务端。 */
    contextPayload: z.record(z.string(), z.unknown()).optional().describe('透传业务上下文'),
  }),
  interactive: true,
};

/** ComparisonMatrix：多方案/多国家/多买方动态横向对比矩阵（interactive）。 */
const comparisonMatrix: ComponentDef = {
  name: 'ComparisonMatrix',
  description:
    '多方案、多国家、多买家或复杂报价条款的横向对比矩阵（维度完全按行业动态定义），可选推荐标记与一键采纳按钮。适合跨行业复杂决策（如各国认证与准入门槛对比、不同模具摊销/账期报价方案对比、多类买方切入策略对比）。',
  propsSchema: z.object({
    /** 对比矩阵标题。 */
    title: z.string().describe('对比矩阵标题'),
    /** 可选副标题或口径说明。 */
    subtitle: z.string().optional().describe('口径说明或补充提示'),
    /** 参与对比的备选列（2–5 项）。 */
    options: z
      .array(
        z.object({
          /** 选项唯一 key（与 criteria.values 中的键对应）。 */
          key: z.string().min(1).describe('选项唯一 key'),
          /** 选项标题，如「方案 A · 模具单列」「德国（MDR 强准入）」。 */
          title: z.string().min(1).describe('选项标题'),
          /** 可选标签（如「稳健优先」「回款最快」）。 */
          badge: z.string().optional().describe('短标签'),
          /** 是否标记为推荐项。 */
          recommended: z.boolean().optional().describe('是否推荐'),
          /** 一句话摘要结论。 */
          summary: z.string().optional().describe('一句话结论'),
          /** 若提供 selectAction，此项按钮文案（默认「采用此方案」）。 */
          actionLabel: z.string().optional().describe('按钮文案'),
          /** 选中该方案时回传的附加业务负载。 */
          payload: z.record(z.string(), z.unknown()).optional().describe('附加业务负载'),
        }),
      )
      .min(2)
      .max(5),
    /** 对比维度行（完全由行业与问题动态定义，1–16 项）。 */
    criteria: z
      .array(
        z.object({
          /** 维度 key。 */
          key: z.string().min(1).describe('维度 key'),
          /** 维度名称（中文），如「准入认证周期」「付款风控」「单价优势」。 */
          label: z.string().min(1).describe('维度名称'),
          /** 维度补充说明。 */
          hint: z.string().optional().describe('维度说明'),
          /** 各选项在此维度下的值（key 为 options[].key）。 */
          values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
          /** 该维度表现最优的 option key（可选，用于细微高亮）。 */
          highlightOptionKey: z.string().optional().describe('最优选项 key'),
        }),
      )
      .min(1)
      .max(16),
    /** 可选：点击方案按钮时触发的 UiAction 名（如 agent-choice）；不传时为纯只读对比表。 */
    selectAction: z.string().optional().describe('点击采纳按钮触发的 UiAction 名'),
  }),
  interactive: true,
};

/** ChartBlock：轻量声明式数据图表（纯 SVG，无任意代码）。 */
const chartBlock: ComponentDef = {
  name: 'ChartBlock',
  description:
    '轻量声明式 SVG 图表，支持柱状图（bar）、横向条形图（horizontal_bar）、折线趋势图（line）与多维雷达图（radar）。适合直观展示多国需求对比、能力六维分布、价格/毛利梯度或周期变化。严禁编造数据，缺项须标明估算或待核。',
  propsSchema: z.object({
    /** 图表标题。 */
    title: z.string().describe('图表标题'),
    /** 可选副标题、时间口径或数据来源说明。 */
    subtitle: z.string().optional().describe('副标题或口径说明'),
    /** 图表形态。 */
    chartType: z.enum(['bar', 'horizontal_bar', 'line', 'radar']).describe('图表形态'),
    /** 数值单位（如 万美元、分、%、天）。 */
    unit: z.string().optional().describe('数值单位'),
    /** 主系列图例名。 */
    primaryLegend: z.string().optional().describe('主数据系列名称'),
    /** 可选对比系列图例名（用于双系列对比或历史基准）。 */
    secondaryLegend: z.string().optional().describe('对比基准系列名称'),
    /** 雷达图等满刻度上限（可选，默认按数据最大值自动取整）。 */
    maxValue: z.number().positive().optional().describe('刻度最大值'),
    /** 数据点列表（2–12 项）。 */
    series: z
      .array(
        z.object({
          /** 类目或维度名。 */
          label: z.string().min(1).describe('类目或维度名'),
          /** 主数值。 */
          value: z.number().finite().describe('主数值'),
          /** 可选对比数值。 */
          secondaryValue: z.number().finite().optional().describe('对比基准数值'),
          /** 可选补充说明。 */
          hint: z.string().optional().describe('数据项备注'),
          /** 是否重点标亮。 */
          highlight: z.boolean().optional().describe('是否高亮该项'),
        }),
      )
      .min(2)
      .max(12),
  }),
  interactive: false,
};

/** EditableTable：行内可编辑结构化表格（interactive）。 */
const editableTable: ComponentDef = {
  name: 'EditableTable',
  description:
    '支持用户在对话中直接逐行微调数字、文本、下拉选项或勾选状态，并一键批量回传给助手继续处理的结构化表格。适合批量核对询盘型号与报价底价、填写多国认证/清关自查表、调整多产品规格参数等跨行业复杂场景。',
  propsSchema: z.object({
    /** 表格标题。 */
    title: z.string().describe('表格标题'),
    /** 可选填写指引或口径说明。 */
    subtitle: z.string().optional().describe('填写指引或口径说明'),
    /** 列定义（1–8 列）。 */
    columns: z
      .array(
        z.object({
          /** 列 key。 */
          key: z.string().min(1).describe('列 key'),
          /** 列标题（中文）。 */
          title: z.string().min(1).describe('列标题'),
          /** 是否允许用户行内编辑，默认 false（只读标识列）。 */
          editable: z.boolean().optional().describe('是否可编辑'),
          /** 编辑器控件类型（editable=true 时生效）。 */
          type: z.enum(['text', 'number', 'select', 'checkbox']).optional().describe('输入控件类型'),
          /** select 类型的选项列表。 */
          options: z
            .array(z.object({ value: z.string(), label: z.string() }))
            .optional()
            .describe('下拉选项'),
          /** 占位提示。 */
          placeholder: z.string().optional().describe('占位提示'),
        }),
      )
      .min(1)
      .max(8),
    /** 初始数据行（1–30 行）。 */
    rows: z
      .array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])))
      .min(1)
      .max(30),
    /** 是否允许用户在底部新增空行。 */
    allowAddRow: z.boolean().optional().describe('是否允许新增行'),
    /** 提交动作名（默认 agent-table-submit）。 */
    submitAction: z.string().min(1).describe('提交动作名'),
    /** 提交按钮文案，默认「确认并提交修改」。 */
    submitLabel: z.string().optional().describe('提交按钮文案'),
    /** 透传的业务上下文（如关联客户/产品/任务主题）。 */
    contextPayload: z.record(z.string(), z.unknown()).optional().describe('透传业务上下文'),
  }),
  interactive: true,
};

export const genericComponents: ComponentDef[] = [
  markdownText,
  keyValueGrid,
  metricRow,
  notice,
  progressSteps,
  workflowProgress,
  approvalCard,
  errorRecoveryCard,
  actionBar,
  dataTable,
  schemaForm,
  comparisonMatrix,
  chartBlock,
  editableTable,
];
