# 萤火 AI · Agent 原生重构架构契约

> 本文档是新系统（`firefly-agent/`）的**单一事实来源**。所有实现必须严格遵循本文档的接口契约。
> 旧系统（`系统文件/apps/api/dist/src`）的核心业务逻辑、中文文案风格、错误协议、状态机必须原样保留语义。

## 1. 愿景与设计原则

**萤火 AI 是对话驱动的 Agent 系统，不是带 AI 按钮的传统后台。**

1. **会话是一等公民**：用户的主要工作入口是对话线程（Thread）。Agent 理解意图、调用工具、驱动工作流、生成动态 UI。
2. **动态 UI 受控生成**：Agent 只能通过组件注册表（Component Registry）输出结构化 UI 块，绝不输出 HTML/JSX/任意代码。渲染器是 React + Ant Design。
3. **确定性配置界面保留**：报价构建、集成配置、权限/账单等高风险或强规则场景保留确定性专业界面，从对话中打开。
4. **持久化执行**：所有长耗时/多步任务由嵌入式 durable execution 引擎承载（Temporal 语义），崩溃可恢复、步骤可重试、人工等待可持续数天。
5. **人工审批门**：写操作与外部副作用默认需要人在环审批，与旧系统「草稿→复核→执行」状态机一致。
6. **业务逻辑确定性部分不交给模型**：报价计算、Incoterms 校验、租户隔离、配额、客户去重、队列计算全部是确定性代码。
7. **模型路由可配置、可容灾、可溯源**：`MODEL_PROVIDER` 支持 `fake/openai/deepseek/hybrid`；hybrid 下研究类优先 OpenAI、执行类优先 DeepSeek。OpenAI 明确余额/配额耗尽时可在冷却窗口内切换 DeepSeek，但必须保留 provider 溯源、日志与冷却状态；其他鉴权、网络或输出错误不得被静默遮蔽。
8. **用户可见文案、错误消息、日志说明一律中文。**

## 2. 目录结构

```
firefly-agent/
  package.json               # npm workspaces 根
  tsconfig.base.json
  docker-compose.yml         # postgres:17 本地开发
  .env.example
  docs/ARCHITECTURE.md       # 本文档
  infra/migrations/          # SQL 迁移，sha256 校验，应用后不可改，文件名 ^\d+_.+\.sql$
  packages/
    shared/                  # 类型契约 + a2ui 协议 + 错误协议，仅依赖 zod
    harness/                 # 自研 agent 运行时：会话/工具循环/审批/inbox/steer/checkpoint
    durable/                 # 嵌入式持久化工作流引擎（Temporal 语义）
    domain/                  # 移植的业务纯逻辑 + 模型网关 + schemas + 安玻 demo 种子
  apps/
    server/                  # Fastify 5 控制面：auth/租户/API/SSE/worker
    web/                     # React 19 + Vite + AntD 6 对话优先前端
```

技术约定：TypeScript 严格模式（`strict: true`）；ESM；Node >= 22；npm workspaces；包间引用用 workspace 依赖 `@firefly/shared` 等，包入口直接指向 `src/index.ts`（无包级编译产物）；服务端 dev 用 `tsx watch`，**生产同样 tsx 直跑**（`npm start` = `tsx apps/server/src/main.ts`，服务端无 tsc 编译步骤，`npm run build` 只构建前端并做全仓 typecheck）；前端 Vite。

## 3. 错误协议（沿用旧系统）

所有 API 错误：`{ error: { code, message, details? }, requestId }`。
`AppError(statusCode, code, message, details?)`（在 `@firefly/shared`）；zod 校验失败 → 400 `VALIDATION_ERROR`；跨租户访问 → 404 而非 403；未认证 → 401 `UNAUTHENTICATED`；权限不足 → 403 `FORBIDDEN`。

## 4. 鉴权与多租户（沿用旧系统）

