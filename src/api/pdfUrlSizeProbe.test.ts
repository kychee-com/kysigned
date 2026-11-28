/**
 * pdfUrlSizeProbe.test.ts — #40 (spec 0.80.0 F-3.5 / F-16.7, plan 87.5, DD-91).
 * The free preflight learns a `pdf_url` document's size WITHOUT downloading it:
 * the create's SSRF guard (https, public addresses only, no redirects), then one
 * size-only request (HEAD, or a one-byte ranged GET), 3 s bound, at most one
 * byte of the document read. Every guard refusal throws before any request is
 * sent to the target.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { probePdfUrlSize } from './pdfUrlSizeProbe.js';
import { PdfUrlError } from '../pdf/hash.js';

type Call = { url: string; method: string; headers: Record<string, string>; redirect?: string };

function fakeFetch(respond: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL, init: RequestInit = {}) => {
    const h = new Headers(init.headers);
    const c: Call = { url: String(url), method: init.method ?? 'GET', headers: Object.fromEntries(h.entries()), redirect: init.redirect };
    calls.push(c);
    return respond(c);
  }) as typeof fetch;
  return { impl, calls };
}

const publicLookup = async () => ['93.184.216.34'];

describe('#40 the pdf_url size probe (plan 87.5)', () => {
  it('HEAD with a Content-Length: that is the size; one HEAD, redirects refused', async () => {
    const f = fakeFetch(() => new Response(null, { status: 200, headers: { 'content-length': '3000000' } }));
    assert.equal(await probePdfUrlSize('https://docs.example.com/a.pdf', { fetchImpl: f.impl, lookup: publicLookup }), 3_000_000);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]!.method, 'HEAD');
    assert.equal(f.calls[0]!.redirect, 'error');
  });

  it('no size on HEAD: a one-byte ranged GET, read for its Content-Range total', async () => {
    let bodyPulls = 0;
    const f = fakeFetch((c) => {
      if (c.method === 'HEAD') return new Response(null, { status: 405 });
      const body = new ReadableStream({ pull(ctrl) { bodyPulls++; ctrl.enqueue(new Uint8Array(1)); ctrl.close(); } });
      return new Response(body, { status: 206, headers: { 'content-range': 'bytes 0-0/15800000' } });
    });
    assert.equal(await probePdfUrlSize('https://docs.example.com/b.pdf', { fetchImpl: f.impl, lookup: publicLookup }), 15_800_000);
    assert.equal(f.calls[1]!.method, 'GET');
    assert.equal(f.calls[1]!.headers['range'], 'bytes=0-0');
    assert.equal(f.calls[1]!.redirect, 'error');
    assert.ok(bodyPulls <= 1, 'at most one byte of the document is read');
  });

  it('a host that reports no size at all: null (the preflight answers "unknown")', async () => {
    const f = fakeFetch(() => new Response(null, { status: 200 }));
    assert.equal(await probePdfUrlSize('https://docs.example.com/c.pdf', { fetchImpl: f.impl, lookup: publicLookup }), null);
  });

  for (const [what, url, lookup] of [
    ['an http:// URL', 'http://docs.example.com/a.pdf', publicLookup],
    ['a private literal address', 'https://10.0.0.5/a.pdf', publicLookup],
    ['a loopback literal address', 'https://127.0.0.1/a.pdf', publicLookup],
    ['a link-local literal address (cloud metadata)', 'https://169.254.169.254/latest/meta-data', publicLookup],
    ['a public name that resolves to a private address', 'https://internal.example.com/a.pdf', async () => ['10.1.2.3']],
  ] as const) {
    it(`refuses ${what} with a PdfUrlError and sends no request to it`, async () => {
      const f = fakeFetch(() => new Response(null, { status: 200, headers: { 'content-length': '1' } }));
      await assert.rejects(() => probePdfUrlSize(url, { fetchImpl: f.impl, lookup }), PdfUrlError);
      assert.equal(f.calls.length, 0);
    });
  }

  it('a redirect is refused (the fetch is made with redirect: "error", which throws)', async () => {
    const f = fakeFetch(() => { throw new TypeError('redirect mode is set to error'); });
    await assert.rejects(() => probePdfUrlSize('https://docs.example.com/r.pdf', { fetchImpl: f.impl, lookup: publicLookup }), PdfUrlError);
  });

  it('a host that never answers is refused within the bound', async () => {
    // A fetch that only ever settles when its signal aborts (as real fetch does).
    const impl = ((_url: string | URL, init: RequestInit = {}) =>
      new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch;
    const t0 = Date.now();
    await assert.rejects(() => probePdfUrlSize('https://docs.example.com/h.pdf', { fetchImpl: impl, lookup: publicLookup, timeoutMs: 50 }), PdfUrlError);
    assert.ok(Date.now() - t0 < 1000);
  });

  it('the default bound is 3 seconds', async () => {
    const { PDF_URL_PROBE_TIMEOUT_MS } = await import('./pdfUrlSizeProbe.js');
    assert.equal(PDF_URL_PROBE_TIMEOUT_MS, 3000);
  });
});
