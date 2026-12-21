/**
 * signerDomainCheck — F-3.9 (#113, DD-86): a heads-up about a signer's email
 * DOMAIN before anything is sent.
 *
 * Three warnings, all advice and never a block:
 *  - `cannot_receive`: the domain does not exist, declares a null MX, or has no
 *    MX and no A/AAAA a mail server could fall back to. Reported ALONE.
 *  - `disposable`: the domain is on the maintained disposable list (F-13.6); no
 *    lookup needed, given regardless of DNS.
 *  - `no_sender_protection`: the domain publishes no SPF and no DMARC record
 *    applies to it: none of its own and none at a parent domain (#186, RFC
 *    9989's DNS tree walk: each parent of at most seven labels, nearest first,
 *    down to the top-level domain). Any DMARC record counts, whatever its policy.
 *    The parent lookups start at once with the rest, and one lookup per name is
 *    shared by every signer domain in the request.
 *  - `dkim_may_be_off` (#176, DD-96): every mail exchanger is Google Workspace's
 *    or Microsoft 365's (#187: under `mail.protection.outlook.com`,
 *    `mail.eo.outlook.com` or `mx.microsoft`, in any mix) and that provider's
 *    default DKIM key is not published
 *    (Google: `google._domainkey`; Microsoft: neither `selector1` nor
 *    `selector2._domainkey`), the setup F-45.1 rejects after the fact. The entry
 *    names the provider. The key lookups start only once the MX answer names a
 *    provider, and run under the same budget. The providers' own consumer
 *    domains are never probed.
 *
 * Bounded: ONE budget per request (DOMAIN_CHECK_BUDGET_MS) across every domain;
 * all lookups start in parallel, and those still open at the budget are
 * cancelled on the request's own resolver. A DNS-based warning is given only
 * when ITS lookups returned a definite answer (a result, or a definite "no such
 * name / no such record"); an error, a cancel or a lookup still open counts as
 * not checked, so a slow resolver never invents a problem.
 *
 * Privacy: only domain names reach the resolver (never a local part), and
 * nothing about a check is stored or logged. This module has no store.
 */
import { Resolver } from 'node:dns/promises';
import { domainToASCII } from 'node:url';
import { isDisposableDomain } from './disposableDomains.js';

/** F-3.9 — the check adds at most this much to any request. */
export const DOMAIN_CHECK_BUDGET_MS = 2000;

export type SignerDomainWarning = 'cannot_receive' | 'disposable' | 'no_sender_protection' | 'dkim_may_be_off';

/** #176 — whose default DKIM key the `dkim_may_be_off` warning is about. */
export type MailProvider = 'google_workspace' | 'microsoft_365';

export interface SignerWarning {
  email: string;
  warnings: SignerDomainWarning[];
  /** Present exactly when `dkim_may_be_off` is one of the warnings. */
  provider?: MailProvider;
}

/** One domain's result: its warnings and, for `dkim_may_be_off`, the provider. */
export interface DomainCheckResult {
  warnings: SignerDomainWarning[];
  provider?: MailProvider;
}

/** The slice of `node:dns/promises` `Resolver` the check uses (injected in tests). */
export interface DomainResolver {
  resolveMx(host: string): Promise<Array<{ exchange: string; priority: number }>>;
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
  resolveTxt(host: string): Promise<string[][]>;
  /** Cancel every lookup still open on THIS resolver. */
  cancel(): void;
}

export interface DomainCheckDeps {
  /** A fresh resolver per check, so `cancel()` touches only this request's lookups. */
  createResolver: () => DomainResolver;
  /** Test seams for the budget timer; default the wall clock. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
}

/** A signer-domain checker bound to its deps (what the handlers receive). */
export type SignerDomainChecker = (addresses: string[]) => Promise<SignerWarning[]>;

/** The production resolver: one per request; the c-ares timeout is a backstop to the budget. */
export function createNodeResolver(): DomainResolver {
  return new Resolver({ timeout: DOMAIN_CHECK_BUDGET_MS, tries: 1 }) as unknown as DomainResolver;
}

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * The ASCII form of a domain, or null when the value is not a checkable
 * domain (no lookup is ever made for null).
 */
export function normalizeDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253 || /[\s@/\\]/.test(trimmed)) return null;
  const ascii = domainToASCII(trimmed);
  if (!ascii || ascii.length > 253) return null;
  const labels = ascii.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  const tld = labels[labels.length - 1]!;
  if (/^\d+$/.test(tld)) return null; // an IP address, not a domain
  return ascii;
}