- JWT 12h 过期，principal = `{ tenantId, userId, email, role }`，角色 `OWNER/ADMIN/OPERATOR/REVIEWER/VIEWER`。
- scrypt 密码哈希（移植旧 `auth/password.js` 逻辑）。
- 租户隔离：repository 方法接收 principal 按 tenantId 过滤 + Postgres RLS 兜底（`set_config('app.tenant_id', …, true)` + `FORCE ROW LEVEL SECURITY`）。
- 安玻演练租户 `eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee`（登录名 `egoint`，邮箱 `egoint@ai.egoint.com`），`DEMO_LOGIN_PASSWORD` 开启，豁免配额。
- 角色权限矩阵沿用旧系统：OPERATOR 可执行日常运营；REVIEWER 可复核；VIEWER 只读；OWNER/ADMIN 管理成员、集成、账单。

## 5. packages/shared —— 类型契约

### 5.1 UI 协议（firefly-ui / a2ui 思想）

```ts
// Agent 输出的 UI 块。component 必须在注册表中，props 由该组件的 zod schema 校验。
type UiBlock = {
  id: string                    // uuid
  component: string             // 注册表 key，如 'MarketComparisonTable'
  props: Record<string, unknown>
  intent?: string               // 为什么展示（中文，调试/审计用）
}

// 用户与 UI 块交互产生的动作
type UiAction = {
  blockId: string
  threadId: string
  action: string                // 如 'approve-claim' | 'start-research' | 'select-leads'
  payload?: Record<string, unknown>
}

// 组件注册表条目（服务端权威，前端镜像渲染）
type ComponentDef = {
  name: string
  description: string           // 中文，给模型看的决策性描述：什么时候用
  propsSchema: ZodType
  interactive: boolean          // 是否可发出 UiAction
}
```

**v1 组件注册表**（名字固定，props 由实现细化，schema 必须 zod 校验）：

通用：`MarkdownText`、`KeyValueGrid`、`MetricRow`、`Notice`、`ProgressSteps`、`WorkflowProgress`、`ApprovalCard`、`ErrorRecoveryCard`、`ActionBar`、`DataTable`、`SchemaForm`（声明式表单：fields 数组，提交发 UiAction）、`ComparisonMatrix`、`ChartBlock`、`EditableTable`（跨行业通用决策/图表/可编辑表格）。

业务：`CompanyProfileSummary`、`ClaimReviewList`、`EvidenceList`、`MarketComparisonTable`、`TargetMarketSelector`、`LeadTable`、`CustomerCard`、`CustomerTable`、`CustomerDetailPanel`、`ConversationTimeline`、`OutreachDraftEditor`、`FollowUpList`、`OpportunityChecklist`、`QuotationIssues`、`DocumentChecklist`、`ContentProjectCard`、`ReviewReportCard`、`IntegrationStatusList`、`TaskChecklist`、`SourceIntake`、`ProfileClarification`。

`present_interactive_ui` 是动态 AI2UI 入口：模型只能提交注册表内组件与结构化 props，服务端负责同义词归一化、zod 严格校验和默认动作名补全；非法块返回中文校验错误且不入流。用户交互仍统一走 `UiAction`，不产生任意 HTML/脚本执行面。

**交互规则**：`interactive: true` 的组件可含按钮/表单，用户操作 → `POST /api/v1/ui-actions` → 服务端分两类处理：
- `deterministic` 动作（批准 claim、草稿状态流转、加入工作台）：直接执行领域操作，审计，返回更新后的 UI 块替换旧的。
- 企业工具接收企业名称或系统返回的 UUID。会话默认代表所在 SaaS 工作区的本方企业。单企业工作区创建对话时自动绑定，旧会话在继续交流时可补绑定。省略企业参数时优先使用线程绑定的企业，其次使用工作区唯一企业。重名或未指定多家企业时先确认，写工具在等待审批前保存解析后的企业 UUID。
- 查找已有客户时，`customer_search` 按本方企业检索客户工作台和历史获客批次，可指定客户名称或域名、国家、产品或市场报告。候选结果保留原批次、研究报告和证据，用户可打开详情或确认入池。新获客沿用画像及目标市场的确认流程。
- `agent` 动作（开始研究、生成草稿）：转为 Agent 的结构化输入，启动相应 workflow。

### 5.2 Agent 事件协议（SSE）

服务端 → 前端（`GET /api/v1/threads/:id/events` SSE，`data:` 行为 JSON）：

