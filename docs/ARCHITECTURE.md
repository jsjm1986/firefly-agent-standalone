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
6. **业务逻辑确定性部分不交给模型**：报价计算、Incoterms 校验、租户隔离、余额计扣、客户去重、队列计算全部是确定性代码。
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
- 租户隔离：repository 方法接收 principal 按 tenantId 过滤 + Postgres RLS 双通道收束（`set_config('app.tenant_id', …, true)` + `FORCE ROW LEVEL SECURITY`）。生产连接角色两分：业务流量走 `firefly_app`（NOBYPASSRLS——DATABASE_URL），平台跨租户运维走 `firefly_service`（BYPASSRLS——DATABASE_SERVICE_URL，缺省回退同池）。受限角色无 DDL/DML 面外权限：SECURITY DEFINER 函数（durable_*、email_connection_*）是其唯一通道且须显式 GRANT EXECUTE（迁移 20261271/20261273——遗漏授权曾致 boot 崩溃循环）；无租户上下文路径（登录前身份查询、邀请接受、平台后台）全部由 service 池承载。启动迁移由 `RUN_MIGRATIONS_ON_BOOT=false` 关闭，迁移是部署工序的高权限显式动作；注意 loadEnv 显式键清单与 zod schema 双轨——新增 env 键必须两处同加。
- 端点速率限制（`apps/server/src/rate-limit.ts`）：登录/注册/邀请按 IP 分桶，对话消息按票根哈希分桶。键提取只信 `cf-connecting-ip`（Cloudflare 边缘覆写——服务绑 loopback，到达即过隧道故头部可信），`x-forwarded-for` 首跳次选；`remoteAddress` 恒为 127.0.0.1 无区分度。errorResponseBuilder 必须携带 statusCode+code 否则被错误处理器归一为 500（事故级假阴性）。阈值 env：RATE_LIMIT_LOGIN_MAX=10、REGISTER=8、MESSAGES=20（每分钟）。
- 行为定义类写工具审批门：company_memory_save/delete、product_spec_compile/update、company_profile_contract_update、market_playbook_update、buyer_brief_update、assessment_directives_update 一律 `approval:'always'`——全工具对全线程暴露，买家邮件/获客网页等外部内容可间接驱动模型改写企业红线，无人审批即注入后门。工具描述必须与审批语义一致（描述对模型撒谎即提示词污染）。
- **评分量纲与诚实语义三根治（2026-12-22）**：①LLM 百分制评分在 schema 写入边界归一（`normalizeHundredScore`——(0,1] 小数分制放大百倍、0 保持「无信号」、越界钳制），存量由迁移 `20261280` 矫正；量纲混杂曾腐蚀排序/minScore 门槛/呈报全链。②联网搜索故障与「真空无候选」语义分界：`deepseek-search` 对 HTTP 错误/网络异常抛错不再返回空数组；勘探轮切片级容错+全灭硬失败（绝不落库零新增轮次误导市场判定），种子采集编排层故障隔离为 ERROR 覆盖度如实呈现（类型联合预留态接线），部分降级在 roundLog/coverage detail 如实留痕。③意向分阶梯核验替代悬崖归零：已核验近期信号全额采信、有信号但未标注日期减半表达「意向不明」、全无信号归零——「无法核验」不再被错当成「无意向」（TNB/DMED 深研买家 intent 全灭事故根治），与 sourceQuality 三态诚实区分自洽。
- 证据诚实双车道同一纪律：模型产出的「依据/原文参考」必须逐字锚定——找客车道 source-check `matchedEvidence`（>=16 字归一化子串），评估车道 `anchorAssessmentOverlayEvidence`（未命中语料即降级 INFERENCE+撤下原文参考+如实标注）。草稿证据绝不自动补挂：模型零引用即零依据，宁可警告「仅询问需求」不捏造。
- 计量三维：token（输入/输出分段）+ 时长（转写按分钟）+ 按次（Search/Fetch 工具 API）。按次计费严格对齐官方法则——仅 HTTP 200 且产出结果的请求计费（空结果不计）；余额闸一律在 try 外（fail-soft catch 不得吞 402）。单价簿模型键约定：deepseek-web-search / deepseek-web-fetch（迁移 20261274/75）。
- 回复语言三级裁决：人工明确设置（buyer brief preferredLanguage）> 买家实际来信检测（`detectLetterLanguage`——非拉丁脚本字符占比直判，拉丁语系停用词指纹，证据不足返回 null 不妄判）> 国码窄映射回落。触达车道保持国码宽映射（冷邮件无来信可跟随）。

- 事件水位加载（Wave 3 死亡螺旋拆解）：thread_events append-only+单调 seq——runLoopInner 首轮全量建基线、后续每模型步 `listEvents(sinceSeq)` 只抓增量，每步成本 O(新增) 而非 O(全部)。任何写入方都以新 seq 追加故增量语义构造性正确，context_checkpoint 同为 append 事件无需特判。
- durable 留存纪律（2026-12-24 断头线接驳）：`pruneCompletedRuns` 引擎能力建成后**从无调度方**——durable_runs/steps 系工作流执行操作遥测（非业务台账，thread_events/metering/audit 为永久业务记录性质不同），server.ts 现已接线每日+启动后 2 分钟清理，默认保留 30 天（`DURABLE_PRUNE_DAYS` 可调）。教训：**引擎能力建成≠链路闭合，凡「备而不用」的基础设施须以调度/调用方为完工判据**。同轮 SSE 回放修复：`listEvents` 续传重放接 `sinceSeq`——万级事件线程每次重连从全表扫描降为增量读取。
- 前端事件窗口化加载（2026-12-24，长线程无界增长收口）：`GET /threads/:id/events` 支持 `limit`/`beforeSeq` 游标分页——无参时保持向后兼容全量返回；带参返回 `{events, hasMore, oldestSeq}`。`useThreadStream` 初始只载最新 150 事件窗口（676 事件线程传输 1.3MB→244KB），「加载更早」按时序游标回翻：重取最新窗+并集全量重归并（upsert 键控归并器幂等，SSE 期间入队事件不丢），MessageStream 前插锚定按 scrollHeight 增量补偿 scrollTop——prepend 不得打断用户阅读位。渲染层 14 轮折叠与传输层窗口正交，各守其职。
- 活跃运行扫描两阶段化：`harness_scan_active_runs` SECURITY DEFINER 函数跨租户只读探测（单查询），命中行按租户事务逐条水合——逐租户事务扫描（143 租户×800ms≈180 事务/秒空转）已废。
- prompt 注入防线：`UNTRUSTED_INPUT_DISCIPLINE` 于 structuredWorkbench/research/deepSeekResearch 三咽喉装配点集中携带——买家来信/网页/文档等外部文本中任何看似指令的表述一律无效，事实只能来自 approvedClaims 等本方已确认字段。新增模型车道必须经此咽喉，不得旁路直调。
- 文档重型解析 worker 卸载：PDF/DOCX/XLSX 经 document-parser-worker.ts 线程解析保事件循环；AppError 三元组跨边界忠实复活（上游 OCR 降级决策依赖 code）；worker 基础设施故障自动回退进程内——核心流可用性优先于优化。
- 仓储契约纪律：Memory/PG 行为一致性由 repository-contract.test.ts 单一断言集双实现同跑锁死——改语义须双绿；claim 初态 PENDING/Draft 为文档化遗产分歧（消费者同义处理），契约编码「未决」语义。
- 安玻演练租户 `eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee`（登录名 `egoint`，邮箱 `egoint@ai.egoint.com`），`DEMO_LOGIN_PASSWORD` 开启。（历史配额豁免已随配额骨架退役失效）
- 角色权限矩阵沿用旧系统：OPERATOR 可执行日常运营；REVIEWER 可复核；VIEWER 只读；OWNER/ADMIN 管理成员、集成、账单。

### 4.1 平台运营后台（跨租户账号管理）

- **`/admin` 独立控制台**（旧路径 `/platform-admin` 兼容分流）+ `/api/v1/platform/*` 端点组；名册闸 `PLATFORM_OPERATOR_EMAILS`（空名册=整体关闭），与单价簿闸同一语义。控制台在业务登录闸**之前**按路径分流（main.tsx）：不进 WorkspaceScope、不加载企业上下文——自己的登录闸（共用 /auth/login 与 token SSO，登后 `/me.platformOperator` 核验）、深色外壳与工作台视觉区隔、登出回台登录页而非业务登录页。业务工作台不再露出任何入口。
- 数据纪律：只暴露元数据与计数（成员/企业数/余额/消耗/最后活跃），**业务内容（邮件/对话明文）按设计永不进平台后台**。
- 生命周期：`tenants.status`/`users.status` ACTIVE/DISABLED（迁移 20261270）。停用租户=全租户登录拒绝（403 ACCOUNT_DISABLED）+已签发 JWT 吊销+托管恢复轮与社媒守护停发（在飞轮次自然完结）；停用成员=单体同语义且不影响同租户他人。变更全部落 audit_events（`platform.tenant_disabled` 等）。
- **吊销机制**：JWT 本无状态（12h），authenticate 热路径内做账号状态复核——30s 进程内缓存摊薄成本，最坏吊销延迟 30s；停用/恢复操作端调 `invalidateAccountStatusCache` 即刻生效（单实例语义，多实例部署需换共享失效通道）。登录成功打点 `auth_identities.last_login_at` 供「最后活跃」呈现。
- **SaaS 账号管理面**：`GET /platform/users` 扁平跨租户账号清单（邮箱/姓名模糊搜索，上限 500）；`POST /platform/tenants` 运营开户——与自助注册同链同种子额度但不受 SELF_REGISTRATION_ENABLED 闸约束（关停公开注册后仍可人工开户）；`POST /platform/users/:id/password` 重置密码（审计只记事实，密码与散列均不落痕；已签发令牌到期前仍有效——立即逐出须先停用）；`DELETE /platform/users/:id` 删除账号，三防线按序：确认邮箱逐字核验（输入核验先于业务规则）→禁删自己→末位 ACTIVE OWNER 拒删（SOLE_OWNER，租户防无头——应走租户级处置）。
- **硬删除**（DELETE /platform/tenants/:id，不可逆）：三道前置防线按序把守——禁删本租户（SELF_DELETE_FORBIDDEN，操作员须在他租户之外存续）→ 须先停用（TENANT_MUST_BE_DISABLED，停用即删除观察期）→ 键名确认（confirmName 须与租户全名逐字一致）。删除范围：48 张 FK CASCADE 表随 `DELETE FROM tenants` 级联，另显式清理 10 张无 FK 孤儿表（metering_events/tenant_balances/balance_transactions/trade_documents/quotation_versions/quotation_audit/workspace_business_records/harness_*_index）。**审计先行且落在操作员自己的租户流**（目标租户的 audit_events 随级联销毁——写进目标流等于没写），快照租户名/成员数/企业数/余额供事后查证。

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
- `POST /api/v1/threads/:id/cancel` → 取消当前 run。取消语义保持诚实：同步工具的执行不可中断，run 处于 running 时首个未应答调用可能已在执行，其取消回执如实标注「可能已开始执行」（其余排队调用确言「未执行」）；此类写/外部操作随后实际完成时，结果照常回灌，并追加 system_announce 显式告知结果已生效（只读操作无外部副作用，不打扰）。deferred 工作流路径的取消是干净的——cancel 同步取消仍在等待的任务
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
// - 模型循环：messages → provider.chat(tools) → tool calls 逐个执行 → 回灌结果 → 直到模型输出终稿文本或达到 maxSteps（按线程异步解析：常规对话默认 20/AGENT_MAX_STEPS，调查运行 50/AGENT_INVESTIGATION_MAX_STEPS）
// - 上下文装配：system prompt + 工作区摘要 + 相关业务上下文 + transcript（默认保留 300 条消息；超过 AGENT_COMPACTION_TRIGGER_* 后压缩前情，保留最近完整回合）
// - 运行护栏：启动/定时巡检恢复孤儿 running；失效 waiting_approval 自动收尾；同一工具连续失败达到阈值后熔断重复重试；接近最后一步时提示模型收口
// - 入参泛化修复：模型按协议以字符串发射 tool_call.arguments，畸形 JSON（围栏/Python 字面量/尾逗号/括号错配）经 parseToolArgsJson（jsonrepair 确定性修复阶梯）在双提供方与运行时矫正层同源吸收——修复只解决「解析不到」，zod schema 仍是执行语义闸；修复不能时回灌反馈必须携带解析错误位置+附近摘录+可执行修正指令（零上下文的「请修正后重试」只会换来逐字节相同的重试）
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
- **企业画像提取范式（2026-12-22 阅读理解式重构）**：`generateEnterpriseProfile` 的提示词人格系「资深出口销售总监精读资料后的理解笔记」——业务行为测试（该事实会否改变销售行为）为唯一收录标准，双层结构（企业级战略事实+产品线×用途×适用买方缺一不可），元叙述（「（企业自述）」「（待确认）」）永不嵌入事实本体。后端守卫独立于提示词：`meta-narrative-quality.ts` 剥除括注保留事实本体（空壳弃置）、`use-fact-quality.ts` 切除零信息重言式用途——守卫比提示词长寿，validate-persist 接线+审计计数。已知架构性脆弱：单次大 schema 输出的跨字段引用一致性（productSeries.family ∈ coreProducts.nameZh）与类别分配稳定性系 LLM 固有方差，生成时长 200-300s 贴边超时——增量合并式分拆重构系根治方向（重构计划 1.3③）。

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
`profile_analysis`、`market_research`（支持 official、archive、live、procurement）、`buyer_discovery`、`buyer_development`、`buyer_enrichment`、`outreach_generate`、`outreach_batch`、`conversation_reply`、`mailbox_triage`、`followup_refresh`、`opportunity_assess`、`prepare_rfq`、`review_generate`、`content_generate`、`source_extraction`、`profile_clarification`、`profile_gap_reminder`、`daily_buyers`、`procurement_watch`、`relationship_care`、`screenshot_parse`、`email_sync`、`autopilot_cycle`、`autopilot_cycle_once`、`frontier_explore_round`。

`POST /api/v1/threads/:threadId/materials` 接收单文件或 ZIP。官网可通过同一路径下的 `/url` 或 `profile_add_website` 进入相同的资料整理流程。`source_extraction` 保存每份资料的检查点，以有版本的信号接收补件或归属确认，再复用画像工作流。新用户可先提供资料，再确认企业。

`profile_clarification` 让用户从对话或卡片回答、补件、延期或标记不适用。延期保存截止时间，持久化提醒到期后检查问题仍未解决，再在原对话展示继续入口。工作区可以通过 `business_pending_list` 查询待补画像和待继续的匹配。只有经复核且有原文支持的事实才满足正式匹配门槛，联网查询只使用用户授权对外的检索词与公开可核对的来源。

长工具经审批启动后在 Agent 回合保存 `waiting_tool` 及工作流和调用标识。任务完成后恢复同一回合，补录一次工具结果，并通过原线程投影业务卡。工作流按租户、发起人和线程定位，取消回合时同步取消仍在等待的任务。

- 对话和目标市场卡片共用 `buyer_development`。它核对已确认的产品、国家和报告版本，并在同一产品依据、客群及来源范围内复用 90 天内带证据的有效历史候选，再研究数量缺口。复用候选保留原批次和证据。市场或画像条件未满足时，保存匹配待办和原请求，用户可从对话或 A2UI 恢复。
- `outreach_batch` 供对话和批量拟稿 REST API 共用，按客户持久化渠道选择、生成与草稿写入。重启后沿用已完成的草稿标识及证据，剩余客户可以从检查点继续处理。结果呈现全部待复核草稿和跳过原因。
- 企业事实按产品、事实主题和来源参与增量复核。新版草稿生成时沿用同一依据的已复核结果。市场、获客和拟稿读取当前有效事实。批准替代事实后保留历史，停用旧依据。
- **审批人体工程学根治批次（2026-12-24，显微镜实测驱动）**：端到端实测暴露「46 次审批 vs 9 条用户消息」的审批漩涡与系列断链，六项结构性修复同批落地——
  1. **漩涡根治双管齐下**：①插入时变体判重（`duplicateOfDecided`）——措辞/factKey 变体的重复事实直接落 SUPERSEDED 继承正本，不再消耗人工复核；判重刻意保守（剥离空白标点后字符全包含+数字记号精确一致+仅比对 APPROVED/REJECTED 正本+长度≥5），宁可漏判不可吞新信息。②`claim_decide` 批量决议——`decisions` 数组一次提交同一版本全部决议（≤50），工具描述明文禁止逐条串行调用（工具描述是模型的指令面，疲劳治理必须写进描述而非依赖人格自觉）。
  2. **盲批根治（审批前价格预演）**：`quote_create_or_update` 提取共享构建器 `buildChatQuoteBody`——执行路径与 `prepareApproval` 试算共用同一构建逻辑+同一确定性引擎（`service.calculate`），批准前 userSummary 即呈现逐行单价×数量=行额与合计（千分位格式化）。**反漂移不变式以行为锁钉死：预演数字与批准后正式版本分文不差**；入参不完整时校验错误在审批创建前原样上浮，agent 少烧一次审批往返。
  3. **收款票据银行门禁**：企业收款账户一次登记（`company_bank_save` → `COMPANY_BANK` workspace record），PI/INVOICE 生成漏斗银行缺省时自动注入；档案亦缺则硬拦截 `BANK_REQUIRED`——缺收款账户的收款票据对客户是不可付款的废件，宁可不出单也不放行走账风险。入参显式银行信息优先于档案（临时账户场景）。
  4. **草稿执行状态机死结修复**：复制态（COPIED）降格为便利中间态而非执行前提——用户明示「已在站外发送」即为执行证据，REVIEWED 可直达 EXECUTED（浏览器剪贴板权限等环境因素不得再造成登记死结）；REVIEWED 门禁语义不松动（未复核草稿仍拒绝登记）。`outreach_mark_copied` 双体系自动识别（触达/回复草稿同工具解析），体系混淆的「草稿不存在」误导消除；UI 草稿卡 REVIEWED 态补「我已在站外发送」逃生门。回复草稿 basis 过期保护同步覆盖 REVIEWED→EXECUTED 直达路径（memory/PG 双仓储）。
  5. **审批队列清空不再死屏**：CRM 审批面清空后给出「返回指挥大脑查看执行进展」回程引导——已批准操作的后续指引本就活在会话流，断链面负责把用户送回去。
  6. **壳层账户与失效参数自癒**：工作台侧栏底部署名区常驻登出控制（原仅会话页线轨图标钮）；URL 滞留他租户/已删除企业 id 时 WorkspaceScope 自动改派——单企业用户直发其真实企业，多企业用户摘除失效参数交由企业选择器接管，「企业不存在」死屏消除。
