# 萤火 AI 外贸部 — 新版前端 UI 交付与技术对接指南

## 1. 交付包目录总览

本交付包完整保留了 `firefly-agent-standalone` 项目的全部现有前后端源码、数据库迁移脚本、共享核心包与原有文档，并附带已完成多轮业务打磨和视觉定稿的新版高保真交互式前端原型：

```text
firefly-agent-standalone/
├── ui-prototype/
│   └── firefly_workbench_ui.html      # 【定稿】新版「线上外贸部」高保真交互式前端 UI 原型（浏览器直接打开即可演示）
├── apps/
│   ├── web/                           # 现有前端源码（React 19 + Vite + Ant Design，共 114 个源码文件）
│   └── server/                        # 现有后端源码（Fastify 5，共 26 个路由模块 / 161 个接口）
├── packages/
│   ├── domain/                        # 核心领域模型与业务逻辑
│   ├── durable/                       # 持久化任务与工作流引擎
│   ├── harness/                       # Agent 编排与工具调用框架
│   └── shared/                        # 前后端共享类型与工具函数
├── infra/
│   └── migrations/                    # 全量 PostgreSQL 数据库迁移脚本（共 44 份 SQL 文件）
├── docs/
│   ├── HANDOFF_UI_REFACTOR_GUIDE.md   # 【本文档】新版 UI 重构与前后端接口/数据表映射指南
│   ├── API_AND_DB_INVENTORY.md        # 自动提取的后端全量接口与数据库表清单
│   ├── ARCHITECTURE.md                # 原项目系统架构文档
│   ├── INTEGRATION-NOTES.md           # 原项目集成说明
│   └── *.md                           # 既有业务流程验收与数据优化文档
├── docker-compose.yml                 # 本地容器编排
├── .env.example                       # 环境变量模板
├── package.json / package-lock.json   # 依赖清单与脚本
└── README.md / AGENTS.md              # 项目启动说明与协作规范
```

---

## 2. 重构核心原则（零破坏后端）

1. **后端零破坏**：严格保持 `apps/server` 现有接口契约、`packages/*` 核心领域逻辑与 `infra/migrations/*` 数据库表结构不变，优先以**前端视图层重构**的方式落地新版 UI。
2. **视觉与交互设计规范**：
   - 主色：`#165DFF`（科技蓝），页面底色：`#F6F8FB`，卡片纯白 `#FFFFFF` + 1px `#E5E9F2` 细描边 + `8px` 圆角。
   - 字体栈：`'Inter', 'PingFang SC', 'Microsoft YaHei', sans-serif`，数字与单证金额采用 `tabular-nums` 等宽对齐。
   - 布局规范：左侧 236px 固定导航栏（7 大核心板块，去冗余，主流程闭环）；顶部状态栏展示托管状态、邮箱轮询状态与快捷入口；全局右侧滑出 `360° 客户全景画像与多渠道触达抽屉`。

---

## 3. 七大核心业务模块与现有后端 API / 数据库映射表

