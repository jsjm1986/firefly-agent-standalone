-- ============================================================================
-- 20261229_thread_workspace_and_compaction.sql
-- 单一主对话（Dot / Grok Bot 形态）+ 页面协助复用收敛 + 上下文自动压缩检查点
--
-- 1. threads 增加 kind / page_key / category 元数据列；
-- 2. thread_events.type 放宽支持 context_checkpoint（持久化前情压缩检查点）；
-- 3. 按租户安全回填存量线程：
--    - 标题以「· 页面协助」结尾归为 page_assist 并推断 page_key；
--    - 每个企业保留最近一条活跃有效会话为 main，其余历史活跃会话标为 topic（不删任何消息）。
-- ============================================================================

ALTER TABLE threads
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'main';

ALTER TABLE threads
  ADD COLUMN IF NOT EXISTS page_key text;

ALTER TABLE threads
  ADD COLUMN IF NOT EXISTS category text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = 'threads' AND c.conname = 'threads_kind_check'
  ) THEN
    ALTER TABLE threads ADD CONSTRAINT threads_kind_check CHECK (kind IN ('main', 'page_assist', 'topic'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public' AND t.relname = 'threads' AND c.conname = 'threads_category_check'
  ) THEN
    ALTER TABLE threads ADD CONSTRAINT threads_category_check
      CHECK (category IS NULL OR category IN ('profile', 'market', 'customer', 'autopilot', 'general'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_threads_scope_kind
  ON threads(tenant_id, company_id, kind, status, updated_at DESC);

-- 扩展 thread_events.type 约束，加入 context_checkpoint
DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT c.conname INTO constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'public' AND t.relname = 'thread_events' AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%user_message%'
  LIMIT 1;

  IF constraint_name IS NOT NULL AND EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE c.conname = constraint_name AND t.relname = 'thread_events'
      AND pg_get_constraintdef(c.oid) NOT ILIKE '%context_checkpoint%'
  ) THEN
    EXECUTE format('ALTER TABLE thread_events DROP CONSTRAINT %I', constraint_name);
    EXECUTE format(
      'ALTER TABLE thread_events ADD CONSTRAINT %I CHECK (type IN (''user_message'',''agent_message'',''tool_call'',''tool_result'',''ui_block'',''approval_request'',''approval_resolution'',''run_status'',''workflow_progress'',''error'',''steer'',''context_checkpoint''))',
      constraint_name
    );
  END IF;
END $$;

-- 按租户安全回填存量线程（遵循 FORCE RLS，零删除，保留全部历史消息）
DO $$
DECLARE
  rec record;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'harness_thread_index') THEN
    FOR rec IN SELECT DISTINCT tenant_id FROM harness_thread_index LOOP
      PERFORM set_config('app.tenant_id', rec.tenant_id::text, true);

      -- 1) 标记存量「页面协助」线程并推断 page_key
      UPDATE threads
      SET
        kind = 'page_assist',
        page_key = CASE
          WHEN title LIKE '%市场%' THEN 'market'
          WHEN title LIKE '%客户%' OR title LIKE '%总表%' THEN 'portfolio'
          WHEN title LIKE '%收件箱%' OR title LIKE '%询盘%' OR title LIKE '%往来%' THEN 'inbox'
          WHEN title LIKE '%报价%' THEN 'quotation'
          WHEN title LIKE '%资料%' THEN 'library'
          ELSE COALESCE(page_key, 'page')
        END
      WHERE tenant_id = rec.tenant_id
        AND title LIKE '%· 页面协助';

      -- 2) 每个企业仅保留一条最近且有内容（若全空则最近更新）的活跃非协助会话为 main，其余归为 topic
      WITH ranked AS (
        SELECT
          t.id,
          ROW_NUMBER() OVER (
            PARTITION BY t.company_id
            ORDER BY
              CASE WHEN EXISTS (
                SELECT 1 FROM thread_events e
                WHERE e.thread_id = t.id AND e.type IN ('user_message', 'steer')
              ) THEN 0 ELSE 1 END ASC,
              t.updated_at DESC,
              t.created_at DESC
          ) AS rn
        FROM threads t
        WHERE t.tenant_id = rec.tenant_id
          AND t.status = 'ACTIVE'
          AND t.kind <> 'page_assist'
      )
      UPDATE threads t
      SET kind = CASE WHEN r.rn = 1 THEN 'main' ELSE 'topic' END
      FROM ranked r
      WHERE t.id = r.id
        AND t.tenant_id = rec.tenant_id;
    END LOOP;
  END IF;
END $$;
