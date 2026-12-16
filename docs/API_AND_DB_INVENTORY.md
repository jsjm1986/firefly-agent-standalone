# 萤火 AI 外贸部 (firefly-agent-standalone) — 后端接口与数据库全量清单

> 本文档由项目现有源码 (`apps/server/src/routes/*.ts` 与 `infra/migrations/*.sql`) 自动提取并校验生成，供技术团队进行前端 UI 重构对接与本地部署使用。

## 一、本地快速启动指南

```bash
# 1. 复制环境变量并按需填写数据库连接、LLM API Key、邮箱/渠道配置
cp .env.example .env

# 2. 启动基础依赖（PostgreSQL 等）
docker-compose up -d

# 3. 安装依赖并启动前后端开发环境
npm install
npm run dev
```

> 完整架构说明与集成细节请同步参阅同目录下的 `ARCHITECTURE.md`、`INTEGRATION-NOTES.md` 及根目录 `README.md`。

## 二、后端 REST / SSE 接口全量清单（共 26 个路由模块，161 个接口）

### `ai-dossiers.ts` (35 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/profile/ai-contract` |
| `PUT` | `/api/v1/companies/:companyId/profile/ai-contract` |
| `PATCH` | `/api/v1/companies/:companyId/claims/:claimId` |
| `GET` | `/api/v1/companies/:companyId/markets/playbooks` |
| `POST` | `/api/v1/companies/:companyId/markets/playbooks/compile` |
| `PUT` | `/api/v1/companies/:companyId/markets/playbooks` |
| `GET` | `/api/v1/companies/:companyId/customers/:customerId/ai-brief` |
| `POST` | `/api/v1/companies/:companyId/customers/:customerId/ai-brief/compile` |
| `PUT` | `/api/v1/companies/:companyId/customers/:customerId/ai-brief` |
| `POST` | `/api/v1/companies/:companyId/customers/:customerId/quote-prefill` |
| `GET` | `/api/v1/companies/:companyId/trade-assessment/directives` |
| `PUT` | `/api/v1/companies/:companyId/trade-assessment/directives` |
| `POST` | `/api/v1/companies/:companyId/trade-assessment/sync-memory` |
| `GET` | `/api/v1/companies/:companyId/autonomy-readiness` |
| `GET` | `/api/v1/companies/:companyId/ai-dossiers/conflicts` |
| `GET` | `/api/v1/companies/:companyId/intelligence/sources` |
| `GET` | `/api/v1/companies/:companyId/customers/intelligence/summary` |
| `GET` | `/api/v1/companies/:companyId/customers/:customerId/intelligence` |
| `POST` | `/api/v1/companies/:companyId/customers/:customerId/intelligence/refresh` |
| `POST` | `/api/v1/companies/:companyId/intelligence/global-discovery-plan` |
| `POST` | `/api/v1/companies/:companyId/customers/intelligence/refresh-batch` |
| `GET` | `/api/v1/companies/:companyId/market-portfolio` |
| `PUT` | `/api/v1/companies/:companyId/market-portfolio` |
| `GET` | `/api/v1/companies/:companyId/discovery/opportunities` |
| `POST` | `/api/v1/companies/:companyId/discovery/opportunities/recommend` |
| `GET` | `/api/v1/companies/:companyId/discovery/frontiers` |
| `GET` | `/api/v1/companies/:companyId/discovery/frontier` |
| `POST` | `/api/v1/companies/:companyId/discovery/frontier/replan` |
| `POST` | `/api/v1/companies/:companyId/discovery/frontier/explore` |
| `POST` | `/api/v1/companies/:companyId/discovery/frontier/prospects/:prospectId/enrich` |
| `POST` | `/api/v1/companies/:companyId/discovery/frontier/prospects/:prospectId/promote` |
| `POST` | `/api/v1/companies/:companyId/discovery/frontier/prospects/:prospectId/dismiss` |
| `POST` | `/api/v1/companies/:companyId/discovery/frontier/prospects/:prospectId/restore` |
| `POST` | `/api/v1/companies/:companyId/discovery/frontier/prospects/batch` |
| `PUT` | `/api/v1/companies/:companyId/discovery/frontier/blueprint` |

### `audit.ts` (1 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/audit-events` |