```ts
type AgentEvent =
  | { type: 'message.delta',    messageId: string, delta: string }
  | { type: 'message.complete', messageId: string, content: string }
  | { type: 'tool.start',       toolCallId: string, tool: string, argsSummary: string }
  | { type: 'tool.end',         toolCallId: string, tool: string, ok: boolean, summary: string }
  | { type: 'ui.block',         block: UiBlock, replaceBlockId?: string }
  | { type: 'approval.request', approvalId: string, tool: string, description: string, args: unknown, riskLevel: 'write'|'external' }
  | { type: 'approval.resolved', approvalId: string, decision: 'approved'|'rejected'|'edited' }
  | { type: 'workflow.progress', runId: string, workflow: string, status: string, step?: string, detail?: string }
  | { type: 'run.status',       runId: string, status: 'running'|'waiting_approval'|'waiting_input'|'completed'|'failed'|'cancelled' }
  | { type: 'error',            code: string, message: string, details?: unknown }
```

前端 → 服务端 REST：
- `POST /api/v1/threads` `{ companyId?, title? }` → 创建线程
- `GET /api/v1/threads` / `GET /api/v1/threads/:id`（含事件历史，可回放渲染）
- `POST /api/v1/threads/:id/messages` `{ content }` → 用户发消息，启动 agent run
- `POST /api/v1/threads/:id/steer` `{ content }` → run 进行中插入指令（inbox）
- `POST /api/v1/threads/:id/cancel` → 取消当前 run
- `POST /api/v1/approvals/:id/decision` `{ decision: 'approved'|'rejected', edits? }`
- `POST /api/v1/ui-actions` `{ blockId, threadId, action, payload? }`

### 5.3 Harness 核心接口

```ts
// 工具定义：zod 校验、风险分级、审批策略
type ToolDefinition<C> = {
  name: string                  // snake_case，如 'market_start_research'
  description: string           // 中文，决策性描述，给模型读
  inputSchema: ZodType
  riskLevel: 'read' | 'write' | 'external'
  approval: 'never' | 'always'  // read→never；write/external 默认 always，可显式覆盖
  execute: (ctx: C, input: any) => Promise<ToolResult>
}
type ToolResult = {
  output: unknown               // 给模型的结构化结果（会序列化进 transcript）
  ui?: UiBlock[]                // 可选：同时渲染 UI 块
  summary: string               // 中文一句话，给前端工具芯片展示
}

// Harness 运行语义（pi 启发）：
// - Session/Thread 持久化 transcript（messages + tool calls + ui blocks + approvals）
// - inbox：run 进行中用户可 steer，agent 在下一个模型调用前消费
// - checkpoint：每个事件 append-only 落库，崩溃后 run 可从最后状态恢复或标记失败可重试
// - 审批：工具 riskLevel != read 且 approval=always 时，run 挂起为 waiting_approval，
//   发出 approval.request；decision 到达后 resume。reject 时把拒绝理由反馈给模型。
// - 模型循环：messages → provider.chat(tools) → tool calls 逐个执行 → 回灌结果 → 直到模型输出终稿文本或达到 maxSteps（默认 20，可用 AGENT_MAX_STEPS 调整）
// - 上下文装配：system prompt + 工作区摘要 + 相关业务上下文 + transcript（默认保留 300 条消息；超过 AGENT_COMPACTION_TRIGGER_* 后压缩前情，保留最近完整回合）
// - 运行护栏：启动/定时巡检恢复孤儿 running；失效 waiting_approval 自动收尾；同一工具连续失败达到阈值后熔断重复重试；接近最后一步时提示模型收口
```

### 5.4 Model Gateway 接口（移植旧契约，TS 化）