| 新版 UI 板块 (`ui-prototype/firefly_workbench_ui.html`) | 核心业务能力与交互定稿 | 对接现有后端路由 (`apps/server/src/routes/`) | 对应数据库核心表 (`infra/migrations/`) |
| :--- | :--- | :--- | :--- |
| **1. AI 外贸大脑** | 中枢指令对话、`📎 导入企业/客户资料` 快捷入口、待审批外发队列、后台自动化引擎运行态 | `threads.ts`, `conversations.ts`, `autopilot.ts`, `source-intake.ts`, `deterministic-ui-actions.ts` | `threads`, `messages`, `autopilot_*`, `source_intake_*` |
| **2. 精准获客** | 5 维 B2B 专业筛选矩阵（目标市场区域、HS 编码/采购品类、买方企业类型、高意向与规模信号、必备联系方式），展示全渠道联系标签并支持一键入私海池 | `market.ts`, `market-report-html.ts`, `ai-dossiers.ts`, `customer-portfolio.ts` | `market_*`, `ai_dossiers`, `customers` |
| **3. 客户池 CRM** | 5 大跟进生命周期标签（`全部私海` / `待首次触达` / `多渠道跟进中` / `高意向/报价中` / `已成交/复购`）、外部历史客户表格导入与 AI 自动阶段归类、单客/批量个性化多渠道触达、待拍板发信审批 | `customer-portfolio.ts`, `outreach.ts`, `source-intake.ts`, `operations.ts` | `customers`, `customer_*`, `outreach_*` |
| **4. 全渠道沟通中心** | 通道感知顶部工具栏（多域名邮箱切换/接入、WhatsApp Business 业务号切换/接入、LinkedIn/FB 对话截图上传 OCR 归档）、中英双语对照译文、结合实时上下文的 `AI 下一步推进建议` | `mail-center.ts`, `email-connections.ts`, `conversations.ts`, `source-intake.ts`, `integrations.ts` | `mail_*`, `email_connections`, `conversations`, `messages` |
| **5. 报价与外贸单证** | 基于 **ICC Incoterms® 2020** 的 5 合 1 智能制单引擎（正式报价单 / PI / 商业发票 CI / 装箱单 PL / 外贸合同），动态显隐港口与费用字段、精确公式 `CIF = CFR ÷ (1 - 1.1 × r)`、USD/EUR/CNY 实时汇率换算与英文大写同步、UNECE CBM 与净重/毛重联动校验 + 履约订单管理 | `quotations.ts`, `trade-documents.ts`, `trade-orders.ts`, `product-specs.ts` | `quotations`, `trade_documents`, `trade_orders`, `product_specs` |
| **6. 企业画像** | 顶部企业概况与 4 项硬核制造指标；8:4 黄金比例排布交互式环形图「全球重点出口市场分布」（点选区域联动国别需求与准入研判）与紧凑版「制造业出海成熟度评估」（通用 6 维 × 18 项指标）；纯净正向「目标客户画像 ICP」、海外数字资产档案、产品库与 HS 编码归类、以及合并版「企业资料库与对外事实核准」 | `workspace.ts`, `trade-assessment.ts`, `trade-assessment-report.ts`, `product-specs.ts`, `company-media.ts`, `company-memory.ts`, `sources.ts`, `content-assets.ts` | `workspaces`, `trade_assessments`, `product_specs`, `company_media`, `company_memory`, `sources` |
| **7. 托管与通道配置** | 稳健/全自动托管模式切换、多域名发件邮箱池配置、WhatsApp 业务号绑定、企业 AI 长期记忆与风控底线管理 | `autopilot.ts`, `email-connections.ts`, `integrations.ts`, `company-memory.ts`, `audit.ts` | `autopilot_*`, `email_connections`, `integrations`, `company_memory`, `audit_logs` |

---

## 4. 增量交互点说明（前后端轻量扩展建议）

新版原型中以下 3 项新增高频外贸场景，**第一期可复用现有接口平滑落地**，无需重构数据库主干：

1. **外部老客户批量导入（Excel/CSV）与 AI 阶段判定**：前端解析 CSV/XLSX 后，可先复用 `source-intake.ts` + `customer-portfolio.ts` 批量写入客户池，并由后端 LLM 依据导入的跟进备注自动打上 `待首次触达` / `多渠道跟进中` / `高意向/报价中` 标签。
2. **LinkedIn / Facebook 社媒对话截图 OCR 归档**：复用 `company-media.ts` / `source-intake.ts` 上传聊天截图，调用多模态模型提取英文原文、中文译文与客户意图后，写入 `conversations.ts` 并关联到对应客户 ID。
3. **WhatsApp 业务号多账号管理**：复用 `integrations.ts` 持久化已绑定的 WhatsApp Business 账号配置，在「全渠道沟通中心」顶部筛选栏与「托管与通道配置」中双向同步。

---

## 5. 前端技术落地建议顺序

1. **Phase 1（框架与外壳）**：在 `apps/web` 中替换侧边栏导航、顶部全局栏、设计 Token 及右侧 `360° 客户画像抽屉` 组件。
2. **Phase 2（核心单证与企业画像）**：按 `firefly_workbench_ui.html` 迁移「报价与外贸单证」（Incoterms 2020 实时核算逻辑已完整内嵌在原型 JS 中，可直接抽离为纯 TypeScript Hook）与「企业画像」（Chart.js 环形图 + 雷达图）。
3. **Phase 3（获客 → 客户池 → 全渠道沟通闭环）**：对接 `market.ts`、`customer-portfolio.ts`、`mail-center.ts` 与 `conversations.ts`，完成全链路联调。