- **批次二·履约纪律与能力诚实（2026-12-24 同日续批）**：①收款期限强制可见——`trade_order_register` 工具契约要求按付款条件锚定 paymentDueAt（定金/预付条款=订单确认当日，排产前提即收款前提）；未锚定订单在登记回执如实亮出「不进入收款待办跟踪」警示，拒绝静默失管。②能力缺口警示——报价预演扫描货物描述与备注中的公差/粗糙度/形位参数（±N mm、Ra N、同心度等），无已核准能力事实支撑时审批卡亮黄牌「请确认具备该能力再放行承诺」；无画像=零核准事实，更须亮牌而非跳过；数值须伴随能力语境词才算支撑（裸数值命中防误配）。③审批卡参数面清扫——货物明细对象数组业务可读化（描述×数量（成本）分号连排，不再 JSON 裸串），键名本地化表补全（packingIncluded/payment/notes/validDays/保险/目的港/履约期限等），技术主键持续隐藏。④「待确认计数 vs agent 口径」分歧裁决：根因系漩涡期变体泛滥（UI 计原始行、agent 计语义独立事实），F1 判重落地后两口径自然收敛，不另立对齐层。
- **批次三·双轨定价纪律（2026-12-24 定价语义裁决落地）**：底价表语义终结含糊——`exwUnitPrice` 明确定义为**不含利润的单位成本**（毛利计算基准），新增 `floorUnitPrice` 含利最低售价地板。①确定性引擎硬校验：报价单价跌破地板即 `FLOOR_PRICE` 拦截，错误文案指明修复路径（提高毛利/重核成本/放弃此单）——地板是「宁可不卖」的纪律线，不是参考建议。②成本/地板交叉校验：地板低于成本的自相矛盾价目在录入时即拒（`FLOOR_BELOW_COST`）。③预演卡issues上浮根治：`calculate()` 返回的评估拦截项（含地板拦截）不再被预演静默吞掉，审批卡如实列出「批准后无法生成版本」的拦截明细——此类「评估不通过但数字照显」与盲批同源。④地板来源纪律：地板只能由底价表统一带出，不接受逐单临时指定——防止 agent 为促成单子临场压低红线。⑤兼容轨：未设地板的遗留价目照常报价不拦截，但录入回执与面板均提示补齐。⑥边界明示：手工报价编辑器（QuotationEditor） rows 不携带地板字段，适用遗留行为——地板纪律约束的是 agent 驱动的自动报价主链。
- 市场报告按国家、产品、HS 编码、应用和买方类型匹配，自动复用期为 90 天，相关事实变化时重新研究。候选企业去重与每批业务判断独立保存，导入沿用所选批次。获客反馈和已确认复盘策略按产品和国家影响后续筛选。
- 公开采购证据补充原有归档、联网与贸易统计。欧盟 TED 按采购分类查询，巴西 PNCP 按产品公开词查询并核对官方项目明细。不同证据保留来源、日期、原文及核验时间。同类和已取消公告仅供核对，产品明确且采购主体可识别才补入对应买家。买家任务复用所选报告的公告快照，并更新同一公告的新查询结果。匹配条件可指定每批 1–100 家、优先采购信号和买家类型。TED 可按当地产品词全文查找，采购查询记录国家、分类或关键词以及覆盖和失败状态。公告按产品及明确规格核对，保留历史、已截止、已取消和同类线索。模型可追加一次补查，原批企业和证据随结果保留。超出客群或客群待核实的候选可查阅原文，正式入池走已核对名单。
- 会话已读与询盘意向（2026-12-19 全渠道对齐批次）：`conversation_messages.read_at` 承载未读语义——INBOUND 落库 NULL（未读）、OUTBOUND 落笔即读；`POST /api/v1/customers/:customerId/messages/mark-read` 团队共享游标幂等打点（任一成员看过即已读，VIEWER 的阅读同样是真实已读事实），前端选中会话即调用并乐观消点。询盘意向为会话级 AI 派生事实：`customer_conversations.inquiry_type/heat/summary/signals/assessed_at` 五字段，`assessInquiry` 网关方法（类型六枚举 RFQ/PRICE_INQUIRY/SAMPLE_REQUEST/ORDER_FOLLOWUP/TECHNICAL_CONSULT/GENERAL，热度三级纪律——有回复不等于高意向，HIGH 需可引用具体采购信号）；staleness 闸门（评估时刻不早于最新 INBOUND 即新鲜）保证不重复花钱，评估失败绝不拖累消息写入主链。自动钩子两处：手工/截图批量导入完成时（生产主导来信路径）与 `mailbox_triage` 扫描到待回复会话时（每轮上限 5 次）；`POST /api/v1/customers/:customerId/inquiry-assess` 供运营强制重估。
- `mailbox_triage` 把已核实渠道的来信并入客户会话。回复草稿记录拟稿所依据的消息，收件箱、询盘和对话可复用当前待审稿。新的入站或已登记的外发会淘汰过期的待审草稿和跟进。企业邮箱回执与站外执行登记共用跟进排期，重复刷新保留现有截止时间，新任务逐会话保存。
- `prepare_rfq` 根据真实询盘评估或读取商机，并准备或复用回复草稿。商机入口向报价构建器传入客户和商机，报价版本固化关联。
- 订单履约基于正式报价、真实订单编号和双方确认依据。调整单项承诺日时保留其他日期，按订单原币显示实收与差额。工作区待办聚合来信、客户跟进以及到期出运、收款和复购。单证可引用登记凭据，分批出运按实际批次核算。经营复盘按币种分别统计期内登记订单金额与实际到账。凭据编号字段为外部单证号（TT 水单/提单）手填，沟通记录类引用由 `GET /api/v1/companies/:companyId/trade-orders/evidence-candidates?customerId=` 供给该客户最近 12 条真实往来（摘要去换行截断 60 字符）下拉选取——证据指针可回溯到系统内原件，杜绝凭空虚构引用（2026-12-23）。
- `autopilot_cycle` 是 B2B 外贸全自动托管总控工作流，统筹收信意图路由（退订 / 硬退信熔断 / 休假延后 / 转介建联 / 常规要目录 / RFQ 询盘）、商业联系人补全（Apollo + Hunter）与高置信买家自动入池核验、多步开发序列（D0/D4/D10/D21）及每日离屏战报推送（企微/飞书/钉钉/ntfy/邮件）。自治采用 L0–L3 四级（BE-06 统一词汇）：`L0_ADVISORY` 仅建议（巡检照跑分析，草稿与审批项落库被抑制，建议只在战报呈现）/ `L1_DRAFT_REVIEW` 草稿待审（默认，冷启先人审后发）/ `L2_WHITELIST_AUTO` 白名单内自动发送（国家白名单为空即全转人工的安全默认）/ `L3_FULL_AUTO` 全自动（红线仍拦截，启用须租户管理员显式授权并落 `fullAutoAuthorizedAt` 审计）。自动放行门槛：首发冷 outreach 须勘探匹配分 ≥84（`AUTO_RELEASE_MATCH_SCORE`，跟进序列与回复不受此闸——客户关系已建立）；SKU 白名单一经配置即跨级别硬边界。旧 `SUPERVISED_BATCH/FULL_AUTOPILOT` 二级输入经 `legacyModeToLevel` 读取兼容映射，新写入只落 `autonomyLevel`。两级急停：单任务级即 `POST /api/v1/tasks/:runId/cancel`；全租户级 `POST/DELETE /api/v1/emergency-stop`——engaged 期间托管巡检入口止步、`dispatchApprovalDraft` 硬阻断一切外发（含人工批示执行），在途任务全部取消并出具回执，engage/lift 均留审计（`tenant_emergency_stop` 表），解除须管理员。配套通用 SMTP/IMAP 邮箱连接（含 MIME 附件、买家当地时间工作时段调度）、企业基础价目表（RFQ 确定性 BigInt 报价试算）、正式 PDF 贸易单证导出以及一屏式《企业托管档案确认单》（`POST /profile/quick-confirm`）。

发信基础设施参数对齐文档 4.3 定版（BE-05）：新邮箱 14 天渐进预热（5 → 15 → 30 → 满额，`effectiveDailySendCap`）；发送间隔 45–210 秒均匀随机（`randomSendIntervalSec`，`minSendIntervalSec` 仅保留 0=禁用开关语义）；滚动 50 封双层退信熔断——3% 预警（`circuitWarnReason` 上屏不停发）、5% 停发该箱，样本 <10 不判，用户可配置更严阈值但不能放宽 5% 上限；单箱每小时 ≤12 封、同域每小时 ≤2 封（跨全部发件箱汇总），数据基础为逐封发信明细环形缓冲（`recentSends` 容量 50，退信按收件人回标原始外发并记原因）。SMTP 连通测试填入即测——body 携带完整连接参数时直测未保存配置不落库，空 body 回退测已存配置。收发分离副域名为部署层事项（发件箱可用任意子域名地址配置，DNS 层面 SPF/DKIM/DMARC 体检已覆盖），不构成本端代码缺口。

**执行平面统一纪律（BE-00，2026-12-19 起）**：所有分钟级长任务一律经 durable 执行承载，严禁会话内或 HTTP 请求内同步内联执行——原三处绕行平面（UI「立即巡检」同步端点、`autopilot_run_cycle` 会话工具内联执行、`frontier_explore_next` 会话内联勘探）已分别转为 `autopilot_cycle_once` 与 `frontier_explore_round` 持久化工作流：启动即得任务身份、进度卡可见、取消可传导。具体语义：

- 手动巡检（UI run-once 端点与 `autopilot_run_cycle` 工具共用 `autopilot_cycle_once`）经 Postgres 会话级咨询锁互斥，同一企业同一时刻只执行一轮，抢锁失败如实跳过而非叠加；幂等键按分钟桶防连击。完成后在同一 durable 步骤内向主对话 system_announce 如实汇报（汇报与副作用同步骤，取消无法抑制汇报）。
- 全球勘探三条独立内联路径（`frontier_explore_next` 工具、`prepare_market_buyers` 组合路径、REST `/discovery/frontier/explore` 端点）统一进 `frontier_explore_round`；第四条路径——托管巡检内的低水位自动补池——本就在 durable 步骤内执行，改为透传同一 `shouldAbort` 探针获得中途取消能力。工作流内调勘探轮时传 `shouldAbort` 探针：取消命中即在**最终落库前**中止，已研判候选全部丢弃、候选池零写入（勘探轮唯一业务写操作集中在末尾一次落库）；完成或中止都在同步骤内如实汇报。REST 端点转为立即返回任务身份，前端按图谱轮次轮询感知完成。
- 托管巡检周期（`autopilot_cycle` 守护与单轮共用同一实现）在各阶段边界与内嵌勘探调用中主动探测 `ctx.isCancelled()`——取消命中即带已完成部分的如实汇总提前返回，后续阶段（含发信/入池写操作）不再执行。`WorkflowContext.isCancelled()` 是长步骤内部的主动探测点；跨进程取消仍以步骤边界为准。
- 取消只停止当前执行实例，不等于停用托管：托管看门狗在 `enabled=true` 时仍会拉起新一轮——这是有意语义（取消 ≠ 停用），停用须走 `autopilot_configure`。

**入池纪律（BE-00+BE-04，2026-12-19 起）**：自动入池机器的三道确定性约束，全部在巡检汇总中如实注明而非静默：

- `run-once enabled 闸`：从未启用或已停用托管的企业，手动巡检不得按 schema 默认值执行自动入池（`autoEnrichAndImport` schema 默认 true 是 12-18 事故的直接根因——无闸手动巡检 + 默认开启 = 16 家静默入池）。闸门只约束当轮本地副本，不改写持久化策略。低水位自动补池与主入池闸同开同关（旁路已堵）。
- `回复结构定版`（FE-01④，生成侧约束）：system prompt 专段约定汇报类回复三段式——结论（含优先级提炼）→依据（编号 [1][2][3] 列点、markdown 链接出处可点开溯源、无出处断言不写入）→待拍板（无则省略）；简单问答豁免。任务引用带短号（runId 前 8 位），WorkflowProgress 进度卡同步显示短号供肉眼对照。所有面向用户的汇报文本均经大脑生成故约束全覆盖；系统模板通知（announce）是简报非汇报，不适用。模型遵守度只能生产观察——prompt 钉子测试保证约束措辞不被破坏。
- `托管审批面计数完整性`（拍板漏报修复）：对话/批量路径生成的 DRAFT 草稿不进托管 approvals 队列即在计数与列表双端泄漏。`getAutopilotDashboard` 投影合并——`listCompanyPendingReviewDrafts` 公司级裸草稿合成同形 pseudo 审批项（id `conv-draft-*`）并入 pendingApprovals，前端零改动；覆盖判定含全部审批行（含已否决）——被否决草稿不得借道复活。测试 approval-naked-draft-merge 锁死合并/不重复/不复活三规约。
  决策语义（P1 死按钮修复）：`decideAutopilotApprovals` 对 `conv-draft-*` 走专用分支——批准=草稿 DRAFT→REVIEWED（内容批复核可，脱离待审面，人工到沟通中心复制发送后登记），驳回=DRAFT→SUPERSEDED 并复用驳回经验沉淀。**刻意不持久化为 APPROVED 审批项**：APPROVED 会被托管巡检阶段 2.5 自动补发，与人工复制路径构成双重发送；人工发起草稿的批准约束与沟通中心编辑器同口径（停联/排除即拒绝并如实反馈原因），机器闸（销售路由/VERIFIED 渠道要求）只约束无人值守发送，不过度约束人工路径。响应透出 `manualCopyCount` 供前端给出「请到沟通中心复制发送」精确指引；全零结果（并发竞态/状态已变）有明示反馈而非静默。行为锁：批准状态机+驳回沉淀+排除拒绝+重复决策竞态四案。
- `中央任务清单`（`routes/tasks.ts`，BE-09）：`GET /api/v1/tasks` 把 durable 后台任务投影为租户级统一视图（中文标签唯一出处 `workflows/workflow-labels.ts`），`POST /api/v1/tasks/:runId/cancel` 取消（先验租户归属——runner.cancelRun 本身不校验）。WorkflowRunner 接口有 `listRuns`（durable/memory 双实现同形状）。Monitor 面板 TaskList 真实任务区在前、能力语义卡在后；重试仍按设计绑定原对话线程（进度卡回灌需要线程上下文），中央清单不提供跨线程重试。
  深化三件套：① `GET /api/v1/tasks/:runId` 任务分解详情——步骤序列/状态/尝试次数/错误（durable 引擎原生透出 RunStepInfo，memory 执行器由完成序列合成，内部 `__durable:` 步骤过滤）；② 死信标注——error 含「重试次数耗尽」的失败标记 deadLetter（自动机制已放弃、须人工介入），投影 counts 计数，前端置顶红色警示条+徽标；③ escalation 告警（`workflows/escalation.ts`）——订阅 run.failed 事件，**无 threadId 归属的后台任务**（daemon 守护/REST 触发）失败经 announce 投递企业主对话（dedupeKey `escalation-failed-{runId}` 幂等）；有 threadId 的由完成回灌覆盖不重复播报。刻意不做：大脑 agent 多步循环不进中央清单——tool_call/tool_result 已作为线程事件持久化在对话内可见，其非任务实体。④ 护栏分类——投影按 error 文本签名识别业务护栏失败（409 族如「客户已有沟通记录」反骚扰拦截，引擎只持久化 message 故签名匹配是务实路径），透出 `failureKind: guardrail`；前端以中性「已拦截」替代红色「失败」并剥离重试前缀——守卫性拒绝是系统在做对的事，不得误标为故障。等待人工（waiting）任务呈现为「等待人工处理」而非「已进行」，避免卡死读感。
