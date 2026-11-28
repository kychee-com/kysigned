/**
 * largeDocuments — #40 (spec 0.80.0 F-3.5 / F-3.5a / F-9.10; plan 87.8, 87.9,
 * 87.12, 87.12b). The browser side of large documents and records.
 *
 * - **Encryption.** A document over the inline limit leaves the browser as
 *   AES-256-GCM ciphertext under a fresh key and iv the browser keeps until the
 *   create (or the guest's draft commit) names them (DD-90). Records and large
 *   documents come back the same way: a signed URL for the ciphertext plus the
 *   key, decrypted here (DD-93 / DD-95). The layout is the server's:
 *   ciphertext ++ 16-byte tag, which is what WebCrypto produces and takes.
 * - **The upload.** Open (`POST /v1/uploads`, the ciphertext size), PUT each
 *   signed part at its exact length straight to storage (one retry per part),
 *   complete (`POST /v1/uploads/:id/complete`).
 * - **Sizes.** The pick-time maximum is the document ceiling (each signer's PDF
 *   must fit an email, F-3.5); the record estimate mirrors the server's size
 *   guard, constant for constant (a lockstep test keeps them equal).
 */

/** Today's inline (pdf_base64) maximum: above it the document goes as an encrypted upload. */
export const INLINE_MAX_BYTES = 3_000_000

/** The server's size-guard constants (src/api/sizeGuard.ts), mirrored. */
export const SIZE_CONSTANTS = {
  emailCeilingBytes: 15 * 1024 * 1024,
  coverOverheadBytes: 25_000,
  base64Inflation: 1.37,
  perSignerOverheadBytes: 20_000,
  fixedOverheadBytes: 30_000,
}

/** The largest document a signer's PDF can carry: the email ceiling less the cover allowance. */
export const MAX_DOCUMENT_BYTES = SIZE_CONSTANTS.emailCeilingBytes - SIZE_CONSTANTS.coverOverheadBytes

export function isOverDocumentMax(bytes: number): boolean {
  return bytes > MAX_DOCUMENT_BYTES
}

export function documentTooLargeMessage(bytes: number): string {
  const mb = (n: number) => (n / 1_000_000).toFixed(1)
  return `That PDF is too large (${mb(bytes)} MB). The maximum is ${mb(MAX_DOCUMENT_BYTES)} MB, because each signer receives it by email. Please compress it or split the document, then try again.`
}

/** The server's estimate of the finished signing record (F-3.5). */
export function estimateRecordBytes(docBytes: number, signers: number): number {
  const c = SIZE_CONSTANTS
  const canonical = docBytes + c.coverOverheadBytes
  return Math.ceil(canonical + Math.max(0, signers) * (canonical * c.base64Inflation + c.perSignerOverheadBytes) + c.fixedOverheadBytes)
}

/** Will the finished record be too large to email, so everyone gets a link (F-44.3's second line)? */
export function recordWillBeLinked(docBytes: number, signers: number): boolean {
  return estimateRecordBytes(docBytes, signers) > SIZE_CONSTANTS.emailCeilingBytes
}

const toB64 = (b: Uint8Array) => {
  let s = ''
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s)
}
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

export async function encryptBytes(pt: Uint8Array): Promise<{ ct: Uint8Array; keyB64: string; ivB64: string }> {
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt'])
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pt as BufferSource))
  return { ct, keyB64: toB64(raw), ivB64: toB64(iv) }
}

export async function decryptBytes(ct: Uint8Array, keyB64: string, ivB64: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', fromB64(keyB64), 'AES-GCM', false, ['decrypt'])
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(ivB64) }, key, ct as BufferSource))
}

export interface UploadRef {
  upload_id: string
  key: string
  iv: string
}

interface UploadPart {
  part_number: number
  url: string
  byte_start: number
  byte_end: number
}

export async function uploadEncrypted(
  pt: Uint8Array,
  deps: {
    post: (path: string, body: unknown) => Promise<unknown>
    put: (url: string, body: Uint8Array) => Promise<void>
    onProgress?: (fraction: number) => void
  },
): Promise<UploadRef> {
  const { ct, keyB64, ivB64 } = await encryptBytes(pt)
  const opened = (await deps.post('/v1/uploads', { size: ct.byteLength })) as { upload_id: string; parts: UploadPart[] }
  let done = 0
  for (const p of [...opened.parts].sort((a, b) => a.part_number - b.part_number)) {
    const body = ct.subarray(p.byte_start, p.byte_end + 1)
    try {
      await deps.put(p.url, body)
    } catch {
      await deps.put(p.url, body) // one retry; a second failure ends the upload
    }
    done += body.byteLength
    deps.onProgress?.(done / ct.byteLength)
  }
  await deps.post(`/v1/uploads/${opened.upload_id}/complete`, {})
  return { upload_id: opened.upload_id, key: keyB64, iv: ivB64 }
}

/**
 * The real PUT to a signed part URL (cross-origin, no credentials). The content
 * type is the one the upload was opened with: run402 signs it on an upload of one
 * part (8 MiB or less), and storage refuses the PUT without it.
 */
export async function putPart(url: string, body: Uint8Array): Promise<void> {
  const res = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: body as BodyInit })
  if (!res.ok) throw new Error(`upload part failed (${res.status})`)
}

/** What the server hands a proven browser (DD-93 / DD-95): a short-lived URL plus the key. */
export interface EncryptedDownload {
  url: string
  key: string
  iv: string
  size_bytes?: number
  filename?: string
}

/** Fetch the ciphertext (no credentials: a signed CDN URL) and decrypt it here. */
export async function fetchAndDecrypt(dl: EncryptedDownload, onProgress?: (fraction: number) => void): Promise<Uint8Array> {
  const res = await fetch(dl.url, { credentials: 'omit' })
  if (!res.ok) throw new Error(`download failed (${res.status})`)
  const ct = new Uint8Array(await res.arrayBuffer())
  onProgress?.(1)
  const pt = await decryptBytes(ct, dl.key, dl.iv)
  if (dl.size_bytes !== undefined && pt.byteLength !== dl.size_bytes) throw new Error('the downloaded file is incomplete')
  return pt
}

/** Save bytes as a file the person keeps (the record, or a document). */
export function saveFile(bytes: Uint8Array, filename: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}
