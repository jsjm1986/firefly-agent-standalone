-- BE-12 余额制计量计费（用户拍板：余额制充值扣减）。
-- metering_events：逐次计量事件，租户/任务/能力三级归属 + 供应商/模型/tokens/折算成本。
-- tenant_balances：租户余额（分为单位，避免浮点误差）。
-- balance_transactions：余额台账（充值/扣减/调整），账单导出与审计事实源。

CREATE TABLE IF NOT EXISTS metering_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid,
  task_run_id text,
  capability text NOT NULL,
  lane text,
  provider text NOT NULL,
  model text NOT NULL,
  prompt_tokens integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  total_tokens integer NOT NULL DEFAULT 0,
  cost_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_metering_tenant_time ON metering_events(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_metering_task ON metering_events(tenant_id, task_run_id) WHERE task_run_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS tenant_balances (
  tenant_id uuid PRIMARY KEY,
  balance_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS balance_transactions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  kind text NOT NULL, -- RECHARGE / DEDUCTION / ADJUSTMENT
  amount_cents integer NOT NULL, -- 正负有符号：充值/调增为正，扣减为负
  balance_after_cents integer NOT NULL,
  metering_event_id uuid,
  note text,
  actor_user_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_balance_tx_tenant_time ON balance_transactions(tenant_id, created_at DESC);

-- 既有活跃租户发放启用额度（一次性迁移种子，如实记录为 ADJUSTMENT 台账）：
-- 余额制上线不阻断在用租户；新注册租户此后无免费额度，须充值后调用模型。
INSERT INTO tenant_balances(tenant_id, balance_cents, currency, updated_at)
  SELECT id, 50000, 'USD', now() FROM tenants
  ON CONFLICT(tenant_id) DO NOTHING;
INSERT INTO balance_transactions(id, tenant_id, kind, amount_cents, balance_after_cents, note)
  SELECT gen_random_uuid(), id, 'ADJUSTMENT', 50000, 50000, '余额制上线迁移种子额度（$500.00）' FROM tenants
  WHERE NOT EXISTS (SELECT 1 FROM balance_transactions bt WHERE bt.tenant_id = tenants.id AND bt.note LIKE '余额制上线迁移种子额度%');
