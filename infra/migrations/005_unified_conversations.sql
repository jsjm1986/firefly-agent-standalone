CREATE TYPE conversation_state AS ENUM ('NEEDS_REPLY','WAITING_CUSTOMER','FOLLOW_UP_DUE','NURTURING');
CREATE TYPE message_direction AS ENUM ('INBOUND','OUTBOUND');
CREATE TYPE message_origin AS ENUM ('MANUAL_IMPORT','OUTREACH_EXECUTION','REPLY_EXECUTION');
CREATE TYPE reply_draft_status AS ENUM ('DRAFT','REVIEWED','COPIED','EXECUTED','SUPERSEDED');

CREATE TABLE customer_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE, customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE,
  state conversation_state NOT NULL DEFAULT 'WAITING_CUSTOMER', owner_user_id uuid NOT NULL REFERENCES users(id), follow_up_at timestamptz,
  last_message_at timestamptz, latest_inbound_at timestamptz, latest_outbound_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(tenant_id,customer_id)
);
CREATE TABLE conversation_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE, conversation_id uuid NOT NULL REFERENCES customer_conversations(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE, channel_id uuid NOT NULL REFERENCES customer_channels(id),
  channel_type channel_type NOT NULL, direction message_direction NOT NULL, origin message_origin NOT NULL,
  original_text text NOT NULL, chinese_text text NOT NULL, external_reference text, occurred_at timestamptz NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_conversation_external_ref ON conversation_messages(tenant_id,channel_id,external_reference) WHERE external_reference IS NOT NULL;
CREATE INDEX idx_conversation_timeline ON conversation_messages(tenant_id,conversation_id,occurred_at);
CREATE INDEX idx_conversation_queue ON customer_conversations(tenant_id,company_id,state,last_message_at DESC);

CREATE TABLE conversation_reply_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE, conversation_id uuid NOT NULL REFERENCES customer_conversations(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES customer_records(id) ON DELETE CASCADE, channel_id uuid NOT NULL REFERENCES customer_channels(id), channel_type channel_type NOT NULL,
  target_language text NOT NULL, subject text, chinese_text text NOT NULL, localized_text text NOT NULL,
  rationale jsonb NOT NULL DEFAULT '[]', communication_summary text NOT NULL, missing_information jsonb NOT NULL DEFAULT '[]', recommended_next_action text NOT NULL,
  warnings jsonb NOT NULL DEFAULT '[]', model_provider text NOT NULL, model_name text NOT NULL, model_mode model_mode NOT NULL,
  version integer NOT NULL CHECK(version>0), status reply_draft_status NOT NULL DEFAULT 'DRAFT', parent_draft_id uuid REFERENCES conversation_reply_drafts(id),
  reviewed_by uuid REFERENCES users(id), reviewed_at timestamptz, copied_at timestamptz, executed_at timestamptz,
  external_reference text, execution_note text, created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(tenant_id,conversation_id,channel_id,version)
);
CREATE INDEX idx_reply_drafts ON conversation_reply_drafts(tenant_id,conversation_id,created_at DESC);

DO $$ DECLARE table_name text; BEGIN
  FOREACH table_name IN ARRAY ARRAY['customer_conversations','conversation_messages','conversation_reply_drafts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',table_name); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',table_name);
    EXECUTE format('CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid) WITH CHECK (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid)',table_name,table_name);
  END LOOP;
END $$;
