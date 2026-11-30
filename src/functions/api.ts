/**
 * api — the routed-HTTP function entry (14.5).
 *
 * run402 routes every `/v1/*` request to this function (a Web `Request` →
 * `Response` handler). `handleRequest` is a PURE function over injected deps so
 * the AUTH GATE — the security boundary — is unit-tested against fakes. The
 * `export default` lazily builds the real prod deps (buildAppDeps + the real
 * `@run402/functions` runtime) once, then delegates.
 *
 * ── The auth gate (read carefully — this is the security boundary) ──────────
 *   matchRoute(method, path) → { name, auth, params } | null   (null → 404)
 *   - `public`        : dispatched with no auth.
 *   - `session`       : TWO modes (DD-28 / F-30.1). An `Authorization` header is
 *                       a bearer ATTEMPT: resolveApiKey → the key's creator
 *                       (CSRF-exempt, fenced to BEARER_ROUTES) or a machine-
 *                       readable 401/403 — never a cookie fallback. Otherwise
 *                       the cookie path: unsafe methods require the CSRF custom
 *                       header (csrfOk) → 403 if absent; then
 *                       resolveSession(cookie) → 401 if no actor; the actor
 *                       (email) is passed to the handler.
 *   - `signer-token`  : NO session; the handler itself validates `params.token`
 *                       (getSignerByToken) — dispatched with params.id + token.
 *
 * Inbound MAILBOX email is NOT a route here (F-29.6): run402 delivers it as a
 * `reply_received` / `bounced` EMAIL-TRIGGER durable run, which `default` detects
 * and dispatches to the run handlers (see below + inboundEmail.ts).
 *
 * Passkey login/* is `public` (the WebAuthn ceremony IS the auth — verify issues
 * the session cookie); passkey register/list/delete are `session` (proxied to
 * run402 with the session's run402 token as the Bearer).
 *
 * Static assets + the SPA are served by run402 (static-file fallback) after a
 * route miss, so only `/v1/*` reaches here.
 */
import { matchRoute } from '../integrations/run402Router.js';
import { handleTelemetryCollect } from '../api/telemetry.js';
import { summarizeTelemetry } from '../db/telemetryEvents.js';
import { deriveCountry, deriveDevice } from '../api/telemetryDerive.js';
import { csrfOk, resolveSession } from '../api/auth/session.js';
import { openUpload, completeUpload, consumeUpload, type UploadOwner } from '../api/editorUploads.js';
import { recordStatus, requestConfirmation, confirmCode, confirmByLink, recordDownload, CODE_TTL_MS } from '../api/recordAccess.js';
import { randomBytes } from 'node:crypto';
import { resolveApiKey } from '../api/auth/apiKeyAuth.js';
import { extractBearerKey } from '../api/auth/apiKeyAuth.js';
import { isOperator } from '../api/auth/operator.js';
import { resolveTrackingToken, TRACKING_TOKEN_PREFIX } from '../api/trackingToken.js';
import { handleMintApiKey, handleListApiKeys, handleRevokeApiKey } from '../api/apiKeys.js';
import { withCreateIdempotency } from '../api/idempotentCreate.js';
import { handleX402CreateEnvelope, defaultX402Seams } from '../api/x402Create.js';
import { handleCreatePreflight } from '../api/createPreflight.js';
import {
  handleCreatePendingSend,
  handleCreateCeremonyPendingSend,
  handleClaimCeremonyPendingSend,
  handleGetPendingSend,
  handlePatchPendingSend,
  handleClaimPendingSend,
  type PendingSendCtx,
} from '../api/pendingSend.js';
import {
  createPendingSend,
  createCeremonyPendingSend,
  getPendingSend,
  updatePendingSendDraft,
  claimPendingSend,
  countLivePendingSends,
  recordClaimedEnvelope,
  releasePendingSendClaim,
} from '../db/pendingSends.js';
import { createTelemetryLimiter } from '../api/telemetry.js';
import { normalizeDomain } from '../api/signerDomainCheck.js';
import { buildHostedSenderGate } from '../api/billingGate.js';
import { handleHealth, handleDeepHealth } from '../api/health.js';
import {
  handleAuthMagicLink,
  handleAuthCode,
  handleAuthTokenExchange,
  handleAuthUser,
  handleAuthSignout,
} from '../api/auth/authHandlers.js';
import {
  handleGoogleStart,
  handleGoogleExchange,
  handleGoogleLink,
  handleGoogleDisconnect,
  type GoogleHandlerCtx,
} from '../api/auth/googleHandlers.js';
import {
  handlePasskeyLoginOptions,
  handlePasskeyLoginVerify,
  handlePasskeyRegisterOptions,
  handlePasskeyRegisterVerify,
  handlePasskeyList,
  handlePasskeyDelete,
  type PasskeyHandlerCtx,
} from '../api/auth/passkeyHandlers.js';
import {
  handleCreateEnvelope,
  handleGetEnvelope,
  handleGetEnvelopeAsObserver,
  handleVoidEnvelope,
  handleRemind,
  handleListDocuments,
  handleListEnvelopes,
  handleAddSigner,
  handleEditSigner,
  handleDeleteSigner,
  type SignerEditCtx,
} from '../api/envelope.js';
import { handleSealEnvelope } from '../api/sealEnvelope.js';
import { handleSignerInfo, handleSignerPdf } from '../api/signerApi.js';
import { handleGetEnvelopePdfForOwner } from '../api/ownerPdf.js';
import { handleKeyArchiveLookup } from '../api/keyArchiveProxy.js';
import { createSqlKeyArchiveStore } from '../db/keyArchiveCache.js';
import { handleTestResetUser } from '../api/testReset.js';
import { getEnvelope } from '../db/envelopes.js';
import {
  handleAddAllowedSender,
  handleRemoveAllowedSender,
  handleListAllowedSenders,
  handleListArchiveConfirmations,
  handleGetOverview,
  handleGetAccounts,
  handleGetEnvelopes,
  handleGetSignals,
  handleGetActiveIdentities,
  handleGetSignalRows,
  handleGetLedger,
  type AddAllowedSenderRequest,
} from '../api/admin.js';
import type { AppDeps } from './config.js';
import { getRuntimeDeps, getRunDispatcher } from './runtime.js';

