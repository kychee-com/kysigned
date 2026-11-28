/**
 * SigningPage.largeDoc.test.tsx — #40 (spec 0.80.0 F-3.5a, AC-315; plan 87.12b,
 * DD-95). A document over 3 MB is stored encrypted, so the review route answers
 * a signed URL + key instead of bytes: the page decrypts it here for the preview
 * and for "Download PDF", saving under the document's name.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

const { apiGetMock, fetchAndDecryptMock, saveFileMock, getDocumentMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  fetchAndDecryptMock: vi.fn(),
  saveFileMock: vi.fn(),
  getDocumentMock: vi.fn(() => ({ promise: Promise.resolve({ numPages: 0, getPage: vi.fn() }), destroy: vi.fn() })),
}))
vi.mock('../lib/api', () => ({ apiGet: apiGetMock }))
vi.mock('../lib/largeDocuments', async (importActual) => {
  const actual = await importActual<typeof import('../lib/largeDocuments')>()
  return { ...actual, fetchAndDecrypt: fetchAndDecryptMock, saveFile: saveFileMock }
})
vi.mock('pdfjs-dist', () => ({ getDocument: getDocumentMock, GlobalWorkerOptions: { workerSrc: '' }, version: 'test' }))
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'test-worker-url' }))

import { SigningPage } from './SigningPage'

const INFO = {
  envelope_id: 'env-1', document_name: 'Big Contract', document_hash: 'a'.repeat(64),
  signer_name: 'Alice', signer_email: 'alice@example.com', status: 'active',
  already_signed: false, completed_at: null, pdf_deleted_at: null, document_encrypted: true,
}
const DL = { url: 'https://cdn.test/s', key: 'K', iv: 'I', size_bytes: 10_000_000 }

const renderAt = () =>
  render(
    <MemoryRouter initialEntries={['/review/env-1/tok9']}>
      <Routes>
        <Route path="/review/:envelopeId/:token" element={<SigningPage />} />
      </Routes>
    </MemoryRouter>,
  )

beforeEach(() => {
  apiGetMock.mockReset()
  fetchAndDecryptMock.mockReset()
  saveFileMock.mockReset()
  getDocumentMock.mockClear()
  apiGetMock.mockResolvedValue(INFO)
  fetchAndDecryptMock.mockResolvedValue(new Uint8Array([0x25, 0x50, 0x44, 0x46]))
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(DL), { status: 200, headers: { 'content-type': 'application/json' } })))
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
})

describe('#40 a large document on the review page (AC-315)', () => {
  it('"Download PDF" fetches the URL + key, decrypts here, and saves under the document\'s name', async () => {
    renderAt()
    const btn = await screen.findByRole('button', { name: /download pdf/i })
    fireEvent.click(btn)
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(1))
    expect(fetchAndDecryptMock).toHaveBeenCalledWith(DL)
    expect(saveFileMock.mock.calls[0]![1]).toBe('Big Contract.pdf')
  })

  it('the preview decrypts the same way (the route\'s JSON answer is never handed to pdf.js as a PDF)', async () => {
    renderAt()
    await waitFor(() => expect(getDocumentMock).toHaveBeenCalled())
    await waitFor(() => expect(fetchAndDecryptMock).toHaveBeenCalledWith(DL))
    const arg = (getDocumentMock.mock.calls[0] as unknown as [{ data: Uint8Array }])[0]
    expect(Array.from(arg.data)).toEqual([0x25, 0x50, 0x44, 0x46])
  })
})