/** The ASCII domain of a well-formed address, or null (a malformed address is never looked up). */
function domainOfAddress(address: unknown): string | null {
  if (typeof address !== 'string') return null;
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return null;
  return normalizeDomain(address.slice(at + 1));
}

// ── one domain's lookups ────────────────────────────────────────────────────

type Outcome<T> = { kind: 'value'; value: T } | { kind: 'absent' } | { kind: 'unknown' };

/** A definite "no such name" (NXDOMAIN) or "no such record" (NODATA). */
const DEFINITE_ABSENT = new Set(['ENOTFOUND', 'ENODATA']);

interface Tracked<T> {
  outcome: Outcome<T>;
  done: Promise<void>;
}

function track<T>(start: () => Promise<T>): Tracked<T> {
  const t: Tracked<T> = { outcome: { kind: 'unknown' }, done: Promise.resolve() };
  let p: Promise<T>;
  try {
    p = start();
  } catch {
    return t; // a resolver that throws synchronously: not checked
  }
  t.done = Promise.resolve(p).then(
    (value) => {
      t.outcome = { kind: 'value', value };
    },
    (err: unknown) => {
      const code = (err as { code?: unknown } | null)?.code;
      t.outcome = typeof code === 'string' && DEFINITE_ABSENT.has(code) ? { kind: 'absent' } : { kind: 'unknown' };
    },
  );
  return t;
}

/** #176 — the default-key probe: unknown until every lookup it needs answered definitely. */
interface KeyProbe {
  /** The provider the MX answer names, or null (none, mixed, a consumer domain, or not known). */
  provider: MailProvider | null;
  /** True when every default-key lookup definitely found no key; null when not known. */
  noKey: boolean | null;
  done: Promise<void>;
}

interface DomainLookups {
  mx: Tracked<Array<{ exchange: string; priority: number }>>;
  a: Tracked<string[]>;
  aaaa: Tracked<string[]>;
  txt: Tracked<string[][]>;
  dmarc: Tracked<string[][]>;
  /** #186 — `_dmarc` at each parent of at most seven labels, nearest first. */
  parents: Tracked<string[][]>[];
  dkim: KeyProbe;
}

/** The providers' own consumer domains: their mail is signed under their own domain. */
const CONSUMER_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com']);

const DEFAULT_KEY_NAMES: Record<MailProvider, string[]> = {
  google_workspace: ['google'],
  microsoft_365: ['selector1', 'selector2'],
};

const hostUnder = (host: string, suffix: string) => host === suffix || host.endsWith(`.${suffix}`);

/**
 * #187 — Exchange Online's mail exchanger names, matched on whole name parts (so
 * `x.usgovcloud-mx.microsoft` is NOT under `mx.microsoft`). The other clouds
 * (US government, the legacy German cloud, 21Vianet's China cloud) are left out
 * by F-3.9: the FAQ steps name the commercial portal.
 */
const MICROSOFT_365_MX = ['mail.protection.outlook.com', 'mail.eo.outlook.com', 'mx.microsoft'];

function providerOfExchange(exchange: string): MailProvider | null {
  const host = exchange.trim().toLowerCase().replace(/\.$/, '');
  if (hostUnder(host, 'google.com') || hostUnder(host, 'googlemail.com')) return 'google_workspace';
  if (MICROSOFT_365_MX.some((suffix) => hostUnder(host, suffix))) return 'microsoft_365';
  return null;
}

/** The provider when EVERY exchanger is that one provider's; null otherwise. */
function providerOf(mx: Array<{ exchange: string }>): MailProvider | null {
  const real = mx.filter((r) => !isNullMx(r.exchange));
  if (real.length === 0) return null;
  const first = providerOfExchange(real[0]!.exchange);
  return first && real.every((r) => providerOfExchange(r.exchange) === first) ? first : null;
}