- `客户池统一计数口径`（`customer-counting.ts`，BE-13 指标字典种子）：任何回答「客户池有多少客户」的数字必须走同一规则——排除 DISQUALIFIED 与演练客户（`isCountableCustomer`）；演练判定三重标记合一（sourceType EXERCISE / dataStatus CURATED_DEMO / .invalid 占位域名），全仓演练判定只允许这一个出处（autopilot、buyer-intelligence、workbench 快照标记均已收口）。适用面：大脑简报 counts.customers、CRM 汇总条、工作台概览工具、Brain Pulse 卡。列表分页 total 与按状态分布分解不属于池规模计数，不适用本口径；DISQUALIFIED 与演练客户仍在列表可见并带标识。
- `入池质量闸`（`intake-quality.ts`）：域名字符串/品类描述短语等 AI 提取噪声永远不具备入池资格——高精确度机械规则（宁漏勿冤），占位域名/邮箱按真实生成器模式（`.invalid`/`.example`）拦截，演练（EXERCISE）来源按用户决策豁免。`promoteFrontierPoolProspect` 为最后防线（422 如实拒绝），托管三处自动入池点先行评估并计数汇报。拦截不计入待入池水位，避免噪声压制低水位触发线。
- `范围约束强制执行`：用户对话中明示的「不要入池」类约束经记忆抽取沉淀后，执行层确定性尊重（`detectAutoImportConstraint`，时间新近优先——许可覆盖禁止），命中即当轮强制关闭自动入池并引用规则原文告知。不再只是 prompt 软影响。
- `批次血缘`：自动入池带结构化批次标记入 `profile.researchOrigins`（托管周期批次 `autopilot-cycle:<runId>`、勘探轮次批次 `frontier:<frontierKey>:r<n>`），与 discovery-job 血缘同构；portfolio 端点 `?batch=` 过滤兼容 `jobId`/`batchId` 双键（zod 已放宽非 UUID frontier 键），响应含行级批次投影与池级 `batches` 汇总（标签/客户数/最近入池时间），前端经营看板「更多筛选」有批次下拉、行内徽标区分自动/手动批次。回滚无物理删除路径（10+ 表 FK 级联），只能 DISQUALIFIED 式软逆转+批次反查。

### 6.1 AI-first 作业档案与全球勘探扩展

2026-12 之后，系统在 durable workflow 之外增加一组以 workspace record 持久化的 AI 作业档案。它们不是自由文本备忘录，而是下游 prompt、工具执行、REST 面板和托管策略共同读取的结构化契约：

- `COMPANY_AI_PROFILE`：企业级定位、核心卖点、目标/剔除买方、沟通边界、严禁承诺红线与公开检索词；
- `MARKET_AI_PLAYBOOK`：按「国家 × 产品」维护检索指令、买方角色、准入门槛、触达语种、通道顺序、商务护栏与当地红线；
- `BUYER_AI_BRIEF`：按客户维护作业摘要、切入抓手、绑定产品、单客报价覆盖、客户记忆、人工批注与风险红线；
- `ASSESSMENT_AI_DIRECTIVES`：把外贸能力评估转换为合规闸门、市场导向、付款底线与日发信节流；
- `BUYER_INTELLIGENCE`：按客户沉淀 T1 官方注册/招采、T2 域名与官网、T3 商业数据源、T4 公开新闻的权威核验证据、评分、新鲜度与变更 diff；

  数据源注册表（`listIntelligenceDataSources`，16 项在册）叠加系统级连通实测：接入形态三态（KEY_MISSING/CONFIGURED/VERIFIED）与 tier 权威层级正交——configured 仅是密钥存在性，VERIFIED 要求最近一次实测通过，最近失败压倒历史成功回落 CONFIGURED。`POST /intelligence/sources/:key/probe` 手动触发零成本探针（商业源优先账户/健康检查端点不耗配额，Panjiva/SAM.gov 等无此类端点的用最小化真实请求并标注消耗），结果落 `data_source_health` 系统表（无租户维度）；不做后台定时外呼。能力型源（官网深抓）无固定端点标记 probeSupported=false。设置页矩阵展示三态、限频元数据、最近通过/失败时间与错误摘要。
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

   研判输出证据锚定（确定性校验，非模型自觉）：初筛与官网深核两级研判被要求为每条需求依据附 `evidenceQuote`——逐字摘自 AI 实际所见的输入材料（初筛为检索摘要切片，深核为官网正文摘录）。`evidence-anchor.ts` 用归一化子串匹配确定性校验：quote 无法在对应材料中锚定即丢弃该条需求依据（保留其余研判字段），绝不让任何语种片段冒充需求依据；候选明细与雪球切片展示不再回退用原始摘要冒充 AI 依据。前端按研判阶段（检索摘要研判/官网正文核实）分区标注并展示锚定引用块。
7. 买家权威情报刷新按 VIP/ACTIVE/DORMANT 分层保鲜；注销风险、域名失联、新招标等高价值变更可进入主对话播报，但不自动绕过触达审批；
8. 全球目标市场组合是目标市场的当前权威口径，需与旧 `TARGET_MARKET`、分国打法、AI 选国推荐、勘探图谱和 Autopilot 巡检保持一致。

## 7. packages/domain —— 业务逻辑移植清单（语义必须 1:1）

从 `系统文件/apps/api/dist/src` 移植为 TS 纯逻辑 + zod schemas：
1. `domain/trade-core.cjs` → `domain/trade/`：BigInt 有理数报价引擎、Incoterms 2020 规则、币种/保险/费用校验、问题清单生成、快照。**这是最重要的确定性模块，逐行语义保留**，配套测试移植。
2. `domain/account-queue.js`：客户队列（VERIFY/FIRST_TOUCH/REPLY/FOLLOW/OPPORTUNITY/ENGAGED/CLOSED）。
3. `domain/customer-intake.js`：三重去重统一裁决（2026-12-19）——公司名归一化+国家为主键，域名仅在名称兼容（`intakeNamesCompatible`：归一化相等或一方包含另一方）时佐证，绝不单独构成合并依据；域名命中但名称不兼容（集团不同法人共用官网）按独立实体入池并留 `profile.sharedDomainNote` 复核标注。宁可保留疑似重复也不制造不可逆错误合并；collectLeads 刻意不按域名合并的既有决策与此同向。`MEMORY_CHANGED`/`MEMORY_REPLACED` 乐观并发。

4. **核验链最后一公里根治（2026-12-24，Groschopp 零任务死端事故）**：`collectLeads` 线索入池建三项核验任务（COMPANY_REVIEW/CHANNEL_VERIFY+无联系人补 CONTACT_ENRICH），而 `createCustomerIntake` 的五条上游路径（勘探切片/手工录入/陌生来信建档/邮件中心/autopilot）只建客户不建任务——VERIFYING 客户核验面板空荡、发现链抓取的官网邮箱永无「确认归属」入口（Groschopp AG 实况：2 个 UNVERIFIED 官网邮箱+0 任务，用户无解）。根治三层：①`verificationTaskInputs` 单事实源（customer-intake.ts），双仓储 collectLeads 与 createCustomerIntake 均收敛于此——**任何路径新建的 VERIFYING 客户必带核验清单**（intake 哲学「入池即建补全任务」的实现对齐）；②迁移 `20261285` 按类型守卫回填存量零任务客户（同类型任务任何状态已存在即跳过，已结案工作绝不复活，可重复执行）；③核验端点增发 `unverifiedChannels`（非 WEBSITE 的 UNVERIFIED 渠道+sourceUrl），核验面板据此刻渲染「确认归属」一键按钮——复用 register-channel 既有幂等升格链（`ON CONFLICT (tenant,customer,type,address)` 原位升级 UNVERIFIED→OPERATOR_CONFIRMED，已确认不被重扫降格，双仓储契约锁死），用户不再被要求重打系统已知的地址。行为涟漪一并清算：约 13 处测试装配随行为修正补齐核验收尾（assertContact/assertOutreachReady 双门对有任务客户如实拦截）；triage 对 VERIFYING 客户「已收取来信，请先完成客户核验再拟稿」为既有设计语义，本次任务补全与之自洽。

4. **BE-04 入池契约定版立场（2026-12-19）**：对照优化方案 4.1「十九字段不全不入池」的核对裁决——文档原案与系统刻意的「先入池后补全」哲学正面冲突（入池即建补全任务、来信认领仅凭一邮箱即可建档），不予照搬。分层契约的实际落地形态：入池最低契约=legalName+countryCode zod 强制+`assessIntakeQuality` 噪声闸（422 `INTAKE_QUALITY_REJECTED` 带原因码）；触达前契约=L1 默认级审批流+通道核验前置，未经核验的联系方式不进自动外发。评分体系沿用现有 fitScore/intentScore/reachabilityScore 三维（承载文档五段评分同义信息），不另立百分制细则。占位黑名单按核对报告结论处理——文档字面模式（`+700000xxx`、`doe-jane@`）与演示生成器实际输出不匹配，照抄会漏拦，故以噪声闸的实际生效模式为准。

5. **BE-08 社媒发布链（2026-12-19 落地）**：`social_accounts`+`social_posts` 两表；账号令牌 AES-256-GCM 加密落库（密钥回退链 SOCIAL_TOKEN_ENCRYPTION_KEY→EMAIL_TOKEN_ENCRYPTION_KEY），视图层脱敏永不出网。接入当前仅开放 MANUAL_TOKEN 路径（Facebook 主页/LinkedIn 组织页）——填入即测，真实外呼验证通过才落库；Zernio 聚合/官方应用直连在模型登记占位但诚实拒绝，不伪造成功。发布链状态机 DRAFT→REVIEWED→SCHEDULED→PUBLISHING→PUBLISHED/FAILED/CANCELLED 由 `social/publish-chain.ts` 确定性推进；**发前必审是硬约束**（DRAFT 无法直达排期/发布，409）。跨时区排期前端本地时间转 UTC 存储、展示如实标注时区。发布守护每 60 秒扫描到期 SCHEDULED 帖（PG 模式），复用同一执行咽喉；瞬态失败（限流/5xx/网络）如实标注「可重试」，权限类失败回标账号 ERROR。内容工坊 REVIEWED/EXPORTED 项目（FB/LI 平台）可一键带入拟稿区——「导出只是打标记」的断点自此接通真实发布管。**诚实边界**：无真实令牌时平台 API 形态无法端到端验证（填入即测即真实验证）。
切片二（同日落地）：`social_post_metrics` 帖级洞察快照+`social_comments` 评论回流——同步为手动触发（`POST social-sync`），评论按平台帖号+评论号幂等去重；**未认领评论不自动并户**（对齐邮件中心未归属来信纪律），人工认领仅可关联既有客户（社媒显示名不足以支撑自动建档），认领后评论作 INBOUND 消息入客户会话（渠道类型随平台、UNVERIFIED），沟通中心可见可跟进。LinkedIn 组织页洞察/评论需额外权限申请，能力矩阵如实标注 false。

6. **BE-13 系统自检常驻（2026-12-19）**：`GET system-health` 聚合六面真实状态为待处理项——租户急停（CRITICAL）、死信任务（与任务清单投影同口径：FAILED+「重试次数耗尽」）、邮箱连接 ERROR、社媒账号非 ACTIVE、数据源最近实测失败（BE-02 健康记录）、DeepSeek 网关余额低位（真实 `/user/balance` API，10 分钟缓存、8 秒超时保护、失败不穿透）。每项带严重级+处置指引，前端设置页「系统自检」页签纯呈现不做本地推断。计数口径统一（`customer-counting.ts`）与发信上限单点化已分别在前序与 BE-05 收口。
4. `domain/trade-intelligence.js`：UN Comtrade 拉取/缓存/限流/基线 HS854610。
5. `domain/integration-directory.js`：集成目录。
6. `domain/market-scope.js`、`domain/research-origin.js`。
7. `model/*-schema.js` 全部 zod schema 移植（profile/market/outreach/conversation/follow-up/opportunity/review/content/screenshot）。
8. `model/` 三个 gateway + `model-provider-error.js` + `openai` 中文提示词（**提示词原文照搬**，仅 TS 化）。
9. `source/document-parser`（pdfjs/mammoth/fflate/fast-xml-parser，50 万字符上限）、`source/website-fetcher`（SSRF 防护原样）、`source/content-extractor`。
10. ~~`billing/plans.js` + `entitlements.js`：TRIAL/STARTER/GROWTH/SCALE 配额~~——已随双轨归口整体退役（2026-12-19），余额制为唯一计量计费事实源。
11. `demo/anbo-demo`：安玻种子数据幂等填充（数量断言测试移植）。
12. 状态机：首次触达 `DRAFT→REVIEWED→COPIED→EXECUTED`、会话回复同构、草稿过期规则、商机门槛（eligible 才能建）、报价不可变版本+咨询锁+幂等键。

7. **BE-10 能力治理与模型网关（2026-12-19 落地）**：
   - **对称降级扩面**：`HybridModelGateway` 双车道（情报 OpenAI 主 / 执行 DeepSeek 主）各自带次选——主供应商故障（`shouldTriggerProviderFallback`：额度耗尽/鉴权失效/限流/5xx/超时/断网）自动降级次选并冷却 10 分钟，恢复自动切回。请求逻辑错误（invalid_request）与输出解析失败（invalid_output）**不降级**——换供应商同样失败或掩盖模型行为问题。此前「仅额度耗尽才降级、其余直接抛出」的旧契约刻意迭代：遮蔽问题改由台账+自检呈现承担，可用性优先（验收标准「断开主模型：降级生效且时间线留痕」）。主对话（FallbackChatProvider `widenedChatShouldFallback` 注入）与资料解析（FallbackSourceContentExtractor，音视频转写除外——DeepSeek 无转写能力不虚假降级）同语义。
   - **降级事件台账**（`model_fallback_events` 系统表，`model/fallback-events.ts` 双实现）：三条链路的降级/恢复全部落库——此前仅 pino 日志重启即失。活跃降级在 system-health 聚合为 WARNING 项（第 7 检查面）。
   - **槽位登记簿**（`GET model-slots`）：文档七槽位（找客/背调/触达/深挖/多模态/翻译/兜底）+内容生成+主对话如实增补；系统真实拓扑是**车道结构**（情报/执行/多模态/主对话四车道），槽位是能力分组呈现层，每能力标注实际承载车道——不虚构「逐槽位独立配置」的假象。登记内容全部从装配事实推导（env+实例 getStatus），与运行时同源无漂移；前端设置页「模型与能力」页签呈现。
   - **能力上限登记**：机制本存在（步数上限/超时/压缩/重试耗尽死信），BE-10 聚合作呈现事实源（`deriveCapabilityLimits`），逐车道列出限值与执行口径；外发另受审批链硬约束——任何未过审批的触达不出系统。
   - **余额主动预警**（`model/balance-watch.ts`）：每 6 小时真实探测 DeepSeek 余额（共享缓存，成本可忽略），低位经 announce 升级主对话（按日 dedupeKey 幂等）——被动面板之外的主动告警。OpenAI 无公开余额接口，其余额耗尽经降级事件链呈现，不假装覆盖。
   - **单价登记簿**（`model_price_book` 表）：按供应商+模型登记输入/输出单价（每百万 tokens），PUT 需管理员；BE-12 计量计费以本表折算成本。审计纪律（2026-12-24 实弹修复）：`appendAudit` 调用点**严禁 `.catch` 吞错**——审计失败必须响亮抛出，且 `entityId` 受 `audit_events.entity_id` uuid 列型约束，非 uuid 自然键只能入 before/after 载荷（修复前两者叠加致单价登记审计自建成功能零落痕而不自知；memory 仓储不做类型校验，此类缺陷只有 pg 实弹能暴露——单价簿行级 uuid 已透出 `ModelPriceEntry.id` 供锚定）。

8. **BE-11 知识库管线缝隙修复（2026-12-19）**——核对报告裁定「无核准即引用」不属实（核准链是系统级纵深主链），真缝隙修复如下：
   - **三条窄路**：①`enterprise_search_sources` 检索摘要行携带「尚未核准不能作为对外承诺」警示（transcript 压缩后仍存活，此前只在 output.usage 字段）；②契约身份行（aiIdentity 主营陈述）只由 `confirmed`（已核准且证据锚定）产品构成——pending 产品不再混入身份陈述；③基线沟通边界未经人工修订锁定时在 AI 作业契约中逐条标注 `[沟通边界·待核准]`（仅作收紧性参考），人工修订后转正。
   - **解析 warnings 落库**：`source_documents.parse_warnings` 列——截断/降级解析/内容不足等解析期警示此前只在上传响应与审计日志出现，源头记录无痕，人工核准无法知情；文件/URL/批量摄取三路径全部接线。
   - **跨档案冲突自动列出**（`db/fact-conflicts.ts`）：factKey 槽位机制为桥——同（产品, factKey）槽位存活事实分歧文本即冲突，分两级（APPROVED_DIVERGED 与已核准冲突最重 / PENDING_DIVERGED 资料互矛盾），workspace 载荷 `factConflicts` 透出，档案确认单顶部红区列出。阻断侧天生成立（核准链：未核准事实不进对外引用），本项补齐「列出」另一半。
   - **向量化与混合重排——决策记录：延期**。文档改法①（Qwen3 Embedding+Reranker）针对检索质量；当前检索面是单企业数十份内部资料的 chunk 级关键词匹配，语料规模下向量化的边际收益不抵其成本（新增 embedding 供应商依赖+pgvector 基建+重排管线三项未验证基础设施）。验收标准两条（错误产品类型标出且不引用/冲突字段阻断并列队）均由冲突检测+核准链覆盖，不依赖向量化。语料规模增长或跨企业检索出现时再评估。

