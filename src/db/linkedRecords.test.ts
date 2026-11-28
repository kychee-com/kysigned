/**
 * linkedRecords.test.ts — #40 (spec 0.80.0 F-9.10, plan 87.10, DD-92).
 * The store behind delivery by link: the record kept once, encrypted (DD-88);
 * one link per party, only its SHA-256 stored; deletion at the end of the hold
 * (a run at that instant, the hourly sweep as backstop), and at once when the
 * creator deletes their account. Links stay findable after the end (so they
 * open the expired page), never the record.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { DbPool } from './pool.js';
import type { EncryptedStore } from './encryptedStore.js';
import {
  storeLinkedRecord,
  sentLinkEmails,
  mintRecordLink,
  markRecordLinkSent,
  findRecordLink,
  expireLinkedRecord,
  sweepExpiredRecords,
  deleteLinkedRecordsForAccount,
  recordStorageKey,
} from './linkedRecords.js';

const ENV = 'e8a1f0c2-0000-4000-8000-000000000001';
const T0 = new Date('2026-11-28T10:00:00.000Z');
const END = new Date(T0.getTime() + 30 * 86_400_000);
const sha = (t: string) => createHash('sha256').update(t).digest('hex');

function memDb() {
  const records = new Map<string, Record<string, unknown>>();
  const links = new Map<string, Record<string, unknown>>(); // by token_hash
  const proofsDeleted: string[] = [];
  const pool: DbPool = {
    async query(text: string, values?: unknown[]) {
      const t = text.replace(/\s+/g, ' ').trim();
      const v = (values ?? []) as unknown[];
      if (/^SELECT .* FROM linked_records WHERE envelope_id = \$1/i.test(t)) {
        const r = records.get(String(v[0]));
        return { rows: r ? [r] : [], rowCount: r ? 1 : 0 } as never;
      }
      if (/^INSERT INTO linked_records/i.test(t)) {
        if (!records.has(String(v[0]))) records.set(String(v[0]), { envelope_id: v[0], storage_key: v[1], byte_count: v[2], filename: v[3], expires_at: new Date(String(v[4])), deleted_at: null });
        return { rows: [], rowCount: 1 } as never;
      }
      if (/^SELECT email FROM record_links WHERE envelope_id = \$1 AND sent_at IS NOT NULL/i.test(t)) {
        const out = [...links.values()].filter((l) => l.envelope_id === v[0] && l.sent_at);
        return { rows: out, rowCount: out.length } as never;
      }
      if (/^DELETE FROM record_links WHERE envelope_id = \$1 AND email = \$2 AND sent_at IS NULL/i.test(t)) {
        for (const [h, l] of links) if (l.envelope_id === v[0] && l.email === v[1] && !l.sent_at) links.delete(h);
        return { rows: [], rowCount: 1 } as never;
      }
      if (/^INSERT INTO record_links/i.test(t)) {
        links.set(String(v[0]), { token_hash: v[0], envelope_id: v[1], email: v[2], role: v[3], sent_at: null });
        return { rows: [], rowCount: 1 } as never;
      }
      if (/^UPDATE record_links SET sent_at = now\(\) WHERE envelope_id = \$1 AND email = \$2/i.test(t)) {
        for (const l of links.values()) if (l.envelope_id === v[0] && l.email === v[1]) l.sent_at = new Date();
        return { rows: [], rowCount: 1 } as never;
      }
      if (/^SELECT l\.envelope_id, l\.email, l\.role, r\.storage_key/i.test(t)) {
        const l = links.get(String(v[0]));
        const r = l ? records.get(String(l.envelope_id)) : undefined;
        return { rows: l && r ? [{ ...l, ...r }] : [], rowCount: l && r ? 1 : 0 } as never;
      }
      if (/^UPDATE linked_records SET deleted_at = \$2 WHERE envelope_id = \$1 AND deleted_at IS NULL/i.test(t)) {
        const r = records.get(String(v[0]));
        if (!r || r.deleted_at) return { rows: [], rowCount: 0 } as never;
        r.deleted_at = new Date(String(v[1]));
        return { rows: [r], rowCount: 1 } as never;
      }
      if (/^SELECT envelope_id FROM linked_records WHERE deleted_at IS NULL AND expires_at <= \$1/i.test(t)) {
        const now = new Date(String(v[0])).getTime();
        const out = [...records.values()].filter((r) => !r.deleted_at && (r.expires_at as Date).getTime() <= now);
        return { rows: out, rowCount: out.length } as never;
      }
      if (/^UPDATE record_links SET email = '', role = '' WHERE envelope_id = ANY\(\$1/i.test(t)) {
        const ids = v[0] as string[];
        for (const l of links.values()) if (ids.includes(String(l.envelope_id))) { l.email = ''; l.role = ''; }
        return { rows: [], rowCount: 1 } as never;
      }
      if (/^SELECT envelope_id FROM linked_records WHERE envelope_id = ANY\(\$1/i.test(t)) {
        const ids = v[0] as string[];
        const out = [...records.values()].filter((r) => ids.includes(String(r.envelope_id)) && !r.deleted_at);
        return { rows: out, rowCount: out.length } as never;
      }
      if (/^DELETE FROM download_proofs WHERE email = \$1/i.test(t)) {
        proofsDeleted.push(String(v[0]));
        return { rows: [], rowCount: 1 } as never;
      }
      throw new Error(`unexpected SQL: ${t}`);
    },
    async end() {},
  };
  return { pool, records, links, proofsDeleted };
}

function fakeEnc() {
  const objs = new Map<string, Uint8Array>();
  const puts: string[] = [];
  const store: EncryptedStore = {
    put: async (k, b) => { puts.push(k); objs.set(k, b); },
    read: async (k) => objs.get(k) ?? null,
    has: async (k) => objs.has(k),
    signedDownload: async (k) => (objs.has(k) ? { url: 'u', keyB64: 'k', nonceB64: 'n', byteCount: objs.get(k)!.byteLength } : null),
    remove: async (k) => { objs.delete(k); },
  };
  return { store, objs, puts };
}

describe('#40 linked records (plan 87.10, DD-92)', () => {
  it('stores the record encrypted once; a retry reuses it', async () => {
    const db = memDb(); const enc = fakeEnc();
    await storeLinkedRecord(db.pool, enc.store, ENV, new Uint8Array(20), 'nda.pdf', END);
    await storeLinkedRecord(db.pool, enc.store, ENV, new Uint8Array(20), 'nda.pdf', END);
    assert.deepEqual(enc.puts, [recordStorageKey(ENV)]);
    assert.equal(db.records.get(ENV)!.byte_count, 20);
  });

  it('a link is a 32-byte random token; only its SHA-256 is stored', async () => {
    const db = memDb();
    const tok = await mintRecordLink(db.pool, ENV, 'alice@x.com', 'signee');
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(tok));
    assert.ok(db.links.has(sha(tok)));
    assert.ok(![...db.links.keys()].includes(tok));
  });

  it('a party not yet emailed gets a fresh link that replaces the unsent one; a sent link is never replaced', async () => {
    const db = memDb();
    const t1 = await mintRecordLink(db.pool, ENV, 'bob@y.com', 'signee');
    const t2 = await mintRecordLink(db.pool, ENV, 'bob@y.com', 'signee');
    assert.ok(!db.links.has(sha(t1)) && db.links.has(sha(t2)));
    await markRecordLinkSent(db.pool, ENV, 'bob@y.com');
    assert.deepEqual([...(await sentLinkEmails(db.pool, ENV))], ['bob@y.com']);
  });

  it('findRecordLink resolves a token to its party and record, by hash', async () => {
    const db = memDb(); const enc = fakeEnc();
    await storeLinkedRecord(db.pool, enc.store, ENV, new Uint8Array(20), 'nda.pdf', END);
    const tok = await mintRecordLink(db.pool, ENV, 'alice@x.com', 'signee');
    const f = await findRecordLink(db.pool, tok);
    assert.equal(f?.email, 'alice@x.com');
    assert.equal(f?.storage_key, recordStorageKey(ENV));
    assert.equal(await findRecordLink(db.pool, 'not-a-token'), null);
  });

  it('expiry deletes the key and object and stamps the record deleted; a second run is a no-op; the link still resolves (expired page)', async () => {
    const db = memDb(); const enc = fakeEnc();
    await storeLinkedRecord(db.pool, enc.store, ENV, new Uint8Array(20), 'nda.pdf', END);
    const tok = await mintRecordLink(db.pool, ENV, 'alice@x.com', 'signee');
    assert.equal(await expireLinkedRecord(db.pool, enc.store, ENV, END), true);
    assert.equal(enc.objs.size, 0);
    assert.equal(await expireLinkedRecord(db.pool, enc.store, ENV, END), false);
    const f = await findRecordLink(db.pool, tok);
    assert.ok(f?.deleted_at, 'the link resolves to a deleted record');
  });

  it('the hourly sweep expires records past their end that the run missed, and leaves live ones', async () => {
    const db = memDb(); const enc = fakeEnc();
    await storeLinkedRecord(db.pool, enc.store, ENV, new Uint8Array(20), 'a.pdf', END);
    const OTHER = 'e8a1f0c2-0000-4000-8000-000000000002';
    await storeLinkedRecord(db.pool, enc.store, OTHER, new Uint8Array(20), 'b.pdf', new Date(END.getTime() + 86_400_000));
    assert.equal(await sweepExpiredRecords(db.pool, enc.store, new Date(END.getTime() + 1)), 1);
    assert.ok(db.records.get(ENV)!.deleted_at);
    assert.equal(db.records.get(OTHER)!.deleted_at, null);
  });

  it('a creator\'s account deletion deletes a live linked record at once, scrubs the parties\' addresses from its links, and drops the creator\'s own proofs', async () => {
    const db = memDb(); const enc = fakeEnc();
    await storeLinkedRecord(db.pool, enc.store, ENV, new Uint8Array(20), 'a.pdf', END);
    const tok = await mintRecordLink(db.pool, ENV, 'alice@x.com', 'signee');
    const n = await deleteLinkedRecordsForAccount(db.pool, enc.store, [ENV], 'carol@acme.com', T0);
    assert.equal(n, 1);
    assert.equal(enc.objs.size, 0);
    assert.ok(db.records.get(ENV)!.deleted_at);
    assert.equal(db.links.get(sha(tok))!.email, '');
    assert.deepEqual(db.proofsDeleted, ['carol@acme.com']);
    assert.ok((await findRecordLink(db.pool, tok))?.deleted_at, 'the link now opens the expired page');
  });
});
