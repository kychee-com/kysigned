/**
 * pendingSend — F-40 route handlers (DD-56/DD-57), the four doors of the handover.
 *
 *   POST   /v1/pending-send            the gate's write (public)
 *   GET    /v1/pending-send/:id        metadata for the restored editor (public by handle)
 *   PATCH  /v1/pending-send/:id        edit while unclaimed (public by handle)
 *   POST   /v1/pending-send/:id/claim  claim + create (SESSION)
 *
 * The first three are reachable without a session, because the visitor holding
 * a draft does not have one yet — that is the whole point. So the bounds live at
 * the door:
 *
 *   - every write runs the SAME free preflight a guest Send already runs, so an
 *     invalid draft never becomes a stored record;
 *   - a per-address cap on LIVE drafts stops the surface being used as anonymous
 *     storage (counted in the database, since a Lambda has no shared memory to
 *     hold a counter across cold starts);
 *   - no read path returns document bytes — only the claim reads them, and only
 *     to hand them to the create;
 *   - the claim is authorized by the SESSION's address matching the binding,
 *     never by possession of the handle (DD-57). The handle rides a URL; it is
 *     a pointer, not a credential.
 *
 * The store + create are injected so the entry can wire the real DAO while the
 * tests drive every branch, including the two that matter most: a create that
 * THROWS and a create that REFUSES both release the claim, so a visitor is never
 * left owning a draft nobody can send.
 */
import type { DbPool } from '../db/pool.js';
import { handleCreatePreflight } from './createPreflight.js';
import { isUploadTooLarge, uploadTooLargeMessage } from './uploadGuard.js';
import { decodePdfBase64, computePdfHash } from '../pdf/hash.js';
import { parseHandle, CEREMONY_BOUND_SENTINEL } from '../db/pendingSends.js';
import type { ClaimResult, PendingSendPatch, PendingSendRecord, PendingSigner } from '../db/pendingSends.js';

/** Live (unclaimed, unexpired) drafts one address may hold at once. */
export const MAX_LIVE_PENDING_SENDS_PER_ADDRESS = 5;

/**
 * F-41.6 — the ceremony-bound bucket's GLOBAL backstop. A Google-gate draft has
 * no address until its claim binds one, so the per-address cap cannot apply;
 * all ceremony-bound drafts share the sentinel bucket, bounded high enough that
 * legitimate concurrent gate crossings never collide (a draft leaves the bucket
 * within one ceremony, ~minutes) and low enough that the surface cannot become
 * anonymous storage (AC-243's terms: same class of bound as the sign-in email).
 */
export const MAX_LIVE_CEREMONY_PENDING_SENDS = 200;

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export interface PendingSendStore {
  create(boundEmail: string, draft: Omit<PendingSendRecord, 'id' | 'boundEmail' | 'createdAt' | 'expiresAt' | 'claimedAt' | 'claimedEnvelopeId'>): Promise<string>;
  /** F-41.6 — the Google-gate variant: no address exists yet, so the draft is
   *  created ceremony-bound and the claim binds the session address (DD-59). */
  createCeremony(draft: Omit<PendingSendRecord, 'id' | 'boundEmail' | 'createdAt' | 'expiresAt' | 'claimedAt' | 'claimedEnvelopeId'>): Promise<string>;
  get(id: string, secret: string): Promise<PendingSendRecord | null>;
  update(id: string, patch: PendingSendPatch, secret: string): Promise<boolean>;
  /** Secret-authorized; binds a ceremony draft, matches an email-bound one. */
  claim(id: string, secret: string, sessionEmail: string): Promise<ClaimResult>;
  countLive(boundEmail: string): Promise<number>;
  recordEnvelope(id: string, envelopeId: string): Promise<void>;
  release(id: string): Promise<void>;
  putBlob(storageKey: string, bytes: Uint8Array): Promise<void>;
  getBlob(storageKey: string): Promise<Uint8Array | null>;
}

export interface PendingSendResult {
  status: number;
  body: Record<string, unknown>;
}

/** The F-38.7 limiter shape, reused verbatim (createTelemetryLimiter). */
export interface CeremonyLimiter {
  allow(sourceAddr: string | null, now: number): boolean;
}