```ts
interface ModelGateway {
  generateEnterpriseProfile(input): Promise<ProfileResult>
  generateMarketAnalysis(input): Promise<MarketResult>
  discoverBuyers(input): Promise<DiscoveryResult>
  generateOutreachDraft(input): Promise<OutreachResult>
  localizeOutreachDraft(input): Promise<LocalizedOutreach>
  generateConversationReply(input): Promise<ReplyResult>
  generateFollowUpPlan(input): Promise<FollowUpResult>
  assessOpportunity(input): Promise<OpportunityResult>
  generateReview(input): Promise<ReviewResult>
  generateContent(input): Promise<ContentResult>
  localizeContent(input): Promise<LocalizedContent>
  parseConversationScreenshot?(input): Promise<ScreenshotParseResult>
}
```
- `fake` / `openai` / `hybrid` 三个实现原样移植（TS 化），**hybrid 路由锁定语义不变**，对应测试必须保留并通过。
- 另外 harness 的会话主循环需要一个通用对话接口：`chat(messages, tools, {model})` —— OpenAI 与 DeepSeek 均用 OpenAI 兼容 chat/completions tool calling；fake 模式实现「规则式假 agent」（关键词路由到工具，产出确定性结果，供测试与 demo）。
- `ModelProviderError` 移植：`{provider, operation, failureKind, retryable, upstreamStatus}`，sk- 密钥脱敏。

## 6. packages/durable —— 嵌入式持久化工作流引擎

**语义对齐 Temporal，实现为步骤检查点模型**（不要求用户代码确定性）：

```ts
defineWorkflow<I, O>({
  name: string
  inputSchema: ZodType
  run: (ctx: WorkflowContext, input: I) => Promise<O>
})

interface WorkflowContext {
  step<T>(name: string, fn: () => Promise<T>, opts?: { retry?: RetryPolicy, timeoutMs?: number }): Promise<T>
  sleep(ms: number): Promise<void>
  waitSignal<T>(name: string, opts?: { timeoutMs?: number }): Promise<T>
  signalHandled(name: string): boolean
}
type RetryPolicy = { maximumAttempts: number, initialIntervalMs: number, backoffCoefficient: number, maximumIntervalMs: number }
```

**存储表**：`durable_runs`(id, workflow, input jsonb, status, output, error, wake_at, created_at, updated_at, tenant_id)、`durable_steps`(run_id, seq, name, status, result jsonb, error, attempts, started_at, finished_at)、`durable_signals`(run_id, name, payload jsonb, consumed)。

**执行模型**：
- worker 进程内嵌于 server（可独立 `--worker-only`），`SELECT … FOR UPDATE SKIP LOCKED` 领取 due runs（status=running 且 wake_at<=now）。
- `step()` 先查 durable_steps：已完成则直接返回缓存结果（不重跑）；否则执行 fn，成功落库；失败按 RetryPolicy 退避重排，重试耗尽 → run failed。
- `sleep`/`waitSignal` 设置 wake_at 并挂起；signal 到达（`signalRun(runId, name, payload)`）唤醒。
- 崩溃恢复：step 执行中崩溃 → 该 step 未完成无记录，重启后重跑（**at-least-once**：副作用步骤必须幂等，幂等键 = runId+stepName）。
- 状态机：`queued → running → (sleeping/waiting) → completed | failed | cancelled`。
- 提供 `queryRun(runId)` 给 API 查进度（当前 step、已完成步骤列表）。
- 测试：内存/SQLite 不实现，直接 Postgres（docker）；但引擎核心逻辑可单测（用 testcontainers 或 docker compose pg，测试脚本自动起停或跳过）。

**v1 工作流清单**（对应旧业务能力）：
`profile_analysis`、`market_research`（支持 official、archive、live、procurement）、`buyer_discovery`、`buyer_development`、`buyer_enrichment`、`outreach_generate`、`outreach_batch`、`conversation_reply`、`mailbox_triage`、`followup_refresh`、`opportunity_assess`、`prepare_rfq`、`review_generate`、`content_generate`、`source_extraction`、`profile_clarification`、`profile_gap_reminder`、`daily_buyers`、`procurement_watch`、`relationship_care`、`screenshot_parse`、`email_sync`、`autopilot_cycle`。

`POST /api/v1/threads/:threadId/materials` 接收单文件或 ZIP。官网可通过同一路径下的 `/url` 或 `profile_add_website` 进入相同的资料整理流程。`source_extraction` 保存每份资料的检查点，以有版本的信号接收补件或归属确认，再复用画像工作流。新用户可先提供资料，再确认企业。

`profile_clarification` 让用户从对话或卡片回答、补件、延期或标记不适用。延期保存截止时间，持久化提醒到期后检查问题仍未解决，再在原对话展示继续入口。工作区可以通过 `business_pending_list` 查询待补画像和待继续的匹配。只有经复核且有原文支持的事实才满足正式匹配门槛，联网查询只使用用户授权对外的检索词与公开可核对的来源。