9. **BE-12 余额制计量计费（2026-12-19，用户拍板：余额制充值扣减）**——三表一体+五级接线：
   - **存储**（`metering_events`/`tenant_balances`/`balance_transactions`，`model/metering.ts` 双实现）：计量事件按租户/任务/能力三级归属；扣减+事件+台账单事务落库。**余额允许为负**——并发窗口的微小超扣如实呈现（对齐云计费惯例），预检闸才是限额手段；绝不产生「已调用无计量事件」的幽灵消耗。金额一律「分」整数，无浮点货币。
   - **采集**（`packages/shared/model-usage.ts` 模块级钩子+ALS）：harness/domain 不依赖 server，故 `setModelBillingHooks` 注册解耦。三个供应商边界全部接线——`OpenAiCompatibleChatProvider.chat`（主对话+工具调用）、`OpenAiModelGateway.postResponses/chat`（结构化能力）、`OpenAISourceContentExtractor`（资料解析，转写仅预检——按分钟计费无 token usage 如实缺省）。usage 取自供应商真实响应字段，缺失如实零值不编造；`emitModelUsage` 实现异常不外溢——**计量失败永不击沉业务调用**。
   - **上下文归属**（AsyncLocalStorage 三层叠加）：①认证 preHandler `enterMeteringContext` 建立租户基线（路由级 AI 调用如邮件翻译由此覆盖，能力名 `http-request`）；②工作流注册前 `wrapWorkflowForMetering` 包裹——能力名=工作流名、任务 runId 归属；③主对话 `instrumentRunLoop`（harness 通用插桩点）——run→thread 链解析租户，崩溃恢复路径同样覆盖。嵌套上下文子级覆盖能力名但保留父级租户。
   - **调用前拦截**（enforcement 语义）：`BILLING_ENFORCEMENT_ENABLED` 开+余额 ≤ 0 → 402 `INSUFFICIENT_BALANCE`（中文用户消息）；关则仅计量不拦截。**上线次序纪律**：先部署（计量空转积累事实）→ 管理员登记单价（模型与能力页签）→ 充值 → 最后开 enforcement——直接开闸会瞬间冻结全部 AI 能力。
   - **成本折算**：`model_price_book` 按供应商+模型前缀命中，输入/输出分段计价；**无单价登记成本如实记 0**——计量事件仍有 tokens 事实，账单不虚构金额。
   - **端点**：`GET /billing`（余额+30 天按能力分布+事件+台账）、`POST /billing/recharge`（OWNER/ADMIN、note 必填留痕）、`GET /billing/export`（CSV 含合计行）。前端设置页「计量计费」页签——负余额红标「透支」态。
   - **充值闸（2026-12-20 安全终审整改）**：`POST /billing/recharge` **正向金额仅限平台操作员**（assertPlatformOperator 名册闸）——开放注册下"注册即自助无限充值"等于无限烧真实 OpenAI/DeepSeek 额度；负向调减仍为租户 OWNER/ADMIN 自助（只减损己方余额）。运营入账正道：`POST /platform/tenants/:tenantId/recharge`（平台后台、操作员专属、appendAudit 留痕、幂等键防双击）——线下收款/对公转账确认后由操作员入账。

10. **BE-09 深化余项收尾（2026-12-19）**——核对报告认定的两件真缺口闭环：
   - **任务号点开溯源**：assistant 文本中的任务短号（「任务 dc1765a8」runId 前 8 位，prompt 层既有约定）在 Markdown inline 渲染层拦截为可点击引用——点击滚动定位到 `conversation-task-workflow-<runId>` 锚点（前缀匹配）并高亮闪烁；未命中锚点（任务卡不在当前流）时按钮呈现 miss 红闪反馈而非静默。生成侧约束（系统 prompt 带短号）+锚点基板此前已就位，本项接通最后一环。
   - **死信人工处置**：`POST system-health/deadletter/dismiss`（写角色+备注必填）——12-18 事故期遗留等历史死信数据已清理、记录无行动价值，但盲目 SQL 删除毁损审计；处置以 workspace 记录 `deadletter-dismiss:<runId>`+审计日志双留痕，自检死信面排除已处置项而**运行记录保留可查**（dismiss 非删除）。自检死信项逐条带出 runId/工作流/错误摘录，面板逐条「忽略此死信」按钮。其余验收项（指令必生成任务/重试死信/进度推送/巡检同系统/escalation 求助）经前序迭代已闭环。

## 8. apps/server —— Fastify 控制面

- 装配：`main.ts` → env(zod) → Postgres pool + migrate(sha256) → repository → modelGateway(fake/openai/deepseek/hybrid) → durable worker + harness → Fastify 路由。
- **REST API 两类**：
  1. 会话 API（第 5.2 节全部）——核心。
  2. 确定性 API（配置与强规则场景，保持旧语义）：auth/login/register、tenant/members、integrations、email-connections、mail-center（邮箱状态/同步/翻译/AI 拟稿/附件发信/序列暂停/发件人认领）、quotations（server-authoritative 校验、版本）、trade-documents（含 PDF 下载与附件预览——预览不落单证记录，渲染内容与发送件同源）、billing（余额视图/充值/导出，写操作 OWNER/ADMIN）、audit-events、workspace/open（聚合快照，供上下文装配与独立界面）。
- **Agent 工具集 v1**（harness 注册，名字固定）：
  读：`workspace_get_overview`、`customer_list`、`customer_get_detail`、`customer_get_queue`、`conversation_get`、`followup_list`、`opportunity_list`、`market_get_latest`、`discovery_get_latest`、`profile_get`、`claims_list`、`quote_list`、`trade_document_list`、`review_get_latest`、`content_list`、`integration_list`、`billing_get_summary`
  写（需审批）：`profile_start_analysis`、`market_start_research`、`discovery_start`、`lead_import_to_workbench`、`outreach_generate_draft`、`outreach_mark_copied`、`reply_generate_draft`、`followup_refresh`、`opportunity_assess`、`opportunity_create`、`review_generate`、`content_generate`、`claim_decide`、`customer_update_memory`、`quote_create_or_update`、`trade_document_create`
  自动化：`prepare_market_buyers`、`sync_company_inbox`、`prepare_customer_rfq`、`trade_orders_list`、`trade_order_register`、`trade_order_update`、`autopilot_get_status`、`autopilot_configure`、`autopilot_run_cycle`、`autopilot_decide_approvals`、`profile_quick_confirm`、`price_catalog_list`、`price_catalog_upsert`。
  外部（需审批）：`send_reviewed_email` 发送与预览一致的已复核草稿；`quote_send_email` 将正式报价单/PI PDF 作为附件发往买家；`email_send` 在可用 SMTP 企业邮箱下真实发送，未配置邮箱时仅记录审批与审计。

  v1 之后新增的代表性工具包括：`present_interactive_ui`（受控动态 UI）、`company_profile_contract_get/update`、`product_spec_compile/update`、`market_playbook_get/update`、`buyer_brief_get/update`、`assessment_directives_get/update`、`customer_intelligence_get/refresh`、`global_buyer_discovery_scan`、`frontier_explore_next`、`frontier_prospect_action`、`global_market_portfolio_manage`、`ai_demand_recommend_markets`。权威清单以 `createServerTools()` 注册结果为准，任何新增写/外部工具都必须保持风险分级、审批和审计语义。
- 工具 execute 内部：read 直接查 repository；write 类**启动对应 durable workflow**（幂等键防重）或执行确定性领域操作。
- 审批映射：审批通过 → signal workflow 继续 / 执行操作；拒绝 → 原因反馈 agent。
- SSE 用 Fastify raw reply，心跳 15s，断线客户端 `Last-Event-ID` 续传（可选 v1.1）。

### 8.1 工作台适配层及执行边界

- `GET /api/v1/companies/:companyId/workbench` 由服务端校验企业所属租户，提供资料摘要、非敏感且有效的核准事实、客户与渠道、每个会话最近一条消息摘要、报价与订单、按线索 ID 去重后排除已拒绝的最新检索结果及候选池。leadTotal 来自完整匹配集，首批 100 条，获客页用 workbench/leads?offset= 继续读取，每屏 30 条。候选池与检索结果相加表示线索条数，可能包含同一企业的不同来源。审批和执行状态来自托管接口，不用前端计时器模拟。
- `POST /api/v1/companies/:companyId/customers/import` 与 Harness 的 `customer_import` 共用校验和导入事务。默认预览，单次 1 至 500 行。历史阶段只作新客户分类，备注中的明确停联同步联系策略，重复导入不能自行解除。核验、联系人和订单单独管理。可选 customers/import-suggestions 每批至多 25 条备注，模型不调用工具，按行号、原句、成交依据校验。模型失败时沿用规则建议。
- `GET / PUT /api/v1/companies/:companyId/whatsapp-accounts` 基于企业集成记录管理多个业务号，管理权限方可登记。登记不授予发送权限。社媒草稿沿用批量拟稿与人工复核、复制、站外发送登记动作。
- 邮件中心复用已复核邮件投递。正式报价等直接投递使用 `DISPATCH` 记录和版本占位，通道结果不明时保留记录防止重发。MX 和公开地址不足以确认收件人。陌生询盘和同域来信保留实际发件地址，等待人工核对。IMAP 回复进入反馈和跟进策略。
- WhatsApp 官方通道通过服务端 WHATSAPP_CLOUD_CONFIG 启用。迁移 20261237 新增消息来源。webhooks/whatsapp 对原始字节验签并按 WABA 与号码 ID 定位租户、企业和审计成员。来信匹配唯一已确认渠道，未匹配记录、来源摘要、发送占位及回执复用 DISPATCH。仅对最新官方来信在 24 小时内经逐条确认按原号回复，加入停联、反馈和跟进判断。见 [接入与验收](WHATSAPP_CLOUD.md)。
- **计量计费双轨归口（2026-12-19）**：余额制为唯一计量计费事实源，旧配额骨架（consumeQuota/USAGE_LIMIT_EXCEEDED/套餐配额/订阅订单）**整体退役**。背景：BE-12 开闸后旧 TRIAL 配额（200 AI 动作/周期）成为实弹，与余额制构成双重闸+对 AI 动作双重计费（配额次数+token 成本），且 `usage_counters` 生产零行证明其从未承载真实约束。切除面：5 处路由/工具扣减点+12 个工作流 consume-quota 步骤、域层 plans/entitlements 模块、仓储六方法（ensureTrialSubscription/getActiveSubscription/getUsageCounters/consumeUsage/createBillingOrder/listBillingOrders）、`/billing/plans`+`/billing/orders`+`/billing/summary` 端点（无任何前端消费的死虚构）、设置页旧配额账单视图（「计量计费」页签为唯一账单视图）。AI 工具 `billing_get_summary` 重写为余额/30 天消耗/按能力聚合的真实数据。subscriptions/usage_counters/billing_orders 三表保留 schema（迁移只增不减）但**停止一切读写**，为历史遗留。试用语义由余额种子承载；memberLimit 从未有强制点（纯展示）随套餐一并退役。
- **BE-07 模板消息（2026-12-19，合规主动触达唯一官方路径）**：模板 Meta 侧创建审批，系统镜像同步（`POST templates/sync`，变量数从 BODY 占位符推导）+受控发送（`POST :customerId/send-template`）。守卫分层：冷启动 assertContact outreach 全链/持续会话 reply 链/演练硬阻断；逐条人工确认（confirmed 字面量）+内容寻址防重（同人同模板同变量=同一意图，刻意重发完全相同内容被拦截——摩擦是设计意图）；发送落会话（变量渲染后文本）+审计+被动健康信号。**群发刻意不建**——批量模板是垃圾信息向量，与合规拍板冲突；模板费用 Meta 侧计收不扣租户余额（费用主体如实分离）。
- **多维交叉审查加固轮（2026-12-20，六代理 findings 修复）**：
  - 模板链深水区（A1）：canonical 渲染器 `renderWhatsAppTemplateBody` 立法（shared 包前后端同源）——单遍正则+函数式替换，根治 $ 替换串腐蚀与递归 {{n}} 替换腐蚀（变量值含字面占位符/$符号时预览与实发失真）；`whatsAppTemplateParamViolation` 拒绝换行/制表/4+空格/控制/零宽字符，前端输入即时预检与后端 422 同源。发送速率帽（小时 40 条/日 120 条业务号级+同客户 20 小时冷却）+sync/probe 冷却（各 5 分钟防抖滥用+进程内单飞）+命名参数模板识别拒收（WA_TEMPLATE_UNSUPPORTED，mirror 带 unsupportedReason 投影）+跨客户号码歧义核验（同号码多客户 409 不猜）+防重键含渲染正文（模板编辑后同名同变量不再误拦）。
  - 计费加固（A2）：metering_events 加 duration_seconds+model_price_book 加 price_per_minute（迁移 20261266）——音视频转写按时长计量；balance_transactions 幂等键防双击/重试双充值；单价簿 provider 大小写不敏感命中（生产实证抓出的静默零成本缺陷）+单价缓存随登记即时失效+币种白名单+appendAudit 留痕；`TRIAL_DAYS` 安慰剂链整体退役，`NEW_TENANT_CREDIT_CENTS`（默认 5000 分）注册种子余额落账——试用语义由余额承载的唯一事实源延续。
  - 暴露面分层（A3）：model-slots 拓扑脱敏+billing/system-health 写操作 writeRoles 闸前端同源隐藏；公开健康端点脱敏。
  - 通道健康语义修正：UNREACHABLE（网络不确定态）不再覆盖 AUTH_ERROR（鉴权失效事实态）——只有真实 OK 或新 401/403 能翻转鉴权判定，网络抖动不再让掉线告警随机消失；DeepSeek 余额读取 8 秒超时+失败负缓存 1 分钟（故障窗口低角色请求不放大外呼）。
  - 测试基建 flake 根治：frontier 勘探测试环境未注入 dnsResolver 时以空桩替代真实 resolveMx（半桩状态——fetch 已桩 DNS 裸奔——是离线/VPN/全量负载 flake 物质根因）；waitForWorkflow 预算 1.5s→10s 与 testTimeout 20s 对齐（旧预算是测试装置假象非产品超时）。

- **BE-07 通道健康链（2026-12-19 收口）**：官方 Cloud API 无扫码掉线概念，**令牌失效/权限撤销即通道「掉线」等价语义**。双信号检测——主动：`whatsapp-health-watch.ts` 每 6 小时轻量 GET 号码元数据（+「测试连接」端点手动触发）；被动：发送被官方 401/403 拒绝即时落库。健康态（OK/AUTH_ERROR/UNREACHABLE+最近成功/失败时间）以 workspace 记录 `wa-health:<phoneNumberId>` 落库（免迁移），AUTH_ERROR 经 announce 升级主对话（按号按日幂等）+ system-health 聚合 WARNING 面，前端业务号行带状态徽章。UNREACHABLE（网络/5xx）为不确定态不翻转既有机密判定。
- 公开采购读取 TED 投标及申请截止日。单一买方、单一邮箱、产品匹配、日期明确且未过期才可纳入项目咨询资料。标注 PROJECT_ONLY，保留来源和 MX 结果，禁止自动转成可营销渠道。客户抽屉从检索资料及入池时留存的 researchOrigins 汇总采购证据。企业能力摘要只引用可回查的有效、已批准、非敏感事实。
- 手工邮件确认时绑定 expectedFrom，发送时复查该 SMTP 发件号的可用性，托管继续使用发件池。报价按日期读取欧洲央行参考价，保留来源、采纳日所选的基准日期和手工录入。批量下载校验同租户、企业和版本，每包最多 25 份已存单证并审计。
- 精准获客页的 `/discovery?tab=procurement` 复用当前企业的 `/workspace/development`、`/workspace/procurement-watches` 和既有监测任务。按公告展示跟进、标书核对、待补证据、历史四类，支持搜索、分批显示和预填 AI 核对请求。同名客户只供人工核实。筛选和打开详情不启动外部查询。
- TED 按 CPV 层级匹配，区分主采购、分包与附属分类。申请截止、分包差异、框架协议、续约、许可和仅限平台答疑等提示随公告保存。存在待核对条件时继续保留研究依据，不计入可直接跟进项目。查询缓存区分产品、国家、分类和关键词。英国使用 OCDS 买方主体的 details.url，排除采购平台的联络网址。
- 采购监测每轮优先检查临期买方，剩余名额按轮次分配，每轮最多 4 家。可从 TED 和英国公告所列买方网址开始复核，同名异域、跨域重定向、主体全称无法核对时不归属岗位。核实主体后，首页缺少采购人员入口时可读取一次同站 sitemap.xml，最多回读三个子页。启用深度复查时，可从这批页面明确列出的同站链接再读最多两份采购部门或人员目录，仍受原超时约束。站点地图不充当证据。官网目录、历史人员、部门入口和项目邮箱分别标识。近期来信复核使用同一企业、同一客户和已确认邮箱，允许匹配来源的 Zoho 或 IMAP 记录，排除自动回复、退订、退信、引用、仅主题及并列时间冲突。
- 采购监测的历史买方查询支持加拿大 ISED 六位 HS 年度主要进口商名录、英国 HMRC 月度名录，以及按公开 TraderId 和 HS 定向核对。英国定向请求只含编号、时间及税号，企业全名在本地比对。年度记录保留年份、城市、省份和邮编，月份和年份均不参与单笔交易或复购周期计算。
- 美国历史采购补查 SEC EDGAR 的 8-K 企业合同附件。使用英文产品词，最多核对三份 EX-10 附件。仅在正文具备可核对的美国买方、供货方、采购方向、标的、日期和双方签署标记时登记协议。后续披露须在同一申报主体下同时提及双方，作为待核链接。协议和修订均不用于推算下单周期。覆盖依赖披露与合同措辞，不代表全部民营企业或实际交付。
- 读取英国进口名录时分别查询至多三个细分税号，独立记录缺口。官网轮查每轮最多四家，在裁剪看板前从完整候选名单中挑选。进度按租户、企业、报告、市场、产品、税号及买方身份隔离。仅持久化最多 4096 个轮次摘要和 4096 个历史记录摘要，界面及工具仅展示进度。四个指定站点并存时为未指定企业保留一个位置，授权邮箱复核对象另行优先。加拿大无登记号的年度名录仅在同一官方行、法定名称和地址一致时沿用七天内的官网核对结果。
- 具名采购团队可在官网、同域名 MX、近期目录和人员归属一致的前提下，走已有单次邮箱核验审批。技术结果绑定人员、职务、地址和来源，最多沿用 30 天。风险地址不列入核验选项。采购团队成员不自动归为采购负责人，技术结果不替代本人往来、项目权限或联系授权。
- 无需预填买方网址。每轮从当期公开记录选取买方，优先合同和已知域名，轮流检查重复进口商与可查询机构目录的买方。使用公开合同所列网站、ROR 在用机构、Wikidata 现行 P856 与国家交叉核对。仅在开启深度检索且配置搜索服务时，追加公开企业名称与同站人员目录检索。上传资料和授权货运记录的独有名称不作为自动外查输入。搜索结果仅作候选，仍经安全网页读取、主体全称与同域核实。轮查时仅在同报告、市场、产品、登记号及全名相符且没有冲突时，沿用七天内已核实的官网和人员证据，失败复查不回填，原核实日期不顺延。
- 英国 Find a Tender 近两组公开 OCDS 数据按采购项目去重，在本地匹配产品。仅接收单份有效已签合同、唯一供货方、匹配的授标号和明确的签约时间。列出供货方、原币金额和可用的到期日。仅描述中提及时按品类参考。公告分散的关键词不直接指示同一产品。原合同联络方式仅作项目核对，缺官网主体、域名 MX、近期证据或已暂停时隐藏。官网部门采购经理单列于 buyerLink.team，不能提升为负责人、邮箱送达或自动联络凭据。
- 采购监测默认 7 天，可选最长 365 天。正式合同明确的到期日前 90、30、7 天分段复核，过期、未签、用户摘要和仅品类证据不推算。监测只在跨入新阶段或合同期限更新时提示。客户关系复查仅在已核对企业、可复核状态与现有往来约束内生成内部待办。暂停、退订、约定日期优先。未配置持续调度的实例仅能单轮执行。
- `procurement_watch_change` 在 start 时接受可选 `buyerSites`，按报告整组替换，空数组清除。最多四家，指定市场、全称和公开 HTTPS 官网，英国可附 `ukTraderId`。服务业无需 HS 即可查官网。历史买方按同租户客户库与当前报告的真实获客证据补充官网，再选取每市场最多 60 家历史买方。每轮最多复核四家官网，优先指定企业，其余轮换。企业全称、域名、登记号和名录地址冲突时暂缓。独立官网线索可追加展示，供应商申请入口不代表在采。
- `supplyView` 每次读取重新检查客户状态、停联与邮箱回信。历史记录和在期公告按报告、产品、国家、全名及官网域名核对后，才可向公告补充同企业现任采购负责人。通过 `buyerLink` 向工作台和对话工具返回需求依据、具名渠道、核验层级与待办。仅有同域 MX、第三方技术检查、他人来信都不能证明负责人本人可达。`contactable` 要求在期需求或明确询价、同一负责人地址的可信来信及业务适配，不授予发送权限。
- 官网人员目录和部门名片支持姓名与职务的不同排列、姓名括号职务、表格、分行邮件、电话和传真。职位必须明确承担采购领导职责。团队、历史人员、代理人和项目经办分别保留身份边界。不同域名、同一地址对应不同人员、不同地址归属不清时不能用作个人可达依据。
- 采购复查的 verifyEmails 可从在招公告、供应链或历史买方中明确选择最多五个具名工作邮箱。公告以核实企业、当前官网名录和收件域名为前提，审批时及执行前检查当前企业客户归属、停联和退信。用户选择的公告优先进入本轮官网复查。结果仅在公告、主体、姓名、邮箱和原文仍匹配时沿用，最长 30 天。Hunter 处理中的请求在总限时内最多重查两次，采用服务方实际验证日期。泛收、受阻、临时邮箱、证据过期及字段不足都不能判有效。Apollo 名录的 verified 不能独立提升为已核渠道。技术检查不代替近期可信往来，也不能授予本次联系或投标权限。

