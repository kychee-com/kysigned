/**
 * pdfUrlSizeProbe — #40 (spec 0.80.0 F-3.5 / F-16.7, plan 87.5, DD-91).
 *
 * The free create preflight learns a `pdf_url` document's size so it can state
 * `completion_delivery` (or the size refusal) before an x402 agent pays, WITHOUT
 * downloading the document:
 *   1. the create's SSRF guard: https only, the literal host and every address it
 *      resolves to public (no loopback, link-local or private ranges);
 *   2. one size-only request: HEAD for a Content-Length, else a GET for
 *      `bytes=0-0` read for its `Content-Range` total; redirects refused; at most
 *      one byte of the document is read; 3 s bound for the probe as a whole.
 * A guard refusal, a redirect, a network error or the bound throws `PdfUrlError`
 * with the same wording the create uses, which the preflight answers with the
 * create's named 400. A host that reports no size returns null (`unknown`).
 * Callers without a session are rate-limited by the route (DD-91), so the probe
 * can never be used to download through the operator.
 */
import { validatePublicHttpsUrl, assertResolvesPublic } from '../net/urlGuard.js';
import { PdfUrlError } from '../pdf/hash.js';

export const PDF_URL_PROBE_TIMEOUT_MS = 3000;

export interface PdfUrlProbeDeps {
  fetchImpl?: typeof fetch;
  lookup?: (host: string) => Promise<string[]>;
  timeoutMs?: number;
}

function sizeFrom(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) ? n : null;
}

async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* nothing to release */
  }
}

export async function probePdfUrlSize(url: string, deps: PdfUrlProbeDeps = {}): Promise<number | null> {
  const verdict = validatePublicHttpsUrl(url);
  if (!verdict.ok) throw new PdfUrlError(`pdf_url ${verdict.reason}`);
  try {
    await assertResolvesPublic(new URL(url).hostname, deps.lookup);
  } catch {
    throw new PdfUrlError('pdf_url host is not reachable from the service');
  }

  const doFetch = deps.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? PDF_URL_PROBE_TIMEOUT_MS);
  try {
    const head = await doFetch(url, { method: 'HEAD', redirect: 'error', signal });
    await discardBody(head);
    if (head.ok) {
      const n = sizeFrom(head.headers.get('content-length'));
      if (n !== null) return n;
    }
    const ranged = await doFetch(url, { method: 'GET', headers: { range: 'bytes=0-0' }, redirect: 'error', signal });
    const total = /\/(\d+)\s*$/.exec(ranged.headers.get('content-range') ?? '')?.[1];
    const size = ranged.status === 206 && total !== undefined ? sizeFrom(total) : ranged.ok ? sizeFrom(ranged.headers.get('content-length')) : null;
    await discardBody(ranged);
    return size;
  } catch {
    // redirect / network / timeout — never surface the internal reason (F-16.7).
    throw new PdfUrlError('pdf_url could not be fetched');
  }
}