长工具经审批启动后在 Agent 回合保存 `waiting_tool` 及工作流和调用标识。任务完成后恢复同一回合，补录一次工具结果，并通过原线程投影业务卡。工作流按租户、发起人和线程定位，取消回合时同步取消仍在等待的任务。

- 对话和目标市场卡片共用 `buyer_development`。它核对已确认的产品、国家和报告版本，并在同一产品依据、客群及来源范围内复用 90 天内带证据的有效历史候选，再研究数量缺口。复用候选保留原批次和证据。市场或画像条件未满足时，保存匹配待办和原请求，用户可从对话或 A2UI 恢复。
- `outreach_batch` 供对话和批量拟稿 REST API 共用，按客户持久化渠道选择、生成与草稿写入。重启后沿用已完成的草稿标识及证据，剩余客户可以从检查点继续处理。结果呈现全部待复核草稿和跳过原因。
- 企业事实按产品、事实主题和来源参与增量复核。新版草稿生成时沿用同一依据的已复核结果。市场、获客和拟稿读取当前有效事实。批准替代事实后保留历史，停用旧依据。
- 市场报告按国家、产品、HS 编码、应用和买方类型匹配，自动复用期为 90 天，相关事实变化时重新研究。候选企业去重与每批业务判断独立保存，导入沿用所选批次。获客反馈和已确认复盘策略按产品和国家影响后续筛选。
- 公开采购证据补充原有归档、联网与贸易统计。欧盟 TED 按采购分类查询，巴西 PNCP 按产品公开词查询并核对官方项目明细。不同证据保留来源、日期、原文及核验时间。同类和已取消公告仅供核对，产品明确且采购主体可识别才补入对应买家。买家任务复用所选报告的公告快照，并更新同一公告的新查询结果。匹配条件可指定每批 1–100 家、优先采购信号和买家类型。TED 可按当地产品词全文查找，采购查询记录国家、分类或关键词以及覆盖和失败状态。公告按产品及明确规格核对，保留历史、已截止、已取消和同类线索。模型可追加一次补查，原批企业和证据随结果保留。超出客群或客群待核实的候选可查阅原文，正式入池走已核对名单。
- `mailbox_triage` 把已核实渠道的来信并入客户会话。回复草稿记录拟稿所依据的消息，收件箱、询盘和对话可复用当前待审稿。新的入站或已登记的外发会淘汰过期的待审草稿和跟进。企业邮箱回执与站外执行登记共用跟进排期，重复刷新保留现有截止时间，新任务逐会话保存。
- `prepare_rfq` 根据真实询盘评估或读取商机，并准备或复用回复草稿。商机入口向报价构建器传入客户和商机，报价版本固化关联。
- 订单履约基于正式报价、真实订单编号和双方确认依据。调整单项承诺日时保留其他日期，按订单原币显示实收与差额。工作区待办聚合来信、客户跟进以及到期出运、收款和复购。单证可引用登记凭据，分批出运按实际批次核算。经营复盘按币种分别统计期内登记订单金额与实际到账。
- `autopilot_cycle` 是 B2B 外贸全自动托管总控工作流，统筹收信意图路由（退订 / 硬退信熔断 / 休假延后 / 转介建联 / 常规要目录 / RFQ 询盘）、商业联系人补全（Apollo + Hunter）与高置信买家自动入池核验、多步开发序列（D0/D4/D10/D21）及每日离屏战报推送（企微/飞书/钉钉/ntfy/邮件）。支持 `SUPERVISED_BATCH`（稳健批示包一键放行）与 `FULL_AUTOPILOT`（全自动外发，RFQ 与熔断仍属 L3 红线拦截）两级自治，配套通用 SMTP/IMAP 邮箱连接（含 MIME 附件、4 周渐进预热、买家当地时间工作时段调度与硬退信自动熔断）、企业基础价目表（RFQ 确定性 BigInt 报价试算）、正式 PDF 贸易单证导出以及一屏式《企业托管档案确认单》（`POST /profile/quick-confirm`）。

### 6.1 AI-first 作业档案与全球勘探扩展

