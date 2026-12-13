ALTER TABLE conversation_reply_drafts
  ADD COLUMN evidence_claim_ids jsonb NOT NULL DEFAULT '[]'::jsonb;
