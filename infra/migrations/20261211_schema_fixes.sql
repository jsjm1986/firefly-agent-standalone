-- ============================================================================
-- 20261211_schema_fixes.sql —— 冻结迁移缺口的正式修复集
--
-- 本文件把此前以临时方式（apps/server/src/db/schema-fixes.ts，migrate.ts 末尾
-- 追加执行）应用的修复固化为正式迁移。全部语句按 IF NOT EXISTS / DO 防御编写：
-- 在已应用过临时修复的既有库上执行为幂等 no-op，在全新库上执行一次性到位。
--
-- 覆盖 docs/INTEGRATION-NOTES.md 第 1 条：
--   1. model_mode 值域扩展（enum + 001/002 旧内联 CHECK 放宽）；
--   2. email_connections 补 reply_address / last_inbound_count；
--   3. message_origin 补 Zoho 同步来源、review_action_area 补 DATA_QUALITY；
--   4. lead_contacts / customer_contacts.verification_status 补 OPERATOR_CONFIRMED；
--   5. harness 表结构对齐（agent_runs 观测列、approvals.tool_call_id、登录前索引表）；
--   6. durable 引擎表结构对齐（步骤状态/唯一键/信号 FIFO）。
--
-- 与临时修复集的两处有意偏差（均属收敛到更正确的终态，注释见各段）：
--   A. 不再创建 email_oauth_state_index：跨租户定位已由 20261211_security_definer.sql
--      的 security definer 函数承担，无人维护的旁路索引只会积累陈旧数据，故反向清除；
--   B. durable_steps 收敛为 (run_id, seq) 唯一：引擎检查点按 seq 寻址且 consumeSignal
--      依赖 ON CONFLICT (run_id, seq)，临时修复的 (run_id, name, seq) 冗余索引一并清除。
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. model_mode 值域扩展
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'model_mode') THEN
    ALTER TYPE model_mode ADD VALUE IF NOT EXISTS 'curated-demo';
    ALTER TYPE model_mode ADD VALUE IF NOT EXISTS 'archived-public';
    ALTER TYPE model_mode ADD VALUE IF NOT EXISTS 'official-statistics';
  END IF;
END $$;

-- 001/002 的 text 内联 CHECK 只允许 live/simulated；替换为业务真实值域。
DO $$
DECLARE
  table_name text;
  constraint_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['profile_versions','market_analysis_versions','discovery_jobs'] LOOP
    SELECT c.conname INTO constraint_name
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = table_name AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%model_mode%'
    LIMIT 1;
    IF constraint_name IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      WHERE c.conname = constraint_name AND t.relname = table_name
        AND pg_get_constraintdef(c.oid) NOT ILIKE '%curated-demo%'
    ) THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', table_name, constraint_name);
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I CHECK (model_mode IN (''live'',''simulated'',''curated-demo'',''archived-public'',''official-statistics''))',
        table_name, constraint_name
      );
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. email_connections 缺口列
-- ---------------------------------------------------------------------------
ALTER TABLE email_connections ADD COLUMN IF NOT EXISTS reply_address text;
ALTER TABLE email_connections ADD COLUMN IF NOT EXISTS last_inbound_count integer;

-- 【偏差 A】email_oauth_state_index 旁路索引表废弃：OAuth 登录前定位由
-- security definer 函数 email_connection_by_state_hash 直接承担（见 20261211_security_definer.sql）。
-- 该表只在创建时回填一次、之后无任何写入方维护，存在即陈旧数据源，故清除。
DROP TABLE IF EXISTS email_oauth_state_index;

-- ---------------------------------------------------------------------------
-- 3. Zoho 同步消息来源 / 复盘域枚举扩展
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'message_origin') THEN
    ALTER TYPE message_origin ADD VALUE IF NOT EXISTS 'ZOHO_API_SYNC';
    ALTER TYPE message_origin ADD VALUE IF NOT EXISTS 'ZOHO_API';
    ALTER TYPE message_origin ADD VALUE IF NOT EXISTS 'CURATED_DEMO';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'review_action_area') THEN
    ALTER TYPE review_action_area ADD VALUE IF NOT EXISTS 'DATA_QUALITY';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. lead_contacts.verification_status 放宽（安玻演示数据使用 OPERATOR_CONFIRMED）
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT c.conname INTO constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname='public' AND t.relname='lead_contacts' AND c.contype='c'
    AND pg_get_constraintdef(c.oid) ILIKE '%verification_status%'
  LIMIT 1;
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE lead_contacts DROP CONSTRAINT %I', constraint_name);
    EXECUTE format(
      'ALTER TABLE lead_contacts ADD CONSTRAINT %I CHECK (verification_status IN (''UNVERIFIED'',''PUBLIC_SOURCE'',''OPERATOR_CONFIRMED'',''VERIFIED''))',
      constraint_name
    );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4b. customer_contacts.verification_status 同样放宽（安玻演示客户联系人使用 OPERATOR_CONFIRMED）
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT c.conname INTO constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname='public' AND t.relname='customer_contacts' AND c.contype='c'
    AND pg_get_constraintdef(c.oid) ILIKE '%verification_status%'
  LIMIT 1;
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE customer_contacts DROP CONSTRAINT %I', constraint_name);
    EXECUTE format(
      'ALTER TABLE customer_contacts ADD CONSTRAINT %I CHECK (verification_status IN (''UNVERIFIED'',''PUBLIC_SOURCE'',''OPERATOR_CONFIRMED'',''VERIFIED''))',
      constraint_name
    );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 5. harness 表结构对齐（20261210 冻结迁移缺列）
