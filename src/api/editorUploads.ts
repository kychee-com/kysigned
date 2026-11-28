/**
 * editorUploads — #40 (spec 0.80.0 F-3.5a, plan 87.7, DD-90).
 *
 * How a document over 3 MB leaves the web editor: the BROWSER encrypts it
 * (AES-256-GCM, a fresh key and iv it keeps) and PUTs the ciphertext straight
 * to run402 storage through the signed part URLs `openUpload` hands out (a
 * routed function cannot carry it: its request body caps at 4 MiB). The create,
 * or the guest's pending send, then names it as `pdf_upload: { upload_id, key,
 * iv }`; `consumeUpload` decrypts it and the caller stores it through the blob
 * seam (DD-89), re-encrypted under a server-held key. Until then kysigned never
 * has the key, so an abandoned upload is unreadable from the start.
 *
 * Bounds (F-40.6, the no-standing-cost constraint): an upload is used once, by
 * its owner (the same signed-in address, or any guest pending send for a guest
 * upload), within its window (24 h, or an operator-configured shorter window for
 * internal-test accounts, F-3.7), else 410 `state_upload_expired`; at most 30 live
 * unused guest uploads exist at once (about 480 MB of the 10 GB pool); the size
 * is declared up front and the platform signs each part for its exact length.
 * The hourly `retention_sweep` removes unused uploads past 24 h.
 */
import { createDecipheriv, randomBytes } from 'node:crypto';
import type { DbPool } from '../db/pool.js';
import type { AssetsPort } from '../db/encryptedStore.js';
import { SIZE_GUARD_DEFAULTS } from './sizeGuard.js';

export const EDITOR_UPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_LIVE_GUEST_UPLOADS = 30;
const GCM_TAG_BYTES = 16;
/** The largest document a signer's PDF can carry: the email ceiling less the cover allowance (F-3.5). */
export const MAX_UPLOAD_DOCUMENT_BYTES = SIZE_GUARD_DEFAULTS.emailCeilingBytes - SIZE_GUARD_DEFAULTS.coverOverheadBytes;

export type UploadOwner = { kind: 'session'; email: string } | { kind: 'guest' };

export interface EditorUploadsCtx {
  pool: DbPool;
  assets: AssetsPort;
  fetch: typeof fetch;
  now?: () => Date;
  /** The window for this owner; default 24 h for everyone. */
  windowMsFor?: (owner: UploadOwner) => number;
  /** Poll interval while a multipart upload verifies (default 500 ms). */
  pollMs?: number;
}

export interface UploadRef {
  upload_id: string;
  key: string;
  iv: string;
}

type Result = { status: number; body: Record<string, unknown> };
type Consumed = { ok: true; bytes: Uint8Array } | ({ ok: false } & Result);

