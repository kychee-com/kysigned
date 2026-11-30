import {
  domainToCheck,
  domainWarningMessages,
  providerFaqHref,
  type DomainWarning,
  type MailProvider,
} from '../lib/signerDomainWarnings'

/**
 * F-3.9 (#113) — the per-signer heads-up under an address field: advice, never
 * a block. Wraps at any width (a long domain breaks inside the line rather than
 * pushing the row wider than a phone screen). #176: "email signing may be off"
 * links the provider's own steps in the FAQ, in a new tab (the draft stays).
 */
export function SignerDomainWarning({
  address,
  name,
  warnings,
  provider,
}: {
  address: string
  name: string
  warnings: DomainWarning[]
  provider?: MailProvider
}) {
  const domain = domainToCheck(address)
  if (!domain || warnings.length === 0) return null
  const messages = domainWarningMessages(warnings, { domain, name, provider })
  return (
    <div
      data-testid="signer-domain-warning"
      role="status"
      className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 space-y-1 min-w-0 max-w-full [overflow-wrap:anywhere]"
    >
      {warnings.map((w, i) => (
        <p key={w}>
          {messages[i]}
          {w === 'dkim_may_be_off' && provider ? (
            <>
              {' '}
              <a
                href={providerFaqHref(provider)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] items-center font-medium underline text-amber-900"
              >
                How to fix this
              </a>
            </>
          ) : null}
        </p>
      ))}
    </div>
  )
}
