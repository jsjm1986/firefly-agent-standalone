# 萤火 AI · B2B 外贸经营 Agent

萤火 AI 是面向中国 B2B 制造企业的对话驱动外贸经营系统。它不是“给传统后台加一个 AI 按钮”，而是把企业资料、市场研究、买家开发、客户核验、触达回复、询盘商机、报价订单、贸易单证、内容复盘和托管运营串成一条**可审批、可恢复、可审计**的业务闭环。

系统的基本分工是：

- **AI 负责理解、研究、生成和编排**：资料抽取、市场研究、买家分析、邮件草稿、回复建议、复盘解释、内容生成。
- **确定性系统负责权限、事实、状态、金额和副作用**：租户隔离、事实复核、客户去重、触达门禁、报价计算、订单履约、配额扣减、审批执行。
- **人负责关键拍板**：事实确认、目标市场选择、客户核验、触达审批、RFQ 响应、报价与订单确认。

> 当前仓库是独立公开版本，适合技术评估、私有化部署和二次开发。生产上线前必须完成密钥、邮件域名、数据合规、备份恢复、部署方式和安全审查；它不是无需配置即可商用的 SaaS 成品。
>
> 能力边界先看清楚：当前真实自动外发闭环以企业邮箱为主；配置 `WHATSAPP_CLOUD_CONFIG` 后可接入 WhatsApp Cloud API 官方收信，并在 24 小时窗口内对最新来信逐条确认回复，不支持主动首联或群发，未配置时仍是人工复制与往来登记；LinkedIn/Facebook 是半自动触达与往来管理，不是完整 API 自动收发；支付与自动续费尚未接入。

## 目录