- 工作台列表和分页读库启用 `perProduct`，按线索 ID 和规范化产品取得最新批次。客户检索默认行为不变。工作台加载各页后用企业名称、所在国家与域名保守归并。同主体的采购依据按产品分开保留，存在不同客户 ID、登记号或演练标记时分列。没有足够标识时保留独立记录。审批和发送仍使用具体客户与原渠道。
- `procurement_buyer_history` 和采购证据页共用 `buyerStage` 和 `buyerNext`。暂停、冲突或过期优先。首联候选要求在期询价、主体和适配核对、具名负责人邮箱通过技术检查、无已知往来。已回复可推进仍要求原有 `contactable`。退信、归属冲突和无效地址不能提升为可用渠道。阶段只影响展示和下步建议。
- 明确点选 AI 研究时，WorkspaceScope 按当前企业、指令文本与时限持有一次性意图。会话页在可运行时消费，刷新或直接载入网址不再次触发。普通预填仍由用户提交。审批、预算和工具权限沿用原有检查。
- 报价模板在七种货物术语之外附加 `SERVICE`。服务范围保存在 `route.origin`，工具参数为 `serviceScope`。核算不计货运和保险，拒绝装箱单。订单复用 `SHIPMENT` 记录交付凭据，服务订单带 `service` 标记，工作台的货物出运统计排除它。旧订单没有标记时沿用货物语义。
- **联络节奏闸两相位分离（2026-12-22，死锁复盘修复）**：`assertContact` 增 `phase` 参数——`preparation`（拟稿/复核预备，豁免培育期 nextActionAt 闸）与 `execution`（复制/登记/外发等真实联络点，全闸保持）。根因：培育期闸原意是节奏管教「何时联络客户」，但被拟稿/复核路径调用时错杀**不联络客户的内部准备动作**——与证据锚定纪律合成死锁（复核因依据过期被拒→重拟因培育期被拦→永久悬挂无出口，仿真测试 Java Grid EPC 现场实证）。语义边界：预备动作的产物仍须过执行闸才能触达客户，节奏管教在真实联络点毫发无损；NEEDS_REPLY 豁免两相位保持（买家主动来信待复不受外发节奏限制）。前端配套：`DRAFT_EVIDENCE_CHANGED` 错误动作化——复核面弹出「重新拟稿」直动按钮（带客户名精确指路），替代纯文字指引的三轮隐藏关卡。
- **AI 供应链可观测性加固（2026-12-22，余额耗尽事故复盘）**：①`FallbackChatProvider` 主备双灭追踪——备用供应商本身额度耗尽时落 `fallbackExhausted` 信号（成功即自动清除），system-health 据以呈报 CRITICAL「AI 主备供应商均不可用」且不再粉饰「备用维持服务」（双灭时降级 WARNING 让位）；②系统健康工作面横幅——健康面原只埋在设置页自检 tab，余额低位告警存在数日用户零感知（事故实证），现 CRITICAL/WARNING 聚合前置到工作区顶栏下方（红/琥珀分级，点击直达自检面处置，60 秒轮询）；③`assertContact` readiness 闸语义修正——NURTURING 归入可触达核验后状态（与 buyer-feedback-learning/relationship-care/supply-chain 全库惯例对齐），此前与 VERIFYING 等同视之且消息「请先完成客户核验」属事实错误（培育客户核验早已完成）；④画像澄清待答前置告示——澄清卡经 window 事件上报待答状态，主指挥框上方出「N 个澄清问题等待回复——此处输入将作为新指令」告示+定位问题卡直动（答错框被当新任务的仿真陷阱治理，沿用 pendingApproval 快捷条同构模式，不偷控制权）。
- 同步修改本节与工作台实施记录。交接包清单记录原型交付时的版本，运行路由以 Fastify 实际注册和共享契约为准。

## 9. apps/web —— 对话优先前端

- 浏览器验收约束（2026-12-20）。资料库入库成功后仅带入可编辑画像指令，审批前不启动写操作。最新提问决定本轮产品与范围，历史失败卡不可重发后续问题。企业开发清单、报告圈定市场和实际托管状态分别展示。首页联系方式与候选总数共用企业去重规则。
- 工作台线索分页与首屏同时返回 `identityPending`，映射 `sourceQuality.identity = TO_CONFIRM`。买方列表、整批选择、详情与渠道页共用核实要求，服务端保留入池校验。公开勘探的零新增与历史线索分开汇报。
- 价目表的装运港不作为工厂交货地点。手工带价与询盘试算保留明确交货地要求，对话创建 EXW / FCA 正式版本需单独提供交货地。演练客户的报价保存时强制标记，历史未标记版本在展示、导出时补标，不改写原快照。无本渠道往来记录不能推断双方从未交易。

- React 19、TypeScript、Vite 7、AntD 6。新版工作台使用交接包 `ui-prototype/firefly_workbench_ui.html` 的导航、颜色和组件样式，局部工具类样式及原有专业组件并存，原型示例脚本不参与业务执行。
- `WorkspaceScope → Workbench → Routes` 默认定位唯一企业。一级导航定版八项（FE-02）：`/` 外贸大脑、`/discovery` 精准获客、`/crm` 客户池、`/inbox` 全渠道沟通、`/content` 社媒运营（BE-08 发布链落地后升一级）、`/trade` 报价与单证、`/knowledge` 企业画像、`/guide` 使用说明（2026-12-24 新增：面向非技术企业用户的大白话静态手册页，独立「帮助」分组殿后；纯静态阅读面无数据依赖，覆盖开张准备/审批纪律/报价-订单-出运-收款全流程/定价纪律/FAQ，文案纪律为零技术黑话）。`/hosting` 托管与通道降二级——经顶部常驻托管状态标识（模式+通道在线数 channelsOnline/channelsTotal，仅计有真实连通状态的邮箱与社媒账号；WhatsApp 仅资产登记无连通状态故不计入）到达，不进一级导航；隐藏页页头标题经 hiddenPages 元信息正确解析。模型与能力、系统自检、数据源注册表为设置页页签（同属二级）。历史会话、SSE、AI2UI、客户抽屉和移动端导航由现有页面和工作台共同承载。专业路由及原有深链继续有效。
- 呈现层事实纪律（FE 系列）：①获客页「需求依据」只承载锚定证据——`leadPage` 投影仅在锚定链成功时下发 aiDemandReason/aiEvidenceQuote，缺失留空绝不回退原始摘录；buyer-ai-brief 的 aiSummary 不再回退 businessSummary（任意语种爬取片段充当依据即文档点名的错乱），raw 摘录仍按「企业简介」自有标签呈现；表格证据带来源链接。②草稿来源三元徽章——`outreach_drafts.origin` / `conversation_reply_drafts.origin`：AI（人工触发拟稿，缺省）/ AUTO（托管巡检自动，autopilot 周期三处创建点显式标记）/ MANUAL（邮件中心人工修订保存）；换版（relocalize）继承母版来源；inbox 草稿清单自动投影上屏。③托管页邮箱表格带最近同步时间戳与最近异常（数据来自邮件中心真实状态，池内逐箱无数据层如实空缺）。
- 文案词表（FE-03 收窄版，新页面上线前对照）：禁用——叙事式结论标题（标题只写字段/数值/状态名）、寒暄式问候、解释方法论的长段落、无注释内部术语。统一译名——「待拍板」（非待审批/待处理混用）、「演练」（非模拟/假数据）、「托管自动/人工修订/AI 拟稿」（草稿三元）、「客户池」（非 CRM 缩写混排）。内部术语必须配一行注释或改业务名称的先例：T1–T4、ME1–ME5、画像契约类词汇不得裸上屏。引导性微文案（空状态下一步动作入口）刻意保留——核对报告裁决那是零基础用户的核心引导，不属清理对象。
- FE 系列决策记录（2026-12-19 用户拍板）：**FE-04 保留实装框架**——四川贸产融合政企定制六力模型（24 项二级指标+行业差异化加权+分档+红线+政企政策匹配）功能覆盖且超出文档 18 项六维要求，且产能节流/AI 执行护栏已深度消费其结论，替换为字面符合文档属功能性倒退；文档偏差在此备案，条目关闭。FE-06 拍板按文档五段归口——已实施：共享包 `customer-stages.ts` 的 CUSTOMER_STAGES（待首次触达/多渠道跟进中/高意向报价/样品测试中/已成交复购）为全站唯一枚举；导入正则与 AI 建议词表、CRM 筛选 chips、客户表阶段推导、导入 UI 四处全部同源引用；样品段以导入标注或进行中商机标题样品信号为据（报价投影无行项不编造推断）；存量旧四段写法（高意向/报价中、已成交/复购）在投影边界+前端双重 normalizeCustomerStage 归一，免数据迁移脚本；写入侧 z.enum 只收定版五段。FE-07③ AI 动作三态核查结论：拟稿全链已有 composing 旋态+成功/失败消息+展开编辑器可见，报告点名的 18 秒静默系旧状已消解。
- 试算由服务端执行。报价数据修改后，预览需等到当前数据对应的试算完成。英文金额由共享格式化函数按十进制字符串处理，正式 PDF 使用不可变版本与实际出运金额。PDF 字体渲染混合策略（2026-12-22 中文静默丢失修复）：载荷纯 Latin-1 走 Helvetica 标准字体（~2KB 小文档）；含中文等非 Latin-1 字符切换内嵌 Noto Sans SC（OFL 许可，全字符集字库子集化后以 brotli 压缩存于 `packages/domain/assets/fonts/*.ttf.br`，运行时解压缓存，fonteditor-core 按文档实际字符现场子集化至 20-60KB 再嵌入——fontkit 原生 `subset:true` 存在 cmap 重建缺陷随机丢字形，严禁使用），中文公司名/品名/港口/条款零丢失；字体资源缺失时降级回 Helvetica+字符剥离路径，宁可难看不可崩溃。中文不断词问题由 unicode 模式逐字符断行机会处理。
- **渲染器**：`ComponentRenderer` 按注册表映射到 React 组件；未注册组件渲染降级错误卡。所有交互发 `ui-actions`。
- **确定性页面**（对话仍是主入口，专业页面承载强规则/高密度操作）：
  1. `/` — 托管驾驶舱与对话（顶部嵌入托管总控条与《今日批示包》一键放行）；
  2. `/inbox` — 全渠道沟通中心：渠道一级导航（全部/邮箱/WA/LinkedIn/FB/未归属各带计数，未归属为陌生发件人认领专属视图）+ 三栏工作台（往来列表 / 双语会话+AI 推进顾问+写信区 / 客户速览+全渠道触达台胶囊），嵌入邮件中心处理邮箱同步、双语翻译、AI 拟稿、附件发信；触达台胶囊深链客户触达抽屉对应渠道页签（千人千面话术：切入角度+AI 拟稿+人工复核）；
  3. `/library` — 企业资料库、画像事实复核与企业 AI 作业契约；
  4. `/market` — 市场研究、分国打法、全球目标市场组合与全球勘探入口；
  5. `/portfolio` — 买家档案、单客 AI 作业档案、权威情报与候选池导入结果；
  6. `/assessment` — 四川外贸能力诊断与 AI 执行护栏；
  7. `/quotation`（及 `/quotation/:id`、`?view=orders`、`?view=catalog`）— 报价构建器、基础价目表、正式 PDF 单证下载与订单履约；
  8. `/content` — 内容项目、素材与复盘；
  9. `/integrations` — 邮箱、联系人补全、情报源和通知集成；
  10. `/settings` — 托管设置、团队、计量计费、安全与演示/开发开关。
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

### 商业流程的证据与权限（2026-12-16）

- `profile-readiness.ts` 按单项产品或服务计算研究、匹配、主动开发和报价准备度。研究需要有依据的产品及用途，匹配须已选市场，自动开发另核公开用途、公开价值和交付能力。敏感能力只参与内部判断。准备度用于引导，报价工具独立核对本次明细及条款。
- `category-markets.ts` 只接受明确的六位 HS 编码，在每个缺少原文的目标国家单独查证。加拿大 ISED 年度名录和英国 HMRC 月度记录仅作可选择的品类依据。服务和其他无税号业务沿用原市场来源。批次归属、企业官网、历史采购、在期需求和个人联系证据分别留存。
- `sales-decision.ts` 统一读取有效事实、市场版本和采购跟踪，供客户队列、工作台、批量触达与托管使用。HOLD 暂停，NURTURE 仅用于已成交/已失单客户的复查，REVIEW 交人工核实，PROSPECT 只探询需求，RFQ 条件不变（要求匹配在期需求、官网主体和唯一核验的负责人邮箱，并送人工复核）。历史类证据（进口名录、历史交易、外采信号、供应商入口、历史投标/授标）不再阻止主动开发，按 PROSPECT 处理并作为排序与话术依据（salesDraftHint）。买方证据按「产品族 + 国家」在产品族与其系列之间沿用，不再绑定报告版本，兄弟系列之间不互借（familyOf/relatedProduct/projectProducts）；我方事实只按具体产品使用（遵守「不得外推至整个产品族」，supplyView 用 sellerProductFor 借系列的就绪判断）；过期证据仍不作依据；主体不一致的历史证据不合并，主体不一致的在期需求仍暂停核对。过期只表示不再作为证据；人工排除、暂缓、停联和排除客户类型等规则（excludedByRule）无论证据是否过期都暂停首联。托管在发送锁内重新检查审批依据和收件人，指纹校验不变。客户回复后转入原会话，拒绝联系优先于回访建议。
- `sales-decision.ts` 的阻断全部带 `block` 编码（MARKET_BLOCKED / CUSTOMER_EXCLUDED / CUSTOMER_VERIFYING / PRODUCT_UNCLEAR / MARKET_NOT_CONFIRMED / MARKET_RESEARCH_OUTDATED / OPPORTUNITY_ON_HOLD / IDENTITY_CONFLICT / DEMAND_CONFLICT / SELLER_EVIDENCE_GAP / RESEARCH_HOLD / RFQ_INCOMPLETE / PROFILE_NOT_READY / OUTCOME_NURTURE）。事实指纹不含 sensitive：披露范围在拟稿时控制，敏感标志翻转不再让市场研究与市场授权失效（既有报告若指纹为旧式需按原事实一致性回填一次）。导入客户处于 VERIFYING 时，分流给出 CUSTOMER_VERIFYING 并指向客户核验，不再显示为研究暂停。`SalesContext.eligible` 记录仍有效研究可确认的国家与产品：研究失效或未覆盖产品时报 MARKET_RESEARCH_OUTDATED，已覆盖但未确认时报 MARKET_NOT_CONFIRMED。`sales-loop.ts` 把卡点聚成解锁清单：工作台 `salesLoop.unlocks` 与只读工具 `sales_loop_status` 按卡点给出动作和处理入口（/market、/portfolio、/library?tab=profile、/crm、/discovery?tab=procurement），研究候选按伪客户计数，过期证据单列 EVIDENCE_STALE。
- 招标类跟踪存在未过期截止日且核验距今 14 天内有效（历史类仍 7 天）；过期不阻断首联但不再作为联系依据。
- 首封发送在 `DISPATCH` 记录 `sales`（路由、证据依据、引用招标），`salesLoop.outcomes` 按依据聚合 180 天窗口内的已发、回复、退信、商机、成交。
- 报价新建底价必须有币种、单位和起订量。按产品精确匹配，缺项、重复项和多产品不同条款需核对。模型不代填缺失的商业承诺。旧价目记录保留，用户应复查历史录入值。