### `autopilot.ts` (23 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/autopilot/dashboard` |
| `GET` | `/api/v1/companies/:companyId/autopilot/policy` |
| `PUT` | `/api/v1/companies/:companyId/autopilot/policy` |
| `POST` | `/api/v1/companies/:companyId/autopilot/mode` |
| `GET` | `/api/v1/companies/:companyId/autopilot/approvals/:approvalId` |
| `POST` | `/api/v1/companies/:companyId/autopilot/run-once` |
| `POST` | `/api/v1/companies/:companyId/autopilot/approvals/decide` |
| `POST` | `/api/v1/companies/:companyId/profile/quick-confirm` |
| `GET` | `/api/v1/companies/:companyId/smtp-mailbox` |
| `PUT` | `/api/v1/companies/:companyId/smtp-mailbox` |
| `POST` | `/api/v1/companies/:companyId/smtp-mailbox/test` |
| `POST` | `/api/v1/companies/:companyId/smtp-mailbox/sync` |
| `POST` | `/api/v1/companies/:companyId/smtp-mailbox/reset-circuit` |
| `POST` | `/api/v1/companies/:companyId/smtp-mailbox/dns-check` |
| `GET` | `/api/v1/companies/:companyId/smtp-mailbox/pool` |
| `POST` | `/api/v1/companies/:companyId/smtp-mailbox/pool` |
| `DELETE` | `/api/v1/companies/:companyId/smtp-mailbox/pool/:senderId` |
| `POST` | `/api/v1/companies/:companyId/quotations/:versionId/send-email` |
| `GET` | `/api/v1/companies/:companyId/price-catalog` |
| `PUT` | `/api/v1/companies/:companyId/price-catalog` |
| `GET` | `/api/v1/companies/:companyId/notifications` |
| `PUT` | `/api/v1/companies/:companyId/notifications` |
| `POST` | `/api/v1/companies/:companyId/notifications/test` |

### `company-media.ts` (3 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/company-media` |
| `GET` | `/api/v1/companies/:companyId/company-media/:hash/open` |
| `GET` | `/api/v1/companies/:companyId/company-media/:hash/file` |

### `company-memory.ts` (5 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/memory` |
| `POST` | `/api/v1/companies/:companyId/memory` |
| `PUT` | `/api/v1/companies/:companyId/memory/:itemId` |
| `DELETE` | `/api/v1/companies/:companyId/memory/:itemId` |
| `POST` | `/api/v1/companies/:companyId/memory/dream` |

### `content-assets.ts` (3 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/content-assets` |
| `POST` | `/api/v1/companies/:companyId/content-assets/file` |
| `GET` | `/api/v1/content-assets/:assetId/file` |

### `conversations.ts` (5 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/drafts/:draftId/evidence` |
| `GET` | `/api/v1/customers/:customerId/messages` |
| `GET` | `/api/v1/customers/:customerId/verification` |
| `POST` | `/api/v1/customers/:customerId/messages/parse-screenshot` |
| `GET` | `/api/v1/workflow-runs/:runId` |

### `customer-portfolio.ts` (1 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/customer-portfolio` |

### `deterministic-ui-actions.ts` (0 个接口)
- （辅助路由或动态注册模块，请直接查看源文件 `apps/server/src/routes/deterministic-ui-actions.ts`）

### `email-connections.ts` (15 个接口)

| Method | Path |
| :--- | :--- |
| `POST` | `${base}/dns-check` |
| `POST` | `${base}/oauth/start` |
| `GET` | `/api/v1/email-connections/zoho/callback` |
| `POST` | `${base}/sync` |
| `GET` | `${base}/automation` |
| `PUT` | `${base}/automation` |
| `POST` | `${base}/triage` |
| `GET` | `${base}/triage/:runId` |
| `POST` | `/api/v1/outreach-drafts/:draftId/send-email` |
| `POST` | `/api/v1/reply-drafts/:draftId/send-email` |
| `GET` | `/api/v1/:collection/:draftId/email-preview` |
| `POST` | `/api/v1/:collection/:draftId/resolve-email` |
| `GET` | `/api/v1/customers/:customerId/email-reply-drafts` |
| `POST` | `/api/v1/reply-drafts/:draftId/review-email` |
| `POST` | `${base}/disconnect` |

### `integrations.ts` (1 个接口)

| Method | Path |
| :--- | :--- |
| `PUT` | `/api/v1/companies/:companyId/integrations/:provider` |

### `mail-center.ts` (8 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/mail-center/status` |
| `POST` | `/api/v1/companies/:companyId/mail-center/sync` |
| `POST` | `/api/v1/customers/:customerId/messages/translate` |
| `POST` | `/api/v1/companies/:companyId/mail-center/ai-compose` |
| `POST` | `/api/v1/companies/:companyId/mail-center/send` |
| `POST` | `/api/v1/companies/:companyId/mail-center/sequences/:customerId/toggle` |
| `POST` | `/api/v1/companies/:companyId/mail-center/claim-sender` |
| `POST` | `/api/v1/customers/:customerId/conversation/reconcile` |