interface UploadRow {
  upload_id: string;
  asset_key: string;
  owner_kind: 'session' | 'guest';
  owner_ref: string;
  byte_count: number | string;
  created_at: Date | string;
  consumed_at: Date | string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND: Result = { status: 404, body: { code: 'not_found', error: 'Upload not found.' } };
const EXPIRED: Result = {
  status: 410,
  body: { code: 'state_upload_expired', error: 'This upload has expired or was already used. Upload the document again.' },
};

const ownerRef = (o: UploadOwner) => (o.kind === 'session' ? o.email.trim().toLowerCase() : 'guest');

async function getRow(pool: DbPool, id: string): Promise<UploadRow | null> {
  if (!UUID_RE.test(id)) return null;
  const r = await pool.query(
    `SELECT upload_id, asset_key, owner_kind, owner_ref, byte_count, created_at, consumed_at
       FROM editor_uploads WHERE upload_id = $1`,
    [id],
  );
  return (r.rows[0] as UploadRow | undefined) ?? null;
}

function owns(row: UploadRow, owner: UploadOwner): boolean {
  return row.owner_kind === owner.kind && row.owner_ref === ownerRef(owner);
}

export async function openUpload(ctx: EditorUploadsCtx, owner: UploadOwner, body: { size?: unknown }): Promise<Result> {
  const size = body.size;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= GCM_TAG_BYTES) {
    return { status: 400, body: { code: 'validation_upload_size', error: 'size must be the byte length of the encrypted document.' } };
  }
  if (size > MAX_UPLOAD_DOCUMENT_BYTES + GCM_TAG_BYTES) {
    const mb = (MAX_UPLOAD_DOCUMENT_BYTES / 1_000_000).toFixed(1);
    return {
      status: 413,
      body: { code: 'rate_size_document', error: `That PDF is too large. The maximum is ${mb} MB.`, max_document_bytes: MAX_UPLOAD_DOCUMENT_BYTES },
    };
  }
  const now = (ctx.now ?? (() => new Date()))();
  if (owner.kind === 'guest') {
    const live = await ctx.pool.query(
      `SELECT count(*)::int AS n FROM editor_uploads
        WHERE owner_kind = 'guest' AND consumed_at IS NULL AND created_at > $1`,
      [new Date(now.getTime() - EDITOR_UPLOAD_WINDOW_MS).toISOString()],
    );
    if (Number((live.rows[0] as { n: number } | undefined)?.n ?? 0) >= MAX_LIVE_GUEST_UPLOADS) {
      return {
        status: 429,
        body: { code: 'rate_size_uploads', error: 'Too many large documents are being uploaded right now. Try again later.' },
      };
    }
  }
  const assetKey = `uploads/${randomBytes(16).toString('hex')}.bin`;
  const up = await ctx.assets.createUpload(assetKey, { sizeBytes: size, contentType: 'application/octet-stream', visibility: 'private' });
  await ctx.pool.query(
    `INSERT INTO editor_uploads (upload_id, asset_key, owner_kind, owner_ref, byte_count, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [up.upload_id, assetKey, owner.kind, ownerRef(owner), size, now.toISOString()],
  );
  return { status: 200, body: { upload_id: up.upload_id, parts: up.parts ?? [] } };
}

export async function completeUpload(ctx: EditorUploadsCtx, owner: UploadOwner, uploadId: string): Promise<Result> {
  const row = await getRow(ctx.pool, uploadId);
  if (!row || !owns(row, owner)) return NOT_FOUND;
  let state: { status: string };
  try {
    state = await ctx.assets.completeUpload(uploadId);
  } catch (err) {
    // run402 refuses (throws) when a part is missing; answer that as incomplete,
    // and let any other failure surface.
    const now = await ctx.assets.getUpload(uploadId).catch(() => null);
    if (!now || now.status === 'completed') throw err;
    state = now;
  }
  const started = Date.now();
  while (state.status === 'verifying' && Date.now() - started < 25_000) {
    await new Promise((r) => setTimeout(r, ctx.pollMs ?? 500));
    state = await ctx.assets.getUpload(uploadId);
  }
  if (state.status !== 'completed') {
    return { status: 409, body: { code: 'state_upload_incomplete', error: 'The upload did not finish. Upload the document again.', upload_status: state.status } };
  }
  return { status: 200, body: { status: 'completed' } };
}

export async function consumeUpload(ctx: EditorUploadsCtx, owner: UploadOwner, ref: UploadRef): Promise<Consumed> {
  const row = await getRow(ctx.pool, String(ref?.upload_id ?? ''));
  if (!row || !owns(row, owner)) return { ok: false, ...NOT_FOUND };
  const now = (ctx.now ?? (() => new Date()))();
  const windowMs = ctx.windowMsFor ? ctx.windowMsFor(owner) : EDITOR_UPLOAD_WINDOW_MS;
  if (row.consumed_at !== null || now.getTime() - new Date(row.created_at).getTime() > windowMs) {
    return { ok: false, ...EXPIRED };
  }
  const state = await ctx.assets.getUpload(row.upload_id);
  if (state.status !== 'completed') {
    return { ok: false, status: 409, body: { code: 'state_upload_incomplete', error: 'The upload did not finish. Upload the document again.' } };
  }

  const key = Buffer.from(String(ref.key ?? ''), 'base64');
  const iv = Buffer.from(String(ref.iv ?? ''), 'base64');
  const badRef: Consumed = {
    ok: false,
    status: 400,
    body: { code: 'validation_pdf_upload', error: 'The uploaded document could not be read with the key given.' },
  };
  if (key.byteLength !== 32 || iv.byteLength !== 12) return badRef;
  const { signed_url } = await ctx.assets.sign(row.asset_key, { ttl_seconds: 60 });
  const res = await ctx.fetch(signed_url);
  if (!res.ok) return { ok: false, status: 409, body: { code: 'state_upload_incomplete', error: 'The upload could not be read. Upload the document again.' } };
  const ct = new Uint8Array(await res.arrayBuffer());
  let bytes: Uint8Array;
  try {
    if (ct.byteLength <= GCM_TAG_BYTES) throw new Error('short');
    const d = createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(ct.subarray(ct.byteLength - GCM_TAG_BYTES));
    const out = Buffer.concat([d.update(ct.subarray(0, ct.byteLength - GCM_TAG_BYTES)), d.final()]);
    bytes = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch {
    return badRef;
  }

  // Used once: only the request that flips consumed_at gets the bytes.
  const flip = await ctx.pool.query(
    `UPDATE editor_uploads SET consumed_at = $2 WHERE upload_id = $1 AND consumed_at IS NULL`,
    [row.upload_id, now.toISOString()],
  );
  if (!flip.rowCount) return { ok: false, ...EXPIRED };
  try {
    await ctx.assets.delete(row.asset_key);
  } catch {
    /* the object is useless without the browser's key; the sweep retries */
  }
  return { ok: true, bytes };
}

/** retention_sweep: remove unused uploads past 24 h (object, then row); drop old used rows. */
export async function sweepEditorUploads(ctx: EditorUploadsCtx): Promise<number> {
  const now = (ctx.now ?? (() => new Date()))();
  const cutoff = new Date(now.getTime() - EDITOR_UPLOAD_WINDOW_MS).toISOString();
  const stale = await ctx.pool.query(
    `SELECT upload_id, asset_key FROM editor_uploads WHERE consumed_at IS NULL AND created_at < $1`,
    [cutoff],
  );
  let removed = 0;
  for (const r of stale.rows as Array<{ upload_id: string; asset_key: string }>) {
    try {
      await ctx.assets.delete(r.asset_key);
      await ctx.pool.query(`DELETE FROM editor_uploads WHERE upload_id = $1`, [r.upload_id]);
      removed++;
    } catch (err) {
      console.error('editor-upload sweep: removal failed (retried next sweep):', err);
    }
  }
  await ctx.pool.query(`DELETE FROM editor_uploads WHERE consumed_at IS NOT NULL AND consumed_at < $1`, [cutoff]);
  return removed;
}
