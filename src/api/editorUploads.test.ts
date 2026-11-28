/**
 * editorUploads.test.ts — #40 (spec 0.80.0 F-3.5a, plan 87.7, DD-90).
 *
 * A document over 3 MB leaves the editor as ciphertext the BROWSER encrypted
 * (AES-GCM, a fresh key that kysigned never sees until the create), uploaded
 * straight to run402 storage through signed part URLs. The create or the
 * pending send then names it (`pdf_upload: { upload_id, key, iv }`), and it is
 * used once, by its owner, within its window (24 h; shorter for internal-test
 * accounts), else 410 `state_upload_expired`. Guests are bounded by a global cap on
 * live unused uploads. The hourly sweep removes unused ones past 24 h.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import type { DbPool } from '../db/pool.js';
import type { AssetsPort } from '../db/encryptedStore.js';
import {
  openUpload,
  completeUpload,
  consumeUpload,
  sweepEditorUploads,
  EDITOR_UPLOAD_WINDOW_MS,
  MAX_LIVE_GUEST_UPLOADS,
  MAX_UPLOAD_DOCUMENT_BYTES,
  type EditorUploadsCtx,
} from './editorUploads.js';

const MiB = 1024 * 1024;
const T0 = new Date('2026-11-28T10:00:00.000Z');

function memDb() {
  const rows = new Map<string, Record<string, unknown>>();
  const pool: DbPool = {
    async query(text: string, values?: unknown[]) {
      const t = text.replace(/\s+/g, ' ').trim();
      const v = (values ?? []) as unknown[];
      if (/^INSERT INTO editor_uploads/i.test(t)) {
        rows.set(String(v[0]), { upload_id: v[0], asset_key: v[1], owner_kind: v[2], owner_ref: v[3], byte_count: v[4], created_at: new Date(String(v[5])), consumed_at: null });
        return { rows: [], rowCount: 1 } as never;
      }
      if (/^SELECT .* FROM editor_uploads WHERE upload_id = \$1/i.test(t)) {
        const r = rows.get(String(v[0]));
        return { rows: r ? [r] : [], rowCount: r ? 1 : 0 } as never;
      }
      if (/^SELECT count\(\*\)::int AS n FROM editor_uploads WHERE owner_kind = 'guest'/i.test(t)) {
        const since = new Date(String(v[0])).getTime();
        const n = [...rows.values()].filter((r) => r.owner_kind === 'guest' && r.consumed_at === null && (r.created_at as Date).getTime() > since).length;
        return { rows: [{ n }], rowCount: 1 } as never;
      }
      if (/^UPDATE editor_uploads SET consumed_at = \$2 WHERE upload_id = \$1 AND consumed_at IS NULL/i.test(t)) {
        const r = rows.get(String(v[0]));
        if (!r || r.consumed_at !== null) return { rows: [], rowCount: 0 } as never;
        r.consumed_at = new Date(String(v[1]));
        return { rows: [r], rowCount: 1 } as never;
      }
      if (/^SELECT upload_id, asset_key FROM editor_uploads WHERE consumed_at IS NULL AND created_at < \$1/i.test(t)) {
        const before = new Date(String(v[0])).getTime();
        const out = [...rows.values()].filter((r) => r.consumed_at === null && (r.created_at as Date).getTime() < before);
        return { rows: out, rowCount: out.length } as never;
      }
      if (/^DELETE FROM editor_uploads WHERE upload_id = \$1/i.test(t)) {
        rows.delete(String(v[0]));
        return { rows: [], rowCount: 1 } as never;
      }
      if (/^DELETE FROM editor_uploads WHERE consumed_at IS NOT NULL AND consumed_at < \$1/i.test(t)) {
        return { rows: [], rowCount: 0 } as never;
      }
      throw new Error(`unexpected SQL: ${t}`);
    },
    async end() {},
  };
  return { pool, rows };
}

function storage() {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, { key: string; size: number; status: string }>();
  const deleted: string[] = [];
  let n = 0;
  const assets: AssetsPort = {
    async createUpload(key, o) {
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
      uploads.set(id, { key, size: o.sizeBytes, status: 'active' });
      return { upload_id: id, parts: [{ part_number: 1, url: `https://s3.test/${id}`, byte_start: 0, byte_end: o.sizeBytes - 1 }] };
    },
    async completeUpload(id) { const u = uploads.get(id)!; if (objects.has(u.key)) u.status = 'completed'; return { status: u.status }; },
    async getUpload(id) { return { status: uploads.get(id)?.status ?? 'aborted' }; },
    async sign(key) { return { signed_url: `https://cdn.test/${encodeURIComponent(key)}` }; },
    async delete(key) { deleted.push(key); objects.delete(key); return {}; },
  };
  const fetchImpl = (async (url: string | URL) => {
    const m = /^https:\/\/cdn\.test\/(.+)$/.exec(String(url));
    const o = m ? objects.get(decodeURIComponent(m[1])) : undefined;
    return o ? new Response(o, { status: 200 }) : new Response('', { status: 403 });
  }) as typeof fetch;
  /** What the browser does: PUT the ciphertext to the part URL. */
  const browserPut = (uploadId: string, ct: Uint8Array) => { objects.set(uploads.get(uploadId)!.key, ct); };
  return { assets, fetchImpl, objects, uploads, deleted, browserPut };
}

