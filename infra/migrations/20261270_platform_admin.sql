-- 平台运营后台：租户级生命周期 + 登录行为追踪。
-- 语义：
--   tenants.status ACTIVE/DISABLED——停用即全租户登录与 API 拒绝（平台风控杀开关）；
--   users.status 列与校验早已存在，本迁移只补状态备注/时间元数据；
--   auth_identities.last_login_at 在每次登录成功时打点，供平台后台「最后活跃」呈现。
-- 审计细节（谁操作/为什么）一律落 audit_events，列只承载状态本身。

ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS status_note text,
  ADD COLUMN IF NOT EXISTS status_changed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tenants_status_check'
  ) THEN
    ALTER TABLE tenants ADD CONSTRAINT tenants_status_check CHECK (status IN ('ACTIVE', 'DISABLED'));
  END IF;
END $$;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS status_note text,
  ADD COLUMN IF NOT EXISTS status_changed_at timestamptz;

ALTER TABLE auth_identities
  ADD COLUMN IF NOT EXISTS last_login_at timestamptz;

-- 平台后台清单聚合查询高频：租户状态索引（停用过滤）与成员的最后活跃倒查。
CREATE INDEX IF NOT EXISTS idx_tenants_status ON tenants(status);
CREATE INDEX IF NOT EXISTS idx_auth_identities_user ON auth_identities(user_id);
