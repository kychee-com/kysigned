/**
 * largeDocuments.test.ts — #40 (spec 0.80.0 F-3.5 / F-3.5a / F-9.10, plan 87.8,
 * 87.9, 87.12, 87.12b). The browser side of large documents:
 *   - AES-GCM encrypt / decrypt in the server's layout (ciphertext ++ tag);
 *   - the encrypted upload (open, PUT each part, complete), with one retry per part;
 *   - the pick-time maximum (the document ceiling) and the inline limit;
 *   - the record-size estimate, locked to the server's constants.
 */
import { describe, it, expect, vi } from 'vitest'
import {
  encryptBytes,
  decryptBytes,
  uploadEncrypted,
  putPart,
  MAX_DOCUMENT_BYTES,
  INLINE_MAX_BYTES,
  isOverDocumentMax,
  documentTooLargeMessage,
  estimateRecordBytes,
  recordWillBeLinked,
  SIZE_CONSTANTS,
} from './largeDocuments'
import { SIZE_GUARD_DEFAULTS } from '../../../src/api/sizeGuard'
import { MAX_UPLOAD_DOCUMENT_BYTES } from '../../../src/api/editorUploads'

describe('#40 AES-GCM in the server layout', () => {
  it('round trip, and the ciphertext is the plaintext plus a 16-byte tag', async () => {
    const pt = new Uint8Array(70_000)
    for (let o = 0; o < pt.length; o += 65_536) crypto.getRandomValues(pt.subarray(o, Math.min(o + 65_536, pt.length)))
    const e = await encryptBytes(pt)
    expect(e.ct.byteLength).toBe(pt.byteLength + 16)
    const back = await decryptBytes(e.ct, e.keyB64, e.ivB64)
    expect(Array.from(back.subarray(0, 32))).toEqual(Array.from(pt.subarray(0, 32)))
    expect(back.byteLength).toBe(pt.byteLength)
  })
  it('a wrong key fails', async () => {
    const e = await encryptBytes(new Uint8Array(100))
    const other = await encryptBytes(new Uint8Array(1))
    await expect(decryptBytes(e.ct, other.keyB64, e.ivB64)).rejects.toThrow()
  })
})

describe('#40 the encrypted upload', () => {
  function fakeServer(failFirstPut = false) {
    const puts: Array<{ url: string; size: number }> = []
    let failed = false
    const post = vi.fn(async (path: string, body: unknown) => {
      if (path === '/v1/uploads') {
        const size = (body as { size: number }).size
        return { upload_id: 'u1', parts: [
          { part_number: 1, url: 'https://s3.test/1', byte_start: 0, byte_end: Math.min(8, size) - 1 },
          ...(size > 8 ? [{ part_number: 2, url: 'https://s3.test/2', byte_start: 8, byte_end: size - 1 }] : []),
        ] }
      }
      if (path === '/v1/uploads/u1/complete') return { status: 'completed' }
      throw new Error(path)
    })
    const put = vi.fn(async (url: string, body: Uint8Array) => {
      if (failFirstPut && !failed) { failed = true; throw new Error('network') }
      puts.push({ url, size: body.byteLength })
    })
    return { post, put, puts }
  }

  it('encrypts, opens with the ciphertext size, PUTs each part at its exact length, completes, and returns the ref', async () => {
    const s = fakeServer()
    const progress: number[] = []
    const ref = await uploadEncrypted(new Uint8Array(20), { post: s.post, put: s.put, onProgress: (p) => progress.push(p) })
    expect(s.post).toHaveBeenCalledWith('/v1/uploads', { size: 36 })
    expect(s.puts).toEqual([{ url: 'https://s3.test/1', size: 8 }, { url: 'https://s3.test/2', size: 28 }])
    expect(s.post).toHaveBeenLastCalledWith('/v1/uploads/u1/complete', {})
    expect(ref.upload_id).toBe('u1')
    expect(atob(ref.key).length).toBe(32)
    expect(atob(ref.iv).length).toBe(12)
    expect(progress[progress.length - 1]).toBe(1)
  })

  it('putPart sends Content-Type application/octet-stream: storage signs it on an upload of one part (8 MiB or less)', async () => {
    const calls: Array<RequestInit | undefined> = []
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init?: RequestInit) => { calls.push(init); return new Response('', { status: 200 }) }))
    try {
      await putPart('https://s3.test/1', new Uint8Array(5))
    } finally {
      vi.unstubAllGlobals()
    }
    expect(calls[0]?.method).toBe('PUT')
    expect(new Headers(calls[0]?.headers).get('content-type')).toBe('application/octet-stream')
  })

  it('a failed part is retried once', async () => {
    const s = fakeServer(true)
    await uploadEncrypted(new Uint8Array(4), { post: s.post, put: s.put })
    expect(s.put).toHaveBeenCalledTimes(3) // two parts, the first one retried once
  })
})

describe('#40 sizes (F-3.5)', () => {
  it('the pick-time maximum is the server\'s document ceiling: 15,703,640 bytes, shown as 15.7 MB', () => {
    expect(MAX_DOCUMENT_BYTES).toBe(15_703_640)
    expect(MAX_DOCUMENT_BYTES).toBe(MAX_UPLOAD_DOCUMENT_BYTES)
    expect(isOverDocumentMax(15_703_640)).toBe(false)
    expect(isOverDocumentMax(15_703_641)).toBe(true)
    expect(documentTooLargeMessage(20_000_000)).toMatch(/maximum is 15\.7 MB/)
    expect(documentTooLargeMessage(20_000_000)).not.toMatch(/[–—]/)
  })
  it('the inline limit stays 3,000,000 bytes: above it the document goes as an encrypted upload', () => {
    expect(INLINE_MAX_BYTES).toBe(3_000_000)
  })
  it('the estimate uses the server\'s constants exactly (lockstep)', () => {
    expect(SIZE_CONSTANTS.emailCeilingBytes).toBe(SIZE_GUARD_DEFAULTS.emailCeilingBytes)
    expect(SIZE_CONSTANTS.coverOverheadBytes).toBe(SIZE_GUARD_DEFAULTS.coverOverheadBytes)
    expect(SIZE_CONSTANTS.base64Inflation).toBe(SIZE_GUARD_DEFAULTS.base64Inflation)
    expect(SIZE_CONSTANTS.perSignerOverheadBytes).toBe(SIZE_GUARD_DEFAULTS.perSignerOverheadBytes)
    expect(SIZE_CONSTANTS.fixedOverheadBytes).toBe(SIZE_GUARD_DEFAULTS.fixedOverheadBytes)
  })
  it('3,000,000 bytes: 8 signers is linked, 2 is attached (AC-321\'s switch)', () => {
    expect(recordWillBeLinked(3_000_000, 8)).toBe(true)
    expect(recordWillBeLinked(3_000_000, 2)).toBe(false)
    expect(estimateRecordBytes(3_000_000, 8)).toBeGreaterThan(15 * 1024 * 1024)
  })
})