export interface PendingSendCtx {
  pool: DbPool;
  store: PendingSendStore;
  /**
   * F-031 (cycle-24 red team, P1) — the per-SOURCE burst bound on the ceremony
   * gate write. AC-243 requires repeated gate submissions be refused "on the
   * same terms as repeated sign-in emails"; the platform rate-limits those per
   * ADDRESS, and a ceremony submission has no address yet, so the honest
   * analogue is per source. Same in-memory limiter the public telemetry
   * endpoint ships (F-38.7/AC-220) — a warm-container bound, which is exactly
   * the shape of the attack it answers (a rapid burst), with the DB-backed
   * MAX_LIVE_CEREMONY_PENDING_SENDS as the cold-start-proof backstop.
   */
  ceremonyLimiter?: CeremonyLimiter;
  /** The request's source address, for the limiter only — never stored. */
  sourceAddr?: string | null;
  /**
   * The ordinary authenticated create, invoked on the claimant's behalf. Kept as
   * a seam so the claim path cannot drift from the create every other caller
   * uses (credit gate, allowlist, delivery — all unchanged).
   */
  createEnvelope(actorEmail: string, request: Record<string, unknown>): Promise<{ status: number; body: unknown }>;
  /**
   * #40 DD-90 — use a guest's editor upload once (a large document the browser
   * encrypted and uploaded). Absent: a pdf_upload is refused.
   */
  consumeUpload?: (
    owner: { kind: 'guest' },
    ref: { upload_id: string; key: string; iv: string },
  ) => Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: number; body: Record<string, unknown> }>;
}

/**
 * Shape validation the DOOR owns. `handleCreatePreflight` runs the rendering,
 * plus-alias and duplicate-inbox guards but not the address SHAPE (the create
 * does that later), and a draft we are about to STORE must not carry an address
 * that could never receive anything. Every signer needs a name and a deliverable
 * address, which is exactly what the editor already requires before Send.
 */
function readSigners(value: unknown): PendingSigner[] | null {
  if (!Array.isArray(value)) return null;
  const out: PendingSigner[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object') return null;
    const s = raw as Record<string, unknown>;
    if (typeof s.email !== 'string' || typeof s.name !== 'string') return null;
    if (!EMAIL_RE.test(s.email.trim()) || s.name.trim() === '') return null;
    out.push({
      email: s.email,
      name: s.name,
      ...(typeof s.on_behalf_of === 'string' && s.on_behalf_of ? { on_behalf_of: s.on_behalf_of } : {}),
    });
  }
  return out;
}

/**
 * F-3.8 (#163, DD-83) — the editor's whole expiry choice set. The door stores only
 * what the editor can produce; API and MCP callers keep the free `expiry_days`.
 */
export const EDITOR_EXPIRY_PRESETS: readonly number[] = [7, 14, 30, 60, 90];

/** The two optional envelope settings a draft may carry (F-3.8). */
interface DraftSettings {
  message?: string;
  expiryDays?: number;
}

/**
 * Read `message` / `expiry_days` from a request body. `message` comes back as
 * `undefined` (not mentioned), `null` (mentioned but blank — clears on an edit,
 * absent on a create) or the text. `null` overall means the body is invalid.
 */
function readSettings(body: Record<string, unknown>): { message: string | null | undefined; expiryDays: number | undefined } | null {
  let message: string | null | undefined;
  if (body.message !== undefined) {
    if (typeof body.message !== 'string') return null;
    message = body.message.trim() === '' ? null : body.message;
  }
  let expiryDays: number | undefined;
  if (body.expiry_days !== undefined) {
    if (typeof body.expiry_days !== 'number' || !EDITOR_EXPIRY_PRESETS.includes(body.expiry_days)) return null;
    expiryDays = body.expiry_days;
  }
  return { message, expiryDays };
}

const INVALID_SETTINGS: PendingSendResult = {
  status: 400,
  body: {
    error: `The message must be text and the expiry one of ${EDITOR_EXPIRY_PRESETS.join(', ')} days`,
    code: 'validation_draft',
  },
};

/** The create body a draft becomes. One shape, used by preflight AND by the claim. */
function toCreateBody(
  documentName: string,
  signers: PendingSigner[],
  autoClose: boolean,
  pdfBase64: string,
  settings: DraftSettings = {},
) {
  return {
    document_name: documentName,
    pdf_base64: pdfBase64,
    signers,
    auto_close: autoClose,
    ...(settings.message !== undefined ? { message: settings.message } : {}),
    ...(settings.expiryDays !== undefined ? { expiry_days: settings.expiryDays } : {}),
  };
}

