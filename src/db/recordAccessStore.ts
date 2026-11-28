/**
 * recordAccessStore — #40 DD-93 (plan 87.11). The SQL behind the record API
 * (`src/api/recordAccess.ts`), over migration 024's `record_links`,
 * `linked_records`, `download_challenges` and `download_proofs`. Only hashes are
 * stored or queried: a link token, a code, a confirm token and a proof cookie
 * never reach the database.
 */
import { createHash } from 'node:crypto';
import type { DbPool } from './pool.js';
import type { ChallengeRow, LinkView, RecordAccessStore } from '../api/recordAccess.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export function createSqlRecordAccessStore(pool: DbPool): RecordAccessStore {
  return {
    async findLink(token) {
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
      const r = await pool.query(
        `SELECT l.token_hash, l.envelope_id, l.email, l.role, l.wrong_codes,
                r.storage_key, r.byte_count, r.filename, r.expires_at, r.deleted_at
           FROM record_links l JOIN linked_records r ON r.envelope_id = l.envelope_id
          WHERE l.token_hash = $1`,
        [sha(token)],
      );
      const row = r.rows[0] as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        token_hash: String(row.token_hash),
        envelope_id: String(row.envelope_id),
        email: String(row.email),
        role: String(row.role),
        wrong_codes: Number(row.wrong_codes ?? 0),
        storage_key: String(row.storage_key),
        byte_count: Number(row.byte_count),
        filename: String(row.filename),
        expires_at: new Date(row.expires_at as string),
        deleted_at: row.deleted_at ? new Date(row.deleted_at as string) : null,
      } satisfies LinkView;
    },
    async countChallengesSince(field, value, since) {
      const col = field === 'email' ? 'email' : 'link_token_hash';
      const r = await pool.query(
        `SELECT count(*)::int AS n FROM download_challenges WHERE ${col} = $1 AND created_at > $2`,
        [value, since.toISOString()],
      );
      return Number((r.rows[0] as { n?: number } | undefined)?.n ?? 0);
    },
    async createChallenge(c) {
      await pool.query(
        `INSERT INTO download_challenges
           (id, link_token_hash, email, code_hash, confirm_token_hash, browser_hash, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [c.id, c.link_token_hash, c.email, c.code_hash, c.confirm_token_hash, c.browser_hash, c.expires_at.toISOString(), c.created_at.toISOString()],
      );
    },
    async latestChallenge(linkHash, browserHash, now) {
      const r = await pool.query(
        `SELECT * FROM download_challenges
          WHERE link_token_hash = $1 AND browser_hash = $2 AND used_at IS NULL AND expires_at > $3
          ORDER BY created_at DESC LIMIT 1`,
        [linkHash, browserHash, now.toISOString()],
      );
      return toChallenge(r.rows[0]);
    },
    async challengeByConfirm(confirmHash, now) {
      const r = await pool.query(
        `SELECT * FROM download_challenges
          WHERE confirm_token_hash = $1 AND used_at IS NULL AND expires_at > $2`,
        [confirmHash, now.toISOString()],
      );
      return toChallenge(r.rows[0]);
    },
    async markChallengeUsed(id) {
      await pool.query(`UPDATE download_challenges SET used_at = now() WHERE id = $1`, [id]);
    },
    async bumpWrongCodes(linkHash) {
      const r = await pool.query(
        `UPDATE record_links SET wrong_codes = wrong_codes + 1 WHERE token_hash = $1 RETURNING wrong_codes`,
        [linkHash],
      );
      return Number((r.rows[0] as { wrong_codes?: number } | undefined)?.wrong_codes ?? 0);
    },
    async createProof(tokenHash, email, expiresAt) {
      await pool.query(
        `INSERT INTO download_proofs (token_hash, email, expires_at) VALUES ($1, $2, $3)`,
        [tokenHash, email, expiresAt.toISOString()],
      );
    },
    async proofEmail(tokenHash, now) {
      const r = await pool.query(
        `SELECT email FROM download_proofs WHERE token_hash = $1 AND expires_at > $2`,
        [tokenHash, now.toISOString()],
      );
      return (r.rows[0] as { email?: string } | undefined)?.email ?? null;
    },
  };
}

function toChallenge(row: unknown): ChallengeRow | null {
  if (!row) return null;
  const r = row as Record<string, unknown>;
  return {
    id: String(r.id),
    link_token_hash: String(r.link_token_hash),
    email: String(r.email),
    code_hash: String(r.code_hash),
    confirm_token_hash: String(r.confirm_token_hash),
    browser_hash: String(r.browser_hash),
    expires_at: new Date(r.expires_at as string),
    created_at: new Date(r.created_at as string),
  };
}