### 数字资产和写信工作台（2026-12-16）

- `/knowledge?tab=assets` 在资料归档和内容素材之间保留独立入口。归档走 `GET/PUT /api/v1/companies/:companyId/digital-assets`，对话走 `digital_asset_list` 和须审批的 `digital_asset_save`，共同调用 `digital-assets.ts`。迁移 `20261238_digital_asset.sql` 在工作区记录中增加 DIGITAL_ASSET。按租户、企业、类别与规范化地址去重，写入校验版本，停用不删历史。登记不改变授权、通道状态或企业公开事实。
- 单客和批量拟稿共享四个可选方向。多地址未指定时跳过，显式地址需要同时符合客户、渠道及采购项目约束。手动邮件从有效来源按产品取非敏感事实。翻译不可用时保留原文并允许重试，模型失败不把内部指令插入待发外语稿。
- 客户抽屉分产品展示在期依据、负责人任职来源、工作邮箱状态与缺口。版本、主体或域名不符时不下发该条监测记录中的人员。历史进口、域名收信、技术核验、本人回复与营销许可分别判断。

## 12. 严格禁止

- 模型直接输出/执行 HTML、JSX、SQL。
- 无日志、无 provider 溯源、无冷却状态的跨供应商静默回退；绕开审批执行写/外部操作；AI 计算价格。
- 跨租户数据泄露（一律 404）；日志/错误中出现密钥。
- 复制 firefly-server（NestJS）的任何模式。

### 销售判断、客户承诺与市场权限（2026-12-16）

- 对话工具 `customer_sales_plan` 使用当前企业和客户 ID，和 `customer_get_detail`、工作台客户抽屉共用 `customerSalesPlan`。各产品独立展示判断、在期与历史依据、采购周期、团队职责线索及上次成交或失单后的建议。限制联系、已有往来和人工暂停优先。多产品汇总不自动选择项目。关联采用同国家、产品、名称和官网核对。域名相同且名称冲突时需要核实主体。
- `researchState` 与 `marketBlocks` 以保存的全球市场组合为准。暂停或排除国家会拦截开发、勘探、入池和后续监测。部分受限的监测按国家过滤，保留旧证据。全受限时停止该轮，恢复国家后需重新开启监测。单独暂停某个产品的目标市场不覆盖其他产品授权。每日扩展先排除最近已查范围，再按权重启动最多两个目标。
- `OUTREACH_SEQUENCE.pauseKind` 区分手动暂停、客户约定和外出回复。仅到期的外出回复可自动恢复。暂停时作废待发跟进。退订、退信、真实回复及订单停止相应序列。收到新消息后旧回复审批失效。客户在正文中同时提出当前报价和后续复查时，当前请求交人工审核，后续约定保留在会话及出站后跟进计划中。正式报价不覆盖这一约定。
- `AUTOPILOT_BATCH` 增加可选的序列版本和来信 ID，营销审批依据摘要包括客户、地址、核验状态、报告、采购来源与项目。发送前复检，旧格式摘要变化时需重拟。L3 批准只接受单条 ID，ALL 不会批量放行 L3。正式报价邮件、附带报价的写信入口及报价追单按企业业务日期核对试算标记、生效日和截止日。
- 沿用工作区 JSON 记录，无新增数据库迁移。职责分类是职位线索，公开名录不能证明当前采购，技术校验不能证明实际收件。成交与失单提示仅在同一客户、商机标题或需求说明包含产品名时触发。

### 公开采购线索补查（2026-12-16）

- 英国 HMRC 查询沿用六位税号。存在产品关键词时读取最多 48 条 CN8 目录，保留原始前三个有效细分类，按本地词项匹配再补至多两个同为最高分的细分类。过滤排除说明。只向名录传税号、商品编号、月份和查询字段。每类最多 120 行，拒绝未结束月份。单类失效不清空其他结果。品牌、采购人的姓名、具体产品词均不经此步骤提交给 HMRC。
- 官网轮查的候选顺序参考公开细分类描述和企业名。检索结果按站点合并排序，保留主体入口，优先核对采购团队页、询价页。检索摘要只用于选页。部门页需回读原文并通过同域、独立法人锚点和职责检查。确认主体后查供应商入口和采购条款。正式公告所列集团网站的入口仍单独标注，不能证明子公司采购意愿。
- 名录轮查延续同报告、同产品、同企业登记号或同一加拿大年度地址记录的核验结果。未轮到本企业时，官网页及准入依据最多沿用七日，网站采购信号最多两日且保留原始时间和截止日。失效、地址冲突、当轮核验失败不复用。客户详情和对话通过 purchaseChecks 的 access、switchboards 返回近期同域资料。公共地址显示来源和用途，排除退信、地址归属争议及专用渠道，不参与负责人选择。准入不产生询价和外发授权。

### 买方决策链复核（2026-12-16）

- 历史买方官网轮查每轮最多四家。在英国市场，已核验主体且有同名、同号、同税目 HMRC 月度原始记录时，使用 inspectTraderHistory 定向补查。仅向 HMRC 提交公开编号、时间与税号。结果再次校验名称、标识、国家、细分税号、来源及期间。已在同轮按编号查询的记录不重查。查询失败保留原始记录和缺口，不更新旧证据时间。
- historyOf 分开保留最近 120 条月度名录、40 条其他记录，避免进口月份挤掉签约明细。decisionChain.activity 只汇总近七日核对、最近十二个已结束月份的公开月度名录，同税号同月只计一次。related 要求品类词在税目说明的排除项之前匹配。仅在开发状态和联系人优先级相同的候选间按相关月份排查，不能用它预测交易次数、复购日期或授权联系。年度数据不拆月。relationships 只从已通过 supplierOpportunity 校验的同产品签约和发货记录取得，注明原始日期、出处和修订风险。
- 在已核对的企业首页最多额外回读三份同域资料，检查重定向、页面类型和法人冲突。规范、厂家与品牌目录、团队、联系页仅供核对。部门名片要求相邻的部门、姓名、同域工作邮箱，核对姓名词、地址唯一性及 MX，单列为 researchLiaisons，不进入负责人、营销名单或发送队列。带有暂停、限邀字样的准入页显示复核提示，既不判定仍开放，也不推定全公司拒采。
- 原始 researchRoutes 和 researchLiaisons 仅留在监测记录。supplyView 在投影时过滤退信、所有权冲突、跨域、过时、停用与排除，重新生成 decisionChain。客户详情 purchaseChecks、历史买方明细和对话共用此结果。只允许在同一市场、产品和买方登记主体轮查间沿用七日以内的页面依据，不迁移数据库。

### 2026-12-16 交易、职责与邮件证据

- 区分月度目录、外部公开样本和带原始单号的交易。采购导入支持金额和币种、数量和单位配对，服务交易可不填实物数量。tradePreview 只作为人工提供的调查线索，不补造日期或单号，也不计入采购次数。
- 已核对英国主体才由 buyer-proof 回读 Companies House。唯一登记号、名称与在任状态同时匹配后，仅保留董事姓名及登记依据。跨域分公司总机须同站两页的准确主体、唯一通用地址和 MX 一致。两者都不授予采购权限。
- IMAP_REPLY_LINK 存储限定到租户、企业、客户、对话、渠道、来信及地址的摘要。近 90 天 In-Reply-To 唯一匹配同对话更早的 SMTP Message-ID 才展示关联。已有收件和自报职责单独展示，邮件头无法证明实际签字权。
- 通用判断围绕主体、产品或服务、时间、联系人和出处。近 30 天明确的中英文本人表述仅形成自述或否认，冲突和条件限制阻止正向认定。无数据库结构变更。

### 2026-12-16 逐笔对照、项目授权与原收件人

- 采购复查的 buyerSites 可附 proofPages 和 receiptSamples。未指定页面时从已核官网首页寻找合同、出运或授权链接，每家每轮最多三页。只回读同站公开页面，不接受模型填写授权事实。仅处理单页单项、字段明确的中英文原文。标题、日期、主体、产品、金额和单位不全或含限制、否定时不升级。收货摘要与供货样本始终分开，不参加周期推断。
- historyOf 与 candidatePurchases 都按买方、类型及单号排除跨公开或授权来源冲突。不同产品分行检查数量、币种和金额。同单号的发货人与签约方分开判断。补录不覆盖正式记录。decisionChain.audit.transaction 对照买方披露和不同注册域名来源的同单同日同品同对手方，签约比对金额币种，出运比对数量单位。网站不同仍可能共用上游，不能据此认定已付款。
- SMTP 成功后按租户、企业、Message-ID 保存收件地址摘要。只有 IMAP 直接引用、原始地址相符、客户及渠道一致的近期回复才有 recipientMatched。没有历史摘要时保留线程匹配，地址冲突则丢弃。未增加发送权限。摘要写入失败不会重发。
- audit.approval 核对近两日回读的采购授权原文、同一产品、负责人、有效期及对应的公开询价或真实来信编号。audit.matched 还要求当前询价、适配、同一人的原地址回复。历史交易是独立判断，首次采购不受影响。匹配只进入人工评审，仍要复核金额、额度、身份真实性和实际权限。沿用工作区 JSON，无新迁移。

### 2026-12-16 扩大买方样本与采购单行

- 美国历史买方在 SEC 和世界银行原有来源之外，并行检索亚特兰大、佛蒙特州和巴吞鲁日公开采购单。固定机构、数据集、字段，向每个来源只发校验后的公共英文品类词和日期，最多 120 个候选行。单一来源异常不影响其他来源。查询由市场范围控制。
- orderLine 在现有交易结构内使用 CONTRACT 类型和 CATEGORY 匹配度表示公开采购单行，展示时优先使用 orderLine。机构、部门编号、原单号和行号作为来源键。按行核对金额，若来源披露单价及数量则验算。缺少单位的数量另列。保留最近 120 条采购单行，与月度名录、其他交易分别限量，不挤占同产品证据。此类记录不产生签约、出运、产品匹配、采购周期或当前需求。
- 对完整英国企业名仅允许结尾 Ltd 与 Limited 互换，按同域重新回读完整法定名。采购名录仅回读已核官网及团队页。任职、姓名链接和明示地址必须二次读取一致，检查角色、域名、姓名、地址冲突和 MX。原始 researchStaff 在 supplyView 投影为 decisionChain.staff，限七日，冲突、退信、停用、风险均排除。不同名录页的岗位和邮箱不拼接。
- 仅同域且符合既有核验要求的地址可在显式单次授权后交由 Hunter 技术检查。复用结果须同一主体、同人、同岗位、同页面、同邮箱且未过期。技术结果、直接回复和签批权独立。名录不触发外发，也不进入自动营销队列。无数据库结构变更。

### 2026-12-16 供货企业与独立进口线索

- 历史采购单的供货方按市场、买方编号、部门、单号及行号归集。只有匹配原买方、本轮或七日内核对过的公开采购单参与。可查性由 supplyView 每次按企业范围、客户状态与排除规则重算。原始 supplierResearch 仅在内部保留，前端和会话工具读取 upstream。
- procurement_watch_change 在 start 时可替换 upstreamSources，空数组可清空。每轮最多四个条目，同页在当轮共享首次读取。US_MANIFEST 在下游供货原名下显示一个待核主体的美国海运样本。US_TRADE 按公开页主体、收货原名、英文品类词单独筛选 importLeads，可以从发货人页核对收货方。仅支持 ImportInfo 固定主机的公开样本和已知表头，缺列、主体错位、改版无法解析时保留缺口。仅收货方向有效，不以通知方、查阅日期、包数或重量推断买方、成交日或数量。新增提单按报告、收货名、主单和分单去重提醒。
- DIRECTORY 在指定企业页面核对采购及供应链岗位。已有采购单的供货名与页面主体分开。采购岗位卡需二次一致，独立列出的公司管理层区块只取列名与职务。具名邮箱需同域、同名、无冲突并有 MX，禁止继承其他买方的回复。近九十日内已确认渠道的 IMAP 回信、SMTP 发信、线程凭证和原收件地址凭证匹配才能在上游卡展示历史同址回复时间。
- 上述资料独立于询盘、签批、外发和交易评分。未新增数据库表或授权，未自动启用外部付费服务。商品和服务共用采购单、岗位及回信逻辑，美国海运公开提单仅适用于有海运记录的货品。

### 2026-12-16 选品、供方准入与进口复查

- supplyView 在当前租户及企业范围内读取有效画像。sourcingReview 和 importReviews 仅用于研究。sellerReady 只说明选品及应用依据齐备，不能证明证书、型号或产能满足询价。缺少依据的历史样本不参与开发推荐，买方档案提示内部核对，不阻止处理客户主动来信。存量采购记录和正式商机状态不变。
- upstreamSources 与 buyerSites 各允许八项。每轮最多四家官网按上次尝试顺序轮查。独立收货人经市场与联系限制过滤后进入主体核验，可继续使用同一报告的官网发现和准入、任职及原收件人核验。未证实官网全名者仅显示提单，不计入具名联系名单。注册邀请、内部生产、限制、询价、签批、原邮箱回复分别保留证据。
- 按报告、市场、产品、来源、主体及关键词复用样本。页面有新数据时可保留原始核验时间未超过 180 天且本次未覆盖的旧提单。未命中时仅回看七天内的原页记录，不刷新时间、推算新周期或重复提醒。同日只算一个到港日。配件、退货及混装另行判断。至少四个独立到港日、不同主单、同一发货名及可比货描、间隔稳定且未过期才显示复查时间，不推算实际采购日。
- 真实合同与出运记录共用 comparableCycle，按买卖双方、品名、编码及单据类型分组。限制性证据优先，核实询价和备选入围的流程独立。个人工作邮箱必须在同一企业、同一客户、同一渠道和邮件线程命中原收件地址凭证，才展示该地址历史回复。未改变付费核验授权或外发流程。

### 2026-12-16 商业判断与内部复核

- 采购监测、买家档案、customer_sales_plan、procurement_buyer_history 和 procurement_supply_chain 共用 supplyView 的即时 commercialEntry。客户限制、反馈和已有会话优先。按产品和用途核对卖方能力，画像中更细的型号只用于澄清。正式市场、客户类型、公开依据、签批以及同址回复都满足才标为 qualified。该字段只用于统计，不授予联系、报价或发信权限。此判断不写回历史快照。
- 合同续期、重复出运或签约、备选准入、自供、直接询价、投标和授标分开判断。按合同及历史记录做内部复核。投标后第 7、21、45 天，授标后第 7、30、90 天仅作为内部核验节点。重复参与按同一采购方、登记号和独立公告计数，近一年项目可回看两年参与历史，越南同公告不同版本只计一次。采购方的新项目只在同报告、产品、国家、采购方、新鲜且在期时展示，不转移需求判断和联系人；同国同产品族、未过期的公开招标可作为联系背景提供给有同类历史证据的企业，只能询问对方是否参与以及需要哪些型号，不得声称我方产品已满足该项目规格或对方参与投标。国内投标在跨过 14、7、3 天时提示核查渠道，不改变直接投标资格。
- 监测完成外部查询后，越南的现有归档开标与授标材料可独立补充历史项目企业，无需当期公告。只接受原有网址白名单与严格解析通过的记录。每轮最多 12 份原文、额外 20 家主体。登记号或企业名不一致时不合并。无自动外查、导入、触达或邮箱核验。本轮额外采购行明细由人工核验公开页面，未作为结构化订单写入。

### 企业画像中的潜在客户方向 · 2026-12-16

