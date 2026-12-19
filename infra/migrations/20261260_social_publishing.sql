-- BE-08 社媒发布链：主页账号模型 + 发布链状态机。
-- 账号令牌 AES-256-GCM 加密落库（复用邮箱连接器同级保护）；能力矩阵按账号如实登记，
-- 状态机 DRAFT→REVIEWED→SCHEDULED→PUBLISHING→PUBLISHED/FAILED 由服务端确定性推进——
-- 「发前必审」是硬约束：未经 REVIEWED 的帖子无法进入 SCHEDULED/PUBLISHING。

CREATE TABLE IF NOT EXISTS social_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('FACEBOOK', 'LINKEDIN')),
  display_name TEXT NOT NULL,
  external_page_id TEXT NOT NULL,
  connection_path TEXT NOT NULL CHECK (connection_path IN ('MANUAL_TOKEN', 'OFFICIAL_APP', 'ZERNIO', 'META_IMPORT')),
  token_encrypted TEXT NOT NULL,
  token_expires_at TIMESTAMPTZ,
  capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ERROR', 'EXPIRED', 'REVOKED')),
  last_error TEXT NOT NULL DEFAULT '',
  last_verified_at TIMESTAMPTZ,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS social_accounts_company_idx ON social_accounts (tenant_id, company_id);

CREATE TABLE IF NOT EXISTS social_posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
  content_project_id UUID REFERENCES content_projects(id),
  body TEXT NOT NULL,
  link_url TEXT NOT NULL DEFAULT '',
  media_asset_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  scheduled_at TIMESTAMPTZ,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'REVIEWED', 'SCHEDULED', 'PUBLISHING', 'PUBLISHED', 'FAILED', 'CANCELLED')),
  reviewed_by UUID REFERENCES users(id),
  reviewed_at TIMESTAMPTZ,
  publish_attempts INT NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  external_post_id TEXT NOT NULL DEFAULT '',
  published_at TIMESTAMPTZ,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS social_posts_company_idx ON social_posts (tenant_id, company_id);
CREATE INDEX IF NOT EXISTS social_posts_due_idx ON social_posts (status, scheduled_at) WHERE status = 'SCHEDULED';
