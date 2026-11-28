/**
 * linkedRecords — #40 (spec 0.80.0 F-9.10, plan 87.10, DD-92).
 *
 * The store behind delivery by link, for a finished record too large to email:
 *   - the record itself, kept ONCE per envelope in the encrypted store (DD-88)
 *     under `records/<envelope id>/record.pdf`, with its size, file name and the
 *     end of its hold (`linked_records`, migration 024);
 *   - one link per party (`record_links`): a 32-byte random token whose SHA-256
 *     alone is stored, so a link can never be read back or re-sent; a party
 *     whose email never went out gets a fresh one on a retry, a sent one is
 *     never replaced;
 *   - deletion at the end of the hold (a durable run at that instant, the
 *     hourly sweep as backstop), and at once when the creator deletes their
 *     account. Link rows stay (hash only, addresses scrubbed on account
 *     deletion) so an old link opens the expired page rather than "unknown".
 */
import { createHash, randomBytes } from 'node:crypto';
import type { DbPool } from './pool.js';
import type { EncryptedStore } from './encryptedStore.js';

export const recordStorageKey = (envelopeId: string) => `records/${envelopeId}/record.pdf`;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export interface RecordLink {
  envelope_id: string;
  email: string;
  role: string;
  storage_key: string;
  byte_count: number;
  filename: string;
  expires_at: Date;
  deleted_at: Date | null;
}

export async function storeLinkedRecord(
  pool: DbPool,
  enc: EncryptedStore,
  envelopeId: string,
  bytes: Uint8Array,
  filename: string,
  expiresAt: Date,
): Promise<void> {
  const existing = await pool.query(
    `SELECT envelope_id, deleted_at FROM linked_records WHERE envelope_id = $1`,
    [envelopeId],
  );
  if (existing.rows.length > 0) return; // stored on an earlier pass (a retry reuses it)
  const key = recordStorageKey(envelopeId);
  await enc.put(key, bytes);
  await pool.query(
    `INSERT INTO linked_records (envelope_id, storage_key, byte_count, filename, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (envelope_id) DO NOTHING`,
    [envelopeId, key, bytes.byteLength, filename, expiresAt.toISOString()],
  );
}

export async function sentLinkEmails(pool: DbPool, envelopeId: string): Promise<Set<string>> {
  const r = await pool.query(
    `SELECT email FROM record_links WHERE envelope_id = $1 AND sent_at IS NOT NULL`,
    [envelopeId],
  );
  return new Set((r.rows as Array<{ email: string }>).map((x) => x.email));
}

export async function mintRecordLink(
  pool: DbPool,
  envelopeId: string,
  email: string,
  role: 'creator' | 'signee',
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  // A link that never went out is replaced (its token was never seen by anyone).
  await pool.query(
    `DELETE FROM record_links WHERE envelope_id = $1 AND email = $2 AND sent_at IS NULL`,
    [envelopeId, email],
  );
  await pool.query(
    `INSERT INTO record_links (token_hash, envelope_id, email, role) VALUES ($1, $2, $3, $4)`,
    [hashToken(token), envelopeId, email, role],
  );
  return token;
}

export async function markRecordLinkSent(pool: DbPool, envelopeId: string, email: string): Promise<void> {
  await pool.query(
    `UPDATE record_links SET sent_at = now() WHERE envelope_id = $1 AND email = $2`,
    [envelopeId, email],
  );
}

export async function findRecordLink(pool: DbPool, token: string): Promise<RecordLink | null> {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const r = await pool.query(
    `SELECT l.envelope_id, l.email, l.role, r.storage_key, r.byte_count, r.filename, r.expires_at, r.deleted_at
       FROM record_links l JOIN linked_records r ON r.envelope_id = l.envelope_id
      WHERE l.token_hash = $1`,
    [hashToken(token)],
  );
  const row = r.rows[0] as (Omit<RecordLink, 'byte_count' | 'expires_at' | 'deleted_at'> & {
    byte_count: number | string;
    expires_at: Date | string;
    deleted_at: Date | string | null;
  }) | undefined;
  if (!row) return null;
  return {
    ...row,
    byte_count: Number(row.byte_count),
    expires_at: new Date(row.expires_at),
    deleted_at: row.deleted_at ? new Date(row.deleted_at) : null,
  };
}

/** Delete a record (key first, then object) and stamp it deleted. False when already gone. */
export async function expireLinkedRecord(pool: DbPool, enc: EncryptedStore, envelopeId: string, now: Date): Promise<boolean> {
  const stamped = await pool.query(
    `UPDATE linked_records SET deleted_at = $2 WHERE envelope_id = $1 AND deleted_at IS NULL`,
    [envelopeId, now.toISOString()],
  );
  if (!stamped.rowCount) return false;
  await enc.remove(recordStorageKey(envelopeId));
  return true;
}

/** retention_sweep backstop: expire every record past its end that the run missed. */
export async function sweepExpiredRecords(pool: DbPool, enc: EncryptedStore, now: Date): Promise<number> {
  const due = await pool.query(
    `SELECT envelope_id FROM linked_records WHERE deleted_at IS NULL AND expires_at <= $1`,
    [now.toISOString()],
  );
  let n = 0;
  for (const row of due.rows as Array<{ envelope_id: string }>) {
    try {
      if (await expireLinkedRecord(pool, enc, row.envelope_id, now)) n++;
    } catch (err) {
      console.error('linked-record sweep: expiry failed (retried next sweep):', err);
    }
  }
  return n;
}

/**
 * F-9.10 — a creator's account deletion: every live linked record of their
 * envelopes goes at once, the parties' addresses are scrubbed from the link rows
 * (which stay, hash only, so the links open the expired page), and the creator's
 * own download proofs go with the account. A signer's proofs stay: they unlock
 * nothing of a deleted record, and may cover other senders' records.
 */
export async function deleteLinkedRecordsForAccount(
  pool: DbPool,
  enc: EncryptedStore,
  envelopeIds: string[],
  creatorEmail: string,
  now: Date,
): Promise<number> {
  let n = 0;
  if (envelopeIds.length > 0) {
    const live = await pool.query(
      `SELECT envelope_id FROM linked_records WHERE envelope_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [envelopeIds],
    );
    for (const row of live.rows as Array<{ envelope_id: string }>) {
      if (await expireLinkedRecord(pool, enc, row.envelope_id, now)) n++;
    }
    await pool.query(`UPDATE record_links SET email = '', role = '' WHERE envelope_id = ANY($1::uuid[])`, [envelopeIds]);
  }
  await pool.query(`DELETE FROM download_proofs WHERE email = $1`, [creatorEmail.trim().toLowerCase()]);
  return n;
}
