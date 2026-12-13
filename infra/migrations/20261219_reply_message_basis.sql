ALTER TABLE conversation_reply_drafts
  ADD COLUMN basis_message_id uuid REFERENCES conversation_messages(id) ON DELETE SET NULL;