function encrypt(pt: Uint8Array) {
  const key = randomBytes(32), iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(pt), c.final(), c.getAuthTag()]);
  return { ct: new Uint8Array(ct), ref: { key: key.toString('base64'), iv: iv.toString('base64') } };
}

function setup(now = T0, over: Partial<EditorUploadsCtx> = {}) {
  const db = memDb();
  const st = storage();
  let clock = now;
  const ctx: EditorUploadsCtx = { pool: db.pool, assets: st.assets, fetch: st.fetchImpl, now: () => clock, ...over };
  return { db, st, ctx, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}

const ALICE = { kind: 'session' as const, email: 'alice@example.com' };
const GUEST = { kind: 'guest' as const };

async function uploadOne(s: ReturnType<typeof setup>, owner: typeof ALICE | typeof GUEST, pt: Uint8Array) {
  const e = encrypt(pt);
  const open = await openUpload(s.ctx, owner, { size: e.ct.byteLength });
  assert.equal(open.status, 200, JSON.stringify(open.body));
  const id = String(open.body.upload_id);
  s.st.browserPut(id, e.ct);
  const done = await completeUpload(s.ctx, owner, id);
  assert.equal(done.status, 200);
  return { id, ref: { upload_id: id, ...e.ref } };
}

describe('#40 editor uploads (plan 87.7, DD-90)', () => {
  it('constants: a 24-hour window, 30 live guest uploads, and the document ceiling as the largest document', () => {
    assert.equal(EDITOR_UPLOAD_WINDOW_MS, 24 * 60 * 60 * 1000);
    assert.equal(MAX_LIVE_GUEST_UPLOADS, 30);
    assert.equal(MAX_UPLOAD_DOCUMENT_BYTES, 15 * MiB - 25_000);
  });

  it('a 10 MB upload by a signed-in creator round-trips: the create gets the exact plaintext, once', async () => {
    const s = setup();
    const pt = randomBytes(10_000_000);
    const { ref } = await uploadOne(s, ALICE, pt);
    const got = await consumeUpload(s.ctx, ALICE, ref);
    assert.ok(got.ok);
    assert.ok(Buffer.from(got.bytes).equals(pt));
    const again = await consumeUpload(s.ctx, ALICE, ref);
    assert.ok(!again.ok);
    assert.equal(again.status, 410);
    assert.equal(again.body.code, 'state_upload_expired');
  });

  it('the uploaded object is deleted from storage once used', async () => {
    const s = setup();
    const { ref } = await uploadOne(s, ALICE, randomBytes(4_000_000));
    await consumeUpload(s.ctx, ALICE, ref);
    assert.equal(s.st.objects.size, 0);
  });

  it('past 24 hours an upload is refused with 410 state_upload_expired', async () => {
    const s = setup();
    const { ref } = await uploadOne(s, ALICE, randomBytes(4_000_000));
    s.advance(EDITOR_UPLOAD_WINDOW_MS + 1);
    const r = await consumeUpload(s.ctx, ALICE, ref);
    assert.ok(!r.ok);
    assert.equal(r.status, 410);
    assert.equal(r.body.code, 'state_upload_expired');
  });

  it('an internal-test account\'s shorter window applies (operator config)', async () => {
    const s = setup(T0, { windowMsFor: (o) => (o.kind === 'session' && o.email.endsWith('@kychee.com') ? 60_000 : EDITOR_UPLOAD_WINDOW_MS) });
    const tester = { kind: 'session' as const, email: 'red@kychee.com' };
    const { ref } = await uploadOne(s, tester, randomBytes(4_000_000));
    const inside = await consumeUpload(s.ctx, tester, ref);
    assert.ok(inside.ok, 'inside the short window');
    const { ref: ref2 } = await uploadOne(s, tester, randomBytes(4_000_000));
    s.advance(60_001);
    const outside = await consumeUpload(s.ctx, tester, ref2);
    assert.ok(!outside.ok);
    assert.equal(outside.status, 410);
  });

  it('only its owner can use it: another creator, or a guest, gets the same 404 as an unknown id', async () => {
    const s = setup();
    const { ref } = await uploadOne(s, ALICE, randomBytes(4_000_000));
    const bob = await consumeUpload(s.ctx, { kind: 'session', email: 'bob@example.com' }, ref);
    const guest = await consumeUpload(s.ctx, GUEST, ref);
    const unknown = await consumeUpload(s.ctx, ALICE, { ...ref, upload_id: '00000000-0000-4000-8000-999999999999' });
    for (const r of [bob, guest, unknown]) {
      assert.ok(!r.ok);
      assert.equal(r.status, 404);
      assert.equal(r.body.code, 'not_found');
    }
    assert.ok((await consumeUpload(s.ctx, ALICE, ref)).ok, 'the owner still can');
  });

  it('a wrong key or iv is a 400 validation_pdf_upload, and the upload stays usable with the right one', async () => {
    const s = setup();
    const { ref } = await uploadOne(s, ALICE, randomBytes(4_000_000));
    const bad = await consumeUpload(s.ctx, ALICE, { ...ref, key: randomBytes(32).toString('base64') });
    assert.ok(!bad.ok);
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'validation_pdf_upload');
    assert.ok((await consumeUpload(s.ctx, ALICE, ref)).ok);
  });

  it('an upload whose parts never all arrived is 409 state_upload_incomplete', async () => {
    const s = setup();
    const open = await openUpload(s.ctx, ALICE, { size: 4_000_016 });
    const r = await consumeUpload(s.ctx, ALICE, { upload_id: String(open.body.upload_id), key: randomBytes(32).toString('base64'), iv: randomBytes(12).toString('base64') });
    assert.ok(!r.ok);
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'state_upload_incomplete');
  });

  it('completing an upload whose parts never all arrived is 409 state_upload_incomplete, even when the platform throws', async () => {
    const s = setup();
    s.ctx.assets = { ...s.st.assets, async completeUpload() { throw Object.assign(new Error('upload has missing parts'), { status: 409 }); } };
    const open = await openUpload(s.ctx, ALICE, { size: 4_000_016 });
    const r = await completeUpload(s.ctx, ALICE, String(open.body.upload_id));
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'state_upload_incomplete');
  });

  it('a platform failure on complete, for an upload that is not incomplete, is not hidden as a 409', async () => {
    const s = setup();
    const open = await openUpload(s.ctx, ALICE, { size: 4_000_016 });
    const id = String(open.body.upload_id);
    s.ctx.assets = { ...s.st.assets, async completeUpload() { throw new Error('gateway 502'); }, async getUpload() { return { status: 'completed' }; } };
    await assert.rejects(() => completeUpload(s.ctx, ALICE, id), /gateway 502/);
  });

  it('a declared size over the document ceiling (plus the 16-byte tag) is refused at open, nothing reserved', async () => {
    const s = setup();
    const r = await openUpload(s.ctx, ALICE, { size: MAX_UPLOAD_DOCUMENT_BYTES + 17 });
    assert.equal(r.status, 413);
    assert.equal(r.body.code, 'rate_size_document');
    assert.equal(s.st.uploads.size, 0);
    const bad = await openUpload(s.ctx, ALICE, { size: 0 });
    assert.equal(bad.status, 400);
  });

  it('guests: at most 30 live unused uploads across all guests; a used or expired one frees its place', async () => {
    const s = setup();
    for (let i = 0; i < MAX_LIVE_GUEST_UPLOADS; i++) {
      assert.equal((await openUpload(s.ctx, GUEST, { size: 100 })).status, 200);
    }
    const over = await openUpload(s.ctx, GUEST, { size: 100 });
    assert.equal(over.status, 429);
    assert.equal(over.body.code, 'rate_size_uploads');
    assert.equal((await openUpload(s.ctx, ALICE, { size: 100 })).status, 200, 'a signed-in creator is not under the guest cap');
    s.advance(EDITOR_UPLOAD_WINDOW_MS + 1);
    assert.equal((await openUpload(s.ctx, GUEST, { size: 100 })).status, 200, 'expired ones no longer count');
  });

  it('the sweep removes unused uploads older than 24 hours (object and row), and leaves newer ones', async () => {
    const s = setup();
    const old = await openUpload(s.ctx, GUEST, { size: 100 });
    s.advance(EDITOR_UPLOAD_WINDOW_MS + 1);
    const fresh = await openUpload(s.ctx, GUEST, { size: 100 });
    const removed = await sweepEditorUploads(s.ctx);
    assert.equal(removed, 1);
    assert.ok(!s.db.rows.has(String(old.body.upload_id)));
    assert.ok(s.db.rows.has(String(fresh.body.upload_id)));
    assert.equal(s.st.deleted.length, 1);
  });

  it('the open answer carries the part URLs and nothing about the key (the browser holds it)', async () => {
    const s = setup();
    const r = await openUpload(s.ctx, ALICE, { size: 9 * MiB });
    assert.ok(Array.isArray(r.body.parts));
    assert.equal(typeof r.body.upload_id, 'string');
    assert.ok(!('key' in r.body));
  });
});