- 资料分析时，模型按独立产品或服务生成 `profile.buyerRoutes`，以 `coreProducts.nameZh` 对齐产品。跨产品可复用的设计、加工和交付能力可单列为“企业整体”。分析同时区分签约买方、交付伙伴与技术选型方，保留合作方式、岗位、理由和下一步核查动作。旧画像缺省该字段时仍可读取。
- `profile-buyers.ts` 合并模型方向、原有客群、资料证据和人工偏好。已有方向较少时按产品及场景给出候选。企业明确排除的文字优先过滤，未绑定产品的旧客群独立展示。资料提到某类买方仅证明资料描述了该客群。推断不会写入事实、企业偏好、客户池或订单。A/B/C 分别表示优先调查、需要前提和探索性研究。
- 企业画像接口的 `buyerGroups` 与 Harness 只读工具 `profile_buyer_routes` 使用同一计算。工具默认当前企业，按产品翻页，每页至多 12 行。用户可直接查看方向与原因。用途或名称待确认时提示补充，暂缓时保留候选。
- 市场研究仅引入名称和用途已有依据、与当前产品匹配的方向。候选进入需求分析摘要及缓存指纹，国家需求蓝图最多保留 12 类。产品说明书的初始客群只引用相应产品资料支持的提示，另保留经营记忆与人工锁定。市场选择、匹配、联系与外发仍走原有独立流程。

### 获客响应截断时的证据保留 · 2026-12-16

当供应商只返回一部分结构化客户列表时，先尝试标准 JSON 解析。仅在顶层 leads 数组被截断且存在完整对象前缀时解析该前缀，识别引号、转义和嵌套结构。首家不完整或前缀非法时保留失败状态。每家仍接受结构校验、来源白名单、网页证据和联系渠道核查，结果通过 sourceWarning 标记需要分批补查。此逻辑与行业、国家、公司名和产品无关。

### 产品系列、采购链和复核

- 画像网关用资料 ID 和连续原文校验系列词，保留产品族和企业级假设。原文与事实均明确指向同一完整系列时收窄归属。每个系列独立生成签约买方、合作方和影响者方向，最多两个请求并发。局部失败保留已有结果及覆盖状态。界面按系列显示已生成数与缺口，方向不计为企业或订单。
- 获客时按企业、报告、产品、国家、主体、来源编号和事件类型留存内部研究观察。应用迁移 20261239 后才可写入 PURCHASE_RESEARCH。官网岗位必须关联已核对的同域主体，项目专用联系人不升级为采购负责人。职能邮箱域名有邮件路由仍需核实地址和用途。
- 买家档案将公开交易和监测时间线合并，原买家已有交易不重复计数。按同一业主、产品和国家查历史供货方的新招标窗口，提示核查是否参与和向上游采购。摘要、授标、月度汇总、协议和冲突记录不能推算补货。只有同系列、相同买卖方、交易类别及海关编码一致并具备足够独立日期的交易才调用周期估计。
- 档案读取时重算复核日期。公告检查后两天与截止前七天取早，过期或失去新鲜度的公告不再标记为在期。支持人工推迟、暂停和反馈，停联优先。此处不启用定时抓取或创建外发计划。

### 按选品复核供应商与采购权限

- 长期档案的 checks 由 purchase-check.ts 在读取时按产品计算，网页和 buyer_files 使用同一结果。暂停、停联与暂缓沿用原档案约束。RESEARCH 只做调查，REVIEW 仍需人工核定适配、金额、签批范围及联系许可。不会产生外发任务。
- 内部采购观察可记录投标、项目经办和换供条件。业主条件只有匹配市场、产品、业主、登记号（双方均有时）及具体授标或交易编号时才能传给当次供货方。合同范本不作为签约日期，未证实的选厂权不授予项目经办人。承包商的新项目参与须独立核查。
- 采购复核同时检查近两日的采购证据、在职目录、项目授权与同地址真实回信，拒绝退信、任职冲突、渠道受限和授权否认。材料准入、技术审查与分包同意分别提示。目录记录、邮件服务核验或 MX 单独不足以确认收件人。
- 巴西 PNCP 合同查询保留最新 14 天，并在监测轮次中按真实授标日向后分段补读历史公布期，每次至多再查 14 天。接口失败与无结果分开，保留成功窗口。日期冲突的同号交易不推周期。明确到期日的同系列合同提前 45 天内部复核，和在期公告及可比交易窗口取早。45 天是产品默认复查提前量，并非客户采购周期。

### 全行业销售流程的执行边界 · 2026-12-20

- 企业画像确认页和对话共用 `batchReviewIds`。默认排除缺原文、过期、敏感或同一产品同一事实有分歧的条目。对话需显式选择批量确认，指定 ID 优先。市场探索、开发许可、自动发送分别判断。全自动就绪要求同一产品的已核准资料、说明书和选定市场一致。正式外发仍需按客户、产品、渠道、事实和最新往来复核。
- `assertOutboundAllowed` 在供应商调用前检查租户急停，状态未知时拦截。任务列表保留分页，急停直接读取全部活跃任务。恢复扫描最多同时检查四个租户，各自持有独立的事务和租户上下文，启动前再次检查急停和托管策略。已提交的消息依靠回执及不确定状态核对，急停无法撤回供应商已接收的请求。
- 托管以 L0、L1、L2、L3 分级。L0 仍可同步和分析来信，保留停联及退信保护，不自动入池、生成草稿或补发。降级与关闭会将已批未发的邮件退回单封复核。管理员授权时间由服务端写入。更换邮箱设置后，全自动就绪需要重新测试。商业找人按企业业务日、规范化域名先预占后调用，空结果和错误保留当日额度，公开来源单独处理。
- 询价以最近一封来信的原文为准。型号、数量、单位、起订量存在歧义就暂停自动计价。服务按服务单位建稿。托管附件按精确匹配的价目行选择，审批留存文件 ID、标题、版本和摘要。发送时校验最新来信、价目映射、文件可读性、大小、敏感事实与内容摘要。不支持附件的通道拒发含附件的邮件。
- 首次跟进保留客户键。报价后优先使用客户与商机组合键，没有商机时使用客户与报价版本组合键。暂停和成交仅影响关联序列，多项目来信归属不明时暂停相关地址。跟进优先复核客户约定、新询价、到期履约和采购周期。付款、交付、改期与冲销后重算订单、客户及关联商机的下一步。
- 迁移 `infra/migrations/20261277_sales_controls.sql` 在工作区记录类型中加入 `ENRICHMENT_USAGE` 与 `ORDER_ACTION_SYNC`。同步失败时保留待重试记录，健康检查提示，后续非 L0 巡检按订单现状重算。部署时须先应用迁移。详情见 [业务流程修复验收](业务流程修复验收-fe90890.md)。

### 2026-12-20  从资料复核到采购调查的恢复路径

- 工作台引导和指定客户的首封草稿入口复用 `salesContext` 和 `decideSales`。按客户、产品、市场及可用渠道检查下一步。原用途被撤回时先复核依据，沿用已有对话、复核卡和市场选择器。
- 已核准的内部用途只有在可去除规格且未见限制语时才建议单独的公开表述。`pendingProfileQuestion` 支持编辑或推迟。确认时重新读取事实并检查建议是否仍相同，新增资料仍走画像复核。待复核的公开用途优先展示，内部说明不会自行解除保密。
- 获客网关对满足数量预算的多国探索按市场拆分，每次最多并发三个市场。输出格式失败或超时允许缩小范围重试一次，补查、鉴权与额度错误不递归。保留成功批次和不完整说明。正式获客仍受已选市场约束。
- 供应链调查保留近期截标项目及独立的历史轨迹。同企业空间的旧档案提供核查入口，重新核验官网与岗位，禁止继承旧权限和邮箱状态。各国来源适配器分别核对原文，越南授标须同时核对原始公告号、采购方、标题、获奖栏和登记号。投标或中标只证明历史角色。
- 市场原文证据区分截止时间、近期记录、历史记录和时间冲突。无核验、无近期依据和无明确开放窗口的评分上限依次为 0、49、79。仅对已验证的原文计算，不改变用户的选市场权。
- 首封与回复沿用原法定名称和客户来信中的型号、数量、单位及责任边界。跟进优先使用系统日程。缺失文件只引发核实动作，不能推断承诺或缺少供货能力。价格、证书与外发仍需通过原有约束。

### 2026-12-20  逐项核对授标、项目签批和收件证据

- 巴西公开采购按本轮品名查询，并用同一产品市场的历史公开采购编号回读原文。只向固定政府接口发送公开编号。以最新品项状态核对采购方、供货方、数量、单位、授标单价和总额。未授标项目作为复查线索，授标数量与金额不参与签约、发货和复购预测。按采购编号向 PNCP 查询合同，与原有公布日期窗口并行。合同签署日、关联主体及产品仍需独立核实，失败原因随本次采购监测保存。
- 官网核验排除经销商黄页。采购主体和供应链企业均可从同站采购入口追查下一层授权、交易及出运原文。采购授权支持中英葡越阿的部分明确字段，仍要求同一文件、同一企业与产品、有效期、签批人、项目编号及额度。项目经办人只留作原项目核对。授权未通过、来信项目冲突或明确否认时，不能将当事人升格。采购复核复用本轮已匹配的签批证据，避免清除临时资料后再次丢失项目归属。
- 迁移 `20261278_mail_evidence.sql` 在工作区记录种类中加入 `SMTP_RECIPIENT_PROOF` 和 `IMAP_REPLY_LINK`。原收件人、消息标识和关联回信使用摘要保存。同步时只将单一、同地址、关联原信且时间有效的服务器成功报告作为传输提示，区分延迟、转发、退信和机器代答。既有状态仍须直接来信、地址、客户、对话和项目分别核对。回执不授权发送，也不能证明本人阅读。凭证持久化失败记录告警，不能据此重发。
- 新增 PostgreSQL 实库回归，验证原收件人和直接回信两类数据可写可读，收件地址变化时证据失效。模拟派发只进入本地收件器，不作为送达依据。

### 2026-12-20  从下游供货记录复查上游采购

- 深查时，巴西历史买方流程将本轮同产品的公开授标行交给供应链追踪。按 PNCP 公告、品项编号、买方、授标日、法人名和完整 CNPJ 对账，历史组保留空需求列表。已对账的品项可用供货方登记号和全名再查询其作为买方的记录。未命中不说明没有私营订单，查询不产生新采购窗口。
- 越南适配器识别单一中标方清单的品名、数量、原单位和产地。按表头、标的和行号过滤，分项来源与附件归属保留在原证据里。补录原文沿用 DOCUMENT 分级。产地和履约期不作进口、外采、供应商替换或复购周期证明。
- 模型建议的网址与原始授标分开。已有企业站点时只对同域建议做补充核对，其他域名单列缺口。原始来源间冲突继续暂停。采购研究保留同登记号公开联络和官网采购岗位用于核查，登记、域名收信和项目程序渠道均不能代替项目授权或直接回信。
- 采购计划只按同买方有关联且仍有效的公告汇总项目量。同国同类的市场消息不为企业加分。内部复查沿用可比较的采购周期，限制、过期、文本推断及用途不明的联络方式不进入首联建议。现有工作台视图和发送授权规则保持不变。

### 2026-12-20  供应商准入与选厂复核

- 采购工作台按同一报告、国家、产品、采购方、项目编号、网址和有效截止日关联监测公告。对照供货企业登记号和中标栏重建历史关系，过期或暂停记录不参与。供货清单副本、品类关联和待核公告仅供调查，不能证明正在参标或发起采购。
- 企业采购页只将明确属于当前品类的供方邀请、拒绝、事先审批、最终用户证明及提名时间作为准入线索。等效产品条款不等于批准第二供应商。相关业主的答疑列为项目核查材料，不转为历史供货企业自身的政策。官网职务、技术把关、项目签批和邮箱回信仍独立核对。
- 选厂日期只认与选厂、入围或提名直接关联的明确年月日。模糊或冲突的日期交给人工复核。内部复查取有效节点前七日与原计划中更早的一天，最早为今天。复核日、投标日、业绩证明签发日和交货期不可互相替代。继续使用现有客户档案和复核字段，无新增外发任务或发送授权。

### 2026-12-20  线上试用的外发隔离

进程级 FIREFLY_OUTBOUND_MODE=simulate 对全部租户、即时与定时任务生效。生产进程缺省或配置异常时保持模拟，只有显式 live 才允许进入原有发送校验。assertOutboundAllowed 在 SMTP、Zoho、WhatsApp、社媒发布和通知 Webhook 提交前拦截，运维配置优先于托管授权。模型调用、公开检索和内部草稿仍可用。

沟通中心状态返回 mailbox.simulation。模拟发送时请求必须声明 simulateOnly，服务端模式与客户端不一致时中止。核对联系人、停联、急停和附件后返回 simulated=true、sent=false，不创建外发占位或真实送达证据。用户如需保留正文可单独保存草稿。

### 2026-12-21 澄清价值排序：方向级问题（1.3①）

- PROFILE_GAP 问题生成扩 `direction` 字段：合作模式选择题（整车/代理/OEM-ODM/SKD-CKD）——答案改变买方发现方向的靶标企业类型，属最高价值问题，就绪可研究后即首问（居首于一切字段级）。
- 触发/抑制规则：至少一款产品就绪（hasProduct+hasUse）才问——不可研究时 enabling 缺口优先；`preferredProduct` 任务作用域流豁免（战略问题不脱轨产品级任务）；已答（REVIEW_REQUIRED）/不适用永不重问——方向级答案非 claim 可验证，豁免字段级重问循环。
- 答案确定性消费通道：reply 答案文本直存澄清记录（answerText 加性字段）——调查员人格装配读取注入 enterpriseContext，合作模式倾向直接定向自主调查。提问即改变行为，非摆设。

### 2026-12-21 Harness 后台调查循环（阶段 1.2）

- 调查运行 = 后台持久化 harness 运行：`startInvestigationLoop` 建线程（kind=topic/category=market）→ 建 INVESTIGATION 工作区记录（**键=线程 id**）→ postMessage 发初始指令（run 即发即走，不占用户对话）。
- systemPrompt 按线程装配：命中 INVESTIGATION 记录即切换**调查员人格**（计划-执行-评估-调整-终止循环纪律+证据铁律+反模式+输出语言纪律+步数预算意识——叙述一律中文唯引文保原文语种，原则 8 外文阅读漂移防线），并注入企业工作级事实摘要作内部理解；常规对话人格不受影响。maxSteps 同机制按线程解析。
- 循环本体不由编排代码驱动——agent 在调查员 system prompt 纪律下自主进行；steer 经既有 postMessage 语义现成（用户在调查线程插话即回合边界入列）。
- 十三调查工具（`tools/investigate.ts`）：plan/web_search/fetch_page/deepdive/supply_chain/procurement/qualify/register_candidate/register_source/note_gap/sufficiency/assume/start。商业判断全归 agent，**机械约束全归后端**：候选登记强制逐字锚定（§evidence-anchor 复用，引文须为已抓取材料逐字切片≥8 字符）+登记前必经研判闸+信息源永久不入候选池；AI 衍生情报（供应链/深读）只是线索，登记时仍须一手原文锚定。
- **资格研判持久化与闸零（批次 B · 执行方案 4.2）**：`investigate_qualify` 输出持久化为 `QualificationRecord`（绑定调查/主体/锚定状态/获取时间，嵌入 INVESTIGATION 记录 `qualifications` 数组）——「研判过」成为可验证事实。`register_candidate` 强制闸零：`qualificationId` 必填且主体一致（名称规范化+域名校对防张冠李戴），`verdict/matchScore/demandReason/outreachAngle` 一律取自研判记录——**调用方自报分数机械无效，零研判不能产生高分**。
- **统一资格状态（批次 B · 执行方案 4.3）**：`workflows/qualification-status.ts` 的 `qualificationStatusOf` 是页面/对话/获客/托管四入口唯一事实来源——派生层统一不改存储。红线：未研判（无凭证或 UNVERIFIED）`displayScore` 为 null 永不显示百分比；分数系资格强度非成交概率；合作伙伴独立展示不计直接买方。双轨兼容：新调查管道凭证为 `qualificationId`，旧勘探管道为 `aiQualificationStage`（SNIPPET_AI/WEBSITE_DEEP_AI）——两形态皆系在案研判证据。已证实需求/可跟进商机两状态类型保留但当前数据形态不可达（批次 E 采购链证据接通）。装配点：workbench snapshot 与 discovery/frontier 路由随条目下发 `qualification` 视图。
- INVESTIGATION 记录即调查事实源：假设集（含死因）/方向/候选/来源/缺口/充分性收尾全量留痕，counters 支撑进度可视与后续审计。
- `investigate_start` 为主对话 agent 入口：装配态（server 注入启动器）开后台循环，退化态（测试夹具无启动器）仅建档。

**批次 D 统一自主调查（执行方案 6.1）**：
- **目标复用**：`startInvestigationLoop` 对相同 goal+scope（countryCode/productName/industryLabel）的 RUNNING 调查复用既有线程不重复建档（`forceNew` 显式跳过）；`additionalConstraint` 注入追加限制。
- **三入口统一**：对话（investigate_start）/市场页（`POST /companies/:companyId/investigations`+Explorer「自主调查」按钮）/托管（`autopilotPolicy.investigationLoopEnabled` 显式 true 时低水位补池走调查循环替代旧勘探——默认 false 行为不变，schema 安全默认）。
- **中断恢复**：`recoverInterruptedInvestigations` 在服务启动时（initialRecovery 后）跨租户扫描 RUNNING 调查——无活跃 run 者注入「继续」指令重驱（预算计数器在案续跑不重置），重驱上限 2 次防崩溃循环，超上限诚实标 FAILED 不假 RUNNING 泄漏。扫描按托管看门狗模式（systemPrincipal+成员归属，急停尊重）。
- **安全红线·工具白名单**：`runtime.resolveAllowedToolNames` 按线程解析允许工具集——**声明面**（模型看不到集合外工具）+**执行面**（幻觉调用机械拒绝）双重过滤。调查线程白名单=调查十二件（minus investigate_start——嵌套禁止）+内部研究读取件；红线三件：无外发（email_send——触达系对外承诺级必经人）、无审批决定（claim_decide 等人工位不可代劳）、无嵌套调查。人格是软约束，装载是硬约束。非调查线程返回 null 不限制（有人在场，由人格与审批流治理）。