/** The shared door: shape + preflight validation, nothing stored on failure. */
async function validateDraftBody(
  ctx: PendingSendCtx,
  body: Record<string, unknown>,
): Promise<
  | { ok: false; result: PendingSendResult }
  | { ok: true; documentName: string; signers: PendingSigner[]; autoClose: boolean; settings: DraftSettings; bytes: Uint8Array }
> {
  const documentName = typeof body.document_name === 'string' ? body.document_name.trim() : '';
  const pdfBase64 = typeof body.pdf_base64 === 'string' ? body.pdf_base64 : '';
  const upload = body.pdf_upload && typeof body.pdf_upload === 'object' ? (body.pdf_upload as { upload_id: string; key: string; iv: string }) : null;
  const signers = readSigners(body.signers);
  const autoClose = body.auto_close !== false;
  if (!documentName || (!pdfBase64 && !upload) || !signers || signers.length === 0) {
    return { ok: false, result: { status: 400, body: { error: 'A document, a name and at least one signer are required', code: 'validation_draft' } } };
  }
  const read = readSettings(body);
  if (!read) return { ok: false, result: INVALID_SETTINGS };
  const settings: DraftSettings = {
    ...(typeof read.message === 'string' ? { message: read.message } : {}),
    ...(read.expiryDays !== undefined ? { expiryDays: read.expiryDays } : {}),
  };

  let bytes: Uint8Array;
  if (upload) {
    // #40 DD-90 — a large document the browser encrypted and uploaded; used once.
    if (!ctx.consumeUpload) {
      return { ok: false, result: { status: 400, body: { error: 'pdf_upload is not available on this service', code: 'validation_pdf_upload' } } };
    }
    const used = await ctx.consumeUpload({ kind: 'guest' }, upload);
    if (!used.ok) return { ok: false, result: { status: used.status, body: used.body } };
    bytes = used.bytes;
  } else {
    try {
      bytes = decodePdfBase64(pdfBase64);
    } catch {
      return { ok: false, result: { status: 400, body: { error: 'The document could not be read', code: 'validation_pdf' } } };
    }
    if (isUploadTooLarge(bytes.byteLength)) {
      return { ok: false, result: { status: 400, body: { error: uploadTooLargeMessage(bytes.byteLength), code: 'validation_pdf_size' } } };
    }
  }

  // The same deterministic validation a guest Send already runs. Nothing is
  // stored until it passes, so an invalid draft never becomes a record.
  // An uploaded document is sized from its bytes (it never travels as base64).
  const preflight = await handleCreatePreflight(
    upload
      ? { ...toCreateBody(documentName, signers, autoClose, '', settings), pdf_base64: undefined }
      : toCreateBody(documentName, signers, autoClose, pdfBase64, settings),
    ctx.pool,
    upload ? { documentBytes: bytes.byteLength } : {},
  );
  if (preflight.status !== 200) return { ok: false, result: { status: preflight.status, body: preflight.body as Record<string, unknown> } };

  return { ok: true, documentName, signers, autoClose, settings, bytes };
}

const TOO_MANY_PENDING: PendingSendResult = {
  status: 429,
  body: {
    error: 'Too many documents are waiting to be sent from this address. Send or finish one first.',
    code: 'rate_size_pending_sends',
  },
};

export async function handleCreatePendingSend(
  ctx: PendingSendCtx,
  body: Record<string, unknown>,
): Promise<PendingSendResult> {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email || !EMAIL_RE.test(email)) {
    return { status: 400, body: { error: 'A valid email address is required', code: 'validation_email' } };
  }
  const draft = await validateDraftBody(ctx, body);
  if (!draft.ok) return draft.result;

  if ((await ctx.store.countLive(email)) >= MAX_LIVE_PENDING_SENDS_PER_ADDRESS) {
    return TOO_MANY_PENDING;
  }

  // Content-addressed under a `pending/` prefix so the retention sweep can find
  // orphans without ever touching a blob a real envelope shares.
  const storageKey = `pending/${computePdfHash(draft.bytes)}/original.pdf`;
  await ctx.store.putBlob(storageKey, draft.bytes);
  const id = await ctx.store.create(email, {
    documentName: draft.documentName,
    storageKey,
    byteCount: draft.bytes.byteLength,
    signers: draft.signers,
    autoClose: draft.autoClose,
    ...draft.settings,
  });
  return { status: 200, body: { draft_id: id } };
}