### `market-report-html.ts` (0 个接口)
- （辅助路由或动态注册模块，请直接查看源文件 `apps/server/src/routes/market-report-html.ts`）

### `market.ts` (3 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/market-analyses` |
| `GET` | `/api/v1/companies/:companyId/market-analyses/:id` |
| `GET` | `/api/v1/companies/:companyId/market-analyses/:id/export` |

### `operations.ts` (5 个接口)

| Method | Path |
| :--- | :--- |
| `POST` | `/api/v1/auth/dev-session` |
| `GET` | `/api/v1/billing/plans` |
| `POST` | `/api/v1/billing/orders` |
| `POST` | `/api/v1/companies/:companyId/case-study/prepare` |
| `GET` | `/api/v1/companies/:companyId/journey-status` |

### `outreach.ts` (0 个接口)
- （辅助路由或动态注册模块，请直接查看源文件 `apps/server/src/routes/outreach.ts`）

### `product-specs.ts` (4 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/product-specs` |
| `POST` | `/api/v1/companies/:companyId/product-specs/compile` |
| `PUT` | `/api/v1/companies/:companyId/product-specs` |
| `GET` | `/api/v1/companies/:companyId/product-specs/prompt-preview` |

### `quotations.ts` (3 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `${base}/template` |
| `POST` | `${base}/calculate` |
| `GET` | `${base}/:id` |

### `source-intake.ts` (1 个接口)

| Method | Path |
| :--- | :--- |
| `POST` | `/api/v1/threads/:threadId/profile-clarifications` |

### `sources.ts` (5 个接口)

| Method | Path |
| :--- | :--- |
| `POST` | `${base}/text` |
| `POST` | `${base}/url` |
| `POST` | `${base}/file` |
| `GET` | `${base}/:sourceId/detail` |
| `GET` | `${base}/:sourceId/original` |

### `threads.ts` (13 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/threads` |
| `POST` | `/api/v1/threads` |
| `PATCH` | `/api/v1/threads/:threadId` |
| `POST` | `/api/v1/threads/:threadId/compact` |
| `POST` | `/api/v1/threads/cleanup-empty` |
| `GET` | `/api/v1/threads/:threadId/events` |
| `POST` | `/api/v1/threads/:threadId/messages` |
| `POST` | `/api/v1/threads/:threadId/steer` |
| `POST` | `/api/v1/threads/:threadId/cancel` |
| `POST` | `/api/v1/threads/:threadId/archive` |
| `POST` | `/api/v1/approvals/:approvalId/decision` |
| `POST` | `/api/v1/ui-actions` |
| `GET` | `/api/v1/threads/:threadId/stream` |

### `trade-assessment-report.ts` (0 个接口)
- （辅助路由或动态注册模块，请直接查看源文件 `apps/server/src/routes/trade-assessment-report.ts`）

### `trade-assessment.ts` (4 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/companies/:companyId/trade-assessment` |
| `POST` | `/api/v1/companies/:companyId/trade-assessment/run` |
| `PUT` | `/api/v1/companies/:companyId/trade-assessment/supplement` |
| `GET` | `/api/v1/companies/:companyId/trade-assessment/:assessmentId/export` |

### `trade-documents.ts` (1 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `${base}/:docId/pdf` |

### `trade-orders.ts` (1 个接口)

| Method | Path |
| :--- | :--- |
| `PATCH` | `${base}/:id` |

### `workspace.ts` (21 个接口)

| Method | Path |
| :--- | :--- |
| `GET` | `/api/v1/workspace/companies` |
| `GET` | `/api/v1/workspace/brief` |
| `GET` | `/api/v1/workspace/buyer-batches/:jobId` |
| `POST` | `/api/v1/workspace/contact-preference` |
| `GET` | `/api/v1/workspace/development` |
| `GET` | `/api/v1/workspace/buyer-files` |
| `POST` | `/api/v1/workspace/buyer-files/review` |
| `GET` | `/api/v1/workspace/relationship-care` |
| `POST` | `/api/v1/workspace/relationship-care` |
| `GET` | `/api/v1/workspace/procurement-watches` |
| `POST` | `/api/v1/workspace/procurement-watches/references` |
| `POST` | `/api/v1/workspace/procurement-watches` |
| `GET` | `/api/v1/workspace/buyer-plans` |
| `POST` | `/api/v1/workspace/buyer-plans` |
| `GET` | `/api/v1/workspace/next-step` |
| `POST` | `/api/v1/workspace/open` |
| `GET` | `/api/v1/companies/:companyId/workspace/summary` |
| `GET` | `/api/v1/companies/:companyId/integrations` |
| `GET` | `/api/v1/billing/summary` |
| `GET` | `/api/v1/tenant/members` |
| `POST` | `/api/v1/companies` |