- [端到端业务闭环](#端到端业务闭环)
- [核心能力](#核心能力)
- [Agent 与动态 UI 架构](#agent-与动态-ui-架构)
- [技术架构](#技术架构)
- [模型路由](#模型路由)
- [外部集成](#外部集成)
- [安全、多租户与一致性](#安全多租户与一致性)
- [快速开始](#快速开始)
- [主要环境变量](#主要环境变量)
- [验证](#验证)
- [当前明确边界](#当前明确边界)
- [文档索引](#文档索引)

## 端到端业务闭环

```text
企业资料导入 / 官网导入
  ↓
资料解析与企业归属确认
  ↓
企业画像 → 事实主张复核 → 缺口澄清
  ↓
产品 AI 作业说明书 / 外贸能力诊断
  ↓
市场研究 → 目标市场选择
  ↓
买家发现 → 买家补全 → 核验入池
  ↓
首次触达 / 跟进草稿 → 人工审批 → 邮件执行或人工复制
  ↓
统一会话 → 来信分诊 → 回复草稿
  ↓
目录询盘 / RFQ → 商机评估 → 报价
  ↓
订单登记 → 出运 / 收款 / 冲销 / 复购
  ↓
发票、箱单、合同等贸易单证
  ↓
经营复盘 → 内容生成 → 关系维护 → Autopilot 下一轮运营
```

这条链路的关键不是“自动发邮件”，而是每一步都有事实来源、状态门槛、审批边界和可追踪记录。

## 核心能力

### 1. 企业资料、画像与事实地基

- 支持 ZIP 资料包、单文件和官网 URL 导入；单文件默认上限 25 MB，ZIP 最多 60 份资料，解压总量上限 64 MB。
- 支持常见文档、表格、PDF、文本、HTML、图片和部分音视频容器；文件名、MIME、空文件、大小和路径均有白名单校验。
- AI 抽取结果先形成“事实主张”，不会直接成为对外事实；必须经人工批准后才可用于触达、内容、报价和回复。
- 对产品、用途、证书等缺口生成澄清任务，可跨天等待用户补充资料或回答。
- 敏感事实、未批准事实和失效事实不会进入对外草稿。

### 2. 产品 AI 作业说明书与全链路作业档案

系统会把企业事实、资料库、价目表、公开检索词和企业记忆编译成给 AI 使用的产品作业说明书，包括：

- 产品定义、业务形态、英文标准名、别名、HS/CPV 编码；
- 正向检索词和负向排除词，降低买家搜索跑偏；
- 目标买家角色、高意向采购信号、无效买家剔除规则；
- 底价、MOQ、交期、包装和交付边界；
- 可对外引用背书、禁说红线和 AI 就绪度；
- 用户锁定字段，重新编译时不覆盖人工修订。

它解决的是“模型每次重新猜企业”的问题，把产品知识变成可维护、可复核、可注入 prompt 的结构化资产。

这层能力现在已扩展为全链路 AI 作业档案：

- `COMPANY_AI_PROFILE` 企业画像 AI 作业契约：沉淀企业定位、核心卖点、目标/剔除买方、沟通边界和严禁承诺红线；
- `MARKET_AI_PLAYBOOK` 分国市场打法：按国家维护检索词、买家角色、准入门槛、触达语种、通道顺序、商务护栏和当地红线；
- `BUYER_AI_BRIEF` 单客作业档案：沉淀客户摘要、切入抓手、绑定产品、报价覆盖、客户记忆、人工批注和单客红线；
- `ASSESSMENT_AI_DIRECTIVES` 评估执行护栏：把外贸能力评估转化为合规闸门、市场导向、付款底线和发信节流；
- 档案字段支持人工修订和锁定，重新编译不会覆盖人工定调；
- 画像核准、目标市场选定、买家入池后会自动异步编译对应档案；批示驳回理由也会反哺单客红线和企业记忆；
- 系统会扫描跨档案冲突，并评估是否具备半自动/全自动托管就绪条件，避免资料不足时误入全自动。

### 3. 四川外贸能力诊断

仓库内包含面向四川制造企业的外贸能力诊断能力：

- 四川六大优势产业与通用制造分类；
- 六力模型、24 项二级指标、A/B/C/D 分档；
- T1–T8 堵点归因、首单路径建议、培育梯队判断；
- 合规红线一票降档；
- 可结合资料库、画像、市场报告、价目表、客户、订单、邮箱和 Autopilot 状态生成《一企一档》。

这使项目不仅能做获客执行，也能服务政企场景下的企业诊断、培育和分层运营。

### 4. 市场研究与公开采购情报

市场研究支持多类证据来源：

- OpenAI/DeepSeek 联网研究公开网页；
- UN Comtrade 官方贸易统计；
- TED、PNCP、英国、越南、World Bank、Compras BR 等公开采购数据；
- 特定演示场景下的历史归档数据。

业务规则包括：

- 必须先有企业画像和足够事实依据；
- 市场报告绑定产品事实指纹；
- 产品或用途依据变化后，旧报告会要求更新；
- 目标市场由用户明确选择，不由模型擅自决定；
- 不支持的采购国家会明确返回不支持，不伪造数据。

在目标市场管理之上，系统还提供全球目标市场组合：

- 覆盖全球 249 个国家和地区（排除中国），可按 ISO 代码、中英文国名或区域包增删；
- 支持高/中/低优先级、暂停和永久排除；
- 支持 `FOCUSED` 定向深耕和 `GLOBAL_AUTO` 全球自动滚动拓展两种模式；
- 区域包覆盖东南亚、中东、欧洲、拉美、北美、非洲、日韩澳新与中亚等常见外贸板块；
- 与旧目标市场选择、分国打法、AI 选国推荐、勘探图谱和 Autopilot 托管保持同步。

### 5. 买家发现、补全与客户核验

- 按产品、国家、买家类型、应用场景和采购信号发现候选买家。
- 新增 AI 需求驱动勘探：不再依赖固定行业模板，而是基于企业画像、产品说明书、价目表和记忆推导下游需求买方画像。
- `DISCOVERY_FRONTIER` 会持续记录“国家 × 产品”的非重复勘探图谱和宽网候选池，搜索前硬排除已见客户、历史线索和拉黑域名。
- DeepSeek Search/Fetch 可用于全球当地语种官网直查与网页正文解析；候选先宽网回收，再由 AI 批量拦截同行、上游供应商和无关企业。
- Stage-2 会对官网正文、邮箱/采购入口、法人信息、MX/HTTPS 等做深度验真，合格候选可一键导入客户工作台。
- 买家情报按 T1 官方注册/招采、T2 域名与官网、T3 商业数据源、T4 公开新闻分层核验，并计算权威评分与保鲜周期。
- 支持买家档案、采购信号、供应链、公开采购和授标记录复核。
- 可复用 90 天内同范围有效候选，自动去重并排除负面反馈、排除域名和坏联系方式。
- Apollo/Hunter 可用于授权域名下的商业联系人补全与邮箱验证；系统不用公司名猜域名，不编造邮箱。
- 买家进入客户工作库后仍需完成核验：客户状态、联系人、渠道、域名、停联状态和既有往来都会被检查。
- 未核验客户不能直接进入正式触达。

### 6. 触达、回复与统一会话

- 支持首次触达、批量触达、跟进序列和来信回复草稿。
- 草稿有版本替代链、证据 Claim、过期检测和状态机约束。
- 客户回信后自动停止后续序列。
- 支持 SMTP/Zoho 企业邮箱发送与同步，也支持手动复制执行和截图/手工录入站外往来。
- 邮件中心提供邮箱状态、未归属发件人认领、主动同步、外语来信中文翻译、AI 双语拟稿/润色、草稿保存和直接发信。
- 发信可按配额、预热和退信熔断约束附带企业资料库画册/认证文件，或附带正式报价单/PI PDF。
- 退订、硬退信、休假、转介、目录询盘和 RFQ 会被分诊处理。
- 客户明确退订或暂停联系时，系统会在执行前阻断；恢复联系必须填写重新同意依据。
- 上一封邮件仍处于发送中、渠道不一致、客户停联或未到培育约定时间时禁止继续触达。

当前真实自动外发闭环以**企业邮箱**为主。配置 `WHATSAPP_CLOUD_CONFIG` 后，WhatsApp 可经 Cloud API 官方收信，并在 24 小时窗口内对最新来信逐条确认回复（不支持主动首联或群发）；未配置时与 LinkedIn、Facebook 一样是渠道资产管理、人工复制触达和往来录入，不是完整 API 自动社交通信。

### 7. 询盘、商机与 RFQ

- 高意向来信可进入 RFQ 准备流程，生成或复用商机评估和回复草稿。
- 商机评估关注真实需求、数量、时间、决策链、技术适配和双方下一步。
- 未达到门槛不能创建真实商机。
- 商机阶段必须逐步推进，不能跳级。
- RFQ 响应属于红线动作，即使在全自动托管模式下也必须人工拍板。

### 8. 报价、订单与贸易单证

报价和履约是确定性核心，不交给模型自由计算：

- BigInt 有理数计算金额，不使用浮点数算钱；
- 支持 EXW/FCA/FOB/CFR/CIF/CPT/CIP；
- 校验币种精度、成本项目、保险、利润、物流、风险责任和有效期；
- 报价版本不可变，使用幂等键和 requestHash 防止重复创建；
- 订单必须基于 ready 报价和真实订单依据；
- 支持分批出运、收款、冲销、复购和超收原因确认；
- 发票、箱单、合同等单证必须有订单或出运依据；
- 单证按报价版本快照生成，可导出 PDF，不提供覆盖式修改；
- 对话内可查询/生成正式报价单、PI、商业发票、装箱单和销售合同 PDF，也可在审批后把正式报价 PDF 通过企业邮箱直接发给买家。

### 9. 内容生成、复盘与企业记忆

- 内容生成覆盖 VIDEO/IMAGE/ARTICLE 和 LinkedIn/Facebook/Website/Exhibition 场景。
- 生成结果是中文主稿、本地化文案、视觉 brief、storyboard 和 CTA，不是直接生成真实图片或视频成品。
- 素材上传必须确认版权和公开范围；未授权素材不能参与生成。
- 经营复盘聚合客户、会话、渠道、阶段流失、订单和收款，并生成行动建议。
- 企业记忆用于沉淀市场偏好、报价红线、邮件风格和已验证经验；客户记忆用于保留客户偏好、承诺和禁忌。
- 记忆有长度、数量、判重和防递归约束，但高风险对外动作仍应回到已确认事实和人工审批。

### 10. Autopilot 托管运营

Autopilot 将邮箱同步、来信分诊、联系人补全、买家入池、触达序列、发信节奏、退信熔断、审批包和每日战报串成循环。

自治级别分为：

- `SUPERVISED_BATCH`：多数动作进入批示包，人工一键放行；
- `FULL_AUTOPILOT`：部分低风险动作可自动执行；
- L1：低风险自动动作；
- L2_BATCH：批量审批；
- L3_REDLINE：红线动作，必须人工拍板。

关键约束：

- RFQ 永远是 L3_REDLINE；
- 常规目录/资料询盘只有在全自动模式且显式开启后才可能自动回复；
- 非买家工作时段会延后发送；
- 有发送间隔、每日上限、SMTP 预热和退信熔断；
- 批示驳回理由会沉淀到单客红线和企业长期记忆，影响下一轮拟稿；
- 开启更高自治前会检查企业资料、产品说明书、分国打法、邮箱配置、合规红线和跨档案冲突；
- 支持企业微信、飞书、钉钉、ntfy、通用 Webhook 和邮件推送每日战报或告警。

## Agent 与动态 UI 架构

当前快照包含百余个服务端工具，按 read/write/external 分级：

- read 工具不审批；
- write 与 external 默认需要审批；
- 真正外部副作用被限制在少量 external 工具；
- 审批可编辑参数，编辑后重新经过 zod 校验；
- 审批挂起不持有内存 Promise，进程重启后仍可恢复。

前端不是自由渲染 AI 输出。Agent 只能输出注册表内组件，当前包括 14 个通用组件和 21 个业务组件，例如：

- `CompanyProfileSummary`、`ClaimReviewList`、`EvidenceList`；
- `MarketComparisonTable`、`TargetMarketSelector`、`LeadTable`；
- `CustomerDetailPanel`、`ConversationTimeline`、`OutreachDraftEditor`；
- `OpportunityChecklist`、`QuotationIssues`、`DocumentChecklist`；
- `ContentProjectCard`、`ReviewReportCard`、`SourceIntake`、`ProfileClarification`；
- `ComparisonMatrix`、`ChartBlock`、`EditableTable` 等跨行业通用决策组件。

`present_interactive_ui` 可以把对比矩阵、图表、可编辑表格和表单作为受控 UI 块入流；用户交互继续通过 `UiAction` 回流服务端校验与审计，模型不能输出任意 HTML 或脚本。

所有组件 props 都由服务端 zod schema 校验；未注册组件或非法 props 不会进入事件流。

## 技术架构

| 模块 | 说明 |
| --- | --- |
| `apps/web` | React 19 + Vite + AntD；对话主界面、组件注册表渲染器、确定性业务页面 |
| `apps/server` | Fastify 5；认证、租户、REST/SSE 控制面、Agent 工具装配、工作流 worker |
| `packages/harness` | 自研 Agent 运行时；append-only thread events、审批门、steer、压缩、记忆、崩溃恢复 |
| `packages/durable` | 嵌入式持久工作流引擎；step checkpoint、sleep、signal、取消、at-least-once 恢复 |
| `packages/domain` | 业务纯逻辑；模型网关、报价引擎、状态机、采购情报、评估逻辑 |
| `packages/shared` | 共享类型、错误协议、UI 组件注册表和事件契约 |
| `infra/migrations` | PostgreSQL 迁移；sha256 冻结，应用后不可改 |

前端保留少量确定性专业页面：`/inbox` 统一会话、`/library` 资料库、`/market` 市场、`/portfolio` 买家档案、`/assessment` 外贸能力诊断、`/quotation` 报价、`/content` 内容、`/integrations` 集成和 `/settings` 设置；对话首页仍是主要工作入口。

架构细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。集成和 RLS/security definer 注意事项见 [docs/INTEGRATION-NOTES.md](docs/INTEGRATION-NOTES.md)。

## 模型路由

`MODEL_PROVIDER` 支持：

- `fake`：本地开发和测试，不访问真实模型；生产环境禁止；
- `openai`：全部模型能力优先 OpenAI；
- `deepseek`：全部模型能力优先 DeepSeek；
- `hybrid`：研究类优先 OpenAI，执行类优先 DeepSeek。

在 hybrid/openai 配置下，如果 OpenAI 明确出现 token、余额或配额耗尽，系统会在冷却窗口内切换到 DeepSeek 容灾，并在结果中保留真实 provider 溯源。普通网络错误、鉴权错误或非额度异常不会被静默遮蔽。

## 外部集成

| 能力 | 依赖 | 当前状态 |
| --- | --- | --- |
| 企业画像/市场/买家研究 | OpenAI、DeepSeek | 已接入，依赖模型和公开网页质量 |
| 全球精准寻客 Search/Fetch | DeepSeek API | 已接入，依赖 key、接口可用性和证据质量 |
| 买家权威情报 | GLEIF/Wikidata/SEC/Companies House/RDAP/DNS/公开 RSS | 已接入分层核验框架，覆盖和可用性因国家/企业而异 |
| 执行类草稿/回复/复盘/内容 | DeepSeek 或 OpenAI | 已接入 |
| 企业邮箱发送/同步 | SMTP/IMAP、Zoho OAuth | 已实现真实通道 |
| 商业联系人补全 | Apollo、Hunter | 已实现客户端逻辑，需配置 key 和授权 |
| 货运/供应链记录 | Panjiva | 已预留授权接入，依赖订阅覆盖范围 |
| 官方贸易统计 | UN Comtrade | 已实现 |
| 公开采购 | TED/PNCP/英国/越南/World Bank/Compras BR | 已实现部分国家覆盖 |
| 社交通道 | LinkedIn/WhatsApp/Facebook | WhatsApp 配置 `WHATSAPP_CLOUD_CONFIG` 后支持官方收信及 24 小时内逐条确认回复，不支持主动首联或群发；LinkedIn/Facebook 为资产管理、人工复制和往来录入，非完整 API 自动发送 |
| 通知推送 | 企业微信、飞书、钉钉、ntfy、Webhook、邮件 | 已实现 |
| 在线支付 | 未接入 | 只有套餐、配额和人工账单订单 |

## 安全、多租户与一致性

- JWT 12 小时；角色为 OWNER/ADMIN/OPERATOR/REVIEWER/VIEWER。
- repository 显式 tenant 过滤，PostgreSQL RLS + `FORCE ROW LEVEL SECURITY` 兜底。
- 跨租户访问返回 404，不暴露资源是否存在。
- 写操作和外部副作用默认进入审批；审批执行前重新校验业务状态。
- 报价、订单、单证使用不可变版本、幂等键、requestHash 和乐观并发。
- 邮箱 token 等敏感配置应使用 `EMAIL_TOKEN_ENCRYPTION_KEY` 加密存储。
- 审计记录覆盖关键业务动作、审批、工作流和外部副作用。
- durable workflow 采用 at-least-once 语义；副作用 step 必须使用幂等键。

## 快速开始

要求：

- Node.js 22+
- Docker（本地 PostgreSQL）
- npm

首次运行：

```sh
npm install
cp .env.example .env
npm run db:up
npm run migrate
npm run build
npm start
```

打开：<http://127.0.0.1:8787>

说明：

- `npm run build` 会执行全仓 typecheck 并构建前端 `apps/web/dist`。
- 后端会直接服务已构建前端；如果不先 build，8787 只能看到 API，不会有完整界面。
- 默认 `MODEL_PROVIDER=fake`，适合本地演示，不会产生真实模型调用。

开发模式：

```sh
npm run dev        # 后端，默认 127.0.0.1:8787
npm run dev:web    # 可选：Vite 前端，默认 127.0.0.1:5173
```

本地演示账号：`egoint / testpass123`。该账号只用于本地演练；公开部署必须关闭演示登录、修改默认密钥，并检查演示租户和 fake 数据。

## 主要环境变量

完整变量以 `.env.example` 和 `apps/server/src/env.ts` 为准。常用项如下：

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | PostgreSQL 连接；生产必填，本地默认 `postgres://firefly:firefly@127.0.0.1:5433/firefly` |
| `JWT_SECRET` | 至少 16 位；生产必须更换 |
| `MODEL_PROVIDER` | `fake` / `openai` / `deepseek` / `hybrid` |
| `OPENAI_API_KEY` / `DEEPSEEK_API_KEY` | 对应模型供应商 key |
| `PORT` / `HOST` | 后端监听地址，默认 `8787` / `127.0.0.1` |
| `PUBLIC_APP_URL` | 前端公开地址；OAuth 回跳和生产部署需要 |
| `UPLOAD_DIR` / `MAX_UPLOAD_BYTES` | 上传文件存储与大小限制 |
| `EMAIL_TOKEN_ENCRYPTION_KEY` | 邮箱连接 token/凭据加密密钥；生产保存邮箱凭据前必须配置 |
| `AGENT_MAX_STEPS` / `AGENT_COMPACTION_TRIGGER_*` / `AGENT_SLIM_TOOL_*` | Agent 步数、长上下文保留与前情压缩护栏；默认值可直接使用 |
| `ZOHO_CLIENT_ID` / `ZOHO_CLIENT_SECRET` / `ZOHO_REDIRECT_URI` | Zoho 企业邮箱连接 |
| `HUNTER_API_KEY` | Hunter 邮箱与采购岗位验证 |
| `APOLLO_API_KEY` | Apollo 商业联系人补全 |
| `PANJIVA_CLIENT_ID` / `PANJIVA_CLIENT_SECRET` / `PANJIVA_API_KEY` | Panjiva 授权访问 |
| `BILLING_ENFORCEMENT_ENABLED` | 是否强制套餐配额扣减 |
| `DEV_LOGIN_ENABLED` / `DEMO_LOGIN_PASSWORD` | 本地演示登录；生产应关闭 |
| `FIREFLY_PRIVATE_TENANT_ID` | 私有案例租户；命中后必须使用真实凭证会话 |

`.env`、上传文件、日志和本地运行产物不应提交到仓库。

## 验证

```sh
npm run typecheck
npm test
npm run format:check
```

`npm test` 串行运行后端、PostgreSQL 集成和前端 jsdom/tsx 测试。串行是有意为之：部分集成测试共享持久工作流数据库和恢复机制，并行会互相干扰。

PostgreSQL 集成测试默认连接 `127.0.0.1:5433/firefly_test`。首次本地完整运行前创建一次：

```sh
docker compose exec postgres psql -U firefly -d firefly -c 'CREATE DATABASE firefly_test;'
```

测试库不存在时，相关集成测试会按现有机制跳过，不会伪装成通过。

贡献代码前建议启用仓库钩子：

```sh
git config core.hooksPath .githooks
```

## 当前明确边界

为了避免误用，以下边界需要明确：

1. 系统不是“全渠道全自动外贸机器人”；当前真实自动外发闭环以企业邮箱为主。
2. LinkedIn/Facebook 尚不能被视为完整 API 自动收发通道；WhatsApp 仅在配置 `WHATSAPP_CLOUD_CONFIG` 后支持官方收信与 24 小时窗口内逐条确认回复，不支持主动首联或群发。
3. 内容生成输出文案、脚本和视觉 brief，不输出真实视频或图片成品。
4. 公开采购情报只覆盖部分国家和数据源；不支持的地区应视为无数据，而不是没有商机。
5. 支付、自动续费、发票和支付 webhook 尚未接入。
6. 退订/停联能力已经存在，但完整 GDPR/PIPL/跨境数据合规仍需部署方补齐流程和审计。
7. Autopilot 的生产效果依赖邮件域名信誉、SMTP 预热、买家数据质量和人工复核，不建议无灰度直接全开。
8. `email_send` 在企业 SMTP 邮箱可用时执行真实发送；未配置可用邮箱时只记录审批与审计，不会伪装成已送达。
9. 服务端当前以 `tsx` 直跑，单实例/私有化部署清晰；多实例 SaaS 化需要专项压测和部署设计。
10. 仓库暂未包含 LICENSE 文件；在补充许可证前，请按授权评估和私有化二次开发场景对待。

## 文档索引

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：架构契约与系统设计
- [docs/INTEGRATION-NOTES.md](docs/INTEGRATION-NOTES.md)：迁移、RLS、security definer 和集成注意事项
- [docs/业务流程与交互验收报告.md](docs/业务流程与交互验收报告.md)：业务流程验收记录
- [docs/企业资料与客户长期经营验收.md](docs/企业资料与客户长期经营验收.md)：资料、客户与长期经营验收记录
- [docs/信息质量与来源优化计划.md](docs/信息质量与来源优化计划.md)：信息质量和来源优化计划