function startKeyProbe(r: DomainResolver, domain: string, mx: Tracked<Array<{ exchange: string; priority: number }>>, stopped: () => boolean): KeyProbe {
  const probe: KeyProbe = { provider: null, noKey: null, done: Promise.resolve() };
  if (CONSUMER_DOMAINS.has(domain)) return probe;
  probe.done = mx.done.then(async () => {
    if (mx.outcome.kind !== 'value') return;
    const provider = providerOf(mx.outcome.value);
    if (!provider || stopped()) return;
    probe.provider = provider;
    const keys = DEFAULT_KEY_NAMES[provider].map((sel) => track(() => r.resolveTxt(`${sel}._domainkey.${domain}`)));
    await Promise.all(keys.map((k) => k.done));
    // "Published" = a lookup returns a record (an alias is followed by the resolver).
    if (keys.some((k) => k.outcome.kind === 'unknown')) return;
    probe.noKey = keys.every((k) => noRecords(k.outcome as Outcome<unknown[]>));
  });
  return probe;
}

/** #186 — RFC 9989's DNS tree walk: the parents of at most seven labels, nearest first, down to the TLD. */
export function dmarcParents(domain: string): string[] {
  const labels = domain.split('.');
  const out: string[] = [];
  for (let k = Math.min(labels.length - 1, 7); k >= 1; k--) out.push(labels.slice(labels.length - k).join('.'));
  return out;
}

/** One `_dmarc` lookup per name per request, shared by every signer domain that needs it. */
type DmarcLookups = (name: string) => Tracked<string[][]>;

function sharedDmarcLookups(r: DomainResolver): DmarcLookups {
  const byName = new Map<string, Tracked<string[][]>>();
  return (name) => {
    let t = byName.get(name);
    if (!t) {
      t = track(() => r.resolveTxt(`_dmarc.${name}`));
      byName.set(name, t);
    }
    return t;
  };
}

function startLookups(r: DomainResolver, domain: string, dmarcAt: DmarcLookups, stopped: () => boolean): DomainLookups {
  const mx = track(() => r.resolveMx(domain));
  return {
    mx,
    a: track(() => r.resolve4(domain)),
    aaaa: track(() => r.resolve6(domain)),
    txt: track(() => r.resolveTxt(domain)),
    dmarc: dmarcAt(domain),
    parents: dmarcParents(domain).map(dmarcAt),
    dkim: startKeyProbe(r, domain, mx, stopped),
  };
}

const isNullMx = (exchange: string) => exchange === '' || exchange === '.';
const noRecords = (o: Outcome<unknown[]>) => o.kind === 'absent' || (o.kind === 'value' && o.value.length === 0);

function cannotReceive(l: DomainLookups): boolean {
  const mx = l.mx.outcome;
  if (mx.kind === 'value' && mx.value.length > 0) return mx.value.every((r) => isNullMx(r.exchange));
  // No MX at all: undeliverable only when A and AAAA are DEFINITELY absent too.
  return noRecords(mx) && noRecords(l.a.outcome) && noRecords(l.aaaa.outcome);
}

/** null = not definitely known. */
function hasTxtTag(o: Outcome<string[][]>, tag: RegExp): boolean | null {
  if (o.kind === 'unknown') return null;
  if (o.kind === 'absent') return false;
  return o.value.some((chunks) => tag.test((Array.isArray(chunks) ? chunks.join('') : String(chunks)).trim()));
}

const SPF_TAG = /^v=spf1(\s|$)/i;
const DMARC_TAG = /^v=dmarc1\s*(;|$)/i;

/**
 * Warn only on DEFINITE answers: no SPF at the domain, and no DMARC record at
 * the domain or at any parent (#186). A record anywhere is enough to stay
 * silent, whatever the other lookups answered; any unknown otherwise counts
 * as not checked.
 */
function noSenderProtection(l: DomainLookups): boolean {
  if (hasTxtTag(l.txt.outcome, SPF_TAG) !== false) return false;
  const dmarc = [l.dmarc, ...l.parents].map((t) => hasTxtTag(t.outcome, DMARC_TAG));
  if (dmarc.includes(true)) return false;
  return dmarc.every((d) => d === false);
}