## 三、PostgreSQL 数据库迁移与表结构清单（共 44 份 SQL 迁移文件，51 张数据表）

| 迁移文件 | 新建数据表 (`CREATE TABLE`) | 变更数据表 (`ALTER TABLE`) |
| :--- | :--- | :--- |
| `001_core.sql` | `tenants`, `users`, `companies`, `source_documents`, `source_chunks`, `profile_versions`, `claims`, `claim_approvals`, `audit_events` | — |
| `002_market_discovery.sql` | `market_analysis_versions`, `market_evidence`, `discovery_jobs`, `lead_companies`, `discovery_job_leads`, `lead_evidence`, `lead_contacts` | — |
| `003_customer_workspace.sql` | `customer_records`, `customer_contacts`, `customer_work_tasks` | — |
| `004_outreach_workbench.sql` | `customer_channels`, `outreach_drafts` | — |
| `005_unified_conversations.sql` | `customer_conversations`, `conversation_messages`, `conversation_reply_drafts` | — |
| `006_intelligent_follow_up.sql` | `follow_up_plans` | — |
| `007_opportunity_collaboration.sql` | `opportunities`, `opportunity_tasks` | — |
| `008_closed_loop_review.sql` | `review_snapshots`, `review_actions` | — |
| `009_content_studio.sql` | `content_assets`, `content_projects` | — |
| `010_saas_accounts_billing.sql` | `auth_identities`, `tenant_invitations`, `subscriptions`, `usage_counters`, `billing_orders` | `users` |
| `20261120_sales_workspace.sql` | `workspace_business_records` | — |
| `20261120_workspace.sql` | `quotation_versions`, `quotation_audit`, `trade_documents` | `customer_records` |
| `20261210_agent_harness.sql` | `email_connections`, `threads`, `thread_events`, `agent_runs`, `approvals`, `durable_runs`, `durable_steps`, `durable_signals` | — |
| `20261211_schema_fixes.sql` | `harness_thread_index`, `harness_run_index`, `harness_approval_index`, `durable_signals` | `agent_runs`, `approvals`, `customer_contacts`, `durable_steps`, `email_connections`, `lead_contacts` |
| `20261211_security_definer.sql` | — | — |
| `20261212_deferred_tools.sql` | — | `agent_runs` |
| `20261212_email_delivery.sql` | — | — |
| `20261212_trade_workspace.sql` | — | `workspace_business_records` |
| `20261213_profile_and_buyers.sql` | — | `claims`, `discovery_job_leads` |
| `20261214_market_source_proof.sql` | — | `market_evidence` |
| `20261214_profile_clarification.sql` | — | `workspace_business_records` |
| `20261215_public_procurement.sql` | — | `discovery_jobs`, `market_analysis_versions` |
| `20261216_reply_evidence.sql` | — | `conversation_reply_drafts` |
| `20261217_public_search_terms.sql` | — | `workspace_business_records` |
| `20261218_buyer_match_tasks.sql` | — | `workspace_business_records` |
| `20261219_mail_receipts.sql` | — | `workspace_business_records` |
| `20261219_reply_message_basis.sql` | — | `conversation_reply_drafts` |
| `20261220_buyer_plan.sql` | — | `workspace_business_records` |
| `20261221_contact_preference.sql` | — | `workspace_business_records` |
| `20261222_procurement_watch.sql` | — | `workspace_business_records` |
| `20261223_durable_workflow_registration.sql` | — | — |
| `20261224_relationship_care.sql` | — | `workspace_business_records` |
| `20261225_care_registration.sql` | — | — |
| `20261226_buyer_file_review.sql` | — | `workspace_business_records` |
| `20261227_autopilot_hosting.sql` | — | `workspace_business_records` |
| `20261228_trade_capability_assessment.sql` | — | `workspace_business_records` |
| `20261229_thread_workspace_and_compaction.sql` | — | `thread_events`, `threads` |
| `20261230_bot_memory_and_announce.sql` | — | `thread_events`, `workspace_business_records` |
| `20261231_product_ai_spec.sql` | — | `workspace_business_records` |
| `20261232_ai_first_dossiers.sql` | — | `claims`, `workspace_business_records` |
| `20261233_buyer_intelligence.sql` | — | `workspace_business_records` |
| `20261234_discovery_frontier.sql` | — | `workspace_business_records` |
| `20261235_ai_market_opportunities.sql` | — | `workspace_business_records` |
| `20261236_global_market_portfolio.sql` | — | `workspace_business_records` |
