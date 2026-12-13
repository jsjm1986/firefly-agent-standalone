-- ============================================================================
-- 20261211_security_definer.sql —— 生产级 RLS 与系统级路径的和解层
--
-- 背景冲突：001~20261210 迁移对全部租户表启用 FORCE ROW LEVEL SECURITY，
-- 连表主也被策略约束；应用以受限角色（NOBYPASSRLS）连接时，以下三类合法路径
-- 在无租户上下文的前提下无法工作：
--   1. Zoho OAuth 回调（登录前，凭高熵随机 state 哈希这一持票能力定位连接）；
--   2. durable worker 跨租户领取/回收运行（worker 天然扫描全部租户）；
--   3. durable 运行的 signal/cancel/query（调用方只持有 runId，需先定位租户）。
--
-- 本迁移的方案：为这三类路径提供严格限定的 SECURITY DEFINER 函数，
-- 作为 RLS 的唯一受控旁路；其余访问一律继续走 tenantTx 租户事务。
--
-- 【部署前提】security definer 函数以创建者身份执行。由于目标表启用了
-- FORCE ROW LEVEL SECURITY，函数属主必须是 superuser 或持有 BYPASSRLS 的
-- 迁移角色，否则函数内部仍被策略过滤。请始终以该角色执行迁移。
--
-- 【授权模型】所有函数撤销 PUBLIC 执行权；部署时把 EXECUTE 显式授予
-- 应用角色（例如 GRANT EXECUTE ON FUNCTION public.durable_claim_due_runs(text,integer,integer)
-- TO firefly_app;）。受限角色即使拿到 EXECUTE，也只能做函数内的固定操作，
-- 无法借此读取任意租户数据——每个函数的返回列都按必要最小化限定。
-- 所有函数固定 search_path = pg_catalog 并全量 schema 限定，防 search_path 劫持。
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. email_connection_by_state_hash —— 登录前 OAuth 回调定位
--
-- 只返回连接 id 与租户 id 两个定位字段，不返回令牌/域名/发件人等任何业务列。
-- 调用方（repository）拿到 tenant_id 后进入该租户事务读取完整行：
-- 跨租户面收缩为「持票定位」这一最小能力，敏感列始终走 RLS 保护下的租户事务。
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.email_connection_by_state_hash(p_hash text)
RETURNS TABLE(connection_id uuid, tenant_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT c.id, c.tenant_id
    FROM public.email_connections c
    WHERE c.oauth_state_hash = p_hash
    LIMIT 1;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. email_connection_update_internal —— OAuth 回调/同步的系统级写入
--
-- 白名单字段（camelCase jsonb 键 → 列）：
--   status / dnsChecks / dnsCheckedAt / encryptedAccessToken / encryptedRefreshToken /
--   tokenExpiresAt / oauthStateHash / oauthStateExpiresAt / providerAccountId /
--   connectedAt / lastError / syncCursor / lastSyncAt / replyAddress / lastInboundCount
-- 明确排除：provider / domain / primarySender / dkimSelector 等身份与配置列
-- （只能由租户内的管理员路径 upsertEmailConnection 写入），以及 id/tenant_id/company_id。
-- 白名单外字段直接报错，不做静默丢弃。jsonb null = 显式清空该列。
-- 返回值仅为被更新行的 tenant_id（行不存在返回 NULL）：
-- 调用方据此进入租户事务读取更新后的完整行，函数本身不泄露任何业务列。
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.email_connection_update_internal(p_id uuid, p_patch jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_tenant uuid;
  v_key_count integer;
BEGIN
  IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION '邮箱连接内部更新失败：补丁必须是 jsonb 对象';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(p_patch) AS k
    WHERE k NOT IN (
      'status','dnsChecks','dnsCheckedAt','encryptedAccessToken','encryptedRefreshToken',
      'tokenExpiresAt','oauthStateHash','oauthStateExpiresAt','providerAccountId',
      'connectedAt','lastError','syncCursor','lastSyncAt','replyAddress','lastInboundCount'
    )
  ) THEN
    RAISE EXCEPTION '邮箱连接内部更新失败：补丁包含白名单外字段，身份与域名配置只允许租户内管理员路径写入';
  END IF;

  SELECT count(*) INTO v_key_count FROM jsonb_object_keys(p_patch);
  IF v_key_count = 0 THEN
    -- 空补丁：纯定位，不写库（对齐 repository 空补丁只读语义）。
    SELECT c.tenant_id INTO v_tenant FROM public.email_connections c WHERE c.id = p_id;
    RETURN v_tenant;
  END IF;

  UPDATE public.email_connections SET
    status = CASE WHEN p_patch ? 'status' THEN p_patch->>'status' ELSE status END,
    dns_checks = CASE
      WHEN (p_patch ? 'dnsChecks') AND jsonb_typeof(p_patch->'dnsChecks') IS NOT NULL AND jsonb_typeof(p_patch->'dnsChecks') <> 'null'
      THEN p_patch->'dnsChecks' ELSE dns_checks END,
    dns_checked_at = CASE WHEN p_patch ? 'dnsCheckedAt' THEN (p_patch->>'dnsCheckedAt')::timestamptz ELSE dns_checked_at END,
    encrypted_access_token = CASE WHEN p_patch ? 'encryptedAccessToken' THEN p_patch->>'encryptedAccessToken' ELSE encrypted_access_token END,
    encrypted_refresh_token = CASE WHEN p_patch ? 'encryptedRefreshToken' THEN p_patch->>'encryptedRefreshToken' ELSE encrypted_refresh_token END,
    token_expires_at = CASE WHEN p_patch ? 'tokenExpiresAt' THEN (p_patch->>'tokenExpiresAt')::timestamptz ELSE token_expires_at END,
    oauth_state_hash = CASE WHEN p_patch ? 'oauthStateHash' THEN p_patch->>'oauthStateHash' ELSE oauth_state_hash END,
    oauth_state_expires_at = CASE WHEN p_patch ? 'oauthStateExpiresAt' THEN (p_patch->>'oauthStateExpiresAt')::timestamptz ELSE oauth_state_expires_at END,
    provider_account_id = CASE WHEN p_patch ? 'providerAccountId' THEN p_patch->>'providerAccountId' ELSE provider_account_id END,
    connected_at = CASE WHEN p_patch ? 'connectedAt' THEN (p_patch->>'connectedAt')::timestamptz ELSE connected_at END,
    last_error = CASE WHEN p_patch ? 'lastError' THEN p_patch->>'lastError' ELSE last_error END,
    sync_cursor = CASE WHEN p_patch ? 'syncCursor' THEN p_patch->>'syncCursor' ELSE sync_cursor END,
    last_sync_at = CASE WHEN p_patch ? 'lastSyncAt' THEN (p_patch->>'lastSyncAt')::timestamptz ELSE last_sync_at END,
    reply_address = CASE WHEN p_patch ? 'replyAddress' THEN p_patch->>'replyAddress' ELSE reply_address END,
    last_inbound_count = CASE WHEN p_patch ? 'lastInboundCount' THEN (p_patch->>'lastInboundCount')::integer ELSE last_inbound_count END,
    updated_at = now()
  WHERE id = p_id
  RETURNING tenant_id INTO v_tenant;
  RETURN v_tenant;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. durable_claim_due_runs —— worker 领取到期运行 + 回收僵死占用
--
-- worker 是系统级执行者，必须跨租户扫描；领取行包含完整 input（worker 本就是
-- 受信任的执行方）。语义与引擎原 SQL 完全一致：
--   a. 回收：任何 worker 占用但 updated_at 超过 p_stale_ms 未心跳刷新的活动行，
--      释放为可领取（存活 worker 的行由持续心跳保持新鲜，不会触达阈值；
--      崩溃/僵死 worker 的行心跳随进程停止，超时后自然被回收——at-least-once）。
--   b. 领取：status 活动且 wake_at 到期且未被占用的行，按 wake_at 顺序
--      FOR UPDATE SKIP LOCKED 领取至多 p_limit 行，标记 worker_id 后返回。
-- 单次调用即一个事务，回收与领取同库一致。
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.durable_claim_due_runs(p_worker_id text, p_limit integer, p_stale_ms integer)
RETURNS SETOF public.durable_runs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF p_worker_id IS NULL OR length(p_worker_id) = 0 THEN
    RAISE EXCEPTION 'durable 领取失败：worker 标识不能为空';
  END IF;

  UPDATE public.durable_runs
  SET worker_id = NULL, wake_at = now(), updated_at = now()
  WHERE worker_id IS NOT NULL
    AND status IN ('queued','running','sleeping','waiting')
    AND updated_at < now() - make_interval(secs => GREATEST(p_stale_ms, 0) / 1000.0);

  RETURN QUERY
  WITH due AS (
    SELECT r.id
    FROM public.durable_runs r
    WHERE r.status IN ('queued','running','sleeping','waiting')
      AND r.wake_at <= now()
      AND r.worker_id IS NULL
    ORDER BY r.wake_at
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(p_limit, 0)
  )
  UPDATE public.durable_runs r
  SET worker_id = p_worker_id, updated_at = now()
  FROM due
  WHERE r.id = due.id
  RETURNING r.*;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. durable_run_lookup —— signal/cancel/query 的跨租户定位
--
-- 调用方持有 runId（不可猜测的 uuid，持票能力）。只返回定位与状态机判断必需的
-- 三列（tenant_id / status / workflow），不返回 input/output 等业务载荷：
-- 调用方拿到 tenant_id 后进入租户事务做后续读写，敏感数据始终受 RLS 保护。
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.durable_run_lookup(p_run_id uuid)
RETURNS TABLE(tenant_id uuid, status text, workflow text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT r.tenant_id, r.status, r.workflow
    FROM public.durable_runs r
    WHERE r.id = p_run_id
    LIMIT 1;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. durable_signal_insert —— 投递信号并唤醒等待中的运行
--
-- 一步完成「校验运行存在且非终态 → 写入信箱 → 若 waiting 则唤醒」，
-- 与引擎原三语句序列语义一致但原子化。outcome 取值：
--   'ok'        信号已入信箱（status/tenant_id 为运行当前状态与租户）；
--   'not_found' 运行不存在（其余列 NULL）；
--   'terminal'  运行已终态，拒绝投递（status 为终态值）。
-- 由调用方（引擎）映射为中文业务错误。
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.durable_signal_insert(p_run_id uuid, p_name text, p_payload jsonb)
RETURNS TABLE(outcome text, tenant_id uuid, status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_tenant uuid;
  v_status text;
BEGIN
  IF p_name IS NULL OR length(p_name) = 0 THEN
    RAISE EXCEPTION 'durable 信号投递失败：信号名不能为空';
  END IF;
  SELECT r.tenant_id, r.status INTO v_tenant, v_status
  FROM public.durable_runs r
  WHERE r.id = p_run_id
  LIMIT 1;
  IF v_tenant IS NULL THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid, NULL::text;
    RETURN;
  END IF;
  IF v_status IN ('completed','failed','cancelled') THEN
    RETURN QUERY SELECT 'terminal'::text, v_tenant, v_status;
    RETURN;
  END IF;

  INSERT INTO public.durable_signals (tenant_id, run_id, name, payload)
  VALUES (v_tenant, p_run_id, p_name, p_payload);

  -- 唤醒挂起等待的运行（仅 waiting；sleeping 不被信号打断——Temporal 语义）。
  -- 列引用必须带别名限定：out 参数 status 与列同名，裸写会产生歧义。
  UPDATE public.durable_runs AS r
  SET wake_at = now(), updated_at = now()
  WHERE r.id = p_run_id AND r.status = 'waiting';

  RETURN QUERY SELECT 'ok'::text, v_tenant, v_status;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. durable_prune_terminal_runs —— 清理终态运行的维护操作
--
-- 清理是跨租户维护路径，与 worker 同理需要系统级身份；步骤/信号随外键级联删除。
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.durable_prune_terminal_runs(p_before timestamptz)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM public.durable_runs
  WHERE status IN ('completed','failed','cancelled')
    AND updated_at < p_before;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. 撤销 PUBLIC 执行权：必须显式授权应用角色才可调用（见文件头授权模型）。
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION public.email_connection_by_state_hash(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.email_connection_update_internal(uuid, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.durable_claim_due_runs(text, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.durable_run_lookup(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.durable_signal_insert(uuid, text, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.durable_prune_terminal_runs(timestamptz) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 8. harness 登录前索引表的 RLS 豁免论证（正式注释，替代代码内口头说明）。
-- 豁免成立的三个条件：只存不可猜测的 uuid 标识符（不含消息/参数/业务内容）；
-- 仅用于把 uuid 解析为 tenant_id 后立刻进入租户事务，本身不作为业务数据来源；
-- 与 010 迁移 auth_identities / tenant_invitations 的登录前索引模式完全同构。
-- ---------------------------------------------------------------------------
COMMENT ON TABLE public.harness_thread_index IS 'harness 登录前索引（不启用 RLS）：只存 thread uuid 与 tenant uuid，用于 harness 运行时无 principal 场景下解析租户后进入租户事务；不存任何业务内容。';
COMMENT ON TABLE public.harness_run_index IS 'harness 登录前索引（不启用 RLS）：只存 run/thread/tenant uuid 标识符，用途同 harness_thread_index。';
COMMENT ON TABLE public.harness_approval_index IS 'harness 登录前索引（不启用 RLS）：只存 approval/run/thread/tenant uuid 标识符，用途同 harness_thread_index。';

COMMENT ON FUNCTION public.email_connection_by_state_hash(text) IS '登录前 OAuth 回调定位：凭不可逆 state 哈希（持票能力）定位邮箱连接的 id 与租户，不返回业务列。SECURITY DEFINER，属主须为 BYPASSRLS/superuser。';
COMMENT ON FUNCTION public.email_connection_update_internal(uuid, jsonb) IS '邮箱连接系统级更新：白名单字段（令牌/status/connectedAt/同步游标等）之外的写入一律拒绝；仅返回 tenant_id。SECURITY DEFINER。';
COMMENT ON FUNCTION public.durable_claim_due_runs(text, integer, integer) IS 'durable worker 领取到期运行并回收僵死占用（SKIP LOCKED）。worker 为系统级执行者，返回完整行。SECURITY DEFINER。';
COMMENT ON FUNCTION public.durable_run_lookup(uuid) IS '按 runId 跨租户定位运行：只返回 tenant_id/status/workflow，不返回业务载荷。SECURITY DEFINER。';
COMMENT ON FUNCTION public.durable_signal_insert(uuid, text, jsonb) IS '投递 durable 信号并唤醒等待中的运行，一步原子完成；outcome 为 ok/not_found/terminal。SECURITY DEFINER。';
COMMENT ON FUNCTION public.durable_prune_terminal_runs(timestamptz) IS '跨租户清理早于指定时刻进入终态的 durable 运行（级联步骤/信号），返回删除行数。SECURITY DEFINER。';
