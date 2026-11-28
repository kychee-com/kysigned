/**
 * encryptedStore.test.ts — #40 DD-88 (plan 87.3): every object kysigned keeps in
 * run402 file storage is AES-256-GCM encrypted under its own key, which lives
 * only in the database; deleting the key row is the deletion. Encryption is
 * streamed one part at a time (87.1 measured the whole-buffer form at 494 MB of
 * a 512 MB function), and the stored bytes are `ciphertext ++ 16-byte tag`, the
 * layout WebCrypto's AES-GCM decrypt takes, so a browser can decrypt a download.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, webcrypto } from 'node:crypto';
import type { DbPool } from './pool.js';
import { createEncryptedStore, type AssetsPort } from './encryptedStore.js';

const MiB = 1024 * 1024;

/** An in-memory `encrypted_objects` table behind the DbPool interface. */
function memPool() {
  const rows = new Map<string, Record<string, unknown>>();
  const log: string[] = [];
  const pool: DbPool = {
    async query(text: string, values?: unknown[]) {
      const v = (values ?? []) as unknown[];
      const t = text.replace(/\s+/g, ' ').trim();
      if (/^INSERT INTO encrypted_objects/i.test(t)) {
        log.push('db:insert');
        rows.set(String(v[0]), { storage_key: v[0], key_b64: v[1], nonce_b64: v[2], byte_count: v[3] });
        return { rows: [], rowCount: 1 } as never;
      }
      if (/^SELECT .* FROM encrypted_objects WHERE storage_key = \$1/i.test(t)) {
        const r = rows.get(String(v[0]));
        return { rows: r ? [r] : [], rowCount: r ? 1 : 0 } as never;
      }
      if (/^DELETE FROM encrypted_objects WHERE storage_key = \$1/i.test(t)) {
        log.push('db:delete');
        const had = rows.delete(String(v[0]));
        return { rows: [], rowCount: had ? 1 : 0 } as never;
      }
      throw new Error(`unexpected SQL: ${t}`);
    },
    async end() {},
  };
  return { pool, rows, log };
}

