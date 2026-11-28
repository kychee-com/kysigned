/**
 * RecordPage — #40 (spec 0.80.0 F-9.10, AC-318/AC-319, plan 87.12, DD-93).
 *
 * The page a completion link opens (`/record/:token`). The link alone downloads
 * nothing: the person confirms the address the record was sent to, with a code
 * kysigned emails to it (typed here, in this browser) or with the emailed link's
 * Confirm button (`/record-confirm/:token`, below). Then the record downloads as
 * ciphertext from a short-lived URL, is decrypted in this browser, and is saved
 * under its own name. Unknown, altered and expired links get plain pages that
 * say nothing about any envelope. Made for phones: one column, 44 px controls,
 * a 16 px code box.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ApiError, apiGet, apiPost } from '../lib/api'
import { fetchAndDecrypt, saveFile, type EncryptedDownload } from '../lib/largeDocuments'

type Phase = 'loading' | 'unknown' | 'expired' | 'live' | 'confirm' | 'code' | 'downloading' | 'saved' | 'wrong' | 'error'

const mb = (n: number) => `${(n / 1_000_000).toFixed(1)} MB`
const whenUtc = (iso: string) => `${iso.slice(0, 10)} at ${iso.slice(11, 16)} UTC`
const BUTTON = 'w-full min-h-[44px] px-4 py-3 rounded-lg font-medium disabled:opacity-40'

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="max-w-md mx-auto px-4 py-10">
      <h1 className="text-xl font-semibold text-gray-900 mb-4">{title}</h1>
      <div className="space-y-4 text-gray-700 [overflow-wrap:anywhere]">{children}</div>
    </main>
  )
}

export function RecordPage() {
  const { token = '' } = useParams()
  const [search] = useSearchParams()
  const [phase, setPhase] = useState<Phase>('loading')
  const [info, setInfo] = useState<{ size_bytes: number; expires_at: string } | null>(null)
  const [code, setCode] = useState('')
  const [notice, setNotice] = useState('')
  const autoStarted = useRef(false)

  const download = useCallback(async () => {
    setNotice('')
    setPhase('downloading')
    try {
      const dl = await apiGet<EncryptedDownload>(`/v1/record/${token}/download`)
      const bytes = await fetchAndDecrypt(dl)
      saveFile(bytes, dl.filename ?? 'signing-record.pdf')
      setPhase('saved')
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      if (status === 401) setPhase('confirm')
      else if (status === 403) setPhase('wrong')
      else if (status === 410) setPhase('expired')
      else {
        setNotice('The download did not finish. Check your connection and try again.')
        setPhase('live')
      }
    }
  }, [token])

  useEffect(() => {
    let alive = true
    apiGet<{ state: string; size_bytes: number; expires_at: string }>(`/v1/record/${token}`)
      .then((r) => {
        if (!alive) return
        setInfo({ size_bytes: r.size_bytes, expires_at: r.expires_at })
        setPhase('live')
      })
      .catch((e) => {
        if (!alive) return
        const status = e instanceof ApiError ? e.status : 0
        setPhase(status === 410 ? 'expired' : status === 404 ? 'unknown' : 'error')
      })
    return () => {
      alive = false
    }
  }, [token])

  // Back from the emailed link's Confirm button: go straight on to the download.
  useEffect(() => {
    if (phase === 'live' && search.get('confirmed') === '1' && !autoStarted.current) {
      autoStarted.current = true
      void download()
    }
  }, [phase, search, download])

  const askForCode = async () => {
    setNotice('')
    try {
      await apiPost(`/v1/record/${token}/confirm`, {})
      setPhase('code')
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      if (status === 410) setPhase('expired')
      else setNotice(status === 429 ? 'Too many confirmation emails for this address. Try again in an hour.' : 'The email could not be sent. Try again.')
    }
  }

  const confirm = async () => {
    setNotice('')
    try {
      await apiPost(`/v1/record/${token}/confirm-code`, { code: code.trim() })
      await download()
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      setNotice(
        status === 429
          ? 'Too many wrong codes for this link. Use the link in the confirmation email instead.'
          : 'That code is not right, or has expired. Check the email and try again.',
      )
    }
  }

  if (phase === 'loading') return <Shell title="Your signing record"><p>Loading…</p></Shell>
  if (phase === 'unknown') {
    return (
      <Shell title="This link does not work">
        <p>Check that you opened the whole link from your email. If it still does not work, ask the person who sent the document.</p>
      </Shell>
    )
  }
  if (phase === 'expired') {
    return (
      <Shell title="This link has expired">
        <p>The signing record has been deleted, as the email said it would be, and kysigned cannot send it again. If you downloaded it, that file is your proof.</p>
      </Shell>
    )
  }
  if (phase === 'error') {
    return <Shell title="Something went wrong"><p>The page could not load. Try again in a moment.</p></Shell>
  }
  if (phase === 'wrong') {
    return (
      <Shell title="This link is for someone else">
        <p>This link belongs to a different email address. Open the link from your own signing email.</p>
      </Shell>
    )
  }

  return (
    <Shell title="Your signing record">
      {info && (
        <p>
          The record is {mb(info.size_bytes)}. This link works until <strong>{whenUtc(info.expires_at)}</strong>. Download it and keep it: after that date it is deleted, and the file you download is your proof.
        </p>
      )}
      {notice && <p className="text-red-700" role="alert">{notice}</p>}

      {(phase === 'live' || phase === 'downloading') && (
        <button type="button" onClick={() => void download()} disabled={phase === 'downloading'} className={`${BUTTON} bg-gray-900 text-white`}>
          {phase === 'downloading' ? 'Downloading…' : 'Download the signing record'}
        </button>
      )}

      {phase === 'confirm' && (
        <>
          <p>To download, confirm your email address. We will email a code to the address this record was sent to.</p>
          <button type="button" onClick={() => void askForCode()} className={`${BUTTON} bg-gray-900 text-white`}>
            Email me a code
          </button>
        </>
      )}

      {phase === 'code' && (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault()
            void confirm()
          }}
        >
          <p>We emailed a code to the address this record was sent to. Enter it here, or open the link in that email.</p>
          <label className="block">
            <span className="block text-sm text-gray-600 mb-1">Confirmation code</span>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              className="w-full min-h-[44px] px-3 py-2 border rounded-lg text-base tracking-widest"
            />
          </label>
          <button type="submit" className={`${BUTTON} bg-gray-900 text-white`} disabled={code.trim().length !== 6}>
            Confirm and download
          </button>
        </form>
      )}

      {phase === 'saved' && <p role="status">Downloaded. Keep the file somewhere safe: it is your proof.</p>}
    </Shell>
  )
}

/**
 * `/record-confirm/:token?r=<record link>` — the emailed confirm link. It confirms
 * ONLY on the button press (a POST), so a mail security scanner that opens the
 * link neither uses it up nor receives the proof; then it returns to the record.
 */
export function RecordConfirmPage() {
  const { token = '' } = useParams()
  const [search] = useSearchParams()
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const record = search.get('r') ?? ''

  const press = async () => {
    setBusy(true)
    setNotice('')
    try {
      await apiPost(`/v1/record-confirm/${token}`, {})
      navigate(`/record/${record}?confirmed=1`)
    } catch {
      setNotice('This confirmation link has expired or was already used. Open your download link again and ask for a new code.')
      setBusy(false)
    }
  }

  return (
    <Shell title="Confirm your email address">
      <p>Press the button to confirm this is your email address and download your signing record.</p>
      {notice && <p className="text-red-700" role="alert">{notice}</p>}
      <button type="button" onClick={() => void press()} disabled={busy} className={`${BUTTON} bg-gray-900 text-white`}>
        Confirm and download
      </button>
    </Shell>
  )
}
