/**
 * createPreflight tests — #129: validate a create body deterministically WITHOUT
 * charging or creating, so a wallet/x402 agent can check inputs BEFORE paying
 * (a paid create that then fails app validation still consumes the on-chain
 * charge, since run402 settles before our function runs).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { handleCreatePreflight } from './createPreflight.js';
import { handleCreateEnvelope } from './envelope.js';
import type { CreateEnvelopeRequest } from './envelope.js';

// A minimal valid PDF (same fixture the create tests use, truncated header ok for shape checks).
const TINY_PDF_B64 =
  'JVBERi0xLjcKJYGBgYEKCjEgMCBvYmoKPDwKL1R5cGUgL1BhZ2VzCi9LaWRzIFsgNCAwIFIgXQovQ291bnQgMQo+PgplbmRvYmoKCjIgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDEgMCBSCj4+CmVuZG9iagoKMyAwIG9iago8PAovUHJvZHVjZXIgPEZFRkYwMDc0MDA2NTAwNzMwMDc0MDAyRDAwNjYwMDY5MDA3ODAwNzQwMDc1MDA3MjAwNjU+Ci9Nb2REYXRlIChEOjIwMjAwMTAxMDAwMDAwWikKL0NyZWF0b3IgPEZFRkYwMDcwMDA2NDAwNjYwMDJEMDA2QzAwNjkwMDYyMDAyMDAwMjgwMDY4MDA3NDAwNzQwMDcwMDA3MzAwM0EwMDJGMDAyRjAwNjcwMDY5MDA3NDAwNjgwMDc1MDA2MjAwMkUwMDYzMDA2RjAwNkQwMDJGMDA0ODAwNkYwMDcwMDA2NDAwNjkwMDZFMDA2NzAwMkYwMDcwMDA2NDAwNjYwMDJEMDA2QzAwNjkwMDYyMDAyOT4KL0NyZWF0aW9uRGF0ZSAoRDoyMDIwMDEwMTAwMDAwMFopCi9UaXRsZSA8RkVGRjAwNzQwMDY1MDA3MzAwNzQ+Cj4+CmVuZG9iagoKNCAwIG9iago8PAovVHlwZSAvUGFnZQovUGFyZW50IDEgMCBSCi9SZXNvdXJjZXMgPDwKL0ZvbnQgPDwKL0hlbHZldGljYS03MDk4NDgwNzg5IDUgMCBSCj4+Ci9YT2JqZWN0IDw8Cj4+Ci9FeHRHU3RhdGUgPDwKPj4KPj4KL01lZGlhQm94IFsgMCAwIDYxMiA3OTIgXQovQW5ub3RzIFsgXQovQ29udGVudHMgWyA2IDAgUiBdCj4+CmVuZG9iagoKNSAwIG9iago8PAovVHlwZSAvRm9udAovU3VidHlwZSAvVHlwZTEKL0Jhc2VGb250IC9IZWx2ZXRpY2EKL0VuY29kaW5nIC9XaW5BbnNpRW5jb2RpbmcKPj4KZW5kb2JqCgo2IDAgb2JqCjw8Ci9GaWx0ZXIgL0ZsYXRlRGVjb2RlCi9MZW5ndGggOTYKPj4Kc3RyZWFtCnicK+RyCuEyUADBonQufY/UnLLUkszkRF1zA0sLEwsDcwtLBSMThZA0LhDpw2UIVgohQ3K5bMxNzEzNjc1NjAzMzMwszS3MTcxNzY3MTO0UQrK4QrS4XEO4ArkAobMWLQplbmRzdHJlYW0KZW5kb2JqCgp4cmVmCjAgNwowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTYgMDAwMDAgbiAKMDAwMDAwMDA3NiAwMDAwMCBuIAowMDAwMDAwMTI2IDAwMDAwIG4gCjAwMDAwMDA0OTggMDAwMDAgbiAKMDAwMDAwMDY5MyAwMDAwMCBuIAowMDAwMDAwNzkxIDAwMDAwIG4gCgp0cmFpbGVyCjw8Ci9TaXplIDcKL1Jvb3QgMiAwIFIKL0luZm8gMyAwIFIKPj4KCnN0YXJ0eHJlZgo5NTkKJSVFT0Y=';

const OK = {
  creator_email: 'agent@example.com',
  document_name: 'NDA',
  signers: [{ email: 'signer@example.com', name: 'S' }],
  pdf_base64: TINY_PDF_B64,
};

describe('handleCreatePreflight — #129 free pre-payment validation', () => {
  it('a valid body → 200 { ok: true }', async () => {
    const r = await handleCreatePreflight({ ...OK });
    assert.equal(r.status, 200);
    assert.equal((r.body as { ok: boolean }).ok, true);
  });

  it('a plus-alias signer → 400 validation_plus_alias (the exact reported case, caught BEFORE paying)', async () => {
    const r = await handleCreatePreflight({ ...OK, signers: [{ email: 'agent-smoke+signer@kychee.com', name: 'S' }] });
    assert.equal(r.status, 400);
    assert.equal((r.body as { code: string }).code, 'validation_plus_alias');
  });

  it('a malformed creator_email → 400 validation_creator_email', async () => {
    const r = await handleCreatePreflight({ ...OK, creator_email: 'nope' });
    assert.equal(r.status, 400);
    assert.equal((r.body as { code: string }).code, 'validation_creator_email');
  });

  it('creator_email is optional (a keyed/session create has no creator_email) — omitting it still validates the rest', async () => {
    const { creator_email: _drop, ...noEmail } = OK;
    const r = await handleCreatePreflight({ ...noEmail });
    assert.equal(r.status, 200);
  });

  it('neither pdf source → 400 validation_pdf', async () => {
    const { pdf_base64: _drop, ...noPdf } = OK;
    const r = await handleCreatePreflight({ ...noPdf });
    assert.equal(r.status, 400);
    assert.equal((r.body as { code: string }).code, 'validation_pdf');
  });

  it('missing document_name → 400 validation_document_name', async () => {
    const r = await handleCreatePreflight({ ...OK, document_name: '' });
    assert.equal(r.status, 400);
    assert.equal((r.body as { code: string }).code, 'validation_document_name');
  });

  it('no signers → 400 validation_signers', async () => {
    const r = await handleCreatePreflight({ ...OK, signers: [] });
    assert.equal(r.status, 400);
    assert.equal((r.body as { code: string }).code, 'validation_signers');
  });

  it('an oversize pdf_base64 → 400 rate_size_pdf', async () => {
    const oversize = Buffer.alloc(3_548_000, 0x41).toString('base64');
    const r = await handleCreatePreflight({ ...OK, pdf_base64: oversize });
    assert.equal(r.status, 400);
    assert.equal((r.body as { code: string }).code, 'rate_size_pdf');
  });
});

// ── AC-144 spending-intent replay lookup (49.8) ─────────────────────────────
// The x402 rail is ALWAYS-priced at the platform (settle-pre-invoke), so a
// tool-level retry that simply re-sends pays a SECOND time before the server
// can replay the stored envelope (discovered live, 49.7). The free preflight
// therefore exposes the intent lookup: given creator_email + idempotency_key,
// a stored 201 under x402:idem:<key> returns already_created + the envelope —
// the caller (kysigned-mcp) returns it WITHOUT paying.
describe('preflight spending-intent replay lookup (AC-144)', () => {
  function poolWith(row: { response_status: number | null; response_body: unknown } | undefined) {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    return {
      queries,
      pool: {
        async query(text: string, values?: unknown[]) {
          queries.push({ text, values: values ?? [] });
          return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        },
        async end() {},
      },
    };
  }

  it('a stored 201 for (creator_email, x402:idem:<key>) → already_created + the stored envelope (prod string wire shape)', async () => {
    const { pool, queries } = poolWith({
      response_status: 201,
      response_body: JSON.stringify({ envelope_id: 'env-9', status_url: 'https://x/status/env-9' }),
    });
    const r = await handleCreatePreflight(
      { ...OK, creator_email: '  Agent@Example.com ', idempotency_key: 'intent-1' },
      pool as never,
    );
    assert.equal(r.status, 200);
    const body = r.body as { ok: boolean; already_created: boolean; envelope: { envelope_id: string } };
    assert.equal(body.ok, true);
    assert.equal(body.already_created, true);
    assert.equal(body.envelope.envelope_id, 'env-9');
    // scoped to the NORMALIZED email + the prefixed key
    assert.deepEqual(queries[0]!.values, ['agent@example.com', 'x402:idem:intent-1']);
  });

  it('no stored row → normal validation + already_created:false', async () => {
    const { pool } = poolWith(undefined);
    const r = await handleCreatePreflight({ ...OK, idempotency_key: 'intent-2' }, pool as never);
    assert.equal(r.status, 200);
    // #40: the preflight also states completion_delivery (AC-316).
    assert.deepEqual(r.body, { ok: true, completion_delivery: 'attachment', already_created: false });
  });

  it('an in-flight or non-201 row is NOT replayable → already_created:false', async () => {
    const { pool } = poolWith({ response_status: null, response_body: null });
    const r = await handleCreatePreflight({ ...OK, idempotency_key: 'intent-3' }, pool as never);
    assert.equal((r.body as { already_created?: boolean }).already_created, false);
  });

  it('replay-first: a stored 201 wins even when the retry payload is now invalid (spend-safety mirrors the paid path)', async () => {
    const { pool } = poolWith({ response_status: 201, response_body: { envelope_id: 'env-10' } });
    const r = await handleCreatePreflight(
      { creator_email: 'agent@example.com', idempotency_key: 'intent-4', document_name: '' },
      pool as never,
    );
    assert.equal(r.status, 200);
    assert.equal((r.body as { already_created: boolean }).already_created, true);
  });

  it('without a pool (old callers) or without creator_email, the lookup is skipped and validation runs as before', async () => {
    const noPool = await handleCreatePreflight({ ...OK, idempotency_key: 'intent-5' });
    assert.equal(noPool.status, 200);
    assert.equal((noPool.body as { already_created?: boolean }).already_created, false);

    const { creator_email: _drop, ...noEmail } = OK;
    const { pool, queries } = poolWith({ response_status: 201, response_body: { envelope_id: 'env-11' } });
    const r = await handleCreatePreflight({ ...noEmail, idempotency_key: 'intent-6' }, pool as never);
    assert.equal(queries.length, 0, 'no lookup without a creator_email to scope by');
    assert.equal(r.status, 200);
    assert.equal((r.body as { already_created?: boolean }).already_created, false);
  });
});

// ── AC-142 parity pin (49.1) — a preflight verdict must MATCH the real create ──
// The preflight's promise is "a PASS means these checks will not reject the paid
// create", which silently breaks if the create's deterministic validation gains
// or changes a code the preflight doesn't mirror. Drive BOTH handlers with the
// same defective body and assert the same 400 + the same taxonomy code. The
// create context uses THROWING stubs: every parity body must be rejected before
// any DB/email work, so a stub firing means the create stopped rejecting it.
describe('preflight ↔ create parity (AC-142)', () => {
  const throwingCtx = {
    pool: {
      query: async () => {
        throw new Error('parity body reached the DB — create no longer rejects it');
      },
      end: async () => {},
    },
    emailProvider: {
      send: async () => {
        throw new Error('parity body reached email — create no longer rejects it');
      },
    },
    baseUrl: 'https://kysigned.com',
    senderIdentity: 'creator@example.com',
  } as unknown as Parameters<typeof handleCreateEnvelope>[0];

  // creator_email is x402-route-only — the standard create never sees it, so the
  // shared parity bodies omit it (the preflight treats it as optional).
  const { creator_email: _drop, ...SHARED } = OK;

  const CASES: Array<{ name: string; body: Record<string, unknown>; code: string }> = [
    { name: 'neither pdf source', body: (({ pdf_base64: _p, ...rest }) => rest)({ ...SHARED }), code: 'validation_pdf' },
    { name: 'missing document_name', body: { ...SHARED, document_name: '' }, code: 'validation_document_name' },
    { name: 'no signers', body: { ...SHARED, signers: [] }, code: 'validation_signers' },
    {
      name: 'plus-alias signer',
      body: { ...SHARED, signers: [{ email: 'agent-smoke+signer@kychee.com', name: 'S' }] },
      code: 'validation_plus_alias',
    },
    {
      name: 'oversize pdf_base64',
      body: { ...SHARED, pdf_base64: Buffer.alloc(3_548_000, 0x41).toString('base64') },
      code: 'rate_size_pdf',
    },
    {
      name: 'decodable but non-PDF pdf_base64',
      body: { ...SHARED, pdf_base64: Buffer.from('not a pdf at all', 'utf8').toString('base64') },
      code: 'validation_pdf',
    },
  ];

  for (const c of CASES) {
    it(`${c.name} → the SAME 400 ${c.code} from preflight and create`, async () => {
      const pre = await handleCreatePreflight({ ...c.body });
      const create = await handleCreateEnvelope(throwingCtx, { ...c.body } as unknown as CreateEnvelopeRequest);
      assert.equal(pre.status, 400, 'preflight status');
      assert.equal(create.status, 400, 'create status');
      assert.equal((pre.body as { code: string }).code, c.code, 'preflight code');
      assert.equal(
        (create.body as { code?: string }).code,
        (pre.body as { code: string }).code,
        'create code must equal preflight code',
      );
    });
  }
});

describe('F-3.9 — the preflight carries signer_warnings (AC-312)', () => {
  function recordingChecker(warn: Record<string, string[]>) {
    const calls: string[][] = [];
    const check = async (emails: string[]) => {
      calls.push(emails);
      return emails.filter((e) => warn[e]).map((e) => ({ email: e, warnings: warn[e] as never }));
    };
    return { calls, check };
  }

  it('an ok preflight names each affected signer and its warnings', async () => {
    const { calls, check } = recordingChecker({ 'x@mailinator.com': ['disposable'] });
    const r = await handleCreatePreflight(
      { ...OK, signers: [{ email: 'signer@example.com', name: 'S' }, { email: 'x@mailinator.com', name: 'X' }] },
      undefined,
      { signerDomainCheck: check },
    );
    assert.equal(r.status, 200);
    assert.equal((r.body as { ok: boolean }).ok, true);
    assert.deepEqual((r.body as Record<string, unknown>)['signer_warnings'], [
      { email: 'x@mailinator.com', warnings: ['disposable'] },
    ]);
    assert.deepEqual(calls, [['signer@example.com', 'x@mailinator.com']]);
  });

  it('#176: the entry carries the provider when dkim_may_be_off applies', async () => {
    const check = async () => [{ email: 'p@gw.test', warnings: ['dkim_may_be_off'], provider: 'google_workspace' }] as never;
    const r = await handleCreatePreflight({ ...OK, signers: [{ email: 'p@gw.test', name: 'P' }] }, undefined, { signerDomainCheck: check });
    assert.equal(r.status, 200);
    assert.deepEqual((r.body as Record<string, unknown>)['signer_warnings'], [{ email: 'p@gw.test', warnings: ['dkim_may_be_off'], provider: 'google_workspace' }]);
  });

  it('a cannot-receive signer is still ok (advice, never a block)', async () => {
    const { check } = recordingChecker({ 'a@nullmx.test': ['cannot_receive'] });
    const r = await handleCreatePreflight({ ...OK, signers: [{ email: 'a@nullmx.test', name: 'A' }] }, undefined, {
      signerDomainCheck: check,
    });
    assert.equal(r.status, 200);
    assert.deepEqual((r.body as Record<string, unknown>)['signer_warnings'], [
      { email: 'a@nullmx.test', warnings: ['cannot_receive'] },
    ]);
  });

  it('no warnings → the field is absent', async () => {
    const { check } = recordingChecker({});
    const r = await handleCreatePreflight({ ...OK }, undefined, { signerDomainCheck: check });
    assert.equal(r.status, 200);
    assert.equal('signer_warnings' in (r.body as object), false);
  });

  it('a refused preflight carries no signer_warnings and looks nothing up', async () => {
    const { calls, check } = recordingChecker({ 'agent-smoke+signer@kychee.com': ['disposable'] });
    const r = await handleCreatePreflight(
      { ...OK, signers: [{ email: 'agent-smoke+signer@kychee.com', name: 'S' }] },
      undefined,
      { signerDomainCheck: check },
    );
    assert.equal(r.status, 400);
    assert.equal('signer_warnings' in (r.body as object), false);
    assert.equal(calls.length, 0);
  });
});

// ── #40 (spec 0.80.0 F-3.5 / F-16.7, plan 87.5, DD-91) ────────────────────────
describe('#40 the preflight states completion_delivery (AC-316) and the size refusals', () => {
  const signersN = (n: number) => Array.from({ length: n }, (_, i) => ({ email: `s${i}@example.com`, name: `S${i}` }));
  const URL_BODY = { document_name: 'NDA', signers: signersN(1), pdf_url: 'https://docs.example.com/a.pdf' };

  it('pdf_base64: a small envelope → completion_delivery "attachment"', async () => {
    const r = await handleCreatePreflight({ ...OK });
    assert.equal(r.status, 200);
    assert.equal((r.body as { completion_delivery?: string }).completion_delivery, 'attachment');
  });

  it('pdf_url: the size the host reports drives the answer, the document is never fetched', async () => {
    const seen: string[] = [];
    const r = await handleCreatePreflight({ ...URL_BODY, signers: signersN(8) }, undefined, {
      probePdfUrlSize: async (u) => { seen.push(u); return 3_000_000; },
    });
    assert.equal(r.status, 200);
    assert.equal((r.body as { completion_delivery?: string }).completion_delivery, 'download_link');
    assert.deepEqual(seen, ['https://docs.example.com/a.pdf']);
  });

  it('pdf_url: a host that reports no size → "unknown"', async () => {
    const r = await handleCreatePreflight(URL_BODY, undefined, { probePdfUrlSize: async () => null });
    assert.equal((r.body as { completion_delivery?: string }).completion_delivery, 'unknown');
  });

  it('pdf_url: no probe allowed (over the limiter, or none wired) → "unknown", no request made', async () => {
    const r = await handleCreatePreflight(URL_BODY);
    assert.equal(r.status, 200);
    assert.equal((r.body as { completion_delivery?: string }).completion_delivery, 'unknown');
  });

  it('pdf_url: a guard refusal is the create\'s named 400 (validation_pdf_url)', async () => {
    const { PdfUrlError } = await import('../pdf/hash.js');
    const r = await handleCreatePreflight(URL_BODY, undefined, {
      probePdfUrlSize: async () => { throw new PdfUrlError('pdf_url host is not reachable from the service'); },
    });
    assert.equal(r.status, 400);
    assert.equal((r.body as { code: string }).code, 'validation_pdf_url');
  });

  it('pdf_url: an http:// URL is refused before any probe', async () => {
    let probed = false;
    const r = await handleCreatePreflight({ ...URL_BODY, pdf_url: 'http://docs.example.com/a.pdf' }, undefined, {
      probePdfUrlSize: async () => { probed = true; return 1; },
    });
    assert.equal(r.status, 400);
    assert.equal((r.body as { code: string }).code, 'validation_pdf_url');
    assert.equal(probed, false);
  });

  it('pdf_url: a reported 15,800,000-byte document → the 413 naming the document ceiling', async () => {
    const r = await handleCreatePreflight(URL_BODY, undefined, { probePdfUrlSize: async () => 15_800_000 });
    assert.equal(r.status, 413);
    const b = r.body as Record<string, unknown>;
    assert.equal(b.code, 'rate_size_document');
    assert.equal(b.limit, 'document');
    assert.equal(b.document_bytes, 15_800_000);
  });

  it('pdf_url: 3,000,000 bytes with 12 signers → the 413 naming the record ceiling, and the operator ceiling applies', async () => {
    const r = await handleCreatePreflight({ ...URL_BODY, signers: signersN(12) }, undefined, { probePdfUrlSize: async () => 3_000_000 });
    assert.equal(r.status, 413);
    assert.equal((r.body as { code: string }).code, 'rate_size_bundle');
    const lower = await handleCreatePreflight({ ...URL_BODY, signers: signersN(2) }, undefined, {
      probePdfUrlSize: async () => 3_000_000, bundleSizeCeilingBytes: 5_000_000,
    });
    assert.equal(lower.status, 413);
  });
});

describe('#40 the editor\'s preflight for a large file sends only its size (pdf_upload_size, plan 87.8)', () => {
  const body = (n: number, signers = 1) => ({
    document_name: 'Big',
    signers: Array.from({ length: signers }, (_, i) => ({ email: `s${i}@example.com`, name: `S${i}` })),
    pdf_upload_size: n,
  });
  it('a valid size is sized like a document: completion_delivery from the estimate', async () => {
    const r = await handleCreatePreflight(body(10_000_000));
    assert.equal(r.status, 200);
    assert.equal((r.body as { completion_delivery?: string }).completion_delivery, 'download_link');
  });
  it('over the document ceiling → the 413 naming it', async () => {
    const r = await handleCreatePreflight(body(15_800_000));
    assert.equal(r.status, 413);
    assert.equal((r.body as { code: string }).code, 'rate_size_document');
  });
  it('a size that is not a positive whole number is a 400', async () => {
    for (const bad of [0, -1, 1.5, '10']) {
      const r = await handleCreatePreflight({ ...body(1), pdf_upload_size: bad as never });
      assert.equal(r.status, 400, String(bad));
    }
  });
});