2026-12 之后，系统在 durable workflow 之外增加一组以 workspace record 持久化的 AI 作业档案。它们不是自由文本备忘录，而是下游 prompt、工具执行、REST 面板和托管策略共同读取的结构化契约：

- `COMPANY_AI_PROFILE`：企业级定位、核心卖点、目标/剔除买方、沟通边界、严禁承诺红线与公开检索词；
- `MARKET_AI_PLAYBOOK`：按「国家 × 产品」维护检索指令、买方角色、准入门槛、触达语种、通道顺序、商务护栏与当地红线；
- `BUYER_AI_BRIEF`：按客户维护作业摘要、切入抓手、绑定产品、单客报价覆盖、客户记忆、人工批注与风险红线；
- `ASSESSMENT_AI_DIRECTIVES`：把外贸能力评估转换为合规闸门、市场导向、付款底线与日发信节流；
- `BUYER_INTELLIGENCE`：按客户沉淀 T1 官方注册/招采、T2 域名与官网、T3 商业数据源、T4 公开新闻的权威核验证据、评分、新鲜度与变更 diff；
- `DISCOVERY_FRONTIER` + `PROSPECT_POOL`：按「国家 × 产品」持久化非重复勘探图谱、AI 需求蓝图、检索切片和宽网候选池；
- `AI_MARKET_OPPORTUNITIES`：保存 AI 跨行业选国推荐与推荐依据；
- `GLOBAL_MARKET_PORTFOLIO`：统一全球目标市场清单、优先级、暂停/排除状态与 `FOCUSED` / `GLOBAL_AUTO` 滚动拓展模式。

通用规则：

1. 这些记录仍走 repository 的 tenant/company 边界与 Postgres RLS，不绕过 Workspace 数据模型；
2. 人工修订字段写入 `userEditedFields` 或等效锁定集合，重新编译、二次补全和消息导入不得覆盖；
3. `dossier-automation` 在画像核准、目标市场选定、买家入池后异步编译缺口档案；只有真实 LLM provider 存在时才执行，后台失败不得阻塞主业务响应；
4. 批示驳回理由会沉淀为单客红线，符合企业级通用口径时同步进入 `COMPANY_MEMORY`，影响下一轮拟稿；
5. `autonomy-readiness` 负责跨档案冲突扫描与半自动/全自动就绪度评估，合规红线、资料缺口和冲突必须显式呈现，不得静默降级；
6. 全球勘探流水线为：企业发现档案装配 → AI 需求蓝图 → 非重复切片 → DeepSeek Search/Fetch 或安全网页读取 → AI 批量研判拦截同行/供应商/无关企业 → Stage-2 官网与权威源验真 → 候选池 → 人工/规则导入客户工作台；
7. 买家权威情报刷新按 VIP/ACTIVE/DORMANT 分层保鲜；注销风险、域名失联、新招标等高价值变更可进入主对话播报，但不自动绕过触达审批；
8. 全球目标市场组合是目标市场的当前权威口径，需与旧 `TARGET_MARKET`、分国打法、AI 选国推荐、勘探图谱和 Autopilot 巡检保持一致。

## 7. packages/domain —— 业务逻辑移植清单（语义必须 1:1）

从 `系统文件/apps/api/dist/src` 移植为 TS 纯逻辑 + zod schemas：
1. `domain/trade-core.cjs` → `domain/trade/`：BigInt 有理数报价引擎、Incoterms 2020 规则、币种/保险/费用校验、问题清单生成、快照。**这是最重要的确定性模块，逐行语义保留**，配套测试移植。
2. `domain/account-queue.js`：客户队列（VERIFY/FIRST_TOUCH/REPLY/FOLLOW/OPPORTUNITY/ENGAGED/CLOSED）。
3. `domain/customer-intake.js`：域名/legalName+countryCode 去重、intake 合并、`MEMORY_CHANGED`/`MEMORY_REPLACED` 乐观并发。
4. `domain/trade-intelligence.js`：UN Comtrade 拉取/缓存/限流/基线 HS854610。
5. `domain/integration-directory.js`：集成目录。
6. `domain/market-scope.js`、`domain/research-origin.js`。
7. `model/*-schema.js` 全部 zod schema 移植（profile/market/outreach/conversation/follow-up/opportunity/review/content/screenshot）。
8. `model/` 三个 gateway + `model-provider-error.js` + `openai` 中文提示词（**提示词原文照搬**，仅 TS 化）。
9. `source/document-parser`（pdfjs/mammoth/fflate/fast-xml-parser，50 万字符上限）、`source/website-fetcher`（SSRF 防护原样）、`source/content-extractor`。
10. `billing/plans.js` + `entitlements.js`：TRIAL/STARTER/GROWTH/SCALE 配额。
11. `demo/anbo-demo`：安玻种子数据幂等填充（数量断言测试移植）。
12. 状态机：首次触达 `DRAFT→REVIEWED→COPIED→EXECUTED`、会话回复同构、草稿过期规则、商机门槛（eligible 才能建）、报价不可变版本+咨询锁+幂等键。

