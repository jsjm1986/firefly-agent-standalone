-- BE-08 切片二：社媒数据回流与评论回流。
-- 曝光/互动按帖快照入库（周期性拉取，原始载荷留痕）；评论按平台帖号+评论号幂等去重，
-- 未认领评论不自动并户（对齐邮件中心「未归属来信认领」纪律）——人工认领才关联客户会话。

CREATE TABLE IF NOT EXISTS social_post_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  post_id UUID NOT NULL REFERENCES social_posts(id) ON DELETE CASCADE,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  impressions INT NOT NULL DEFAULT 0,
  engaged_users INT NOT NULL DEFAULT 0,
  raw JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS social_post_metrics_post_idx ON social_post_metrics (tenant_id, post_id, fetched_at DESC);

CREATE TABLE IF NOT EXISTS social_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES social_accounts(id) ON DELETE CASCADE,
  post_id UUID NOT NULL REFERENCES social_posts(id) ON DELETE CASCADE,
  external_comment_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  author_external_id TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ,
  claimed_customer_id UUID REFERENCES customer_records(id),
  claimed_at TIMESTAMPTZ,
  claimed_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, post_id, external_comment_id)
);
CREATE INDEX IF NOT EXISTS social_comments_company_idx ON social_comments (tenant_id, company_id, created_at DESC);