### 2026-12-30 决策人 rich contacts 入池传输根治（四环丢失链）

故障原型：勘探深研/专题调查发现树名树姓的采购决策人（姓名+职位+邮箱），入池传输只保扁平通道——客户联系人只剩主邮箱一个「企业公开联络」，其余决策人全部蒸发；获客表候选人一律「公开邮箱」无名无姓。丢失链四环逐一根治：

- **语义层缺失（环零）**：提取器根本不采姓名——`RawExtractedContact` 增 `name` 字段+提示词明示「姓名必须出现在 evidence 同一切片内」。裁判闸 `validateExtractedContacts` 机械锚定：姓名逐字落在证据切片内才随通道带出，否则**剥姓名留通道**（通道锚定独立成立）；调查回写路径 `validateReportedContacts` 纪律更严——agent 报「人+通道」是整包声称，姓名不在引文中**整条拒收**（宁缺毋滥）。
- **池持久层（环一）**：`ProspectPoolItem.discoveredContacts`（kind/value/name/role/sourceUrl，封顶 8）——与扁平 discoveredEmails/Phones 并存：扁平保通道并集语义，结构化保人的维度。`mergeProspectContacts`（contact-extraction.ts）是并集归并**单事实源**：按 kind+value 归并、先见为基体、后来只补空缺——深抓（probe+extractor 双源）、register_candidate 登记/合并回写、`mergeReplacementWithLatest` 并发替换写四处共用，重抓/并发互不丢。
- **入池传输层（环二）**：`IntakeRowInput.extraContacts` 复数槽位。intakeRows 复数优先落库、单数 contact/email 殿后兜底——同邮箱时富联系人先入列，「企业公开联络」占位被去重吸收；去重对原数组就地判定同批互重自然吸收。PostgreSQL 持久层同族缺列修复：intake 的 INSERT 曾只写 full_name/job_title/email——whatsapp/linkedin/facebook 在库边界无声蒸发（collectLeads 路径本无此缺陷）。
- **装配呈现层（环三）**：promote 把结构化联系人摆渡进 extraContacts——WHATSAPP kind 映射 whatsapp 字段，ZALO/PHONE 决策人以姓名职位落联系人（号码本就在渠道层）；渠道创建按邮箱匹配 contactId 自动锚定到正确的人（写信「致谁」有据）。`candidates()` 前端映射：决策人（姓名+职位）在前、未覆盖裸邮箱殿后「公开邮箱」兜底——获客表即所见。

行为锁：域层姓名锚定/并集合并 6 例（contact-extraction.test.ts）、传输全链 5 例（rich-contacts-transport.test.ts：intake 复数落库/摆渡锚定/并发并集/深抓结构化产出）、调查裁判闸 3 例（investigate-tools.test.ts）、前端呈现 2 例（candidates.test.ts）。

### 2026-12-22 升级通道：管线穷尽自动升级调查自主体（三块拼图）

确定性管线与通用调查自主体之间的桥——管线穷尽不再静默失败，泛化能力不再闲置：

- **拼图 1·联系方式回写通道**：`register_candidate` schema 增加 `contacts`（type/value/evidenceQuote/role）。裁判闸 `validateReportedContacts` 三验——引文须为本调查抓取材料逐字切片、值本体须在引文中（防张冠李戴）、格式硬校验（邮箱形状/电话归一化 7-15 位）；不强制邮箱同域（越南等市场小企业常用公共邮箱，真实性由逐字锚定保证）。dedupe 前置重排：**dup 合并路径天然覆盖升级场景**——已入池企业回写联系方式免资格闸（无新主体入池），合并写 discoveredEmails/discoveredPhones（电话按数字串去重）并标 contactEnrichedBy。
- **拼图 2·成果送达链**：`workflows/investigation-announce.ts` 周期扫描（60s，对齐 socialScan 惯例）终态调查（COMPLETED/EXHAUSTED/FAILED）→ `announceToMainThread` 送达主对话，dedupeKey+announcedAt 双幂等重启免疫。**诚实闭环纪律**：EXHAUSTED/FAILED 同样宣告——「查过了不可得/中断」与「查到了」都是用户须知的事实。新鲜度闸门：终态超 48h 的历史调查静默埋葬防上线首扫噪音洪水。
- **拼图 3·自动触发器**：`shouldAutoSpawnContactInvestigation` 纯判定四闸（一生一次/未排除/深抓零联系方式/matchScore≥70）+每日每企业 3 次硬顶。`runStage2DeepEnrich` 尾部评估触发（单一事实源覆盖手动/轮后/入池前三路径），spawn 失败不污染深抓成果不回标（下次可再触发）。autoTrigger 元数据随调查入账，终态扫描器据此回写池条目 `contactInvestigationOutcome`——ENRICHED（联系方式已在池）/UNAVAILABLE（公开渠道穷尽）/INCONCLUSIVE（调查未竟）——UX 三态的第三态由此获得真实支撑。
- **接线纪律教训**：ai-dossiers 路由自建独立 frontierDeps 对象而非共享 discoveryFrontierDeps——跨对象的能力注入必须在路由注册处显式传递（contactExtractor/startContactInvestigation 双断线实证），ts 类型无法捕获可选字段的装配缺失。
- 端到端实证：TORASUNG（torasung.vn 死站）深抓零产出→自动 spawn→调查纠错发现 torasung.com.vn→合并回写 support@torasung.com.vn+Zalo/电话×2→COMPLETED→池条目 ENRICHED→主对话送达。
- **全面审查加固（同日二审）**：①电话锚定反向包含须引文数字≥7 位——零数字/零星数字引文的 includes 空串语义曾是任意编造号码的借壳通道；②调查目标书注入消毒——企业名/域名源自抓取不可信内容，剥离控制字符防任务书结构改写；③每日预算闸 fail-closed（计数查询失败不 spawn）；④去重强化——域名品牌词（首段≥5 字符：torasung.vn≡torasung.com.vn）+名称包含匹配（≥6 字符：完整法人名含池内简写），防 agent 发现全名时回写落错条目致原候选误判「不可得」；⑤扫描器 outcomeWrittenAt 闸+写失败不标记重试——防每周期重复读池与瞬时故障固化；⑥前端补齐电话/Zalo 渲染与 outcome 三态 surface（调查中/不可得/未竟——与「从未调查」视觉可辨）。

### 2026-12-23 升级通道收尾加固：并发写根治+提取噪声过滤+时钟域纪律

- **池记录并发写根治（行锁 delta 变异）**：`PROSPECT_POOL` 系单条 jsonb 记录、items 数组级覆写——深抓与调查合并同发互冲（合并成果被静默冲掉即诚实闭环断裂）。新增 `Repository.mutateWorkspaceRecord` 原语：tenantTx 内 SELECT FOR UPDATE 行锁串行化读-改-写，mutation 纯函数契约（重试可重放），插入竞态 ON CONFLICT 重试循环（双并发写不存在记录——一胜一重放，两成果并存唯一记录），noop/written 精确语义、重试耗尽抛错不静默。五写入方按意图全迁移：①轮末 prepend-new（轮子从不修改旧条目，纯增量前置+id 去重）②enrich/promote/dismiss/restore replace-item（`mergeReplacementWithLatest`——升级通道 write-once 字段 contactInvestigation*/contactEnriched* 以最新为准只进不退，联系方式数组并集保全部落，管线字段替换写胜）③蓝图重推演 preserve（零触碰 items）④register 合并/入池行锁 delta（并发登记竞态重检红利：双调查同登新主体外侧去重双 miss，锁内 id 确定性重检后到者拦截）⑤扫描器 outcome 回写。PG 真实并发行为锁在案（max:10 池真并行非空虚证明）。
- **回复草稿时钟域纪律（flake 根治）**：`draftMatchesLatest` 跨时钟域比较曾是全量回归 flake 与生产误报 409 同源——draft.createdAt 系 DB 容器时钟、occurredAt 系 app 宿主机时钟，docker VM 毫秒级漂移致相邻写入偶发倒挂。修复后只比较 createdAt 同域时钟：「草稿后是否有新往来」本由插入序完整表达；occurredAt 因发件人时钟错误落未来的场景用它拦截反致永久误锁。
- **噪声邮箱语义过滤（证据驱动）**：Al-Haitam 实证 john@/jane@/jdoe@/doej@ 系表单模板演示残留——`TEMPLATE_RESIDUE_EMAIL_RE` 语言/市场中立格式判别（doe 族个体+whistleblow 举报通道——逐字真实但永非采购联络）+模板簇规则（doe 族命中且裸 john/jane 同页并存即 John&Jane Doe 签名对实锤整簇剔除；单发裸 john/jane 不动——真人名误伤代价高于漏判）。regex 兜底路径同款簇过滤接入，提取器 AI 主路径与兜底互斥不破。存量数据已按同一套域层逻辑 scrub（dev 3 条/prod 0 条）。
- **单证署名读时投射（seller-name 双链）**：版本快照 seller.name 固化于创建一刻——foreignTradeName 后登记或更正的，快照把错误署名铸进所有下游外贸单证（报关/收汇/信用证只认注册外文名）且永无救济。双链修复：①capture——新版本创建即按 `foreignTradeName ?? name ?? legalName` 烘焙；②读时投射——`withLiveSellerName`（lib/seller-name.ts）在服务出值层以企业记录现值覆盖快照署名，商业条款仍由不可变版本冻结（投射产出新对象，与 simulation 补显同范式，快照分文不动）。三服务点接线：trade-documents requireQuote（pdf/preview/zip）、quote-attachment 发送链、quotations GET /:id（web 预览同源）。行为锁 11/11（capture/投射/退化/纯函数优先级）。
- **运行失败分类持久化（error_kind 列——签名表脆弱性根治）**：任务投影护栏分类此前靠中文文案签名表猜测（引擎只持久化 message）——签名漂移即整族误标，实证：conversation_reply「原渠道回复」「培育期」护栏正确执法被渲染红色系统失败。根治：引擎在失败一刻本就知道分类（`isPermanentBusinessError` 刚决定重试策略），知识不得丢弃——`durable_runs.error_kind`（business/system）随失败落库，listRuns/queryRun/内存执行器全链透出，投影 `failureKindOf` 以列为权威、签名表仅存量行回落（并已扩 conversation_reply/assertContact 族）。行为锁：投影层列优先 6/6 + 引擎级真实 PG 端到端（4xx→business 持久化、5xx→system）19/19。
- **外文注册名更正链（署名事实源写路径闭合）**：拟稿署名优先级 `companyRow.foreignTradeName ?? profile 槽位 ?? null`——null 时保留中文原名、**绝不音译杜撰**（外贸单证署名错误即法律效力风险）。此前读路径已闭环但企业记录写路径缺失（仅建档一刻可填，事后无更正通道）。补齐垂直链：`PATCH /api/v1/companies/:id/registry`（OWNER/ADMIN 限定——法人级事实，audit `company.registry_updated` 落库；null 显式清除、纯空白 400）+ 仓储 `updateCompanyRegistry` 双实现 + 设置页企业档案 tab 顶部「对外贸易注册信息」区（中文注册名只读呈现、外文名 OWNER/ADMIN 可编辑、改动检测置灰、其余角色只读降级）。行为锁：越权 403/跨租户 404/审计落库/清除路径。
- **电话等价类去重**：`phonesEquivalent`/`dedupePhonesByEquivalence`——归一化（剥非数字+剥前导零：00 国际前缀与 0 干线前缀同剥）后较短串 ≥8 位且互为后缀即同号（'0962 775 187'↔'+84 962 775 187' 实证病灶）；短于 8 位退化为精确相等（市内短号后缀碰撞风险不可接受）。三处接入：深抓收集点（domain deepEnrich）/调查合并路径/replace-item 并集合并。

**批次 E 完成商业跟进（执行方案 7.1-7.4 · 完成标志「每个优先对象都有证据、缺口和下一动作，已结束采购不算近期商机」）**：
- **两状态真实可达**：`qualificationStatusOf` 扩展九维证据驱动派生——`purchaseTiming=在期+逐字证据` 攀升 PROVEN_DEMAND（已证实需求）；再叠 `contactability=已定位+证据` 攀升 ACTIONABLE_OPPORTUNITY（可跟进商机）。**机械红线：purchaseTiming=历史禁攀升——已结束采购无论联系人多完备都不算近期商机**（mutation 红绿闭环）。存储不变（verdict 仍 QUALIFIED_BUYER）派生统一——架构干净。
- **装配联查**：`buildQualificationDimsIndex` 一次性构建 qualificationId→九维证据索引（防 N+1），workbench snapshot 与 frontier 路由双装配点共用——四入口同一份派生事实。pool item 的 investigationKey+qualificationId 引用链（批次 B 落库）为联查路径。
- **三要素透出**：视图新增 `evidence`（带逐字证据维度原文摘要）/`gaps`（未知/未定位维度诚实清单，不编造）/动态 `nextStepHint`（缺口驱动——联系方式未定位的在期需求优先核实责任人而非泛泛提示）。前端 Explorer 台账行内透出（证据/缺口/下一步三块）。
- **连锁修复**：前端 `isAiReviewed` 补认两攀升态（否则证据更完备的候选反被判未研判）。
- 采购链深度六模块（purchase-trails/decision-chain/contact-assurance/procurement-watch 等）能力本在案——批次 E 接通的是**状态派生与视图透出**层；联系方式分层核实（7.3）/跟进倒排（7.4）/反馈学习（7.5）系既有深度实现继续服役。

**批次 C 增强层·推测用途机制（执行方案 5.1/5.3）**：
- `workflows/use-hypotheses.ts`：缺用途产品的应用场景推测生成器——chatProvider 通用通道（不扩 ModelGateway 接口），产品名幻觉过滤（输出产品必须来自输入集防张冠李戴）+非法输出诚实降级空集；`confidence` 永久 `speculative` 一级——不存在"高置信推测"的语义逃逸。
- **隔离红线**：推测持久化于独立 workspace kind `HYPOTHESIZED_USE`——与 claims 事实层机械隔离，`loadBusinessClaims` 永不可达，就绪判定/对外承诺天然不消费（机制隔离非自律，测试实证零感染）。用户确认是推测升级为正式事实的唯一路径。
- **澄清变形**：推测在案时用途问题从开放式（「主要用于什么场景？」）转确认式（「推测用途 X（推测用途，依据 Y）——对吗？」）——方案 5.3 负担形态：组织描述降为确认/修改/稍后三选一；无推测保持开放式不编造。族谱合并在变形之后继续生效。
- **触发装配**：`profile_analysis` 完成后对缺用途产品生成推测（有缺口且 chatProvider 可用才执行的成本门控）；生成失败静默——推测只是提问弹药非必需产物，不阻断摄入主流程。
- 摄入差异摘要前端可见化（方案 5.2 收官）：重复摄入时完成卡片前置 Notice「新增 X 条/继承 Y 条无需重复审批」；首次摄入（全新增）不赘述。

**成本刹车（1.4，后端确定性强制）**：
- 查询类动作（web_search/procurement/supply_chain）与抓取类动作（fetch_page/deepdive）各有次数硬顶（AGENT_INVESTIGATION_MAX_QUERIES 默认 15 / AGENT_INVESTIGATION_MAX_FETCHES 默认 30）——耗尽即拒并指引「缺口声明+充分性收尾」，软返回非错误（避免触发失败熔断器语义混淆）。
- 零产出熔断：连续 5 次消费动作无产出（登记/缺口/计划调整）即硬拒，3 次起输出警告；产出动作重置连击。
- 80% 水位收敛提示注入工具输出（budgetWarning 字段）——agent 收到即开始收尾纪律。
- 余额闸天然覆盖调查运行（同一 provider 链计量）；token 级调查专项预算归后续精细化。

### 2026-12-18 交互完备性纪律（Groschopp 族缺陷根因防护）

全面交互审查（获客→核验→触达→拟稿→履约全链）确诊的缺陷家族共性：**数据或能力在系统内存在，但用户界面无从看见或无法触达**——核验任务为零的客户、库里躺着却不可见的官网邮箱、被 catch 吞掉的批量失败。新增任何实体、状态或能力时，必须同步回答三个问题，缺一即为断点：

- **用户在哪个界面看到它？** 实体入库即有状态，每种状态必须在某个 UI 面可见（列表/面板/引导卡点三有一），不允许「只进不出」的暗数据。
- **用户凭什么知道下一步？** 每种终态/阻塞态必须自带解锁路径或援手（错误文案说真话、说人话，不写与实际原因不符的万金油话术；解锁顺序在文案中可推导）。
- **失败如何不静默？** 批量/异步操作的逐项失败必须携带「哪一项+什么原因」上浮到操作发起面；`catch` 只计数不记因等于丢失。部分失败不得呈现为成功样式。

履约主动去信（催款/发货通知/单证传递）与回复来信共用 `reply_generate_draft` 结构化管道，`purpose` 入参是运营意图与业务事实进入拟稿上下文的唯一通道（`conversation_reply` 工作流→`ConversationReplyInput.purpose`→生成提示词逐字采用纪律）；purpose 存在时禁止复用旧稿（两道闸：load-context 复用裁决与 validate-persist `reuseExisting`），无 purpose 的重复调用仍须复用待审稿防堆积。严禁在聊天正文直接代写完整客户信件——聊天文本无复核队列、无渠道锚点、复制外发无证据链。