## 8. apps/server —— Fastify 控制面

- 装配：`main.ts` → env(zod) → Postgres pool + migrate(sha256) → repository → modelGateway(fake/openai/deepseek/hybrid) → durable worker + harness → Fastify 路由。
- **REST API 两类**：
  1. 会话 API（第 5.2 节全部）——核心。
  2. 确定性 API（配置与强规则场景，保持旧语义）：auth/login/register、tenant/members、integrations、email-connections、mail-center（邮箱状态/同步/翻译/AI 拟稿/附件发信/序列暂停/发件人认领）、quotations（server-authoritative 校验、版本）、trade-documents（含 PDF 下载）、billing/summary、audit-events、workspace/open（聚合快照，供上下文装配与独立界面）。
- **Agent 工具集 v1**（harness 注册，名字固定）：
  读：`workspace_get_overview`、`customer_list`、`customer_get_detail`、`customer_get_queue`、`conversation_get`、`followup_list`、`opportunity_list`、`market_get_latest`、`discovery_get_latest`、`profile_get`、`claims_list`、`quote_list`、`trade_document_list`、`review_get_latest`、`content_list`、`integration_list`、`billing_get_summary`
  写（需审批）：`profile_start_analysis`、`market_start_research`、`discovery_start`、`lead_import_to_workbench`、`outreach_generate_draft`、`outreach_mark_copied`、`reply_generate_draft`、`followup_refresh`、`opportunity_assess`、`opportunity_create`、`review_generate`、`content_generate`、`claim_decide`、`customer_update_memory`、`quote_create_or_update`、`trade_document_create`
  自动化：`prepare_market_buyers`、`sync_company_inbox`、`prepare_customer_rfq`、`trade_orders_list`、`trade_order_register`、`trade_order_update`、`autopilot_get_status`、`autopilot_configure`、`autopilot_run_cycle`、`autopilot_decide_approvals`、`profile_quick_confirm`、`price_catalog_list`、`price_catalog_upsert`。
  外部（需审批）：`send_reviewed_email` 发送与预览一致的已复核草稿；`quote_send_email` 将正式报价单/PI PDF 作为附件发往买家；`email_send` 在可用 SMTP 企业邮箱下真实发送，未配置邮箱时仅记录审批与审计。

  v1 之后新增的代表性工具包括：`present_interactive_ui`（受控动态 UI）、`company_profile_contract_get/update`、`product_spec_compile/update`、`market_playbook_get/update`、`buyer_brief_get/update`、`assessment_directives_get/update`、`customer_intelligence_get/refresh`、`global_buyer_discovery_scan`、`frontier_explore_next`、`frontier_prospect_action`、`global_market_portfolio_manage`、`ai_demand_recommend_markets`。权威清单以 `createServerTools()` 注册结果为准，任何新增写/外部工具都必须保持风险分级、审批和审计语义。
- 工具 execute 内部：read 直接查 repository；write 类**启动对应 durable workflow**（幂等键防重）或执行确定性领域操作。
- 审批映射：审批通过 → signal workflow 继续 / 执行操作；拒绝 → 原因反馈 agent。
- SSE 用 Fastify raw reply，心跳 15s，断线客户端 `Last-Event-ID` 续传（可选 v1.1）。

## 9. apps/web —— 对话优先前端

