ALTER TABLE workspace_business_records DROP CONSTRAINT workspace_business_records_kind_check;
ALTER TABLE workspace_business_records ADD CONSTRAINT workspace_business_records_kind_check
  CHECK (kind IN ('INTEGRATION', 'TARGET_MARKET', 'BUYER_REVIEW', 'MAILBOX_AUTOMATION', 'TRADE_ORDER',
                  'PROFILE_GAP', 'PROFILE_PUBLIC_SEARCH_TERM', 'BUYER_MATCH_TASK', 'DISPATCH', 'MAILBOX_SYNC', 'BUSINESS_CLOCK', 'BUYER_PLAN', 'CONTACT_PREFERENCE'));

CREATE INDEX IF NOT EXISTS ix_inbound_customer_preference
  ON conversation_messages(tenant_id,company_id,customer_id,occurred_at DESC)
  WHERE direction='INBOUND';
