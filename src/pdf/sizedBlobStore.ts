/**
 * sizedBlobStore — #40 DD-89 (plan 87.4). The ONE read/write/delete path for
 * stored documents (document D, per-signer covers and PDFs, pending-send
 * documents), choosing the backend by size:
 *   - up to 3,000,000 bytes (today's inline maximum, `MAX_PDF_BYTES`): the
 *     `pdf_blobs` table, exactly as before #40, so every envelope that worked
 *     before keeps its proven path;
 *   - above it: the encrypted store (DD-88) in run402 file storage.
 * A fork without file storage passes no `encrypted` backend and keeps every
 * document in the table.
 *
 * Reads try the table first (cheap) and then the encrypted store; deletes go to
 * both, so the caller never has to know where a document went.
 */
import type { EncryptedStore, SignedDownload } from '../db/encryptedStore.js';
import { MAX_PDF_BYTES } from '../api/uploadGuard.js';

export const SIZED_BLOB_THRESHOLD_BYTES = MAX_PDF_BYTES;

export interface BlobTable {
  get(key: string): Promise<Uint8Array | null>;
  store(key: string, bytes: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface SizedBlobStore {
  getPdf(key: string): Promise<Uint8Array | null>;
  storePdf(key: string, bytes: Uint8Array): Promise<void>;
  deletePdf(key: string): Promise<void>;
  /** True when the document under `key` lives in the encrypted store. */
  isEncrypted(key: string): Promise<boolean>;
  /** A signed URL plus key for the browser (DD-93/DD-95); null unless encrypted. */
  signedDownload(key: string, ttlSeconds: number): Promise<SignedDownload | null>;
}

export function createSizedBlobStore(deps: {
  table: BlobTable;
  encrypted?: EncryptedStore;
  thresholdBytes?: number;
}): SizedBlobStore {
  const threshold = deps.thresholdBytes ?? SIZED_BLOB_THRESHOLD_BYTES;
  const enc = deps.encrypted;
  return {
    async getPdf(key) {
      const fromTable = await deps.table.get(key);
      if (fromTable) return fromTable;
      return enc ? enc.read(key) : null;
    },
    async storePdf(key, bytes) {
      if (enc && bytes.byteLength > threshold) {
        await enc.put(key, bytes);
        return;
      }
      await deps.table.store(key, bytes);
    },
    async deletePdf(key) {
      await deps.table.delete(key);
      if (enc) await enc.remove(key);
      // #40 DD-95 — a signer's stored PDF (kept for a document over 3 MB so the
      // review shows exactly what they were emailed) goes with their cover: every
      // purge path and a signer removal delete covers, so none can leave it behind.
      const signerKey = /^(.*)\/cover-([^/]+)\.pdf$/.exec(key);
      if (signerKey) {
        const companion = `${signerKey[1]}/signer-${signerKey[2]}.pdf`;
        await deps.table.delete(companion);
        if (enc) await enc.remove(companion);
      }
    },
    async isEncrypted(key) {
      return enc ? enc.has(key) : false;
    },
    async signedDownload(key, ttlSeconds) {
      return enc ? enc.signedDownload(key, ttlSeconds) : null;
    },
  };
}
