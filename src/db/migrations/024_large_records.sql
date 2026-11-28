-- 024_large_records.sql — #40 (spec 0.80.0, plan Phase 87, DD-88..DD-95).
-- Records too large to email go by an email-confirmed link; documents over 3 MB
-- and linked records live in run402 file storage, encrypted.

-- DD-88: the per-object key of every file kysigned keeps in run402 file storage.
-- The key is ONLY here, never in storage: deleting this row is the deletion
-- (run402 does not yet erase a deleted file's bytes, run402-private#1098).
CREATE TABLE IF NOT EXISTS encrypted_objects (
  storage_key  TEXT PRIMARY KEY,
  key_b64      TEXT NOT NULL,
  nonce_b64    TEXT NOT NULL,
  byte_count   BIGINT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
