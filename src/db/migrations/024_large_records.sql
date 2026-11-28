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

-- DD-90: a large document the web editor encrypted in the browser and uploaded
-- straight to run402 storage. kysigned never holds its key until the create or
-- the guest's pending send names it; it is used once, by its owner (a creator's
-- address, or any guest pending send for owner_kind 'guest'), within 24 hours
-- (shorter for internal-test accounts); the hourly sweep removes unused ones.
CREATE TABLE IF NOT EXISTS editor_uploads (
  upload_id    TEXT PRIMARY KEY,
  asset_key    TEXT NOT NULL,
  owner_kind   TEXT NOT NULL CHECK (owner_kind IN ('session', 'guest')),
  owner_ref    TEXT NOT NULL,
  byte_count   BIGINT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  consumed_at  TIMESTAMPTZ
);

-- The guest cap counts live unused guest uploads; the sweep finds stale unused ones.
CREATE INDEX IF NOT EXISTS editor_uploads_unused_idx ON editor_uploads (owner_kind, created_at) WHERE consumed_at IS NULL;