/** The deps `handleRequest` consumes. run402 MAILBOX webhooks are unsigned, so
 *  there is no `verifyWebhook` seam — the inbound webhook authenticates by
 *  mailbox_id + the reconciler's authenticated raw-MIME fetch. */
export type RequestDeps = AppDeps;

// ── small response helpers ──────────────────────────────────────────────────

function json(body: unknown, status: number, setCookies?: string[]): Response {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const c of setCookies ?? []) headers.append('set-cookie', c);
  return new Response(JSON.stringify(body), { status, headers });
}

function pdf(bytes: Uint8Array, status = 200): Response {
  // TS 5.7: `Uint8Array<ArrayBufferLike>` no longer matches `BodyInit` in an
  // overload context; Response accepts the bytes at runtime (see ots/calendar.ts).
  return new Response(bytes as BodyInit, { status, headers: { 'content-type': 'application/pdf' } });
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

/** Body for POST/PUT/PATCH — JSON-parsed, guarded (a bad/empty body → {}). */
async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const m = req.method.toUpperCase();
  if (m !== 'POST' && m !== 'PUT' && m !== 'PATCH') return {};
  try {
    const parsed = await req.json();
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * F-38.4 / F-38.9 — bind the platform-provided country (the canonical
 * x-run402-country, else its cf-ipcountry compat alias, else unknown) AND the
 * request's device class (from its User-Agent) onto the auth ctx's
 * telemetryStep, so server-recorded funnel steps carry both (AC-218 / AC-232).
 * A no-op when the rail is off (no telemetryStep on the ctx).
 */
function telemetryBoundAuthCtx(deps: RequestDeps, req: Request): ReturnType<RequestDeps['authCtx']> {
  const ctx = deps.authCtx();
  const orig = ctx.telemetryStep;
  if (!orig) return ctx;
  const country = deriveCountry(req.headers);
  const device = deriveDevice(req.headers);
  return { ...ctx, telemetryStep: (event, opts) => orig(event, { ...opts, country, device }) };
}

/** Build the passkey-proxy ctx from the request deps (run402 anon key + base
 *  live in sessionConfig; baseUrl is the Origin fallback for the upstream call). */
function passkeyCtx(deps: RequestDeps): PasskeyHandlerCtx {
  return { pool: deps.pool, session: deps.sessionConfig, fallbackOrigin: deps.baseUrl };
}

/**
 * Build the F-40 pending-send ctx. The store is the DAO bound to this request's
 * pool; `createEnvelope` is the ORDINARY authenticated create invoked on the
 * claimant's behalf, so the claim path cannot drift from the create every other
 * caller uses — the credit gate, the allowlist and delivery all behave exactly as
 * they would for a signed-in Send (F-39.4).
 */
/**
 * F-031 — ONE limiter per warm container, like the telemetry rail's. Created at
 * module scope so it survives across requests in the same container; a cold
 * start resets it, which the DB-backed live cap backstops.
 */
const ceremonyLimiter = createTelemetryLimiter({ maxPostsPerWindow: 5, windowMs: 60_000 });

/**
 * F-3.9 (#113, DD-86) — the signer-domain check's per-source limit, on F-38.7's
 * terms (its own instance, 30 a minute, per warm container). It bounds the
 * public check endpoint for every caller and the preflight's check for callers
 * without a session. Over the limit the CHECK is skipped and the request goes
 * on unchanged: a Send is never refused for asking too often.
 */
const domainCheckLimiter = createTelemetryLimiter({ maxPostsPerWindow: 30, windowMs: 60_000 });

/**
 * F-3.9 — an overall cap per warm instance across ALL sources (300 a minute).
 * run402's gateway trusts the client's leftmost X-Forwarded-For (`trust proxy`),
 * so the per-source key above can be forged; this cap bounds the DNS work an
 * instance does whatever sources a caller claims. Same skip-not-refuse terms.
 */
const domainCheckOverallLimiter = createTelemetryLimiter({ maxPostsPerWindow: 300, windowMs: 60_000 });

/**
 * #40 DD-91 / F-16.7 — the preflight's pdf_url size probe, for callers without a
 * session: 30 a minute per source and 300 a minute per warm instance (its own
 * instances, DD-86's numbers). Over either the preflight answers
 * completion_delivery 'unknown' and sends nothing. Each probe is header-only (at
 * most one byte of the document), so the worst an unauthenticated caller can
 * cause is 300 header-sized requests a minute per instance.
 */
const pdfUrlProbeLimiter = createTelemetryLimiter({ maxPostsPerWindow: 30, windowMs: 60_000 });
const pdfUrlProbeOverallLimiter = createTelemetryLimiter({ maxPostsPerWindow: 300, windowMs: 60_000 });

function pdfUrlProbeAllowed(deps: RequestDeps, req: Request): boolean {
  const now = Date.now();
  return (
    (deps.pdfUrlProbeLimiter ?? pdfUrlProbeLimiter).allow(lastForwardedHop(req.headers.get('x-forwarded-for')), now) &&
    (deps.pdfUrlProbeOverallLimiter ?? pdfUrlProbeOverallLimiter).allow('*', now)
  );
}

/**
 * The gateway-stamped client hop: the LAST entry of x-forwarded-for (a client
 * can prefix the header with anything, never append after the gateway). Null
 * when absent, which the limiter files under one shared bucket. Held in memory
 * for the limit only, never stored.
 */
export function lastForwardedHop(header: string | null): string | null {
  if (!header) return null;
  const hops = header.split(',').map((h) => h.trim()).filter((h) => h !== '');
  return hops.length > 0 ? hops[hops.length - 1]! : null;
}

function domainCheckAllowed(deps: RequestDeps, req: Request): boolean {
  const limiter = deps.domainCheckLimiter ?? domainCheckLimiter;
  const overall = deps.domainCheckOverallLimiter ?? domainCheckOverallLimiter;
  const now = Date.now();
  // The per-source bucket first: a source already over its own limit does not
  // also spend the shared allowance.
  return limiter.allow(lastForwardedHop(req.headers.get('x-forwarded-for')), now) && overall.allow('*', now);
}

/** F-3.9 — does this public-route request carry a session (cookie or bearer key)? */
async function hasSession(deps: RequestDeps, req: Request, cookies: Record<string, string>): Promise<boolean> {
  const authz = req.headers.get('authorization');
  if (authz !== null && authz.trim() !== '') return (await resolveApiKey(deps.pool, authz)) !== null;
  return (await resolveSession(deps.pool, deps.sessionConfig, cookies)) !== null;
}

/** #40 DD-93 — the record page's cookies, with the session cookie's attributes. */
const DL_CHALLENGE_COOKIE = 'kysigned_dlc';
const DL_PROOF_COOKIE = 'kysigned_dl';
function recordCookie(deps: RequestDeps, name: string, value: string, maxAgeSeconds: number): string {
  const a = [`${name}=${value}`, 'HttpOnly', 'Path=/', 'SameSite=Lax'];
  if (deps.sessionConfig.secure !== false) a.push('Secure');
  if (deps.sessionConfig.cookieDomain) a.push(`Domain=${deps.sessionConfig.cookieDomain}`);
  a.push(`Max-Age=${maxAgeSeconds}`);
  return a.join('; ');
}

/** #40 DD-90 — who owns an upload: the caller's session or key, else a guest. */
async function uploadOwner(deps: RequestDeps, req: Request, cookies: Record<string, string>): Promise<UploadOwner | Response> {
  const authz = req.headers.get('authorization');
  if (authz !== null && authz.trim() !== '') {
    const key = await resolveApiKey(deps.pool, authz);
    if (!key) return json({ error: 'Authentication required', code: 'auth_invalid_key' }, 401);
    return { kind: 'session', email: key.email };
  }
  const actor = await resolveSession(deps.pool, deps.sessionConfig, cookies);
  if (!actor) return { kind: 'guest' };
  if (!csrfOk(req.method, req.headers)) return json({ error: 'CSRF check failed', code: 'csrf_failed' }, 403);
  return { kind: 'session', email: actor.email };
}

function pendingSendCtx(deps: RequestDeps, sourceAddr: string | null = null): PendingSendCtx {
  const pool = deps.pool;
  const uploads = deps.editorUploads;
  return {
    pool,
    ...(uploads ? { consumeUpload: (owner: { kind: 'guest' }, ref: { upload_id: string; key: string; iv: string }) => consumeUpload(uploads, owner, ref) } : {}),
    ceremonyLimiter,
    sourceAddr,
    store: {
      create: (boundEmail, draft) => createPendingSend(pool, boundEmail, draft),
      createCeremony: (draft) => createCeremonyPendingSend(pool, draft),
      get: (id, secret) => getPendingSend(pool, id, secret),
      update: (id, patch, secret) => updatePendingSendDraft(pool, id, patch, secret),
      claim: (id, secret, sessionEmail) => claimPendingSend(pool, id, secret, sessionEmail),
      countLive: (boundEmail) => countLivePendingSends(pool, boundEmail),
      recordEnvelope: (id, envelopeId) => recordClaimedEnvelope(pool, id, envelopeId),
      release: (id) => releasePendingSendClaim(pool, id),
      // #40 DD-89 — through the size-switching seam, like every other document.
      putBlob: (storageKey, bytes) => deps.storePdf(storageKey, bytes),
      getBlob: (storageKey) => deps.getPdf(storageKey),
    },
    createEnvelope: async (actorEmail, request) => {
      const inner = await handleCreateEnvelope(deps.apiContext(actorEmail), request as never);
      return { status: inner.status, body: inner.body };
    },
  };
}

/** F-41 — the Google handlers' ctx: the magic-link downstream + provider
 *  discovery + the ceremony draft claim (DD-58..62). */
function googleCtx(deps: RequestDeps, req: Request): GoogleHandlerCtx {
  return {
    auth: telemetryBoundAuthCtx(deps, req),
    methods: deps.authMethods,
    claimCeremonyDraft: async (handle, sessionEmail) => {
      const r = await handleClaimCeremonyPendingSend(pendingSendCtx(deps), handle, sessionEmail);
      return { status: r.status, body: r.body };
    },
  };
}

/** Build the recipient-editing ctx (F-23) from the request deps — the create-flow
 *  storage + email seams, minus the credit gate (editing a paid envelope is free). */
function signerEditCtx(deps: RequestDeps): SignerEditCtx {
  return {
    pool: deps.pool,
    createRun: deps.createRun,
    emitAppEvent: deps.emitAppEvent, // F-36

    deliveryBackstop: deps.deliveryBackstop,
    emailProvider: deps.emailProvider,
    baseUrl: deps.baseUrl,
    operatorDomain: deps.operatorDomain,
    unsubscribeMailto: deps.unsubscribeMailto,
    getPdf: deps.getPdf,
    storePdf: deps.storePdf,
    deletePdf: deps.deletePdf,
    ...(deps.signerDomainCheck ? { signerDomainCheck: deps.signerDomainCheck } : {}), // F-3.9
    ...(deps.signerPdfThresholdBytes !== undefined ? { signerPdfThresholdBytes: deps.signerPdfThresholdBytes } : {}), // #40 DD-95
  };
}

// ── the pure request handler (the security boundary lives here) ─────────────

/**
 * The routes a bearer API key may reach (spec F-30.1 / AC-131): exactly the
 * creator envelope actions of F-12.1. Everything else on the session surface —
 * auth/passkey management, the admin allowlist, and ABOVE ALL key management —
 * stays cookie-only, so a leaked key can neither mint more keys nor touch
 * account credentials (privilege containment).
 */
const BEARER_ROUTES: ReadonlySet<string> = new Set([
  'createEnvelope',
  'listEnvelopes',
  'getEnvelope',
  'remindEnvelope',
  'voidEnvelope',
  'addSigner',
  'editSigner',
  'deleteSigner',
  'sealEnvelope',
  'ownerPdf',
  'listDocuments',
]);

/**
 * Operator-only routes (F-33.1 / AC-177). A request is authorized iff its
 * authenticated SESSION email is in the operator allowlist (fail-closed; empty ⇒
 * nobody). These stay OUT of BEARER_ROUTES so a bearer key 403s (auth_key_scope)
 * before the operator gate — operator authority is cookie-session only. Before
 * #157 these routes had no operator check at all (any signed-in creator could
 * read or mutate the F-3.6 allowlist); the gate below is that check.
 */
const OPERATOR_ROUTES: ReadonlySet<string> = new Set([
  'listAllowedSenders',
  'addAllowedSender',
  'removeAllowedSender',
  'listArchiveConfirmations',
  'adminOverview',
  'adminAccounts',
  'adminEnvelopes',
  'adminSignals',
  'adminLedger',
  'adminActive',
  'adminSignalRows',
  'telemetrySummary', // F-38.6 — the funnel view is operator-only
]);

export async function handleRequest(req: Request, deps: RequestDeps): Promise<Response> {
  // TR-018 / AC-137 — top-level error boundary. An unexpected throw from the auth
  // gate or ANY dispatched handler becomes a clean, taxonomy-coded 500
  // (`internal_error`), never the run402 platform's uncoded "Internal function
  // error". The error is logged for ops; the targeted guards still return the
  // correct 4xx for known conditions (F-015 → 409, F-017 → 400) — this only
  // backstops genuinely-unexpected failures so the /v1 error contract can never
  // regress to an un-coded body (system-test Cycle 14: F-015/F-017 were two
  // instances of an uncaught throw surfacing as an uncoded platform 500).
  try {
    return await dispatchRequest(req, deps);
  } catch (err) {
    let path = req.url;
    try { path = new URL(req.url).pathname; } catch { /* non-parseable url — log the raw value */ }
    console.error(`[api] unhandled error on ${req.method} ${path}:`, err);
    return json({ error: 'Internal error', code: 'internal_error' }, 500);
  }
}

async function dispatchRequest(req: Request, deps: RequestDeps): Promise<Response> {
  const method = req.method.toUpperCase();
  const url = new URL(req.url);
  const path = url.pathname;

  const route = matchRoute(method, path);
  if (!route) return json({ error: 'Not found', code: 'not_found' }, 404);

  const { name, auth, params } = route;
  const cookies = parseCookies(req.headers.get('cookie'));

  // ── AUTH GATE ──────────────────────────────────────────────────────────────
  // public: no auth.
  // session: TWO modes (DD-28 / spec F-30.1).
  //   • bearer — an `Authorization` header is an explicit bearer ATTEMPT: it must
  //     resolve (→ the key's creator, CSRF-EXEMPT since CSRF defends the cookie's
  //     ambient authority, which a bearer request never carries) or fail with a
  //     machine-readable 401 (`auth_invalid_key`) — it NEVER falls back to the
  //     cookie. Keys are fenced to the creator envelope actions (BEARER_ROUTES);
  //     anything else — key management above all — answers 403 `auth_key_scope`.
  //   • cookie — unchanged: resolve the cookie → actor FIRST (→401), THEN CSRF on
  //     unsafe methods (→403). Authentication precedes CSRF so an unauthenticated
  //     caller can never be told (via a 403) that a route exists and needs CSRF
  //     before they have proven they are authenticated — an unauthenticated
  //     request is always a flat 401 regardless of the CSRF header (system-test
  //     F-001 / AC-5 / AC-32).
  // F-30.7 (#154) — the envelope-observer branch. A ktt_ tracking token is the
  // NARROWEST authority: it may read exactly its own envelope's status and
  // nothing else. It is handled BEFORE the session/bearer gate so it can never
  // fall through into (or be confused with) creator authority; every other
  // authenticated route refuses it machine-readably before any handler or DB
  // work (AC-174).
  {
    const candidate = extractBearerKey(req.headers.get('authorization'));
    if (candidate?.startsWith(TRACKING_TOKEN_PREFIX)) {
      if (name !== 'getEnvelope') {
        return json(
          { error: 'Tracking tokens are read-only observer credentials for one envelope status', code: 'auth_tracking_scope' },
          403,
        );
      }
      const boundEnvelopeId = await resolveTrackingToken(deps.pool, candidate);
      if (!boundEnvelopeId) {
        return json({ error: 'Authentication required', code: 'auth_invalid_key' }, 401);
      }
      const r = await handleGetEnvelopeAsObserver({ pool: deps.pool, baseUrl: deps.baseUrl }, params.id!, boundEnvelopeId);
      return json(r.body, r.status);
    }
  }

  let actorEmail: string | null = null;
  let actorSessionId: string | null = null;
  if (auth === 'session') {
    const authz = req.headers.get('authorization');
    if (authz !== null && authz.trim() !== '') {
      if (!BEARER_ROUTES.has(name)) {
        return json({ error: 'API key not allowed for this action', code: 'auth_key_scope' }, 403);
      }
      const keyActor = await resolveApiKey(deps.pool, authz);
      if (!keyActor) {
        return json({ error: 'Authentication required', code: 'auth_invalid_key' }, 401);
      }
      actorEmail = keyActor.email;
    } else {
      const actor = await resolveSession(deps.pool, deps.sessionConfig, cookies);
      if (!actor) return json({ error: 'Authentication required', code: 'auth_required' }, 401);
      if (!csrfOk(method, req.headers)) {
        return json({ error: 'CSRF check failed', code: 'csrf_failed' }, 403);
      }
      actorEmail = actor.email;
      actorSessionId = actor.sessionId;
    }
  }

  // ── OPERATOR GATE (F-33.1 / AC-177) ──────────────────────────────────────────
  // Operator-only routes require the authenticated SESSION email to be in the
  // operator-config allowlist (fail-closed; an empty/absent list authorizes
  // nobody, so a fresh install and a fresh fork are locked — AC-181). Cookie-only:
  // OPERATOR_ROUTES ⊄ BEARER_ROUTES, so a bearer key already answered 403
  // (auth_key_scope) above. This closes #157 (AC-178): a signed-in non-operator
  // creator could previously read/mutate the F-3.6 allowlist.
  if (OPERATOR_ROUTES.has(name) && !isOperator(actorEmail, deps.operatorEmails ?? [])) {
    return json({ error: 'Operator access required', code: 'auth_operator_scope' }, 403);
  }
  // F-29.6 — inbound MAILBOX email is no longer an app webhook route: run402
  // creates a `reply_received` / `bounced` durable run via an EMAIL TRIGGER,
  // dispatched by `default` → `defineFunctionRuns` (see inboundEmail.ts).
  // signer-token: no session; each handler validates params.token itself.

  // ── DISPATCH ─────────────────────────────────────────────────────────────────
  switch (name) {
    // ── health (public) ──
    case 'health': {
      // #146 — ?deep=1 = readiness (bounded db + signing-mailbox probes, 503
      // with the failing check named). The BARE body stays liveness-only —
      // the forker-manifest verify.http pins it.
      if (url.searchParams.get('deep') === '1') {
        const r = await handleDeepHealth({ ...deps.healthChecks(), timeoutMs: 2_000 });
        return json(r.body, r.status);
      }
      const r = handleHealth();
      return json(r.body, r.status);
    }

    // ── F-28 test-account reset (public route; secret + pattern gate in-handler) ──
    case 'testResetUser': {
      const body = await readJsonBody(req);
      const r = await handleTestResetUser(
        { pool: deps.pool, resetSecret: deps.testResetSecret, identityPattern: deps.testResetPattern },
        {
          email: typeof body.email === 'string' ? body.email : '',
          secret: req.headers.get('x-test-reset-secret') ?? '',
        },
      );
      return json(r.body, r.status);
    }

    // ── auth (public pre-session; session for user/signout) ──
    case 'authMagicLink': {
      const r = await handleAuthMagicLink(telemetryBoundAuthCtx(deps, req), await readJsonBody(req));
      return json(r.body, r.status, r.setCookies);
    }
    case 'authToken': {
      const r = await handleAuthTokenExchange(telemetryBoundAuthCtx(deps, req), await readJsonBody(req));
      return json(r.body, r.status, r.setCookies);
    }
    case 'authCode': {
      // F-43.2 — the six digits finish sign-in in the tab that asked.
      const r = await handleAuthCode(telemetryBoundAuthCtx(deps, req), await readJsonBody(req));
      return json(r.body, r.status, r.setCookies);
    }
    // ── Google sign-in (F-41, DD-58..62) ──
    case 'authMethods': {
      return json(await deps.authMethods(), 200);
    }
    case 'googleStart': {
      const r = await handleGoogleStart(googleCtx(deps, req), await readJsonBody(req));
      return json(r.body, r.status, r.setCookies);
    }
    case 'googleExchange': {
      const r = await handleGoogleExchange(googleCtx(deps, req), await readJsonBody(req));
      return json(r.body, r.status, r.setCookies);
    }
    case 'googleLink': {
      const r = await handleGoogleLink(googleCtx(deps, req), { email: actorEmail!, sessionId: actorSessionId! });
      return json(r.body, r.status, r.setCookies);
    }
    case 'googleDisconnect': {
      const r = await handleGoogleDisconnect(googleCtx(deps, req), { email: actorEmail!, sessionId: actorSessionId! });
      return json(r.body, r.status, r.setCookies);
    }
    case 'authUser': {
      // F-41.4 — ?identities=1 opts into the linked-identity summary (73.5).
      const wantIdentities = new URL(req.url).searchParams.get('identities') === '1';
      const r = await handleAuthUser(deps.authCtx(), { email: actorEmail!, sessionId: actorSessionId! }, { identities: wantIdentities });
      return json(r.body, r.status, r.setCookies);
    }
    case 'authSignout': {
      const r = await handleAuthSignout(deps.authCtx(), { email: actorEmail!, sessionId: actorSessionId! });
      return json(r.body, r.status, r.setCookies);
    }

    // ── passkeys (WebAuthn proxied to run402 — F-18.1) ──
    // login/* is public (the ceremony is the auth; verify issues the session
    // cookie). register/list/delete are session-authed → the gate has already
    // resolved actorSessionId; the handler reads the run402 token off that row.
    case 'passkeyLoginOptions': {
      const r = await handlePasskeyLoginOptions(passkeyCtx(deps), await readJsonBody(req));
      return json(r.body, r.status, r.setCookies);
    }
    case 'passkeyLoginVerify': {
      const r = await handlePasskeyLoginVerify(passkeyCtx(deps), await readJsonBody(req));
      return json(r.body, r.status, r.setCookies);
    }
    case 'passkeyRegisterOptions': {
      const r = await handlePasskeyRegisterOptions(passkeyCtx(deps), actorSessionId!, await readJsonBody(req));
      return json(r.body, r.status);
    }
    case 'passkeyRegisterVerify': {
      const r = await handlePasskeyRegisterVerify(passkeyCtx(deps), actorSessionId!, await readJsonBody(req));
      return json(r.body, r.status);
    }
    case 'passkeyList': {
      const r = await handlePasskeyList(passkeyCtx(deps), actorSessionId!);
      return json(r.body, r.status);
    }
    case 'passkeyDelete': {
      const r = await handlePasskeyDelete(passkeyCtx(deps), actorSessionId!, params.id!);
      if (r.status === 204) return new Response(null, { status: 204 });
      return json(r.body, r.status);
    }

    // ── #129 — free create pre-validation (public; no charge, no create).
    // The pool powers the AC-144 spending-intent replay lookup (49.8). ──
    case 'createPreflight': {
      const body = await readJsonBody(req);
      // F-3.9 (DD-86) — the signer-domain check rides along; a caller without a
      // session is limited per source, and over the limit gets no check (the
      // preflight's own answer is unchanged).
      const sessioned = await hasSession(deps, req, cookies);
      let signerDomainCheck = deps.signerDomainCheck;
      if (signerDomainCheck && !sessioned && !domainCheckAllowed(deps, req)) {
        signerDomainCheck = undefined;
      }
      // #40 DD-91 — the pdf_url size probe, limited for callers without a session.
      const wantsProbe = typeof (body as Record<string, unknown> | null)?.['pdf_url'] === 'string';
      const probePdfUrlSize =
        deps.probePdfUrlSize && wantsProbe && (sessioned || pdfUrlProbeAllowed(deps, req)) ? deps.probePdfUrlSize : undefined;
      const r = await handleCreatePreflight(body as Record<string, unknown>, deps.pool, {
        signerDomainCheck,
        ...(probePdfUrlSize ? { probePdfUrlSize } : {}),
        ...(deps.recordCeilingBytes ? { bundleSizeCeilingBytes: deps.recordCeilingBytes } : {}),
      });
      return json(r.body, r.status);
    }

    // ── F-3.9 (DD-87) — the editor's live per-domain heads-up (public) ──
    case 'signerDomainCheck': {
      const domain = normalizeDomain(url.searchParams.get('domain'));
      let answer: { warnings: string[]; provider?: string } = { warnings: [] };
      // A non-domain is answered with no lookup and spends no allowance.
      if (domain && deps.checkDomain && domainCheckAllowed(deps, req)) {
        const r = await deps.checkDomain(domain);
        // #176: `provider` only when the `dkim_may_be_off` warning names one.
        answer = r.provider ? { warnings: r.warnings, provider: r.provider } : { warnings: r.warnings };
      }
      return new Response(JSON.stringify(answer), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }

    // ── F-40 — the pending send: the draft that outlives the composing tab ──
    // The first three are reachable without a session by design (the visitor
    // holding a draft does not have one yet); every bound is inside the handler.
    // ── #40 DD-93 — the record page: status, confirmation, download ──
    case 'recordStatus':
    case 'recordConfirm':
    case 'recordConfirmCode':
    case 'recordDownload':
    case 'recordConfirmLink': {
      const ra = deps.recordAccess;
      if (!ra) return json({ error: 'Not found', code: 'not_found' }, 404);
      const token = params.token ?? '';
      if (name === 'recordStatus') {
        const r = await recordStatus(ra, token);
        return json(r.body, r.status);
      }
      if (name === 'recordConfirm') {
        const browser = cookies[DL_CHALLENGE_COOKIE] || randomBytes(32).toString('base64url');
        const r = await requestConfirmation(ra, token, browser);
        return json(r.body, r.status, [recordCookie(deps, DL_CHALLENGE_COOKIE, browser, Math.floor(CODE_TTL_MS / 1000))]);
      }
      if (name === 'recordConfirmCode' || name === 'recordConfirmLink') {
        const r =
          name === 'recordConfirmCode'
            ? await confirmCode(ra, token, String(((await readJsonBody(req)) as { code?: unknown }).code ?? ''), cookies[DL_CHALLENGE_COOKIE] ?? '')
            : await confirmByLink(ra, token);
        const set = r.proofToken ? [recordCookie(deps, DL_PROOF_COOKIE, r.proofToken, Math.floor(ra.proofTtlMs / 1000))] : undefined;
        return json(r.body, r.status, set);
      }
      const session = await resolveSession(deps.pool, deps.sessionConfig, cookies);
      const r = await recordDownload(ra, token, cookies[DL_PROOF_COOKIE] ?? null, session?.email ?? null);
      return json(r.body, r.status);
    }

    // ── #40 DD-90 — the editor's encrypted large-document upload ──
    case 'openUpload':
    case 'completeUpload': {
      const uploads = deps.editorUploads;
      if (!uploads) return json({ error: 'Not found', code: 'not_found' }, 404);
      const owner = await uploadOwner(deps, req, cookies);
      if (owner instanceof Response) return owner;
      const r =
        name === 'openUpload'
          ? await openUpload(uploads, owner, (await readJsonBody(req)) as { size?: unknown })
          : await completeUpload(uploads, owner, params.id!);
      return json(r.body, r.status);
    }
    case 'createPendingSend': {
      const body = await readJsonBody(req);
      // F-41.6 — `ceremony: true` is the Google-gate write: same validation, no
      // address (the ceremony's claim binds one, DD-59).
      const r =
        (body as { ceremony?: unknown }).ceremony === true
          ? await handleCreateCeremonyPendingSend(
              pendingSendCtx(deps, req.headers.get('x-forwarded-for')),
              body as Record<string, unknown>,
            )
          : await handleCreatePendingSend(pendingSendCtx(deps), body as Record<string, unknown>);
      return json(r.body, r.status);
    }
    case 'getPendingSend': {
      const r = await handleGetPendingSend(pendingSendCtx(deps), params.id!);
      return json(r.body, r.status);
    }
    case 'patchPendingSend': {
      const body = await readJsonBody(req);
      const r = await handlePatchPendingSend(pendingSendCtx(deps), params.id!, body as Record<string, unknown>);
      return json(r.body, r.status);
    }
    case 'claimPendingSend': {
      const r = await handleClaimPendingSend(pendingSendCtx(deps), params.id!, actorEmail!);
      return json(r.body, r.status);
    }

    // ── F-30.2 — the x402 always-priced create (public: payment IS the auth) ──
    case 'x402CreateEnvelope': {
      // Fork-inert: without operator x402 config the path (reached through the
      // /v1/* catch-all on unpriced deployments) answers a clean coded 404.
      if (!deps.x402) {
        return json({ error: 'x402 payments are not enabled on this instance', code: 'payment_x402_not_enabled' }, 404);
      }
      const cfg = deps.x402;
      // The gateway-settled context (platform-owned headers; clients stripped
      // at the gateway). No session/key/CSRF is consulted on this route.
      const payment = deps.readPaymentContext ? deps.readPaymentContext(req) : null;
      const body = await readJsonBody(req);
      // The paid create ALWAYS runs credit-backed at the route's price (DD-29):
      // the settled payment credits the ledger, the create debits it — even on
      // a fork whose global billing mode is unset.
      const seams = defaultX402Seams(
        deps.pool,
        cfg,
        (creatorEmail) => ({
          ...deps.apiContext(creatorEmail),
          senderGate: buildHostedSenderGate(deps.pool, cfg.priceUsdMicros),
        }),
        undefined, // default createFn
        deps.emitAppEvent, // F-36.5 credit_purchase (x402 rail)
        deps.internalGate, // F-36.6 — internal purchaser never emits
      );
      // #128 — run402 paid-function idempotency: honor a caller-supplied key.
      // Prefer the platform-forwarded, gateway-trusted `x-run402-idempotency-key`
      // (set by run402 when it starts propagating it on billed routes); fall back
      // to a plain `idempotency-key` the gateway passes through today. Absent →
      // the handler keys on the settled payment_id.
      const idemKey =
        req.headers.get('x-run402-idempotency-key') ?? req.headers.get('idempotency-key');
      const r = await handleX402CreateEnvelope(cfg, payment, seams, body as Record<string, unknown>, idemKey);
      return json(r.body, r.status);
    }

    // ── envelopes (creator, session) ──
    case 'createEnvelope': {
      const body = await readJsonBody(req);
      // F-30.3 / AC-136 — an Idempotency-Key header makes the create replay-safe:
      // a retried create returns the SAME envelope with exactly one debit. No
      // header → unchanged. The payload identity is the stable serialization of
      // the parsed body (a genuine agent retry resends identical JSON).
      const r = await withCreateIdempotency(
        { pool: deps.pool },
        actorEmail!,
        req.headers.get('idempotency-key'),
        JSON.stringify(body),
        async () => {
          const inner = await handleCreateEnvelope(deps.apiContext(actorEmail!), body as never);
          return { status: inner.status, body: inner.body };
        },
      );
      return json(r.body, r.status);
    }
    case 'getEnvelope': {
      // Creator-scoped: handleGetEnvelope 404s if the envelope's sender_email is
      // not the authed actor (no IDOR — the signer roster is PII).
      const r = await handleGetEnvelope({ pool: deps.pool, baseUrl: deps.baseUrl }, params.id!, actorEmail!);
      return json(r.body, r.status);
    }
    case 'remindEnvelope': {
      const r = await handleRemind(deps.reminderSendCtx(), params.id!, actorEmail!);
      return json(r.body, r.status);
    }
    case 'voidEnvelope': {
      // F-002: pass the FULL apiContext (which carries senderGate when hosted
      // billing is active) so the refund block runs — a hand-built ctx dropped
      // senderGate, making refundCredit dead code (every void returned refunded:false).
      const r = await handleVoidEnvelope(deps.apiContext(actorEmail!), params.id!, actorEmail!);
      return json(r.body, r.status);
    }
    // ── recipient editing until seal (F-23) + manual seal (F-24) ──
    case 'addSigner': {
      const body = await readJsonBody(req);
      const r = await handleAddSigner(signerEditCtx(deps), params.id!, actorEmail!, body as never);
      return json(r.body, r.status);
    }
    case 'editSigner': {
      // The signer being edited is identified by ?email= (an address is messy in a
      // path); the new name/org/message (+ optional new_email) come in the body.
      const body = await readJsonBody(req);
      const r = await handleEditSigner(signerEditCtx(deps), params.id!, actorEmail!, url.searchParams.get('email') ?? '', body as never);
      return json(r.body, r.status);
    }
    case 'deleteSigner': {
      const r = await handleDeleteSigner(signerEditCtx(deps), params.id!, actorEmail!, url.searchParams.get('email') ?? '');
      return json(r.body, r.status);
    }
    case 'sealEnvelope': {
      const r = await handleSealEnvelope(deps.pool, params.id!, actorEmail!, deps.distributeDeps());
      return json(r.body, r.status);
    }
    case 'ownerPdf': {
      const result = await handleGetEnvelopePdfForOwner(
        {
          getEnvelope: async (id) => {
            const e = await getEnvelope(deps.pool, id);
            if (!e) return null;
            return {
              id: e.id,
              sender_email: e.sender_email,
              document_name: e.document_name,
              document_hash: e.document_hash,
              status: e.status,
              pdf_storage_key: e.pdf_storage_key,
              pdf_deleted_at: e.pdf_deleted_at ? e.pdf_deleted_at.toISOString() : null,
              completed_at: e.completed_at ? e.completed_at.toISOString() : null,
            };
          },
          getPdfBlob: (key) => deps.getPdf(key), // #40 DD-89: the seam
          signedDownload: (key, ttl) => deps.blobStore.signedDownload(key, ttl), // #40 DD-95
        },
        params.id!,
        actorEmail,
      );
      // #40 DD-95: a large document comes back as a signed URL + key (JSON).
      if (result.ok) return result.download ? json({ ...result.download, filename: result.filename }, 200) : pdf(result.bytes!);
      // The taxonomy `code` (F-30.3) rides along from the handler's result.
      const errBody = { code: result.code, error: result.error };
      return json(result.context ? { ...errBody, ...result.context } : errBody, result.status);
    }
    case 'listDocuments': {
      const r = await handleListDocuments({ pool: deps.pool }, actorEmail!);
      return json(r.body, r.status);
    }
    case 'listEnvelopes': {
      // Creator-scoped: lists the AUTHED creator's envelopes (getEnvelopesBySender on
      // actorEmail) — no email param is read, so there is no IDOR. Drives the MCP
      // `list_envelopes` tool (was 404ing against a non-existent /v1/envelopes).
      const r = await handleListEnvelopes({ pool: deps.pool }, actorEmail!);
      return json(r.body, r.status);
    }

    // ── signer (no account — per-signer token; the handler validates it) ──
    case 'signInfo': {
      const r = await handleSignerInfo(deps.signerCtx(), params.id!, params.token!);
      return json(r.body, r.status);
    }
    case 'signerPdf': {
      const r = await handleSignerPdf(deps.signerCtx(), params.id!, params.token!);
      if (r.status === 200 && r.download) return json(r.download, 200); // #40 DD-95
      if (r.status === 200 && r.bytes) return pdf(r.bytes);
      return json(r.body ?? { error: 'Document not available', code: 'not_found' }, r.status);
    }

    // ── verifier support: key-archive lookup proxy (public; F-10.8) ──
    // Forwards the web verifier's PUBLIC (domain, selector) DKIM-key lookup to
    // archive.prove.email server-side (the archive has no CORS, so the browser
    // can't call it directly). Additive — never gates the client-side verdict.
    case 'keyArchive': {
      // F-10.8a (#102): the proxy remembers found answers (DD-84); `fresh=1` is the
      // web verifier's ask-again when a remembered answer lacks the bundle's key (DD-85).
      const r = await handleKeyArchiveLookup(
        { cache: { store: createSqlKeyArchiveStore(deps.pool), max: deps.keyArchiveCacheMax } },
        url.searchParams.get('domain'),
        url.searchParams.get('selector'),
        { fresh: url.searchParams.get('fresh') === '1' },
      );
      return json(r.body, r.status);
    }

    // ── telemetry summary (session + operator gate; F-38.6) ──
    case 'telemetrySummary': {
      // Rail disabled (fork default): no data and no telemetry reads — the
      // summary answers with the explicit empty shape (AC-221).
      if (!deps.telemetry) {
        return json(
          { enabled: false, window_days: 0, steps: [], by_source: {}, by_country: {}, by_campaign: {}, by_device: {}, by_source_device: {}, home_clicks: {} },
          200,
        );
      }
      const daysRaw = Number(url.searchParams.get('days') ?? '7');
      const days = Number.isFinite(daysRaw) ? Math.min(90, Math.max(1, Math.trunc(daysRaw))) : 7;
      const summary = await summarizeTelemetry(deps.telemetry.pool, { windowDays: days });
      return json({ enabled: true, ...summary }, 200);
    }

    // ── telemetry collection (public; F-38 / DD-50) ──
    case 'telemetryCollect': {
      // Always silent success — collection never surfaces an error to a
      // visitor, whether the rail is disabled (fork default), the body is
      // junk, the source is rate-limited, or the store is down.
      await handleTelemetryCollect(deps.telemetry, {
        body: await readJsonBody(req),
        headers: req.headers,
        // The gateway stamps the client address on x-forwarded-for; held in
        // memory for rate-limiting only, never written (F-38.7).
        sourceAddr: req.headers.get('x-forwarded-for'),
      });
      return new Response(null, { status: 204 });
    }

    // ── admin allowlist (session; operator-gated in the handler) ──
    case 'listAllowedSenders': {
      const r = await handleListAllowedSenders(deps.adminCtx(actorEmail!));
      return json(r.body, r.status);
    }
    case 'listArchiveConfirmations': {
      // F-33.3 / AC-180 — operator-only reconciliation view (gated above).
      const r = await handleListArchiveConfirmations(deps.adminCtx(actorEmail!), url.searchParams.get('exclude_internal'));
      return json(r.body, r.status);
    }
    case 'adminOverview': {
      // F-34.2 / AC-183 — operator console Overview KPIs (gated above).
      const r = await handleGetOverview(deps.adminCtx(actorEmail!), url.searchParams.get('window'), url.searchParams.get('exclude_internal'));
      return json(r.body, r.status);
    }
    case 'adminAccounts': {
      // F-34.3 / AC-184-185 — operator console Accounts page (gated above).
      const r = await handleGetAccounts(deps.adminCtx(actorEmail!), url.searchParams.get('window'), url.searchParams.get('exclude_internal'));
      return json(r.body, r.status);
    }
    case 'adminEnvelopes': {
      // F-34.4 / AC-186 — operator console Envelopes funnel (gated above).
      const r = await handleGetEnvelopes(deps.adminCtx(actorEmail!), url.searchParams.get('window'), url.searchParams.get('exclude_internal'));
      return json(r.body, r.status);
    }
    case 'adminSignals': {
      // F-34.5 / AC-187 — operator console deliverability + agent-adoption signals (gated above).
      const r = await handleGetSignals(deps.adminCtx(actorEmail!), url.searchParams.get('window'), url.searchParams.get('exclude_internal'));
      return json(r.body, r.status);
    }
    case 'adminLedger': {
      // F-34.6 / AC-201 — the money-KPI drill-down: ledger rows behind one Overview tile.
      const r = await handleGetLedger(
        deps.adminCtx(actorEmail!),
        url.searchParams.get('window'),
        url.searchParams.get('exclude_internal'),
        url.searchParams.get('group'),
      );
      return json(r.body, r.status);
    }
    case 'adminActive': {
      // F-34.8 / AC-203 — the Active tile's drill-down (gated above).
      const r = await handleGetActiveIdentities(
        deps.adminCtx(actorEmail!),
        url.searchParams.get('window'),
        url.searchParams.get('exclude_internal'),
      );
      return json(r.body, r.status);
    }
    case 'adminSignalRows': {
      // F-34.8 / AC-203 — the Signals-tab drill-downs (gated above).
      const r = await handleGetSignalRows(
        deps.adminCtx(actorEmail!),
        url.searchParams.get('window'),
        url.searchParams.get('exclude_internal'),
        url.searchParams.get('group'),
      );
      return json(r.body, r.status);
    }
    case 'addAllowedSender': {
      const body = (await readJsonBody(req)) as unknown as AddAllowedSenderRequest;
      const r = await handleAddAllowedSender(deps.adminCtx(actorEmail!), body);
      return json(r.body, r.status);
    }
    case 'removeAllowedSender': {
      // The route carries the allowlist row id; identity_type + identity come from
      // the query string (the SPA passes them alongside the row id).
      const identityType = url.searchParams.get('identity_type') ?? '';
      const identity = url.searchParams.get('identity') ?? params.id!;
      const r = await handleRemoveAllowedSender(
        deps.adminCtx(actorEmail!),
        identityType as never,
        identity,
      );
      return json(r.body, r.status);
    }

    // ── F-30.1 creator API keys (session-ONLY; fenced out of BEARER_ROUTES) ──
    case 'mintApiKey': {
      const r = await handleMintApiKey({ pool: deps.pool }, actorEmail!, await readJsonBody(req));
      return json(r.body, r.status);
    }
    case 'listApiKeys': {
      const r = await handleListApiKeys({ pool: deps.pool }, actorEmail!);
      return json(r.body, r.status);
    }
    case 'revokeApiKey': {
      const r = await handleRevokeApiKey({ pool: deps.pool }, actorEmail!, params.id!);
      return json(r.body, r.status);
    }

    default:
      // Unreachable: every route in API_ROUTES has a case above. A new route
      // without a handler lands here as a hard 500 (caught in dev/tests).
      return json({ error: `No handler for route ${name}`, code: 'internal_error' }, 500);
  }
}

// ── the deployed-function entry ──────────────────────────────────────────────
// The real run402 runtime (adminDb + SDK client) is built ONCE in runtime.ts
// (the only allowed runtime import of @run402/*). The structural seams keep the
// rest of src/ free of those packages; a unit test of handleRequest never loads
// them.

let _deps: RequestDeps | null = null;

/** True when an invocation body is a run402 durable-run envelope (F-29). run402
 *  invokes this same function with `{ trigger: "function_run", … }` when a run
 *  fires; everything else is a routed HTTP request. A local structural check (no
 *  `@run402/*` import) keeps `handleRequest` unit-testable. */
function isFunctionRunBody(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && (body as { trigger?: unknown }).trigger === 'function_run';
}

export default async function (req: Request): Promise<Response> {
  if (!_deps) {
    _deps = await getRuntimeDeps();
  }
  // F-29 — a durable run arrives as a POST whose body is the run envelope. Peek a
  // clone (leaving `req` intact for the HTTP path) and, if it's a run, dispatch to
  // the run handlers instead of the router.
  if (req.method.toUpperCase() === 'POST') {
    let body: unknown = null;
    try {
      body = await req.clone().json();
    } catch {
      /* not a JSON body — a routed HTTP request; fall through */
    }
    if (isFunctionRunBody(body)) {
      const dispatch = await getRunDispatcher(_deps);
      return dispatch(body);
    }
  }
  return handleRequest(req, _deps);
}