-- ---------------------------------------------------------------------------
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS max_steps integer NOT NULL DEFAULT 12;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS pending_approval_id uuid;
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS tool_call_id text;

-- harness 运行时不携带 principal（接口约束），FORCE RLS 下必须先解析租户才能进入租户事务。
-- 这三张索引表只存 uuid 标识符，不存消息、工具参数或业务内容，与 auth_identities 同属
-- 登录前索引模式，因此不启用 RLS（豁免论证的正式注释见 20261211_security_definer.sql 的
-- COMMENT ON TABLE 语句）。
CREATE TABLE IF NOT EXISTS harness_thread_index (
  thread_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS harness_run_index (
  run_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS harness_approval_index (
  approval_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  thread_id uuid NOT NULL,
  run_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO harness_thread_index (thread_id, tenant_id) SELECT id, tenant_id FROM threads ON CONFLICT (thread_id) DO NOTHING;
INSERT INTO harness_run_index (run_id, tenant_id, thread_id) SELECT id, tenant_id, thread_id FROM agent_runs ON CONFLICT (run_id) DO NOTHING;
INSERT INTO harness_approval_index (approval_id, tenant_id, thread_id, run_id) SELECT id, tenant_id, thread_id, run_id FROM approvals ON CONFLICT (approval_id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 6. durable 引擎表结构对齐
-- ---------------------------------------------------------------------------
-- durable_steps：允许 running 状态；finished_at 可空；attempts 默认 0。
DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT c.conname INTO constraint_name
  FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
  WHERE n.nspname='public' AND t.relname='durable_steps' AND c.contype='c'
    AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LIMIT 1;
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE durable_steps DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;
ALTER TABLE durable_steps ALTER COLUMN finished_at DROP NOT NULL;
ALTER TABLE durable_steps ALTER COLUMN attempts SET DEFAULT 0;
ALTER TABLE durable_steps ADD CONSTRAINT durable_steps_status_check CHECK (status IN ('running','completed','failed'));

-- 【偏差 B】唯一键收敛为 (run_id, seq)：引擎检查点严格按调用序号寻址，
-- consumeSignal 的 ON CONFLICT (run_id, seq) 也需要该精确键。
-- 处理两端的收敛：全新库带有 20261210 表内联约束 durable_steps_run_id_seq_key，
-- 已应用临时修复的库则带有 durable_steps_run_name_seq_uk 冗余索引——统一清除后
-- 以唯一索引形式重建，终态一致。
ALTER TABLE durable_steps DROP CONSTRAINT IF EXISTS durable_steps_run_id_seq_key;
DROP INDEX IF EXISTS durable_steps_run_name_seq_uk;
CREATE UNIQUE INDEX IF NOT EXISTS durable_steps_run_seq_uk ON durable_steps(run_id, seq);

-- durable_signals 需要单调递增 id 以保证 FIFO。若冻结迁移已创建 uuid id，则保序重建。
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='durable_signals' AND column_name='id' AND data_type='uuid'
  ) THEN
    ALTER TABLE durable_signals RENAME TO durable_signals_legacy_uuid;
    CREATE TABLE durable_signals (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      run_id uuid NOT NULL REFERENCES durable_runs(id) ON DELETE CASCADE,
      name text NOT NULL,
      payload jsonb,
      consumed boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    INSERT INTO durable_signals (tenant_id, run_id, name, payload, consumed, created_at)
      SELECT tenant_id, run_id, name, payload, consumed, created_at FROM durable_signals_legacy_uuid ORDER BY created_at;
    DROP TABLE durable_signals_legacy_uuid;
    CREATE INDEX IF NOT EXISTS idx_durable_signals_run ON durable_signals(run_id, name, id) WHERE NOT consumed;
    ALTER TABLE durable_signals ENABLE ROW LEVEL SECURITY;
    ALTER TABLE durable_signals FORCE ROW LEVEL SECURITY;
    CREATE POLICY tenant_isolation_durable_signals ON durable_signals
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  END IF;
END $$;
