# 集成备忘录（集成阶段必读）

## ~~必须新写迁移 `20261211_schema_fixes.sql` 修复的问题~~ 【已解决 2026-12-11】

以下全部条目已固化为正式迁移并完成验证：

1. ~~`model_mode` 值域扩展~~ → 已固化进 `infra/migrations/20261211_schema_fixes.sql`（enum ADD VALUE + 001/002 内联 CHECK 放宽）。
2. ~~`email_connections` 补列 `reply_address` / `last_inbound_count`~~ → 同一迁移补齐。
3. ~~`conversation_messages.message_origin` 补 `'ZOHO_API_SYNC'`/`'ZOHO_API'`~~ → 同一迁移（另补 `'CURATED_DEMO'`、`review_action_area` 补 `'DATA_QUALITY'`）。
4. ~~`lead_contacts.verification_status` 补 `'OPERATOR_CONFIRMED'`~~ → 同一迁移（lead_contacts 与 customer_contacts 均放宽）。
5. ~~RLS 与 OAuth 回调冲突~~ → **已按拍板方案用 security definer 函数解决**，见下节。

临时修复集 `apps/server/src/db/schema-fixes.ts` 已删除，`migrate.ts` 不再追加执行；
全新库 `DROP SCHEMA public CASCADE` 后 `npm run migrate` 一次到位（15 个迁移文件），幂等重跑 0 applied。

## 生产级 RLS 与 security definer 函数层（20261211_security_definer.sql，已实施）

**函数清单**（均 `SECURITY DEFINER`、固定 `search_path = pg_catalog`、撤销 PUBLIC 执行权）：
- `email_connection_by_state_hash(p_hash text)` → 登录前 OAuth 回调定位，只返回 `(connection_id, tenant_id)` 两列；
  repository 拿到租户后进入租户事务读取完整行。
- `email_connection_update_internal(p_id uuid, p_patch jsonb)` → 系统级白名单更新
  （令牌/status/connectedAt/同步游标/replyAddress/lastInboundCount 等 15 个 camelCase 键；
  provider/domain/primarySender/dkimSelector 等身份与配置列被拒绝——fail-fast 报错），仅返回 tenant_id。
- `durable_claim_due_runs(p_worker_id, p_limit, p_stale_ms)` → worker 领取到期运行（SKIP LOCKED）
  + 无差别回收僵死占用行（updated_at 超 staleMs；存活 worker 的行由持续心跳保持新鲜不触阈值）。
- `durable_run_lookup(p_run_id)` → signal/cancel/query 跨租户定位，只返回 `(tenant_id, status, workflow)`。
- `durable_signal_insert(p_run_id, p_name, p_payload)` → 校验+写信箱+唤醒一步原子，outcome ∈ ok/not_found/terminal。
- `durable_prune_terminal_runs(p_before)` → 跨租户终态清理维护操作（任务清单外补充，否则受限角色下 prune 静默失效）。

**durable 引擎访问模型**：跨租户系统级操作一律走上述函数；租户已知操作（startWorkflow、
通行证内全部读写、心跳、取消/查询落库）一律在 `set_config('app.tenant_id', …, true)` 租户事务内执行。
心跳改为按租户分组只刷新 active 通行证行——被放弃的行不再续命，超时由领取函数统一回收
（因此回收不需要区分行属哪个 worker）。

**部署前提（重要）**：FORCE RLS 下函数属主必须是 superuser 或持 BYPASSRLS 的迁移角色，
否则函数内部仍被策略过滤。部署时把 EXECUTE 显式授予应用角色（迁移文件头有 GRANT 示例）。
受限角色验证见 `apps/server/test/db/rls-security-definer.test.ts`（6 项端到端断言全绿：
RLS 0 行证明、worker 领取、引擎全流程、OAuth 定位/白名单/拒绝、tenantTx 不受影响、PUBLIC 未授权）。

**两处与临时修复集的有意偏差**（收敛到更正确终态，迁移内有注释）：
- `email_oauth_state_index` 旁路索引表废弃并 DROP（函数直查 email_connections，索引无人维护必陈旧）；
- `durable_steps` 唯一键收敛为 `(run_id, seq)`（引擎检查点按 seq 寻址、consumeSignal 依赖
  `ON CONFLICT (run_id, seq)`），临时修复的 `(run_id, name, seq)` 冗余索引清除。

## db 层桥接文件（待 domain/shared 就绪后归位）
- `apps/server/src/db/customer-intake.ts` → 应改用 `@firefly/domain` 的 intake 逻辑
- `apps/server/src/db/errors.ts` → 应改用 `@firefly/shared` 的 AppError
集成时替换 import 并删除桥接。

## harness 集成注意（harness 子代理报告要点）
- 工具结果回灌格式统一由 runtime 封装 `{"ok","summary"?,"output"?,"error"?}`，server 工具无需关心。
- Postgres HarnessStore 实现 `updateApproval` 必须 CAS（`WHERE status='pending'`）。
- `updateRun` patch 注意 undefined = 清除语义。
- systemPrompt 用函数形式 `(thread) => buildSystemPrompt(workspace摘要)`，每次模型调用重新装配。
- v1 无 message.delta（非流式），前端按 message.complete 渲染。
- `email_send` 注册 `riskLevel: 'external'`。
- recoverInterruptedRuns：启动时调用，单进程重启传 `{ runningTimeoutMs: 0 }`。
- harness_*_index 三张登录前索引表（不启用 RLS）的豁免论证已写入迁移 `20261211_security_definer.sql`
  的 COMMENT ON TABLE（只存 uuid 标识符、仅用于解析租户后进租户事务、与 auth_identities 同构）。

## durable 引擎注意
- at-least-once：副作用 step 必须幂等（`ctx.stepIdempotencyKey`）。
- workflow 注册清单见契约第 6 节 v1 列表。
- 引擎跨租户操作依赖 security definer 函数（见上节）；测试 schema 的函数副本是迁移的同构拷贝，
  改函数必须同步迁移文件与 `packages/durable/test/engine.test.ts` 的 DDL。

## dev 库状态
`postgres://firefly:firefly@127.0.0.1:5433/firefly`（端口 5433！）。如需纯净库：`DROP SCHEMA public CASCADE; CREATE SCHEMA public;` 后 `npm run migrate`。
注意：docker 内 `firefly` 角色是 superuser（开发便利），**验证受限角色行为必须用
firefly_app_test 这类 NOBYPASSRLS 角色**——参考 rls-security-definer.test.ts 的授权模板。