/**
 * F-41.6 — the Google-gate write: identical validation, no address (the
 * ceremony binds one at claim, DD-59). Bounded by the sentinel bucket's global
 * backstop rather than the per-address cap the email path uses.
 */
export async function handleCreateCeremonyPendingSend(
  ctx: PendingSendCtx,
  body: Record<string, unknown>,
): Promise<PendingSendResult> {
  // F-031 — before ANY work: a flood must not burn preflight CPU either.
  if (ctx.ceremonyLimiter && !ctx.ceremonyLimiter.allow(ctx.sourceAddr ?? null, Date.now())) {
    return TOO_MANY_PENDING;
  }
  const draft = await validateDraftBody(ctx, body);
  if (!draft.ok) return draft.result;

  if ((await ctx.store.countLive(CEREMONY_BOUND_SENTINEL)) >= MAX_LIVE_CEREMONY_PENDING_SENDS) {
    return TOO_MANY_PENDING;
  }

  const storageKey = `pending/${computePdfHash(draft.bytes)}/original.pdf`;
  await ctx.store.putBlob(storageKey, draft.bytes);
  const id = await ctx.store.createCeremony({
    documentName: draft.documentName,
    storageKey,
    byteCount: draft.bytes.byteLength,
    signers: draft.signers,
    autoClose: draft.autoClose,
    ...draft.settings,
  });
  return { status: 200, body: { draft_id: id } };
}

/** A handle with no secret half authorizes nothing — same answer as a bad one. */
const NOT_FOUND: PendingSendResult = {
  status: 404,
  body: { error: 'That document is no longer available', code: 'not_found' },
};

export async function handleGetPendingSend(ctx: PendingSendCtx, handle: string): Promise<PendingSendResult> {
  const parts = parseHandle(handle);
  if (!parts) return NOT_FOUND;
  const found = await ctx.store.get(parts.id, parts.secret);
  if (!found) return NOT_FOUND;
  // Identity, never contents (AC-243): a name, a size, the recipients. The bytes
  // are reachable only through the claim.
  //
  // The bound address IS returned, so the restored editor's resend control can
  // prefill it (AC-240) without the visitor retyping the address they already
  // gave. It leaks nothing beyond what the reader already has: the handle
  // arrived in that mailbox, alongside a sign-in token that grants the whole
  // account. Same bound as DD-56.
  return {
    status: 200,
    body: {
      email: found.boundEmail,
      document_name: found.documentName,
      byte_count: found.byteCount,
      signers: found.signers,
      auto_close: found.autoClose,
      ...(found.message !== undefined ? { message: found.message } : {}),
      ...(found.expiryDays !== undefined ? { expiry_days: found.expiryDays } : {}),
      claimed: found.claimedAt !== null,
      ...(found.claimedEnvelopeId ? { envelope_id: found.claimedEnvelopeId } : {}),
      expires_at: found.expiresAt.toISOString(),
    },
  };
}

export async function handlePatchPendingSend(
  ctx: PendingSendCtx,
  handle: string,
  body: Record<string, unknown>,
): Promise<PendingSendResult> {
  const parts = parseHandle(handle);
  if (!parts) return NOT_FOUND;
  const existing = await ctx.store.get(parts.id, parts.secret);
  if (!existing) return NOT_FOUND;

  const documentName = typeof body.document_name === 'string' ? body.document_name.trim() : undefined;
  const signers = body.signers === undefined ? undefined : readSigners(body.signers);
  const autoClose = typeof body.auto_close === 'boolean' ? body.auto_close : undefined;
  if (body.signers !== undefined && signers === null) {
    return { status: 400, body: { error: 'Each signer needs a name and an email address', code: 'validation_signers' } };
  }
  if (documentName === '' ) {
    return { status: 400, body: { error: 'Please enter a document name', code: 'validation_document_name' } };
  }
  const settings = readSettings(body);
  if (!settings) return INVALID_SETTINGS;

  // An edit is a draft too: run it through the same validation, so a correction
  // cannot smuggle an address past the rules the original had to satisfy. The
  // document is immutable, so the preflight reuses the stored size via a stub
  // body — only the signer/name rules are re-checked here.
  const merged = {
    document_name: documentName ?? existing.documentName,
    signers: signers ?? existing.signers,
    auto_close: autoClose ?? existing.autoClose,
  };
  const preflight = await handleCreatePreflight({ ...merged, pdf_base64: '' }, ctx.pool);
  // A missing/empty pdf is expected here (the file is immutable and not resent);
  // any OTHER rejection is a real one and must block the edit.
  const preflightCode = (preflight.body as { code?: string }).code;
  if (preflight.status !== 200 && preflightCode !== 'validation_pdf') {
    return { status: preflight.status, body: preflight.body };
  }

  const patch: PendingSendPatch = {
    ...(documentName !== undefined ? { documentName } : {}),
    ...(signers ? { signers } : {}),
    ...(autoClose !== undefined ? { autoClose } : {}),
    // F-3.8: a blank message CLEARS it (null); an unmentioned one is left alone.
    ...(settings.message !== undefined ? { message: settings.message } : {}),
    ...(settings.expiryDays !== undefined ? { expiryDays: settings.expiryDays } : {}),
  };
  const updated = await ctx.store.update(parts.id, patch, parts.secret);
  if (!updated) {
    return {
      status: 409,
      body: { error: 'That document has already been sent, so it can no longer be changed', code: 'state_pending_send_claimed' },
    };
  }
  return { status: 200, body: { ok: true } };
}

