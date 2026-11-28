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

-- DD-92: a finished record too large to email, kept (encrypted, DD-88) until the
-- end of its hold, 30 days after completion (shorter for internal-test envelopes).
CREATE TABLE IF NOT EXISTS linked_records (
  envelope_id  UUID PRIMARY KEY,
  storage_key  TEXT NOT NULL,
  byte_count   BIGINT NOT NULL,
  filename     TEXT NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  deleted_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS linked_records_due_idx ON linked_records (expires_at) WHERE deleted_at IS NULL;

-- DD-92: one link per party; only the SHA-256 of the token is kept. Rows stay
-- after the record is gone (so an old link opens the expired page); a creator's
-- account deletion blanks email and role. wrong_codes bounds code guessing per
-- link for its whole life (DD-93).
CREATE TABLE IF NOT EXISTS record_links (
  token_hash   TEXT PRIMARY KEY,
  envelope_id  UUID NOT NULL,
  email        TEXT NOT NULL,
  role         TEXT NOT NULL,
  sent_at      TIMESTAMPTZ,
  wrong_codes  INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS record_links_envelope_idx ON record_links (envelope_id, email);

-- DD-93: a confirmation emailed for a download — a 6-digit code (bound to its
-- link and to the browser that asked, by the hash of a challenge cookie) and an
-- emailed confirm link; hashes only, 15-minute life.
CREATE TABLE IF NOT EXISTS download_challenges (
  id                  UUID PRIMARY KEY,
  link_token_hash     TEXT NOT NULL,
  email               TEXT NOT NULL,
  code_hash           TEXT NOT NULL,
  confirm_token_hash  TEXT NOT NULL UNIQUE,
  browser_hash        TEXT NOT NULL,
  expires_at          TIMESTAMPTZ NOT NULL,
  used_at             TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS download_challenges_rate_idx ON download_challenges (email, created_at);
CREATE INDEX IF NOT EXISTS download_challenges_link_idx ON download_challenges (link_token_hash, created_at);

-- DD-93: a confirmed address, per browser (the hash of the kysigned_dl cookie),
-- for as long as a sign-in session lasts. Not an account: it unlocks only the
-- downloads of records addressed to this email.
CREATE TABLE IF NOT EXISTS download_proofs (
  token_hash   TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS download_proofs_email_idx ON download_proofs (email);
