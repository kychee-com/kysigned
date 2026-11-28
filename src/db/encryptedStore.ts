/**
 * encryptedStore — #40 DD-88 (plan 87.3). The one way kysigned keeps a file in
 * run402 file storage: AES-256-GCM under a fresh random 256-bit key per object.
 * The key lives ONLY in kysigned's database (`encrypted_objects`, migration 024),
 * never in storage, so deleting the key row is the deletion: run402 does not yet
 * erase a deleted file's bytes on a live project (run402-private#1098), and
 * without the key those bytes are unreadable.
 *
 * Layout in storage: `ciphertext ++ 16-byte GCM tag` (what WebCrypto's AES-GCM
 * `decrypt` takes, so a browser can decrypt a download itself, DD-93/DD-95).
 *
 * Writes go through run402's delegated upload (`assets.createUpload` → one PUT
 * per signed part → `completeUpload`), with encryption STREAMED one part at a
 * time: 87.1 measured the whole-buffer form (plaintext and ciphertext both held)
 * at 494 MB of a 512 MB function; part by part it peaked at 256 MB.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DbPool } from './pool.js';

const TAG_BYTES = 16;

/** The slice of `@run402/functions`' `assets` this module uses (a test seam). */
export interface AssetsPort {
  createUpload(
    key: string,
    opts: { sizeBytes: number; contentType: string; visibility: 'private' },
  ): Promise<{ upload_id: string; parts?: Array<{ part_number: number; url: string; byte_start: number; byte_end: number }> }>;
  completeUpload(uploadId: string): Promise<{ status: string }>;
  getUpload(uploadId: string): Promise<{ status: string }>;
  sign(key: string, opts: { ttl_seconds: number }): Promise<{ signed_url: string }>;
  delete(key: string): Promise<unknown>;
}

export interface EncryptedStoreDeps {
  pool: DbPool;
  assets: AssetsPort;
  fetch: typeof fetch;
  /** Poll interval while a multipart upload is `verifying` (default 500 ms). */
  pollMs?: number;
  /** How long to wait for `verifying` to finish (default 25 s). */
  verifyTimeoutMs?: number;
}

/** What a proven browser receives to fetch and decrypt an object itself. */
export interface SignedDownload {
  url: string;
  keyB64: string;
  nonceB64: string;
  /** Plaintext length (the stored object is this plus the 16-byte tag). */
  byteCount: number;
}

export interface EncryptedStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  read(key: string): Promise<Uint8Array | null>;
  /** Whether a key row exists (database only, no storage call). */
  has(key: string): Promise<boolean>;
  signedDownload(key: string, ttlSeconds: number): Promise<SignedDownload | null>;
  remove(key: string): Promise<void>;
}

interface KeyRow { key_b64: string; nonce_b64: string; byte_count: number | string }

export function createEncryptedStore(deps: EncryptedStoreDeps): EncryptedStore {
  const pollMs = deps.pollMs ?? 500;
  const verifyTimeoutMs = deps.verifyTimeoutMs ?? 25_000;

  async function keyRow(key: string): Promise<KeyRow | null> {
    const r = await deps.pool.query(
      `SELECT key_b64, nonce_b64, byte_count FROM encrypted_objects WHERE storage_key = $1`,
      [key],
    );
    return (r.rows[0] as KeyRow | undefined) ?? null;
  }

  return {
    async put(key, bytes) {
      const dataKey = randomBytes(32);
      const nonce = randomBytes(12);
      const total = bytes.byteLength + TAG_BYTES;
      const up = await deps.assets.createUpload(key, {
        sizeBytes: total,
        contentType: 'application/octet-stream',
        visibility: 'private',
      });
      const cipher = createCipheriv('aes-256-gcm', dataKey, nonce);
      // Parts are signed in order and cover [0, total); the last one carries the tag.
      for (const p of [...(up.parts ?? [])].sort((a, b) => a.part_number - b.part_number)) {
        const end = Math.min(p.byte_end + 1, bytes.byteLength);
        let chunk: Buffer = p.byte_start < bytes.byteLength ? cipher.update(bytes.subarray(p.byte_start, end)) : Buffer.alloc(0);
        if (p.byte_end + 1 >= total) chunk = Buffer.concat([chunk, cipher.final(), cipher.getAuthTag()]);
        // A copy into a plain ArrayBuffer view (BodyInit refuses Buffer's
        // ArrayBufferLike); one part, 8 MiB at most, at a time.
        // The content type the upload was opened with: run402 signs it on a
        // single-PUT upload (8 MiB or less), and storage refuses the PUT without it.
        const res = await deps.fetch(p.url, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: new Uint8Array(chunk),
        });
        if (!res.ok) throw new Error(`encryptedStore.put: part ${p.part_number} upload failed (${res.status})`);
      }
      let state = await deps.assets.completeUpload(up.upload_id);
      const started = Date.now();
      while (state.status === 'verifying' && Date.now() - started < verifyTimeoutMs) {
        await new Promise((r) => setTimeout(r, pollMs));
        state = await deps.assets.getUpload(up.upload_id);
      }
      if (state.status !== 'completed') {
        throw new Error(`encryptedStore.put: upload ended ${state.status}`);
      }
      // The key row is written only once the object exists: an object whose
      // row never lands is unreadable garbage, never a readable leak.
      await deps.pool.query(
        `INSERT INTO encrypted_objects (storage_key, key_b64, nonce_b64, byte_count)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (storage_key) DO UPDATE SET key_b64 = EXCLUDED.key_b64,
           nonce_b64 = EXCLUDED.nonce_b64, byte_count = EXCLUDED.byte_count, created_at = now()`,
        [key, dataKey.toString('base64'), nonce.toString('base64'), bytes.byteLength],
      );
    },

    async read(key) {
      const row = await keyRow(key);
      if (!row) return null;
      const { signed_url } = await deps.assets.sign(key, { ttl_seconds: 60 });
      const res = await deps.fetch(signed_url);
      if (!res.ok) throw new Error(`encryptedStore.read: fetch failed (${res.status})`);
      const stored = new Uint8Array(await res.arrayBuffer());
      if (stored.byteLength < TAG_BYTES) throw new Error('encryptedStore.read: object too short');
      const decipher = createDecipheriv('aes-256-gcm', Buffer.from(row.key_b64, 'base64'), Buffer.from(row.nonce_b64, 'base64'));
      decipher.setAuthTag(stored.subarray(stored.byteLength - TAG_BYTES));
      const out = Buffer.concat([decipher.update(stored.subarray(0, stored.byteLength - TAG_BYTES)), decipher.final()]);
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    },

    async has(key) {
      return (await keyRow(key)) !== null;
    },

    async signedDownload(key, ttlSeconds) {
      const row = await keyRow(key);
      if (!row) return null;
      const { signed_url } = await deps.assets.sign(key, { ttl_seconds: ttlSeconds });
      return { url: signed_url, keyB64: row.key_b64, nonceB64: row.nonce_b64, byteCount: Number(row.byte_count) };
    },

    async remove(key) {
      const del = await deps.pool.query(`DELETE FROM encrypted_objects WHERE storage_key = $1`, [key]);
      if (!del.rowCount) return;
      // The key is gone, so the object is already unreadable; deleting it frees
      // the storage and revokes signed URLs. A failure here changes nothing.
      try {
        await deps.assets.delete(key);
      } catch {
        /* unreadable either way; the sweep's orphan pass is not needed for safety */
      }
    },
  };
}
