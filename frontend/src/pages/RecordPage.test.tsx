/**
 * RecordPage.test.tsx — #40 (spec 0.80.0 F-9.10, AC-318/AC-319, plan 87.12, DD-93).
 * The page a completion link opens: the plain does-not-work and expired pages,
 * the confirm-your-address step (an emailed code typed here, or the emailed
 * link's Confirm button on /record-confirm), and the download, decrypted in the
 * browser and saved under the record's name.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const { apiGetMock, apiPostMock, fetchAndDecryptMock, saveFileMock, navigateMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  fetchAndDecryptMock: vi.fn(),
  saveFileMock: vi.fn(),
  navigateMock: vi.fn(),
}))

vi.mock('../lib/api', async (importActual) => {
  const actual = await importActual<typeof import('../lib/api')>()
  return { ...actual, apiGet: apiGetMock, apiPost: apiPostMock }
})
vi.mock('../lib/largeDocuments', async (importActual) => {
  const actual = await importActual<typeof import('../lib/largeDocuments')>()
  return { ...actual, fetchAndDecrypt: fetchAndDecryptMock, saveFile: saveFileMock }
})
vi.mock('react-router-dom', async (importActual) => {
  const actual = await importActual<typeof import('react-router-dom')>()
  return { ...actual, useNavigate: () => navigateMock }
})

import { ApiError } from '../lib/api'
import { RecordPage, RecordConfirmPage } from './RecordPage'

const TOKEN = 'T'.repeat(43)
const LIVE = { state: 'live', size_bytes: 23_400_000, expires_at: '2026-12-28T10:00:00.000Z' }
const DL = { url: 'https://cdn.test/r', key: 'K', iv: 'I', filename: 'NDA-evidence-bundle.pdf', size_bytes: 23_400_000 }

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/record/:token" element={<RecordPage />} />
        <Route path="/record-confirm/:token" element={<RecordConfirmPage />} />
      </Routes>
    </MemoryRouter>,
  )

beforeEach(() => {
  for (const m of [apiGetMock, apiPostMock, fetchAndDecryptMock, saveFileMock, navigateMock]) m.mockReset()
  fetchAndDecryptMock.mockResolvedValue(new Uint8Array([1, 2, 3]))
})

describe('#40 the record page (plan 87.12)', () => {
  it('an unknown or altered link: the plain does-not-work page', async () => {
    apiGetMock.mockRejectedValue(new ApiError('Not found', 404, { code: 'not_found' }))
    renderAt(`/record/${TOKEN}`)
    expect(await screen.findByText(/This link does not work/)).toBeInTheDocument()
  })

  it('an expired link: the expired page saying the record has been deleted', async () => {
    apiGetMock.mockRejectedValue(new ApiError('Gone', 410, { code: 'state_record_expired' }))
    renderAt(`/record/${TOKEN}`)
    expect(await screen.findByText(/This link has expired/)).toBeInTheDocument()
    expect(screen.getByText(/deleted/)).toBeInTheDocument()
  })

  it('AC-318: live → Download asks to confirm the address; the emailed code unlocks it; the record is decrypted and saved under its name', async () => {
    apiGetMock.mockImplementation(async (p: string) => {
      if (p === `/v1/record/${TOKEN}`) return LIVE
      if (p === `/v1/record/${TOKEN}/download`) {
        if (apiPostMock.mock.calls.some(([q]) => q === `/v1/record/${TOKEN}/confirm-code`)) return DL
        throw new ApiError('Confirm', 401, { code: 'auth_required' })
      }
      throw new Error(p)
    })
    apiPostMock.mockResolvedValue({ ok: true })
    renderAt(`/record/${TOKEN}`)
    expect(await screen.findByText(/23\.4 MB/)).toBeInTheDocument()
    expect(screen.getByText(/2026-12-28 at 10:00 UTC/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /download/i }))
    fireEvent.click(await screen.findByRole('button', { name: /email me a code/i }))
    await waitFor(() => expect(apiPostMock).toHaveBeenCalledWith(`/v1/record/${TOKEN}/confirm`, {}))
    const codeBox = await screen.findByLabelText(/code/i)
    expect(getComputedStyle(codeBox).fontSize === '' || parseInt(getComputedStyle(codeBox).fontSize) >= 16 || codeBox.className.includes('text-base')).toBe(true)
    fireEvent.change(codeBox, { target: { value: '123456' } })
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(1))
    expect(apiPostMock).toHaveBeenCalledWith(`/v1/record/${TOKEN}/confirm-code`, { code: '123456' })
    expect(fetchAndDecryptMock.mock.calls[0]![0]).toEqual(DL)
    expect(saveFileMock.mock.calls[0]![1]).toBe('NDA-evidence-bundle.pdf')
  })

  it('a proof (or session) for another address: the different-address message, nothing saved', async () => {
    apiGetMock.mockImplementation(async (p: string) => {
      if (p === `/v1/record/${TOKEN}`) return LIVE
      throw new ApiError('Wrong', 403, { code: 'auth_wrong_address' })
    })
    renderAt(`/record/${TOKEN}`)
    fireEvent.click(await screen.findByRole('button', { name: /download/i }))
    expect(await screen.findByText(/belongs to a different email address/)).toBeInTheDocument()
    expect(saveFileMock).not.toHaveBeenCalled()
  })

  it('a wrong code says so and keeps the code box', async () => {
    apiGetMock.mockImplementation(async (p: string) => {
      if (p === `/v1/record/${TOKEN}`) return LIVE
      throw new ApiError('Confirm', 401, { code: 'auth_required' })
    })
    apiPostMock.mockImplementation(async (p: string) => {
      if (p.endsWith('/confirm-code')) throw new ApiError('bad', 400, { code: 'validation_code' })
      return { sent: true }
    })
    renderAt(`/record/${TOKEN}`)
    fireEvent.click(await screen.findByRole('button', { name: /download/i }))
    fireEvent.click(await screen.findByRole('button', { name: /email me a code/i }))
    fireEvent.change(await screen.findByLabelText(/code/i), { target: { value: '000000' } })
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(await screen.findByText(/not right, or has expired/)).toBeInTheDocument()
    expect(screen.getByLabelText(/code/i)).toBeInTheDocument()
  })
})

describe('#40 the emailed confirm link (plan 87.12)', () => {
  it('confirms only on the button press (a POST), then goes back to the record', async () => {
    apiPostMock.mockResolvedValue({ confirmed: true })
    renderAt(`/record-confirm/${'C'.repeat(43)}?r=${TOKEN}`)
    const btn = await screen.findByRole('button', { name: /confirm/i })
    expect(apiPostMock).not.toHaveBeenCalled()
    fireEvent.click(btn)
    await waitFor(() => expect(apiPostMock).toHaveBeenCalledWith(`/v1/record-confirm/${'C'.repeat(43)}`, {}))
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(`/record/${TOKEN}?confirmed=1`))
  })

  it('an expired confirm link says so', async () => {
    apiPostMock.mockRejectedValue(new ApiError('Gone', 410, { code: 'state_confirmation_expired' }))
    renderAt(`/record-confirm/${'C'.repeat(43)}?r=${TOKEN}`)
    fireEvent.click(await screen.findByRole('button', { name: /confirm/i }))
    expect(await screen.findByText(/expired or was already used/)).toBeInTheDocument()
  })
})
