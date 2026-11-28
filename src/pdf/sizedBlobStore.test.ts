/**
 * sizedBlobStore.test.ts — #40 DD-89 (plan 87.4): the blob seam picks the backend
 * by size. Up to 3,000,000 bytes (today's inline maximum) a document takes
 * today's path, the `pdf_blobs` table, byte for byte; above it, the encrypted
 * store (DD-88). Reads and deletes work for both, so every purge path that goes
 * through the seam (retention, void, expiry, account deletion, the sweep) covers
 * large documents too.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createSizedBlobStore, SIZED_BLOB_THRESHOLD_BYTES } from './sizedBlobStore.js';
import { purgeEnvelopeBlobs } from './blobPurge.js';
import type { EncryptedStore } from '../db/encryptedStore.js';
import type { DbPool } from '../db/pool.js';

function fakeTable() {
  const rows = new Map<string, Uint8Array>();
  return {
    rows,
    table: {
      get: async (k: string) => rows.get(k) ?? null,
      store: async (k: string, b: Uint8Array) => { rows.set(k, new Uint8Array(b)); },
      delete: async (k: string) => { rows.delete(k); },
    },
  };
}

function fakeEncrypted() {
  const objs = new Map<string, Uint8Array>();
  const store: EncryptedStore = {
    put: async (k, b) => { objs.set(k, new Uint8Array(b)); },
    read: async (k) => objs.get(k) ?? null,
    has: async (k) => objs.has(k),
    signedDownload: async (k) => (objs.has(k) ? { url: `https://cdn.test/${k}`, keyB64: 'K', nonceB64: 'N', byteCount: objs.get(k)!.byteLength } : null),
    remove: async (k) => { objs.delete(k); },
  };
  return { objs, store };
}

describe('#40 DD-89 the blob seam by size (plan 87.4)', () => {
  it('the threshold is today\'s inline maximum, 3,000,000 bytes', () => {
    assert.equal(SIZED_BLOB_THRESHOLD_BYTES, 3_000_000);
  });

  it('a 2.9 MB document takes today\'s path unchanged: the table row holds the exact bytes and the encrypted store is untouched', async () => {
    const t = fakeTable(); const e = fakeEncrypted();
    const s = createSizedBlobStore({ table: t.table, encrypted: e.store });
    const doc = randomBytes(2_900_000);
    await s.storePdf('envelopes/h1/document.pdf', doc);
    assert.ok(Buffer.from(t.rows.get('envelopes/h1/document.pdf')!).equals(doc));
    assert.equal(e.objs.size, 0);
    assert.ok(Buffer.from((await s.getPdf('envelopes/h1/document.pdf'))!).equals(doc));
  });

  it('a 10 MB document is stored encrypted, not in the table, and reads back', async () => {
    const t = fakeTable(); const e = fakeEncrypted();
    const s = createSizedBlobStore({ table: t.table, encrypted: e.store });
    const doc = randomBytes(10_000_000);
    await s.storePdf('envelopes/h2/document.pdf', doc);
    assert.equal(t.rows.size, 0);
    assert.ok(e.objs.has('envelopes/h2/document.pdf'));
    assert.ok(Buffer.from((await s.getPdf('envelopes/h2/document.pdf'))!).equals(doc));
    assert.ok(await s.isEncrypted('envelopes/h2/document.pdf'));
    assert.equal(await s.isEncrypted('envelopes/nope/document.pdf'), false);
  });

  it('deletePdf removes a document from whichever backend holds it', async () => {
    const t = fakeTable(); const e = fakeEncrypted();
    const s = createSizedBlobStore({ table: t.table, encrypted: e.store });
    await s.storePdf('small', randomBytes(100));
    await s.storePdf('large', randomBytes(3_000_001));
    await s.deletePdf('small');
    await s.deletePdf('large');
    assert.equal(t.rows.size, 0);
    assert.equal(e.objs.size, 0);
    assert.equal(await s.getPdf('large'), null);
  });

  it('a fork without file storage keeps every document in the table (no encrypted backend)', async () => {
    const t = fakeTable();
    const s = createSizedBlobStore({ table: t.table });
    await s.storePdf('large', randomBytes(4_000_000));
    assert.equal(t.rows.get('large')!.byteLength, 4_000_000);
    assert.equal(await s.isEncrypted('large'), false);
    assert.equal(await s.signedDownload('large', 60), null);
  });

  it('signedDownload is offered only for an encrypted document', async () => {
    const t = fakeTable(); const e = fakeEncrypted();
    const s = createSizedBlobStore({ table: t.table, encrypted: e.store });
    await s.storePdf('small', randomBytes(100));
    await s.storePdf('large', randomBytes(3_000_001));
    assert.equal(await s.signedDownload('small', 60), null);
    assert.equal((await s.signedDownload('large', 60))!.byteCount, 3_000_001);
  });

  it('purgeEnvelopeBlobs through the seam deletes a 10 MB document and its covers (void, expiry, retention and account deletion all purge this way)', async () => {
    const t = fakeTable(); const e = fakeEncrypted();
    const s = createSizedBlobStore({ table: t.table, encrypted: e.store });
    await s.storePdf('envelopes/hh/document.pdf', randomBytes(10_000_000));
    await s.storePdf('envelopes/hh/cover-tok1.pdf', randomBytes(20_000));
    const pool: DbPool = {
      async query() { return { rows: [], rowCount: 0 } as never; }, // no live sibling shares D
      async end() {},
    };
    await purgeEnvelopeBlobs(
      pool,
      { deletePdf: s.deletePdf },
      { id: 'e1', document_hash: 'hh', pdf_storage_key: null } as never,
      [{ signing_token: 'tok1' }] as never,
    );
    assert.equal(e.objs.size, 0);
    assert.equal(t.rows.size, 0);
  });
});

describe('#40 DD-95 a signer\'s stored PDF goes with their cover (plan 87.12b)', () => {
  it('deleting a cover also deletes that signer\'s stored PDF (every purge path and a signer removal delete covers)', async () => {
    const t = fakeTable(); const e = fakeEncrypted();
    const s = createSizedBlobStore({ table: t.table, encrypted: e.store });
    await s.storePdf('envelopes/hh/cover-tok1.pdf', randomBytes(20_000));
    await s.storePdf('envelopes/hh/signer-tok1.pdf', randomBytes(10_000_000));
    await s.storePdf('envelopes/hh/signer-tok2.pdf', randomBytes(10_000_000));
    await s.deletePdf('envelopes/hh/cover-tok1.pdf');
    assert.ok(!e.objs.has('envelopes/hh/signer-tok1.pdf'));
    assert.ok(e.objs.has('envelopes/hh/signer-tok2.pdf'), 'another signer\'s copy is untouched');
  });
});