/** run402 storage as the platform behaves (87.1): 8 MiB parts, exact lengths. */
function fakeStorage(log: string[], opts: { failComplete?: boolean; failDelete?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  const staged = new Map<string, { key: string; size: number; parts: Map<number, Uint8Array> }>();
  const createCalls: unknown[] = [];
  const PART = 8 * MiB;
  let n = 0;
  const assets: AssetsPort = {
    async createUpload(key, o) {
      createCalls.push({ key, ...o });
      const id = `up-${++n}`;
      const parts = [];
      for (let s = 0, p = 1; s < o.sizeBytes; s += PART, p++) {
        parts.push({ part_number: p, url: `https://s3.test/${id}/${p}`, byte_start: s, byte_end: Math.min(s + PART, o.sizeBytes) - 1 });
      }
      staged.set(id, { key, size: o.sizeBytes, parts: new Map() });
      return { upload_id: id, parts };
    },
    async completeUpload(id) {
      const st = staged.get(id)!;
      if (opts.failComplete) return { status: 'failed' };
      const all = new Uint8Array(st.size);
      for (const [p, b] of st.parts) all.set(b, (p - 1) * PART);
      objects.set(st.key, all);
      return { status: 'completed' };
    },
    async getUpload() { return { status: 'completed' }; },
    async sign(key) { return { signed_url: `https://cdn.test/${encodeURIComponent(key)}` }; },
    async delete(key) {
      log.push('storage:delete');
      if (opts.failDelete) throw new Error('storage unavailable');
      objects.delete(key);
      return { deleted: true };
    },
  };
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const m = /^https:\/\/s3\.test\/(up-\d+)\/(\d+)$/.exec(u);
    if (m && init?.method === 'PUT') {
      // run402 signs content-type on a single-PUT upload (8 MiB or less): without it, 403.
      if (new Headers(init.headers).get('content-type') !== 'application/octet-stream') return new Response('SignatureDoesNotMatch', { status: 403 });
      const body = new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
      const st = staged.get(m[1])!;
      const part = Number(m[2]);
      const expected = Math.min(part * PART, st.size) - (part - 1) * PART;
      if (body.byteLength !== expected) return new Response('wrong length', { status: 403 });
      st.parts.set(part, body);
      return new Response('', { status: 200 });
    }
    const g = /^https:\/\/cdn\.test\/(.+)$/.exec(u);
    if (g) {
      const obj = objects.get(decodeURIComponent(g[1]));
      return obj ? new Response(obj, { status: 200 }) : new Response('', { status: 403 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
  return { assets, fetchImpl, objects, staged, createCalls };
}

function setup(opts: { failComplete?: boolean; failDelete?: boolean } = {}) {
  const db = memPool();
  const st = fakeStorage(db.log, opts);
  const store = createEncryptedStore({ pool: db.pool, assets: st.assets, fetch: st.fetchImpl, pollMs: 1 });
  return { db, st, store };
}

describe('#40 DD-88 the encrypted store (plan 87.3)', () => {
  it('round trip: what is put is read back byte-identical, and storage holds only ciphertext ++ tag', async () => {
    const { st, store } = setup();
    const doc = randomBytes(3 * MiB + 123);
    await store.put('envelopes/abc/document.pdf', doc);
    const stored = st.objects.get('envelopes/abc/document.pdf')!;
    assert.equal(stored.byteLength, doc.byteLength + 16);
    assert.notDeepEqual(Buffer.from(stored.subarray(0, 64)), doc.subarray(0, 64));
    const back = await store.read('envelopes/abc/document.pdf');
    assert.ok(back);
    assert.ok(Buffer.from(back).equals(doc));
  });

  it('a 20 MiB object goes up in 8 MiB parts of their exact lengths, none of them plaintext', async () => {
    const { st, store } = setup();
    const doc = randomBytes(20 * MiB);
    await store.put('records/e1/record.pdf', doc);
    const up = [...st.staged.values()][0];
    assert.equal(up.parts.size, 3);
    assert.equal(up.parts.get(1)!.byteLength, 8 * MiB);
    assert.equal(up.parts.get(3)!.byteLength, 20 * MiB + 16 - 16 * MiB);
    assert.notDeepEqual(Buffer.from(up.parts.get(2)!.subarray(0, 32)), doc.subarray(8 * MiB, 8 * MiB + 32));
  });

  it('the key never reaches storage: no key material in the upload request, and the row holds it', async () => {
    const { db, st, store } = setup();
    await store.put('k1', randomBytes(1000));
    const row = db.rows.get('k1')!;
    assert.equal(Buffer.from(String(row.key_b64), 'base64').byteLength, 32);
    assert.equal(Buffer.from(String(row.nonce_b64), 'base64').byteLength, 12);
    assert.ok(!JSON.stringify(st.createCalls).includes(String(row.key_b64)));
    assert.deepEqual((st.createCalls[0] as { visibility: string }).visibility, 'private');
  });

  it('two objects get different keys', async () => {
    const { db, store } = setup();
    await store.put('a', randomBytes(100));
    await store.put('b', randomBytes(100));
    assert.notEqual(db.rows.get('a')!.key_b64, db.rows.get('b')!.key_b64);
  });

  it('remove deletes the key row FIRST, then the object; afterwards nothing can be decrypted even if storage still returns the bytes', async () => {
    const { db, st, store } = setup();
    const doc = randomBytes(5000);
    await store.put('k', doc);
    const pinned = st.objects.get('k')!;
    await store.remove('k');
    assert.deepEqual(db.log.slice(-2), ['db:delete', 'storage:delete']);
    st.objects.set('k', pinned); // run402 keeping the bytes after a delete (run402-private#1098)
    assert.equal(await store.read('k'), null);
    assert.equal(await store.signedDownload('k', 60), null);
  });

  it('a failed object delete after the key delete still counts as deleted (resolves, key gone)', async () => {
    const { db, store } = setup({ failDelete: true });
    await store.put('k', randomBytes(100));
    await store.remove('k');
    assert.equal(db.rows.has('k'), false);
  });

  it('remove of a key that was never stored is a no-op', async () => {
    const { store } = setup();
    await store.remove('nothing-here');
  });

  it('a failed upload throws and writes no key row', async () => {
    const { db, store } = setup({ failComplete: true });
    await assert.rejects(() => store.put('k', randomBytes(100)));
    assert.equal(db.rows.has('k'), false);
  });

  it('signedDownload hands a browser what WebCrypto needs to decrypt the record (AES-GCM, ciphertext ++ tag)', async () => {
    const { st, store } = setup();
    const doc = randomBytes(9 * MiB + 7);
    await store.put('records/e2/record.pdf', doc);
    const dl = await store.signedDownload('records/e2/record.pdf', 60);
    assert.ok(dl);
    assert.equal(dl.byteCount, doc.byteLength);
    const ct = new Uint8Array(await (await st.fetchImpl(dl.url)).arrayBuffer());
    const key = await webcrypto.subtle.importKey('raw', Buffer.from(dl.keyB64, 'base64'), 'AES-GCM', false, ['decrypt']);
    const pt = new Uint8Array(await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(dl.nonceB64, 'base64') }, key, ct));
    assert.ok(Buffer.from(pt).equals(doc));
  });

  it('has() answers from the key table alone (no storage call)', async () => {
    const { st, store } = setup();
    await store.put('k', randomBytes(10));
    const signsBefore = st.createCalls.length;
    assert.equal(await store.has('k'), true);
    assert.equal(await store.has('other'), false);
    assert.equal(st.createCalls.length, signsBefore);
    await store.remove('k');
    assert.equal(await store.has('k'), false);
  });

  it('a tampered stored object fails to read (the tag is checked)', async () => {
    const { st, store } = setup();
    await store.put('k', randomBytes(4000));
    st.objects.get('k')![10] ^= 0xff;
    await assert.rejects(() => store.read('k'));
  });
});
