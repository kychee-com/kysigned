/**
 * CreateEnvelopePage.largeUpload.test.tsx — #40 (spec 0.80.0 F-3.5a, F-44.3;
 * plan 87.8, 87.9; AC-263, AC-315, AC-317, AC-321).
 *
 * - Pick time refuses only above the document maximum (15.7 MB), and uploads
 *   nothing.
 * - Over 3 MB, the document leaves the browser ENCRYPTED, only at the commit: a
 *   signed-in Send, or a guest's draft commit at the gate. A guest's free
 *   preflight carries only the size.
 * - The second trust line appears when the record would be too large to email.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const { apiPostMock, apiGetMock, apiPatchMock, apiGetPublicMock, navigateMock, authHolder, uploadMock } = vi.hoisted(() => ({
  apiGetPublicMock: vi.fn(),
  apiPostMock: vi.fn(),
  apiGetMock: vi.fn(),
  apiPatchMock: vi.fn(),
  navigateMock: vi.fn(),
  uploadMock: vi.fn(),
  authHolder: {
    current: { user: null as null | { email: string }, loading: false, refresh: vi.fn(), signOut: vi.fn() },
  },
}))

vi.mock('react-router-dom', async (importActual) => {
  const actual = await importActual<typeof import('react-router-dom')>()
  return {
    ...actual,
    useNavigate: () => navigateMock,
    useLocation: () => ({ pathname: '/dashboard/create', search: '', hash: '', state: null, key: 'k' }),
  }
})
vi.mock('../auth/auth-core', () => ({ useAuth: () => authHolder.current, broadcastAuthEvent: vi.fn() }))
vi.mock('../auth/passkey', () => ({
  passkeysSupported: () => false,
  conditionalMediationAvailable: async () => false,
  startConditionalPasskeyLogin: async () => ({ ok: false }),
  signInWithPasskey: async () => ({ ok: false }),
}))
vi.mock('../lib/api', async (importActual) => {
  const actual = await importActual<typeof import('../lib/api')>()
  return { ...actual, apiPost: apiPostMock, apiGet: apiGetMock, apiPatch: apiPatchMock, apiGetPublic: apiGetPublicMock }
})
vi.mock('../lib/largeDocuments', async (importActual) => {
  const actual = await importActual<typeof import('../lib/largeDocuments')>()
  return { ...actual, uploadEncrypted: uploadMock }
})

import { CreateEnvelopePage } from './CreateEnvelopePage'

const HANDLE = 'ps_3f2a9c14-8b7e-4d1a-9f60-5c2e7a1b8d34.the-secret-half-abcdef'
const REF = { upload_id: '00000000-0000-4000-8000-000000000001', key: 'K', iv: 'I' }
const pdfOf = (bytes: number) => {
  const b = new Uint8Array(bytes)
  b.set([0x25, 0x50, 0x44, 0x46])
  return new File([b], 'big.pdf', { type: 'application/pdf' })
}

const renderPage = () =>
  render(
    <MemoryRouter>
      <CreateEnvelopePage />
    </MemoryRouter>,
  )
const callsTo = (p: string) => apiPostMock.mock.calls.filter(([path]) => path === p)
const pick = (c: HTMLElement, f: File) => fireEvent.change(c.querySelector('input[type="file"]') as HTMLInputElement, { target: { files: [f] } })
const fillSigners = (n: number) => {
  for (let i = 0; i < n; i++) {
    if (i > 0) fireEvent.click(screen.getByRole('button', { name: /add signer/i }))
    fireEvent.change(screen.getAllByPlaceholderText('e.g., Jane Smith')[i]!, { target: { value: `Signer ${i}` } })
    fireEvent.change(screen.getAllByPlaceholderText('jane.smith@example.com')[i]!, { target: { value: `s${i}@example.com` } })
  }
}
const send = () => fireEvent.click(screen.getByRole('button', { name: /send for signing/i }))

beforeEach(() => {
  for (const m of [apiPostMock, apiGetMock, apiPatchMock, apiGetPublicMock, navigateMock, uploadMock]) m.mockReset()
  authHolder.current = { user: null, loading: false, refresh: vi.fn(), signOut: vi.fn() }
  apiGetMock.mockImplementation(async (path: string) => (path === '/v1/credits/balance' ? { balance_usd_micros: 5_000_000 } : {}))
  apiGetPublicMock.mockResolvedValue({ warnings: [] })
  uploadMock.mockResolvedValue(REF)
  apiPostMock.mockImplementation(async (path: string) => {
    if (path === '/v1/envelope/preflight') return { ok: true, completion_delivery: 'download_link' }
    if (path === '/v1/pending-send') return { draft_id: HANDLE }
    if (path === '/v1/auth/magic-link') return { ok: true }
    if (path === '/v1/envelope') return { envelope_id: 'env_big' }
    throw new Error(`unexpected apiPost ${path}`)
  })
})

describe('#40 pick time (AC-263, AC-315)', () => {
  it('a PDF over 15.7 MB is refused with the message naming the maximum', async () => {
    const { container } = renderPage()
    pick(container, pdfOf(16_000_000))
    expect(await screen.findByText(/maximum is 15\.7 MB/)).toBeInTheDocument()
  })

  it('a 10 MB PDF is accepted at pick time, and picking uploads nothing', async () => {
    const { container } = renderPage()
    pick(container, pdfOf(10_000_000))
    expect(screen.queryByText(/That PDF is too large/)).not.toBeInTheDocument()
    expect(uploadMock).not.toHaveBeenCalled()
    expect(apiPostMock).not.toHaveBeenCalled()
  })
})

describe('#40 the document leaves the browser only at the commit (AC-317)', () => {
  it('signed in: Send uploads the 10 MB document encrypted, then creates with pdf_upload (no pdf_base64)', async () => {
    authHolder.current = { ...authHolder.current, user: { email: 'creator@example.com' } }
    const { container } = renderPage()
    pick(container, pdfOf(10_000_000))
    fillSigners(1)
    send()
    await waitFor(() => expect(callsTo('/v1/envelope')).toHaveLength(1))
    expect(uploadMock).toHaveBeenCalledTimes(1)
    expect((uploadMock.mock.calls[0]![0] as Uint8Array).byteLength).toBe(10_000_000)
    const body = callsTo('/v1/envelope')[0]![1] as Record<string, unknown>
    expect(body.pdf_upload).toEqual(REF)
    expect('pdf_base64' in body).toBe(false)
    expect('pdf_upload_size' in body).toBe(false)
  })

  it('a guest: the preflight carries only the size; the upload happens when the draft is committed at the gate', async () => {
    const { container } = renderPage()
    pick(container, pdfOf(10_000_000))
    fillSigners(1)
    send()
    await screen.findByTestId('signin-screen')
    const pre = callsTo('/v1/envelope/preflight')[0]![1] as Record<string, unknown>
    expect(pre.pdf_upload_size).toBe(10_000_000)
    expect('pdf_base64' in pre || 'pdf_upload' in pre).toBe(false)
    expect(uploadMock).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId('signin-email'), { target: { value: 'creator@example.com' } })
    fireEvent.click(screen.getByTestId('signin-send-link'))
    await waitFor(() => expect(callsTo('/v1/pending-send')).toHaveLength(1))
    expect(uploadMock).toHaveBeenCalledTimes(1)
    const stored = callsTo('/v1/pending-send')[0]![1] as Record<string, unknown>
    expect(stored.pdf_upload).toEqual(REF)
    expect('pdf_upload_size' in stored).toBe(false)
  })

  it('a small document is sent inline exactly as before (no upload)', async () => {
    authHolder.current = { ...authHolder.current, user: { email: 'creator@example.com' } }
    const { container } = renderPage()
    pick(container, pdfOf(1_000_000))
    fillSigners(1)
    send()
    await waitFor(() => expect(callsTo('/v1/envelope')).toHaveLength(1))
    expect(uploadMock).not.toHaveBeenCalled()
    expect(typeof (callsTo('/v1/envelope')[0]![1] as Record<string, unknown>).pdf_base64).toBe('string')
  })
})

describe('#40 the second trust line (AC-321)', () => {
  const LINE = /too large to email\. Everyone will get a private download link instead \(they confirm their email address to download\), and we delete the record 30 days after the last person signs\./
  it('appears when the estimate passes the email ceiling, and goes again below it', async () => {
    const { container } = renderPage()
    pick(container, pdfOf(3_000_000))
    fillSigners(2)
    expect(screen.queryByText(LINE)).not.toBeInTheDocument()
    for (let i = 2; i < 8; i++) {
      fireEvent.click(screen.getByRole('button', { name: /add signer/i }))
    }
    expect(await screen.findByText(LINE)).toBeInTheDocument()
    for (let i = 0; i < 6; i++) fireEvent.click(screen.getAllByRole('button', { name: /^remove$/i })[0]!)
    await waitFor(() => expect(screen.queryByText(LINE)).not.toBeInTheDocument())
  })

  it('a small document with few signers shows only the canonical line', () => {
    const { container } = renderPage()
    pick(container, pdfOf(500_000))
    fillSigners(2)
    expect(screen.queryByText(LINE)).not.toBeInTheDocument()
    expect(screen.getByText(/Your PDF is deleted from our servers shortly after everyone receives the signed record\./)).toBeInTheDocument()
  })
})
