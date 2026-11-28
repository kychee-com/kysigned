/**
 * recordAccessStore.test.ts — #40 DD-93 (plan 87.11): the SQL behind the record
 * API, checked by the statements it sends. Hashes only ever reach the database
 * (never a link token, a code, a confirm token or a proof); a challenge is found
 * only for its own link AND browser; proofs and challenges respect their expiry.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DbPool } from './pool.js';
import { createSqlRecordAccessStore } from './recordAccessStore.js';

function capturePool(rows: unknown[] = []) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const pool: DbPool = {
    async query(text: string, values?: unknown[]) {
      queries.push({ text: text.replace(/\s+/g, ' '), values: (values ?? []) as unknown[] });
      return { rows, rowCount: rows.length } as never;
    },
    async end() {},
  };
  return { pool, queries };
}
const NOW = new Date('2026-11-28T10:00:00.000Z');

describe('#40 the SQL record-access store (plan 87.11)', () => {
  it('findLink looks a token up by its SHA-256 and returns wrong_codes with the record', async () => {
    const { pool, queries } = capturePool([{ token_hash: 'h', envelope_id: 'e', email: 'a@x.com', role: 'signee', wrong_codes: '3', storage_key: 'k', byte_count: '10', filename: 'f', expires_at: NOW, deleted_at: null }]);
    const store = createSqlRecordAccessStore(pool);
    const tok = 'A'.repeat(43);
    const l = await store.findLink(tok);
    assert.equal(l?.wrong_codes, 3);
    assert.equal(l?.byte_count, 10);
    assert.ok(!queries[0]!.values.includes(tok), 'the token itself never reaches the database');
    assert.match(queries[0]!.text, /WHERE l\.token_hash = \$1/);
  });

  it('a malformed token is not looked up at all', async () => {
    const { pool, queries } = capturePool();
    assert.equal(await createSqlRecordAccessStore(pool).findLink('short'), null);
    assert.equal(queries.length, 0);
  });

  it('latestChallenge requires the same link, the same browser, unused and unexpired', async () => {
    const { pool, queries } = capturePool();
    await createSqlRecordAccessStore(pool).latestChallenge('lh', 'bh', NOW);
    assert.match(queries[0]!.text, /link_token_hash = \$1 AND browser_hash = \$2 AND used_at IS NULL AND expires_at > \$3/);
  });

  it('proofEmail honours the expiry; bumpWrongCodes returns the new count', async () => {
    const a = capturePool();
    await createSqlRecordAccessStore(a.pool).proofEmail('ph', NOW);
    assert.match(a.queries[0]!.text, /WHERE token_hash = \$1 AND expires_at > \$2/);
    const b = capturePool([{ wrong_codes: 4 }]);
    assert.equal(await createSqlRecordAccessStore(b.pool).bumpWrongCodes('lh'), 4);
    assert.match(b.queries[0]!.text, /SET wrong_codes = wrong_codes \+ 1 WHERE token_hash = \$1 RETURNING wrong_codes/);
  });

  it('countChallengesSince counts by address or by link within the window', async () => {
    const { pool, queries } = capturePool([{ n: 2 }]);
    const s = createSqlRecordAccessStore(pool);
    assert.equal(await s.countChallengesSince('email', 'a@x.com', NOW), 2);
    await s.countChallengesSince('link', 'lh', NOW);
    assert.match(queries[0]!.text, /WHERE email = \$1 AND created_at > \$2/);
    assert.match(queries[1]!.text, /WHERE link_token_hash = \$1 AND created_at > \$2/);
  });
});
