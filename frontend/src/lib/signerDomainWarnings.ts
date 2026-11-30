/**
 * F-3.9 (#113, DD-87) — the editor's live heads-up about a signer's email
 * DOMAIN: "cannot receive email", "disposable address", "no sender protection",
 * and (#176) "email signing may be off" for a Google Workspace or Microsoft 365
 * domain whose default DKIM key is not published, named with its provider.
 *
 * Advice only: nothing here ever delays or disables Send. Only the part after
 * `@` is sent (`GET /v1/signer-domain-check?domain=`), and never for an address
 * that is malformed or carries a `+` (F-3.2a refuses those anyway): a third
 * party's full address never travels in a URL. A failed or slow call shows
 * nothing. Answers are kept per domain and looked up by the field's CURRENT
 * value, so a late answer for a value the field no longer holds is never shown.
 */
import { useCallback, useRef, useState } from 'react'
import { apiGetPublic } from './api'
import { isValidEmail } from './validateEmail'

export type DomainWarning = 'cannot_receive' | 'disposable' | 'no_sender_protection' | 'dkim_may_be_off'

/** #176 — whose default DKIM key the "email signing may be off" warning is about. */
export type MailProvider = 'google_workspace' | 'microsoft_365'

export interface DomainCheck {
  warnings: DomainWarning[]
  provider?: MailProvider
}

const KNOWN: ReadonlySet<string> = new Set(['cannot_receive', 'disposable', 'no_sender_protection', 'dkim_may_be_off'])

const PROVIDERS: Record<MailProvider, { name: string; faq: string }> = {
  google_workspace: { name: 'Google Workspace', faq: '/faq#email-setup-google' },
  microsoft_365: { name: 'Microsoft 365', faq: '/faq#email-setup-microsoft' },
}

const isProvider = (v: unknown): v is MailProvider => typeof v === 'string' && Object.hasOwn(PROVIDERS, v)

/** The provider's name as the warning says it. */
export const providerName = (p: MailProvider) => PROVIDERS[p].name

/** The FAQ steps for that provider (F-45.4's anchors). */
export const providerFaqHref = (p: MailProvider) => PROVIDERS[p].faq

/** The domain to check for an address, or null when the address must not be checked. */
export function domainToCheck(address: string): string | null {
  const v = address.trim()
  if (!isValidEmail(v)) return null
  const at = v.lastIndexOf('@')
  if (v.slice(0, at).includes('+')) return null
  return v.slice(at + 1).toLowerCase()
}

/**
 * Ask the service about ONE domain. Null when the call failed (show nothing, ask
 * again later). `dkim_may_be_off` is kept only with a known provider to name.
 */
export async function fetchDomainCheck(domain: string): Promise<DomainCheck | null> {
  try {
    const r = await apiGetPublic<{ warnings?: unknown; provider?: unknown }>(`/v1/signer-domain-check?domain=${encodeURIComponent(domain)}`)
    if (!r || !Array.isArray(r.warnings)) return null
    const provider = isProvider(r.provider) ? r.provider : undefined
    const warnings = r.warnings.filter(
      (w): w is DomainWarning => typeof w === 'string' && KNOWN.has(w) && (w !== 'dkim_may_be_off' || provider !== undefined),
    )
    return provider && warnings.includes('dkim_may_be_off') ? { warnings, provider } : { warnings }
  } catch {
    return null
  }
}

/** The warnings alone (F-3.9's first three callers). */
export async function fetchDomainWarnings(domain: string): Promise<DomainWarning[] | null> {
  return (await fetchDomainCheck(domain))?.warnings ?? null
}

/** The reference wording (F-3.9), with the domain and the signer's name filled in. */
export function domainWarningMessages(
  warnings: DomainWarning[],
  o: { domain: string; name: string; provider?: MailProvider },
): string[] {
  const name = o.name.trim()
  const who = name || 'this signer'
  const whose = name ? `${name}’s` : 'this signer’s'
  return warnings.map((w) => {
    switch (w) {
      case 'cannot_receive':
        return `${o.domain} can’t receive email. Check the spelling of this address.`
      case 'disposable':
        return `This looks like a temporary email address. It may stop working before ${who} signs.`
      case 'no_sender_protection':
        return `${o.domain} doesn’t publish email security settings. If ${whose} signature is refused, they may need their email administrator’s help.`
      case 'dkim_may_be_off': {
        const org = name ? `${name}’s organization` : 'This signer’s organization'
        const p = o.provider ? providerName(o.provider) : 'their email provider'
        return `${org} may not have email signing (DKIM) switched on in ${p}. If it’s off, their signature can’t be accepted until their email administrator turns it on.`
      }
    }
  })
}

/**
 * Per-page state: `check(address)` when a field loses focus (or a row appears
 * with an address already in it); `warningsFor(address)` when rendering.
 */
export function useSignerDomainWarnings() {
  const [byDomain, setByDomain] = useState<Record<string, DomainCheck>>({})
  const asked = useRef(new Set<string>())

  const check = useCallback((address: string) => {
    const domain = domainToCheck(address)
    if (!domain || asked.current.has(domain)) return
    asked.current.add(domain)
    void fetchDomainCheck(domain).then((result) => {
      if (result === null) {
        asked.current.delete(domain) // not remembered: a later check may ask again
        return
      }
      setByDomain((prev) => ({ ...prev, [domain]: result }))
    })
  }, [])

  const warningsFor = useCallback(
    (address: string): DomainWarning[] => {
      const domain = domainToCheck(address)
      return domain ? byDomain[domain]?.warnings ?? [] : []
    },
    [byDomain],
  )

  /** #176 — the provider the "email signing may be off" warning names, if any. */
  const providerFor = useCallback(
    (address: string): MailProvider | undefined => {
      const domain = domainToCheck(address)
      return domain ? byDomain[domain]?.provider : undefined
    },
    [byDomain],
  )

  return { check, warningsFor, providerFor }
}