- 技术：React 19 + TS + Vite 7 + AntD 6，沿用旧前端设计 token（`firefly-webapp/DESIGN.md` 规范：单强调色、克制密度）。
- **布局**：左侧线程列表 + 中央对话流（消息、工具芯片、UI 块、审批卡、工作流进度）+ 右侧上下文抽屉（当前客户/公司快照，可收起）。移动端单栏。
- **渲染器**：`ComponentRenderer` 按注册表映射到 React 组件；未注册组件渲染降级错误卡。所有交互发 `ui-actions`。
- **确定性页面**（对话仍是主入口，专业页面承载强规则/高密度操作）：
  1. `/` — 托管驾驶舱与对话（顶部嵌入托管总控条与《今日批示包》一键放行）；
  2. `/inbox` — 客户与询盘（高意向询盘 / 托管推进中 / 需人工介入 / 已停联，展示多步序列进度），并嵌入邮件中心处理邮箱同步、双语翻译、AI 拟稿、附件发信和未归属发件人认领；
  3. `/library` — 企业资料库、画像事实复核与企业 AI 作业契约；
  4. `/market` — 市场研究、分国打法、全球目标市场组合与全球勘探入口；
  5. `/portfolio` — 买家档案、单客 AI 作业档案、权威情报与候选池导入结果；
  6. `/assessment` — 四川外贸能力诊断与 AI 执行护栏；
  7. `/quotation`（及 `/quotation/:id`、`?view=orders`、`?view=catalog`）— 报价构建器、基础价目表、正式 PDF 单证下载与订单履约；
  8. `/content` — 内容项目、素材与复盘；
  9. `/integrations` — 邮箱、联系人补全、情报源和通知集成；
  10. `/settings` — 托管设置、团队、套餐、安全与演示/开发开关。
- 登录沿用 token localStorage；401 自动登出。
- 冷启动：登录后自动创建/恢复主线程，Agent 主动问候并给出今日工作台摘要（queue/overview 工具预取）。

## 10. 数据模型

Postgres 迁移 = 旧 `系统文件/infra/migrations` 全量移植（修正并补齐 email_connections 等缺口——**本重构必须修复旧 Postgres 缺口**）+ 新增：
`threads`、`thread_events`（append-only，type+payload jsonb）、`agent_runs`、`approvals`、`durable_runs/steps/signals`。RLS 全表覆盖（durable_* 按 tenant_id）。

AI-first 扩展不另建跨租户共享表：`COMPANY_AI_PROFILE`、`MARKET_AI_PLAYBOOK`、`BUYER_AI_BRIEF`、`ASSESSMENT_AI_DIRECTIVES`、`BUYER_INTELLIGENCE`、`DISCOVERY_FRONTIER`、`PROSPECT_POOL`、`AI_MARKET_OPPORTUNITIES`、`GLOBAL_MARKET_PORTFOLIO` 均作为 tenant/company 作用域 workspace record 持久化；migration 只扩展 record kind 约束、索引和必要列，已应用 migration 继续按 sha256 冻结。

## 11. 测试策略

- vitest；`buildServer({env, repository})` + `app.inject()` 模式保留（MemoryRepository 重实现为 TS，测试不连网络和 DB）。
- 必须移植并通过的测试：auth-isolation、anbo-demo 幂等、hybrid-routing 锁定、trade-core 报价校验、account-queue、customer-intake。
- 新增：harness 工具循环单测（fake provider）、审批挂起/恢复、durable 引擎 step 检查点/重试/signal、UI 块 schema 校验拒绝非法组件。
- 端到端验收（手动/脚本）：docker compose 起 PG → migrate → seed 安玻 → 登录 egoint → 对话「今天该做什么」→ Agent 调工具+渲染队列 UI → 对话启动市场研究 → workflow 进度可见 → 审批 claim → 生成触达草稿 → 审批门出现 → 批准后草稿入库。

## 12. 严格禁止

- 模型直接输出/执行 HTML、JSX、SQL。
- 无日志、无 provider 溯源、无冷却状态的跨供应商静默回退；绕开审批执行写/外部操作；AI 计算价格。
- 跨租户数据泄露（一律 404）；日志/错误中出现密钥。
- 复制 firefly-server（NestJS）的任何模式。