/**
 * AC-238 / AC-252 — claim + send, for a draft held either way. The SESSION is
 * still required (this route is session-authed); the handle's secret is what
 * authorizes THIS session to take THIS draft, which is what lets a visitor who
 * abandoned the Google ceremony finish through the emailed link instead.
 */
export async function handleClaimPendingSend(
  ctx: PendingSendCtx,
  handle: string,
  actorEmail: string,
): Promise<PendingSendResult> {
  const parts = parseHandle(handle);
  if (!parts) return NOT_FOUND;
  const claim = await ctx.store.claim(parts.id, parts.secret, actorEmail);
  return finishClaim(ctx, parts.id, claim);
}

/** The Google exchange's entry point — the same door, named for its caller. */
export const handleClaimCeremonyPendingSend = handleClaimPendingSend;

/** The shared post-claim path: outcome mapping + create + release-on-failure. */
async function finishClaim(
  ctx: PendingSendCtx,
  id: string,
  claim: ClaimResult,
): Promise<PendingSendResult> {
  switch (claim.outcome) {
    case 'not_found':
      return NOT_FOUND;
    case 'wrong_account':
      return {
        status: 403,
        body: {
          error: 'This document was started for a different email address. Sign in with that address to send it.',
          code: 'auth_pending_send_scope',
        },
      };
    case 'expired':
      // 409 + state_*, matching the F-12.1 status contract for a lifecycle
      // conflict (the same shape "already sealed" and "already signed" use).
      return {
        status: 409,
        body: { error: 'That document was held too long and has been removed', code: 'state_pending_send_expired' },
      };
    case 'already':
      // A success, not an error: the other tab already sent it (AC-239).
      return { status: 200, body: { envelope_id: claim.envelopeId, already_sent: true } };
    case 'claimed':
      break;
  }

  const record = claim.record;
  let result: { status: number; body: unknown };
  try {
    const bytes = await ctx.store.getBlob(record.storageKey);
    if (!bytes) throw new Error(`pending send ${id} lost its document`);
    result = await ctx.createEnvelope(
      record.boundEmail,
      {
        // #40 DD-90 — the stored document goes to the create as bytes, so a large
        // guest draft is not held to the 3 MB inline (base64) cap.
        ...toCreateBody(record.documentName, record.signers, record.autoClose, '', {
          ...(record.message !== undefined ? { message: record.message } : {}),
          ...(record.expiryDays !== undefined ? { expiryDays: record.expiryDays } : {}),
        }),
        pdf_base64: undefined,
        pdf_bytes: bytes,
      },
    );
  } catch (err) {
    // The claim is only worth holding if it produced an envelope. It did not, so
    // hand it back rather than stranding the visitor with a draft nobody can send.
    await ctx.store.release(id).catch(() => {});
    throw err;
  }

  if (result.status < 200 || result.status >= 300) {
    // A REFUSAL (no credit, allowlist, a create-time rule) is retryable after the
    // creator fixes it — top up, then send the same draft (F-39.4).
    await ctx.store.release(id).catch(() => {});
    return { status: result.status, body: result.body as Record<string, unknown> };
  }

  const envelopeId = (result.body as { envelope_id?: string }).envelope_id ?? '';
  if (envelopeId) await ctx.store.recordEnvelope(id, envelopeId);
  return { status: 200, body: result.body as Record<string, unknown> };
}
