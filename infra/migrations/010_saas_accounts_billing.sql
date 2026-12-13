ALTER TABLE users ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED'));

-- 登录索引独立于租户业务表：只保存规范化邮箱和强哈希，避免登录前绕过业务 RLS。
CREATE TABLE auth_identities (
  email text PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  role user_role NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tenant_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email text NOT NULL,
  role user_role NOT NULL CHECK (role <> 'OWNER'),
  token_hash text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','REVOKED','EXPIRED')),
  expires_at timestamptz NOT NULL,
  invited_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_code text NOT NULL CHECK (plan_code IN ('TRIAL','STARTER','GROWTH','SCALE')),
  billing_cycle text NOT NULL CHECK (billing_cycle IN ('MONTHLY','QUARTERLY','YEARLY')),
  status text NOT NULL CHECK (status IN ('TRIALING','ACTIVE','PAST_DUE','CANCELLED','EXPIRED')),
  current_period_start timestamptz NOT NULL,
  current_period_end timestamptz NOT NULL,
  trial_ends_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE usage_counters (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  metric text NOT NULL CHECK (metric IN ('AI_ACTION','DISCOVERY_LEAD','CONTENT_EXPORT')),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  used integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, metric, period_start)
);

CREATE TABLE billing_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  plan_code text NOT NULL CHECK (plan_code IN ('STARTER','GROWTH','SCALE')),
  billing_cycle text NOT NULL CHECK (billing_cycle IN ('MONTHLY','QUARTERLY','YEARLY')),
  status text NOT NULL DEFAULT 'PENDING_QUOTE' CHECK (status IN ('PENDING_QUOTE','PENDING_PAYMENT','PAID','CANCELLED')),
  amount_cny_fen integer CHECK (amount_cny_fen IS NULL OR amount_cny_fen >= 0),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_members_tenant ON users(tenant_id, created_at);
CREATE INDEX idx_invitations_tenant ON tenant_invitations(tenant_id, created_at DESC);
CREATE INDEX idx_subscriptions_tenant ON subscriptions(tenant_id, created_at DESC);
CREATE INDEX idx_orders_tenant ON billing_orders(tenant_id, created_at DESC);

DO $$
DECLARE table_name text;
BEGIN
  -- 邀请表与 auth_identities 一样属于“登录前索引”：只凭不可逆令牌哈希查询，不能启用要求已知 tenant_id 的 RLS。
  -- 其创建仍由已鉴权 OWNER/ADMIN 路由写入，业务订阅、用量和订单继续强制 RLS。
  FOREACH table_name IN ARRAY ARRAY['subscriptions','usage_counters','billing_orders']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name, table_name
    );
  END LOOP;
END $$;