function resultOf(domain: string, l: DomainLookups | null): DomainCheckResult {
  if (l && cannotReceive(l)) return { warnings: ['cannot_receive'] };
  const warnings: SignerDomainWarning[] = [];
  if (isDisposableDomain(domain)) warnings.push('disposable');
  if (l && noSenderProtection(l)) warnings.push('no_sender_protection');
  // Read once, at the moment the result is taken: a probe still open counts as not checked.
  const { provider, noKey } = l?.dkim ?? { provider: null, noKey: null };
  if (provider && noKey === true) return { warnings: [...warnings, 'dkim_may_be_off'], provider };
  return { warnings };
}

// ── the bounded check ───────────────────────────────────────────────────────

/** Warnings per distinct ASCII domain, under ONE budget. Never throws. */
async function checkDomains(domains: string[], deps: DomainCheckDeps): Promise<Map<string, DomainCheckResult>> {
  const distinct = [...new Set(domains)];
  const result = new Map<string, DomainCheckResult>();
  if (distinct.length === 0) return result;

  let resolver: DomainResolver | null = null;
  try {
    resolver = deps.createResolver();
  } catch {
    resolver = null; // no DNS: only the lookup-free warning remains
  }
  const lookups = new Map<string, DomainLookups>();
  if (resolver) {
    let stopped = false;
    const dmarcAt = sharedDmarcLookups(resolver);
    for (const d of distinct) lookups.set(d, startLookups(resolver, d, dmarcAt, () => stopped));
    const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
    let timer: unknown;
    const budget = new Promise<'budget'>((res) => {
      timer = setTimer(() => res('budget'), DOMAIN_CHECK_BUDGET_MS);
    });
    const all = Promise.all(
      [...lookups.values()].flatMap((l) => [l.mx.done, l.a.done, l.aaaa.done, l.txt.done, l.dmarc.done, ...l.parents.map((t) => t.done), l.dkim.done]),
    ).then(() => 'answered' as const);
    const winner = await Promise.race([all, budget]);
    clearTimer(timer);
    if (winner === 'budget') {
      // Snapshot first: whatever settles after the budget never counts.
      const snapshot = new Map<string, DomainCheckResult>();
      for (const d of distinct) snapshot.set(d, resultOf(d, lookups.get(d) ?? null));
      stopped = true; // no key lookup starts after the budget
      try {
        resolver.cancel();
      } catch {
        /* nothing outlives the request either way */
      }
      return snapshot;
    }
  }
  for (const d of distinct) result.set(d, resultOf(d, lookups.get(d) ?? null));
  return result;
}

/**
 * F-3.9 — the per-signer warnings for a validated signer set: one entry per
 * address that has warnings (none for a clean domain). Never throws.
 */
export async function checkSignerDomains(addresses: string[], deps: DomainCheckDeps): Promise<SignerWarning[]> {
  try {
    const pairs = addresses.map((email) => ({ email, domain: domainOfAddress(email) }));
    const byDomain = await checkDomains(
      pairs.flatMap((p) => (p.domain ? [p.domain] : [])),
      deps,
    );
    const out: SignerWarning[] = [];
    const seen = new Set<string>();
    for (const { email, domain } of pairs) {
      if (!domain) continue;
      const key = email.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const r = byDomain.get(domain);
      if (r && r.warnings.length > 0) out.push(r.provider ? { email, warnings: r.warnings, provider: r.provider } : { email, warnings: r.warnings });
    }
    return out;
  } catch {
    return []; // advice only: a broken check never fails a request
  }
}

/** F-3.9 / DD-87 — the warnings for ONE domain (the editor's live check). Never throws. */
export async function checkOneDomain(raw: unknown, deps: DomainCheckDeps): Promise<SignerDomainWarning[]> {
  return (await checkOneDomainResult(raw, deps)).warnings;
}

/** #176 — the warnings and, for `dkim_may_be_off`, the provider, for ONE domain. Never throws. */
export async function checkOneDomainResult(raw: unknown, deps: DomainCheckDeps): Promise<DomainCheckResult> {
  const domain = normalizeDomain(raw);
  if (!domain) return { warnings: [] };
  try {
    return (await checkDomains([domain], deps)).get(domain) ?? { warnings: [] };
  } catch {
    return { warnings: [] };
  }
}

/** Bind the deps once: what the request handlers receive. */
export function createSignerDomainChecker(deps: DomainCheckDeps): SignerDomainChecker {
  return (addresses) => checkSignerDomains(addresses, deps);
}

