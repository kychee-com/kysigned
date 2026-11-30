/**
 * config — production wiring for the run402-function entry (14.5).
 *
 * `buildAppDeps(env)` reads the function's environment and constructs the real
 * prod deps the routed-HTTP entry (`api.ts`) and the cron functions (`crons.ts`)
 * consume: the run402 SDK email client, the HTTP DB pool over `adminDb().sql`,
 * the session config, the PDF blob seams, and the per-request ctx factories.
 *
 * ── run402 surface is STRUCTURALLY typed here ──────────────────────────────
 * The rest of `src/` already structural-types run402 (`run402Db.ts`,
 * `run402Email.ts`) so the library code carries no direct `@run402/*` import.
 * `@run402/sdk` is a DECLARED dependency (published to npm — the public run402
 * service — so a forker's `npm install` and the operator deploy both resolve it
 * cleanly, no sibling-repo checkout; it is bundled into the deployed function).
 * `@run402/functions` stays a runtime-provided external — the run402 platform
 * injects it into the deployed function (`external` in the deploy bundle, never
 * installed), with ambient types in `src/types/run402-runtime.d.ts`. So this
 * module declares the tiny surface it uses
 * (`adminDb().sql`, the SDK `Run402` client's `.email`) as structural types and
 * accepts them through an injected `Run402Runtime`. The function-entry's
 * `export default` provides the real runtime (see `api.ts` / `crons.ts`), which
 * `import`s `@run402/functions` + `@run402/sdk` — the only place runtime imports
 * of those packages are allowed, alongside `scripts/`.
 *
 * The credit gate is CONFIG-GATED (F-13 `[service]`). A forker leaves
 * `KYSIGNED_BILLING` unset → the credit seam stays unwired → creation is gated
 * by the F-3.6 allowlist (no service-to-user payment). kysigned.com (operator
 * #1) sets `KYSIGNED_BILLING=hosted` → `buildAppDeps` wires the `createGate`
 * credit seam to the local ledger (`userCredits`), so `POST /v1/envelope`
 * enforces the 402-on-insufficient-credit (AC-5) and debits one flat credit on
 * success (AC-33). The payment-provider TOP-UP that funds the ledger (checkout +
 * webhook keys) is the private `[service]` activation — not in this forkable wiring.
 */
import {
  createSignerDomainChecker,
  createNodeResolver,
  checkOneDomainResult,
  type SignerDomainChecker,
  type DomainCheckResult,
} from '../api/signerDomainCheck.js';
import type { TelemetryLimiter } from '../api/telemetry.js';
import type { DbPool } from '../db/pool.js';
import type { EmailProvider } from '../email/types.js';
import type { ApiContext } from '../api/envelope.js';
import type { AuthHandlerCtx } from '../api/auth/authHandlers.js';
import { createMethodsResolver, type AuthMethods } from '../api/auth/authMethods.js';
import type { AdminContext } from '../api/admin.js';
import type { SignerApiCtx } from '../api/signerApi.js';
import type { SessionConfig } from '../api/auth/session.js';
import type { Envelope, EnvelopeSigner } from '../db/types.js';
import type { PreparedBundle } from '../api/distributeBundle.js';
import type { InboundEmailCtx } from '../api/signing/inboundEmail.js';
import type { DistributeBundleDeps } from '../api/distributeBundle.js';
import type { ReminderSendCtx } from '../api/envelope.js';
import type { ExpirationStorage } from '../api/envelope.js';
import type { TimestampProvider } from '../timestamp/contract.js';
import type { CreateRun } from './runs.js';
import type { X402Config } from '../api/x402Create.js';
import type { RoutedHttpPaymentContextV1 } from '@run402/functions';
import { resolveKeyArchiveCacheMax } from '../db/keyArchiveCache.js';

import { Buffer } from 'node:buffer';
import { createHttpDbPool, type Run402AdminDb } from '../integrations/run402Db.js';
import {
  createRunEmailProvider,
  createFetchRawMime,
  defaultMailboxForFrom,
  type Run402EmailClient,
} from '../integrations/run402Email.js';
import { getPdfBlob, storePdfBlob, deletePdfBlob } from '../db/pdfBlobs.js';
import { createEncryptedStore, type AssetsPort, type EncryptedStore } from '../db/encryptedStore.js';
import { createSizedBlobStore, SIZED_BLOB_THRESHOLD_BYTES, type SizedBlobStore } from '../pdf/sizedBlobStore.js';
import { probePdfUrlSize } from '../api/pdfUrlSizeProbe.js';
import { SIZE_GUARD_DEFAULTS } from '../api/sizeGuard.js';
import {
  storeLinkedRecord,
  sentLinkEmails,
  mintRecordLink,
  markRecordLinkSent,
  expireLinkedRecord,
  sweepExpiredRecords,
  deleteLinkedRecordsForAccount,
} from '../db/linkedRecords.js';
import type { LinkDelivery } from '../api/distributeBundle.js';
import type { DeletionStorage } from '../api/accountDeletion.js';
import type { RecordAccessCtx } from '../api/recordAccess.js';
import { createSqlRecordAccessStore } from '../db/recordAccessStore.js';
import { consumeUpload, EDITOR_UPLOAD_WINDOW_MS, type EditorUploadsCtx } from '../api/editorUploads.js';
import { getSignatureArtifact } from '../db/signatureArtifacts.js';
import { resolveSenderGate } from '../api/billingGate.js';
import { DEFAULT_ENVELOPE_COST_USD_MICROS } from '../api/createGate.js';
import { createDefaultTimestampAssemblyDeps } from '../api/signing/timestampProviders.js';
import { evaluateStatementGate } from '../api/statementGate.js';
import { createOtsProvider } from '../timestamp/ots/provider.js';
import { assembleBundle } from '../bundle/assembleBundle.js';
import { resolveDocumentKey } from '../pdf/documentKey.js';
import type { BundleSignerInput } from '../bundle/types.js';
import { emitAppEvent, type EmitAppEvent, type RuntimeEventEmitter } from '../integrations/appEvents.js';
import { createInternalSubjectGate, type InternalSubjectGate } from '../integrations/internalSubject.js';
import { createTelemetryLimiter, type TelemetryCollectCtx } from '../api/telemetry.js';
import { insertTelemetryEvents } from '../db/telemetryEvents.js';

// ── The run402 runtime surface (structural) ────────────────────────────────
// The deployed-function entry injects the real `@run402/functions` adminDb()
// + a real `@run402/sdk` `Run402` client. Both are captured structurally so this
// module — and everything it imports — stays free of the run402 packages.

/** The `@run402/sdk` `Run402` client, narrowed to the namespaces kysigned uses. */
export type Run402SdkClient = Run402EmailClient;

/** Everything the function entry hands `buildAppDeps` from the real runtime. */
export interface Run402Runtime {
  /**
   * #40 DD-88 — run402 file storage (`assets` from `@run402/functions`). Absent on a
   * fork without it: every document then stays in the `pdf_blobs` table.
   */
  assets?: AssetsPort;
  /** `adminDb()` from `@run402/functions` (service_role HTTP SQL). */
  adminDb: Run402AdminDb;
  /** A constructed `@run402/sdk` `Run402` client (its `.email` is used). */
  sdk: Run402SdkClient;
  /**
   * F-29 — create a run402 durable function run over `@run402/functions`'
   * `functions.runs.create('kysigned-api', …)`. The entry builds this (it needs
   * the runtime package + an active run402 context); the pure layer only calls it.
   */
  createRun: CreateRun;
  /**
   * F-30.2 — `getRoutedPaymentContext` from `@run402/functions`: parse the
   * gateway-settled tenant x402 payment context off a routed request (the
   * platform-owned `x-run402-payment-*` headers; clients cannot supply them —
   * the gateway strips inbound `x-run402-*`). Optional: absent on runtimes
   * predating tenant x402.
   */
  readPaymentContext?: (req: Request) => RoutedHttpPaymentContextV1 | null;
  /**
   * F-36 — `events.emit` from the platform-injected `@run402/functions`
   * (3.9.0+): write a business fact into the project's event feed. Optional:
   * absent on a runtime predating the events surface — the appEvents seam
   * degrades to a logged no-op (DD-43).
   */
  emitEvent?: RuntimeEventEmitter;
}

// ── Env ────────────────────────────────────────────────────────────────────

/** The function environment kysigned reads. Documented for the deploy. */
export interface AppEnv {
  /** run402 API base. Default `https://api.run402.com`. */
  RUN402_API_BASE?: string;
  /** run402 API base generated by app-aware `run402 up`. */
  RUN402_API_BASE_URL?: string;
  /** run402 project id (required at runtime for email send / raw fetch). */
  RUN402_PROJECT_ID?: string;
  /** run402 service key (service_role) — used by the SDK client the entry builds. */
  RUN402_SERVICE_KEY?: string;
  /** run402 project anon key — required for the server-side token refresh (F-18.1). */
  RUN402_ANON_KEY?: string;
  /** Public app/SPA origin, e.g. `https://kysigned.com`. */
  KYSIGNED_BASE_URL?: string;
  /** Public app/SPA origin generated by app-aware `run402 up`. */
  RUN402_PUBLIC_ORIGIN?: string;
  /** Operator apex for From/links, e.g. `kysigned.com`. */
  KYSIGNED_OPERATOR_DOMAIN?: string;
  /** Exact signing mailbox address. Defaults to forward-to-sign@<operatorDomain>. */
  KYSIGNED_SIGNING_EMAIL?: string;
  /** Optional cookie Domain (e.g. `.kysigned.com`); omit for a host-only cookie. */
  KYSIGNED_COOKIE_DOMAIN?: string;
  /** Optional comma-list of creator emails allowed to create envelopes (F-3.6). */
  KYSIGNED_ALLOWED_CREATORS?: string;
  /** Optional comma-list of login-email domains allowed internal-test envelopes (F-3.7). */
  KYSIGNED_INTERNAL_TEST_DOMAINS?: string;
  /** F-33.1 `[both]` — optional comma-list of operator emails (the `/admin` operator surface). Empty/unset = fail-closed (no operators). */
  KYSIGNED_OPERATOR_EMAILS?: string;
  /** F-35 `[both]` — optional comma-list of operator/test identity rules the console excludes when "exclude internal" is on (exact email / `@domain` / `prefix*@domain`). Empty/unset = exclude nothing beyond internal_test envelopes. kysigned.com's list is `[service]` config. */
  KYSIGNED_INTERNAL_IDENTITIES?: string;
  /**
   * Our signing mailbox id (the `forward-to-sign` mailbox). run402 MAILBOX
   * webhooks are UNSIGNED, so the inbound webhook authenticates by the payload
   * `mailbox_id` matching this (F-6.9) + the reconciler's service-key-scoped
   * raw-MIME re-fetch. Optional — unset accepts any mailbox.
   */
  KYSIGNED_SIGNING_MAILBOX_ID?: string;
  /** Generated `forward-to-sign` mailbox id from app-aware `run402 up`. */
  RUN402_MAILBOX_FORWARD_TO_SIGN_ID?: string;
  /** Generated `forward-to-sign` mailbox address from app-aware `run402 up`. */
  RUN402_MAILBOX_FORWARD_TO_SIGN_ADDRESS?: string;
  /** Core mailbox id used for notification-class mail (`notifications@...`). */
  KYSIGNED_NOTIFICATION_MAILBOX_ID?: string;
  /** Generated `notifications` mailbox id from app-aware `run402 up`. */
  RUN402_MAILBOX_NOTIFICATIONS_ID?: string;
  /** Generated `notifications` mailbox address from app-aware `run402 up`. */
  RUN402_MAILBOX_NOTIFICATIONS_ADDRESS?: string;
  /**
   * F-13 `[service]` billing mode. `hosted` (kysigned.com / operator #1) wires the
   * createGate credit seam to the local ledger → creation enforces the 402 (AC-5)
   * + debits one flat credit (AC-33). Unset/`allowlist` (forker default) leaves
   * the seam unwired — creation is gated by the F-3.6 allowlist only.
   */
  KYSIGNED_BILLING?: string;
  /** Flat per-envelope cost override (USD micros). Default 250_000 = $0.25 (F-13.1). */
  KYSIGNED_ENVELOPE_COST_USD_MICROS?: string;
  /**
   * F-30.2 `[service]` — the x402 create route's fixed price (USD micros).
   * Presence (a positive integer) ENABLES the dedicated always-priced create
   * (`POST /v1/x402/envelope`); a forker leaves it unset → the route answers
   * `payment_x402_not_enabled` (fork-inert, F-13 posture). Must equal the
   * priced-route `pricing.amount_usd_micros` the operator deploy declares.
   */
  KYSIGNED_X402_PRICE_USD_MICROS?: string;
  /**
   * F-30.2 `[service]` — optional expected payout wallet. When set, a settled
   * context whose `payTo` differs fails closed (`payment_x402_mismatch`) —
   * belt-and-suspenders against payout drift.
   */
  KYSIGNED_X402_PAY_TO?: string;
  /**
   * F-6.2a — `'true'` enforces the SPF/DMARC anti-spoof REJECTION on a hard FAIL.
   * Default (unset) = record-only: the SES verdicts are still persisted (AC-62),
   * but a FAIL never blocks signing (DKIM stays the primary gate).
   */
  KYSIGNED_ENFORCE_SENDER_AUTH?: string;
  /** F-32.10 — the bounded statement wait's bound in hours (default 24). */
  KYSIGNED_STATEMENT_WAIT_HOURS?: string;
  /**
   * F-13.4 `[service]` — new-account trial credit, in ENVELOPE CREDITS. kysigned.com
   * sets `4` (= $1.00 = 4 envelopes), so a new account opens funded and can sign
   * without a credit card. Unset/`0` (the forker default) disables the grant. The
   * grant fires once at the first magic-link-confirmed sign-in (F-18.4) and is
   * deduped per normalized inbox + idempotent (signupGrant.ts).
   */
  KYSIGNED_SIGNUP_GRANT_CREDITS?: string;
  /**
   * F-16.6 / AC-97 — the trial-credit abuse-monitor alert threshold: grants per
   * 24h above which the daily monitor cron emails the operator (info@). Default
   * 100/day. 0 disables alerting (the metric is still logged). Tune as legit
   * signup volume grows.
   */
  KYSIGNED_SIGNUP_GRANT_ALERT_PER_DAY?: string;
  /**
   * F-37 — enables the paid-acquisition attribution rail server-side (`1`/`true`):
   * the magic-link rider is persisted as a pending capture and bound once at
   * account establishment. Unset (the forker default) ignores the rider
   * entirely — a fresh fork captures nothing anywhere. Pairs with the SPA's
   * `captureGclid` operator-config flag.
   */
  KYSIGNED_CAPTURE_GCLID?: string;
  /**
   * F-38 — enables the pre-signin funnel telemetry rail server-side
   * (`1`/`true`): the public collection endpoint stores normalized,
   * identifier-free records and the operator summary serves them. Unset (the
   * forker default) the endpoint accepts-and-drops with zero database work
   * and the summary exposes nothing. Pairs with the SPA's `telemetry`
   * operator-config flag and the static-page snippet stamp (both `[service]`).
   */
  KYSIGNED_TELEMETRY?: string;
  /**
   * F-37 — the `[service]` function that handles `ads_conversion_upload`
   * durable runs (kysigned.com: `kysigned-billing`). Unset (the forker
   * default): no conversion is ever enqueued. The public repo carries no
   * Google Ads code — only this enqueue target name, as operator config.
   */
  KYSIGNED_ADS_UPLOAD_FUNCTION?: string;
  /**
   * Creator session lifetime in DAYS (F-18.1). kysigned.com sets 30 (matched to
   * the upstream run402 refresh-token TTL — the hard ceiling, beyond which the
   * server-side refresh fails and the session ends regardless). Unset → the
   * session.ts library default (a forker tunes it here). Codified concrete so the
   * value can't silently drift.
   */
  KYSIGNED_SESSION_TTL_DAYS?: string;
  /**
   * F-19 / AC-39 — the `List-Unsubscribe` mailto on outbound email. kysigned.com
   * sets `legal@kychee.com`; a forker leaving it unset gets `legal@<operatorDomain>`,
   * so no Kychee address is baked into the forkable template's mail.
   */
  KYSIGNED_UNSUBSCRIBE_MAILTO?: string;
  /**
   * F-32.7 / F-16.6 — where operator alert emails (the archive-reconciliation
   * sweep, the trial-credit abuse monitor) are delivered. The in-project
   * mailboxes are store-only (nothing forwards externally), so an operator who
   * wants alerts pushed to a real inbox sets this to an external address; unset
   * (the forker default) falls back to `info@<operatorDomain>`. Interim channel
   * until a proper alerts mechanism exists (#149).
   */
  KYSIGNED_OPERATOR_ALERT_EMAIL?: string;
  /**
   * F-9.9 / AC-124 — the delivery-confirmation backstop window, in HOURS. When a
   * signing-request send fails with an ambiguous/unclassifiable error, a deferred run
   * fires after this window; if the signer is still pending (neither delivered nor
   * signed), it is marked undeliverable and the creator notified. Default 24; a
   * non-positive / invalid value falls back to 24.
   */
  KYSIGNED_DELIVERY_BACKSTOP_HOURS?: string;
  /**
   * F-28 `[service]` — test-only account-reset secret. When BOTH this and
   * KYSIGNED_TEST_RESET_PATTERN are set, `POST /v1/test/reset-user` (this value in
   * the `x-test-reset-secret` header) purges a pattern-matched test identity so a
   * fresh trial grant can re-fire. Unset (the default, incl. every forker) → the
   * route 404s. NEVER set on a deployment holding real users you can't pattern-fence.
   */
  KYSIGNED_TEST_RESET_SECRET?: string;
  /**
   * F-28 `[service]` — a JS RegExp (tested against the trim+lowercased email) that
   * fences WHICH identities the reset endpoint may purge. Unset → refuse every
   * identity (fail-closed) even with the secret set. e.g. `^redteam.*@kysigned\.com$`.
   */
  KYSIGNED_TEST_RESET_PATTERN?: string;
  /** F-10.8a `[both]` (#102) — the most `(domain, selector)` answers the key-archive proxy remembers; a positive whole number, anything else (or unset) = 10000. */
  KYSIGNED_KEY_ARCHIVE_CACHE_MAX?: string;
  /** #40 F-3.5 — the record ceiling in bytes (a positive integer); absent = 50 MiB. */
  KYSIGNED_RECORD_CEILING_BYTES?: string;
  /** #40 F-3.5a — a shorter editor-upload window (seconds) for internal-test accounts (F-3.7). */
  KYSIGNED_TEST_UPLOAD_WINDOW_SECONDS?: string;
  /** #40 F-9.10 — a shorter record hold (seconds) for internal-test envelopes (F-3.7). */
  KYSIGNED_TEST_RECORD_HOLD_SECONDS?: string;
}

function csv(v: string | undefined): string[] | undefined {
  if (!v) return undefined;
  const list = v
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return list.length ? list : undefined;
}

function requireEnv(env: AppEnv, key: keyof AppEnv): string {
  const v = env[key];
  if (!v || v.trim() === '') {
    throw new Error(`Missing required env var ${key}`);
  }
  return v;
}

// ── App deps ────────────────────────────────────────────────────────────────

/**
 * The fully-wired production deps the HTTP entry + crons consume. Pure data +
 * factories — no `@run402/*` import reaches here (the runtime is injected).
 */
export interface AppDeps {
  pool: DbPool;
  emailProvider: EmailProvider;
  sessionConfig: SessionConfig;
  /** Our signing mailbox id (forward-to-sign). Unsigned-inbound mailbox_id auth. */
  signingMailboxId?: string;
  /** Core mailbox id used for notification-class mail (`notifications@...`). */
  notificationMailboxId?: string;
  /** Exact address signers forward to. Defaults to the generated run402 mailbox address when present. */
  signingEmail: string;
  baseUrl: string;
  operatorDomain: string;
  /** F-19 / AC-39 — operator-configured List-Unsubscribe contact (default legal@<operatorDomain>). */
  unsubscribeMailto: string;
  /** F-32.7/F-16.6 — operator alert recipient (default info@<operatorDomain>; kysigned.com routes externally, #149 interim). */
  operatorAlertEmail: string;
  /** F-33.1 `[both]` — operator allowlist: a session whose authenticated email is a member is an operator. Empty = fail-closed (nobody); kysigned.com's list is `[service]` config set in the private deploy. */
  operatorEmails?: string[];
  /** F-35 `[both]` — console internal-identity exclusion rules (exact / `@domain` / `prefix*@domain`). Empty = only internal_test envelopes count as internal; kysigned.com's list is `[service]` config in the private deploy. */
  internalIdentities?: string[];
  /** F-36.6 — the DD-49 internal-subject gate over the same rules: identity-bearing app events are suppressed for internal subjects (the sweeps deliberately not). */
  internalGate: InternalSubjectGate;
  /** F-9.9 / AC-124 — delivery-confirmation backstop window as a run `delay` string (e.g. "24h"). */
  deliveryBackstop: string;
  /** F-16.6 / AC-97 — trial-credit abuse-monitor alert threshold (grants per 24h; 0 disables alerting). */
  signupGrantAlertThreshold: number;
  /** F-28 `[service]` — test-account-reset secret; undefined disables the endpoint (handler 404s). */
  testResetSecret?: string;
  /** F-28 `[service]` — identity pattern the reset may purge; undefined refuses all (fail-closed). */
  testResetPattern?: RegExp;
  /** F-10.8a — the key-archive proxy memory maximum (resolveKeyArchiveCacheMax). */
  keyArchiveCacheMax?: number;
  projectId: string;
  /** Fetch a stored canonical/bundle PDF blob (envelopes/<hash>/original.pdf). */
  getPdf: (key: string) => Promise<Uint8Array | null>;
  storePdf: (key: string, data: Uint8Array) => Promise<void>;
  deletePdf: (key: string) => Promise<void>;
  /** #40 DD-89 — the size-switching document store behind getPdf/storePdf/deletePdf. */
  blobStore: SizedBlobStore;
  /** #40 DD-88 — removes an encrypted object (key first); absent without file storage. */
  removeEncrypted?: (key: string) => Promise<void>;
  /** Fetch a signer's raw forwarded `.eml` bytes by run402 message id (latin1 string). */
  fetchRawMime: (messageId: string) => Promise<string | null>;
  /** F-29 — create a run402 durable function run (background work, cron-less). */
  createRun: CreateRun;
  /** F-30.2 — operator x402 config; presence enables the always-priced create route. */
  x402?: X402Config;
  /** F-30.2 — parse the gateway-settled payment context off a routed request (runtime-injected). */
  readPaymentContext?: (req: Request) => RoutedHttpPaymentContextV1 | null;
  /** F-36 — emit a business fact into the project's run402 event feed. The DD-43 seam: never throws, stable idempotency keys, ids-only payloads. */
  emitAppEvent: EmitAppEvent;

  /** F-3.9 (#113) — the bounded signer-domain check (preflight, add/edit signer, the live endpoint). Absent = no check. */
  signerDomainCheck?: SignerDomainChecker;
  /** F-3.9 / DD-87 — the same check for ONE domain (`GET /v1/signer-domain-check`). Absent = `{ warnings: [] }`. */
  checkDomain?: (domain: string) => Promise<DomainCheckResult>;
  /** F-3.9 / DD-86 — test seam for the per-source limiter (default: one per warm container, 30 a minute). */
  domainCheckLimiter?: TelemetryLimiter;
  /** F-3.9 — the overall per-instance cap across all sources (tests inject a small one). */
  domainCheckOverallLimiter?: TelemetryLimiter;
  /** #40 DD-91 — the preflight's header-only pdf_url size probe (absent: always 'unknown'). */
  probePdfUrlSize?: (url: string) => Promise<number | null>;
  /** #40 DD-91 — test seams for the probe's per-source and per-instance limits. */
  pdfUrlProbeLimiter?: TelemetryLimiter;
  pdfUrlProbeOverallLimiter?: TelemetryLimiter;
  /** #40 F-3.5 — the operator record ceiling (bytes), for the preflight. */
  recordCeilingBytes?: number;
  /** #40 DD-90 — the editor's encrypted uploads; absent without file storage. */
  editorUploads?: EditorUploadsCtx;
  /** #40 DD-92 — delete a linked record now; absent without file storage. */
  expireLinkedRecord?: (envelopeId: string) => Promise<boolean>;
  /** #40 DD-93 — the record page's API; absent without file storage. */
  recordAccess?: RecordAccessCtx;
  /** #40 DD-95 — above this document size each signer's exact PDF is also stored; absent without file storage. */
  signerPdfThresholdBytes?: number;
  /** #40 DD-92 — the sweep backstop for linked records. */
  sweepLinkedRecords?: (now: Date) => Promise<number>;
  /** #40 — the storage account deletion uses (documents, and linked records where file storage exists). */
  accountDeletionStorage: () => DeletionStorage;

  /** #146 — bounded readiness probes for GET /v1/health?deep=1 (db + signing mailbox). */
  healthChecks: () => { checkDb: () => Promise<void>; checkMailbox: () => Promise<void> };

  // per-request / per-sweep ctx factories
  apiContext: (creatorEmail: string) => ApiContext;
  authCtx: () => AuthHandlerCtx;
  /** F-41 — platform provider discovery (cached per warm container); the gate's
   *  Google button feature-detects through it and fails to email-only. */
  authMethods: () => Promise<AuthMethods>;
  /**
   * F-38 — the telemetry collection ctx. Present ONLY when
   * `KYSIGNED_TELEMETRY` is on; absent (the fork default) the public
   * collection route accepts-and-drops with zero database work.
   */
  telemetry?: TelemetryCollectCtx;
  adminCtx: (operator: string) => AdminContext;
  signerCtx: () => SignerApiCtx;

  // durable-run dep builders
  /** F-29.6 — the ctx for the `reply_received` / `bounced` email-trigger handlers. */
  inboundEmailCtx: () => InboundEmailCtx;
  distributeDeps: () => DistributeBundleDeps;
  reminderSendCtx: () => ReminderSendCtx;
  expirationStorage: () => ExpirationStorage;
  timestampProvider: () => TimestampProvider;
}

/**
 * Construct the production deps from env + the injected run402 runtime. The
 * function entry calls this once (lazily, on first request / cron tick).
 */
export function buildAppDeps(env: AppEnv, runtime: Run402Runtime): AppDeps {
  const apiBase = env.RUN402_API_BASE ?? env.RUN402_API_BASE_URL ?? 'https://api.run402.com';
  const projectId = requireEnv(env, 'RUN402_PROJECT_ID');
  const baseUrl = env.KYSIGNED_BASE_URL ?? env.RUN402_PUBLIC_ORIGIN ?? 'https://kysigned.com';
  const baseUrlParsed = new URL(baseUrl);
  const generatedSigningEmail = env.RUN402_MAILBOX_FORWARD_TO_SIGN_ADDRESS;
  const operatorDomain = env.KYSIGNED_OPERATOR_DOMAIN ?? generatedSigningEmail?.split('@')[1] ?? baseUrlParsed.hostname;
  const signingEmail = env.KYSIGNED_SIGNING_EMAIL ?? generatedSigningEmail ?? `forward-to-sign@${operatorDomain}`;
  // F-19 / AC-39 — operator-configurable List-Unsubscribe contact; forker default
  // derives from their own domain so no Kychee address ships in the template.
  const unsubscribeMailto = env.KYSIGNED_UNSUBSCRIBE_MAILTO ?? `legal@${operatorDomain}`;
  // F-32.7/F-16.6 — operator alerts go to a real inbox when configured (the
  // in-project mailboxes are store-only); default = the in-project human inbox.
  const operatorAlertEmail = env.KYSIGNED_OPERATOR_ALERT_EMAIL?.trim() || `info@${operatorDomain}`;
  const signingMailboxId = env.KYSIGNED_SIGNING_MAILBOX_ID ?? env.RUN402_MAILBOX_FORWARD_TO_SIGN_ID;
  const notificationMailboxId = env.KYSIGNED_NOTIFICATION_MAILBOX_ID ?? env.RUN402_MAILBOX_NOTIFICATIONS_ID;
  const allowedCreators = csv(env.KYSIGNED_ALLOWED_CREATORS);
  const internalTestDomains = csv(env.KYSIGNED_INTERNAL_TEST_DOMAINS);
  // F-33.1 `[both]` — operator allowlist for the /admin operator surface; empty =
  // fail-closed (no operators). kysigned.com's list is `[service]`, set in deploy.ts.
  const operatorEmails = csv(env.KYSIGNED_OPERATOR_EMAILS) ?? [];
  // F-35 `[both]` — console exclude-internal identity rules; empty = fork default
  // (the toggle then hides only internal_test envelopes). kysigned.com's list is
  // `[service]`, set in deploy.ts.
  const internalIdentities = csv(env.KYSIGNED_INTERNAL_IDENTITIES) ?? [];

  const pool = createHttpDbPool(runtime.adminDb);
  const emailProvider = createRunEmailProvider({
    client: runtime.sdk,
    projectId,
    mailboxForFrom(from) {
      const mailbox = defaultMailboxForFrom(from);
      if (signingMailboxId && from && from.trim().toLowerCase() === signingEmail.toLowerCase()) return signingMailboxId;
      if (mailbox === 'forward-to-sign' && signingMailboxId) return signingMailboxId;
      if (mailbox === 'notifications' && notificationMailboxId) return notificationMailboxId;
      return mailbox;
    },
  });
  // F-6.9 fix (Barry QA 2026-06-17): SCOPE the raw-MIME fetch to the signing
  // mailbox. The SDK auto-resolves the mailbox only when omitted AND the project
  // has exactly one — kysigned has FIVE mailboxes, so an omitted selector throws
  // an ambiguity error → every getRaw failed → forwards never recorded (signing
  // silently broken). Passing the mbx_… id resolves directly (no list call). A
  // single-mailbox forker leaves KYSIGNED_SIGNING_MAILBOX_ID unset → omit → fine.
  const fetchRawMime = createFetchRawMime({
    client: runtime.sdk,
    projectId,
    ...(signingMailboxId ? { mailbox: signingMailboxId } : {}),
  });

  // F-13 `[service]` — config-gated credit gate. `hosted` wires the createGate
  // credit seam to the local ledger (402 on insufficient credit, AC-5; flat
  // debit on success, AC-33; void-unsigned refund, AC-49). A forker leaves
  // KYSIGNED_BILLING unset → `undefined` → allowlist-only (F-3.6).
  const envelopeCostUsdMicros = env.KYSIGNED_ENVELOPE_COST_USD_MICROS
    ? parseInt(env.KYSIGNED_ENVELOPE_COST_USD_MICROS, 10)
    : DEFAULT_ENVELOPE_COST_USD_MICROS;
  const senderGate = resolveSenderGate(env.KYSIGNED_BILLING, pool, envelopeCostUsdMicros);

  // F-13.4 — the trial-credit grant amount, in USD micros: signupGrantCredits ×
  // the flat envelope cost (so 4 credits → $1.00 at $0.25/envelope). Unset/0
  // disables the grant (forker default). Wired into authCtx → fired at the first
  // magic-link-confirmed sign-in.
  const signupGrantCredits = env.KYSIGNED_SIGNUP_GRANT_CREDITS
    ? parseInt(env.KYSIGNED_SIGNUP_GRANT_CREDITS, 10)
    : 0;
  const signupGrantUsdMicros =
    Number.isFinite(signupGrantCredits) && signupGrantCredits > 0
      ? BigInt(signupGrantCredits) * BigInt(envelopeCostUsdMicros)
      : 0n;

  // F-16.6 / AC-97 — the daily abuse-monitor alert threshold (grants per 24h).
  // Default 100/day; 0 disables alerting (the cron still logs the metric).
  const parsedAlert = env.KYSIGNED_SIGNUP_GRANT_ALERT_PER_DAY
    ? parseInt(env.KYSIGNED_SIGNUP_GRANT_ALERT_PER_DAY, 10)
    : 100;
  const signupGrantAlertThreshold = Number.isFinite(parsedAlert) && parsedAlert >= 0 ? parsedAlert : 100;

  // F-9.9 / AC-124 — the delivery-confirmation backstop window (hours → a run `delay`
  // string). Default 24h; a non-positive / invalid value falls back to 24.
  const backstopHours = env.KYSIGNED_DELIVERY_BACKSTOP_HOURS
    ? parseInt(env.KYSIGNED_DELIVERY_BACKSTOP_HOURS, 10)
    : 24;
  const deliveryBackstop = `${Number.isFinite(backstopHours) && backstopHours > 0 ? backstopHours : 24}h`;

  // F-30.2 `[service]` — the x402 always-priced create. A positive price enables
  // the route; anything else leaves it inert (forker default, F-13 posture). The
  // payment-context parser rides the injected runtime (absent on pre-tenant-x402
  // runtimes → the route fails closed `payment_x402_unavailable`).
  const x402Price = env.KYSIGNED_X402_PRICE_USD_MICROS
    ? parseInt(env.KYSIGNED_X402_PRICE_USD_MICROS, 10)
    : 0;
  const x402: X402Config | undefined =
    Number.isSafeInteger(x402Price) && x402Price > 0
      ? {
          priceUsdMicros: x402Price,
          ...(env.KYSIGNED_X402_PAY_TO ? { expectedPayTo: env.KYSIGNED_X402_PAY_TO } : {}),
        }
      : undefined;

  // F-18.1 — session lifetime (days). Set by kysigned.com to 30; a forker leaving
  // it unset falls to the session.ts default. The upstream run402 refresh-token
  // TTL is the true ceiling (once it expires the server-side refresh fails).
  const sessionTtlDays = env.KYSIGNED_SESSION_TTL_DAYS
    ? parseInt(env.KYSIGNED_SESSION_TTL_DAYS, 10)
    : undefined;

  // F-28 `[service]` — test-only account reset. Both the secret AND the pattern must
  // be set to enable a purge; otherwise the endpoint 404s / refuses all (fail-closed).
  const testResetSecret = env.KYSIGNED_TEST_RESET_SECRET;
  let testResetPattern: RegExp | undefined;
  if (env.KYSIGNED_TEST_RESET_PATTERN) {
    try {
      testResetPattern = new RegExp(env.KYSIGNED_TEST_RESET_PATTERN);
    } catch {
      testResetPattern = undefined; // an invalid regexp → refuse every identity (fail-closed)
    }
  }

  const sessionConfig: SessionConfig = {
    projectAnonKey: requireEnv(env, 'RUN402_ANON_KEY'),
    run402BaseUrl: apiBase,
    secure: true,
    ...(env.KYSIGNED_COOKIE_DOMAIN ? { cookieDomain: env.KYSIGNED_COOKIE_DOMAIN } : {}),
    ...(sessionTtlDays ? { sessionTtlDays } : {}),
  };

  // #40 DD-89 — the ONE document path: up to 3 MB in the `pdf_blobs` table exactly
  // as before, larger documents encrypted in run402 file storage (DD-88).
  const encryptedStore: EncryptedStore | undefined = runtime.assets
    ? createEncryptedStore({ pool, assets: runtime.assets, fetch: (input, init) => fetch(input, init) })
    : undefined;
  const blobStore: SizedBlobStore = createSizedBlobStore({
    table: {
      get: (key) => getPdfBlob(pool, key),
      store: (key, data) => storePdfBlob(pool, key, data),
      delete: (key) => deletePdfBlob(pool, key),
    },
    ...(encryptedStore ? { encrypted: encryptedStore } : {}),
  });
  // #40 DD-90 — editor uploads, only where file storage exists. Internal-test
  // accounts (F-3.7) may get a shorter window so expiry can be tested.
  const testUploadWindowRaw = env.KYSIGNED_TEST_UPLOAD_WINDOW_SECONDS?.trim() ?? '';
  const testUploadWindowMs = /^[1-9][0-9]*$/.test(testUploadWindowRaw) ? Number(testUploadWindowRaw) * 1000 : undefined;
  const testDomains = (csv(env.KYSIGNED_INTERNAL_TEST_DOMAINS) ?? []).map((d) => d.toLowerCase());
  const editorUploads: EditorUploadsCtx | undefined = runtime.assets
    ? {
        pool,
        assets: runtime.assets,
        fetch: (input, init) => fetch(input, init),
        windowMsFor: (owner) =>
          testUploadWindowMs && owner.kind === 'session' && testDomains.includes(owner.email.split('@')[1]?.toLowerCase() ?? '')
            ? testUploadWindowMs
            : EDITOR_UPLOAD_WINDOW_MS,
      }
    : undefined;
  // #40 F-9.10 (DD-92) — delivery by link, only where file storage exists.
  const RECORD_HOLD_MS = 30 * 24 * 60 * 60 * 1000;
  const testHoldRaw = env.KYSIGNED_TEST_RECORD_HOLD_SECONDS?.trim() ?? '';
  const testHoldMs = /^[1-9][0-9]*$/.test(testHoldRaw) ? Number(testHoldRaw) * 1000 : undefined;
  const linkDelivery: LinkDelivery | undefined = encryptedStore
    ? {
        emailCeilingBytes: SIZE_GUARD_DEFAULTS.emailCeilingBytes,
        storeRecord: (id, bytes, filename, expiresAt) => storeLinkedRecord(pool, encryptedStore, id, bytes, filename, expiresAt),
        expiresAt: (envelope) =>
          new Date(new Date(envelope.completed_at ?? Date.now()).getTime() + (envelope.internal_test && testHoldMs ? testHoldMs : RECORD_HOLD_MS)),
        sentEmails: (id) => sentLinkEmails(pool, id),
        mintLink: (id, email, role) => mintRecordLink(pool, id, email, role),
        markLinkSent: (id, email) => markRecordLinkSent(pool, id, email),
        scheduleExpiry: async (id, at) => {
          await runtime.createRun({ eventType: 'record_expire', idempotencyKey: `${id}:record-expire`, payload: { envelope_id: id }, runAt: at.toISOString() });
        },
        recordBaseUrl: baseUrl,
      }
    : undefined;
  const getPdf = (key: string) => blobStore.getPdf(key);
  const storePdf = (key: string, data: Uint8Array) => blobStore.storePdf(key, data);
  const deletePdf = (key: string) => blobStore.deletePdf(key);

  // #146 — readiness probes for GET /v1/health?deep=1. Bounded by the handler's
  // timeout; results surface only as ok/fail/timeout (public endpoint).
  const serviceKey = env.RUN402_SERVICE_KEY ?? '';
  const healthChecks = () => ({
    checkDb: async () => {
      await pool.query('SELECT 1');
    },
    checkMailbox: async () => {
      // A forker without a pinned signing mailbox has nothing to probe — the
      // check degrades to liveness parity rather than failing their readiness.
      if (!signingMailboxId) return;
      const res = await fetch(`${apiBase}/mailboxes/v1`, {
        headers: { Authorization: `Bearer ${serviceKey}` },
      });
      if (!res.ok) throw new Error(`mailboxes read failed (${res.status})`);
      const body = (await res.json()) as { mailboxes?: Array<{ mailbox_id: string; status?: string }> };
      const mbx = (body.mailboxes ?? []).find((m) => m.mailbox_id === signingMailboxId);
      if (!mbx) throw new Error('signing mailbox not found in project');
      // #134-class: a suspended signing mailbox is a production outage — the
      // exact state the liveness-only /v1/health served green through.
      if (mbx.status && mbx.status !== 'active') throw new Error(`signing mailbox status ${mbx.status}`);
    },
  });

  // F-36 — the app-events seam over the runtime emitter (DD-43): never throws,
  // logs failures with type + subject ids, derives the durable idempotency key.
  // An absent runtime surface (lagging platform module) is a logged no-op.
  const emitAppEventDep: EmitAppEvent = (type, subjectIds, payload) =>
    emitAppEvent(
      {
        ...(runtime.emitEvent ? { emitRuntimeEvent: runtime.emitEvent } : {}),
        log: (message) => console.error(message),
      },
      type,
      subjectIds,
      payload,
    );

  // F-36.6 — ONE internal-subject gate (DD-49) over the F-35 rules, threaded
  // into every identity-bearing emit site; the sweep sites deliberately not.
  const internalGate = createInternalSubjectGate({
    pool,
    internalIdentities,
    log: (message) => console.error(message),
  });

  // ── per-request ctx factories ──────────────────────────────────────────────
  // F-37 — the `[service]` Ads-upload handler function; unset (fork default)
  // disables every conversion enqueue.
  const adsUploadFunction = env.KYSIGNED_ADS_UPLOAD_FUNCTION?.trim() || undefined;

  // F-3.9 (#113, DD-86) — the bounded signer-domain check: a fresh resolver per
  // request (cancelled at the 2-second budget); only domains are resolved.
  const domainCheckDeps = { createResolver: createNodeResolver };
  const signerDomainCheck = createSignerDomainChecker(domainCheckDeps);
  const checkDomain = (domain: string) => checkOneDomainResult(domain, domainCheckDeps);

  // #40 F-3.5 — operator record ceiling; only a positive whole number counts.
  const recordCeilingRaw = env.KYSIGNED_RECORD_CEILING_BYTES?.trim() ?? '';
  const recordCeilingBytes = /^[1-9][0-9]*$/.test(recordCeilingRaw) ? Number(recordCeilingRaw) : undefined;
  const apiContext = (creatorEmail: string): ApiContext => ({
    pool,
    ...(recordCeilingBytes ? { bundleSizeCeilingBytes: recordCeilingBytes } : {}),
    ...(editorUploads ? { consumeUpload: (owner, ref) => consumeUpload(editorUploads, owner, ref) } : {}),
    ...(encryptedStore ? { signerPdfThresholdBytes: SIZED_BLOB_THRESHOLD_BYTES } : {}), // #40 DD-95
    signerDomainCheck, // F-3.9
    createRun: runtime.createRun,
    emitAppEvent: emitAppEventDep, // F-36
    internalGate, // F-36.6
    ...(adsUploadFunction ? { adsUploadFunction } : {}), // F-37 gclid rail

    deliveryBackstop,
    emailProvider,
    baseUrl,
    // The creator identity is email-only (the vestigial senderType is removed).
    senderIdentity: creatorEmail,
    storePdf,
    deletePdf,
    operatorDomain,
    signingEmail,
    unsubscribeMailto,
    ...(allowedCreators ? { allowedCreators } : {}),
    ...(internalTestDomains ? { internalTestDomains } : {}),
    // F-13 — the credit gate (402/debit/refund), wired only when hosted billing
    // is active; absent for a forker (allowlist-gated, no payment).
    ...(senderGate ? { senderGate } : {}),
    // F-30.2 — with x402 config the credit-gate 402 names the paid route+price.
    ...(x402 ? { x402Discovery: { priceUsdMicros: x402.priceUsdMicros } } : {}),
  });

  // F-37 — the attribution rail's server gate (fork default: off).
  const attributionEnabled =
    env.KYSIGNED_CAPTURE_GCLID === '1' || env.KYSIGNED_CAPTURE_GCLID === 'true';

  // F-38 — the funnel-telemetry rail's server gate (fork default: off). One
  // limiter per warm container; the per-source map lives in memory only.
  const telemetryEnabled = env.KYSIGNED_TELEMETRY === '1' || env.KYSIGNED_TELEMETRY === 'true';
  const telemetry: TelemetryCollectCtx | undefined = telemetryEnabled
    ? { pool, ownHost: baseUrlParsed.hostname, limiter: createTelemetryLimiter() }
    : undefined;

  // F-38.4 — the server-recorded funnel steps (send_ok / send_failed /
  // link_opened / session_created): one identifier-free `signin` row each.
  // `paid` only when the step's own request establishes it (the attribution
  // rider — DD-50.6); otherwise the explicit unknown. Never throws.
  const telemetryStep = telemetryEnabled
    ? async (
        event: 'send_ok' | 'send_failed' | 'link_opened' | 'session_created',
        opts?: { paid?: boolean; country?: string; device?: string; method?: 'magic_link' | 'google' | 'passkey' },
      ) => {
        try {
          await insertTelemetryEvents(pool, [
            {
              occurredAt: new Date(),
              event,
              page: 'signin',
              // F-41.5 — session_created carries the sign-in method here (an
              // enumerated value, identifying no one); other steps stay null.
              element: opts?.method ?? null,
              country: opts?.country ?? 'unknown',
              source: opts?.paid === true ? 'paid' : 'unknown',
              // Server steps have no page URL in reach — explicit none (F-38.5).
              campaign: 'none',
              // F-38.9 — the class of the device making THIS auth request
              // (bound in api.ts from its User-Agent); unknown otherwise.
              device: opts?.device ?? 'unknown',
              pageSeq: 0,
            },
          ]);
        } catch (err) {
          console.error(`telemetry step ${event} store failed (auth unaffected):`, err);
        }
      }
    : undefined;

  // F-41 — one cached provider-discovery resolver per warm container (DD-60).
  const authMethods = createMethodsResolver({ session: sessionConfig });

  const authCtx = (): AuthHandlerCtx => ({
    pool,
    session: sessionConfig,
    appBaseUrl: baseUrl,
    // F-13.4 — fire the trial-credit grant on a confirmed magic-link sign-in.
    ...(signupGrantUsdMicros > 0n ? { signupGrantUsdMicros } : {}),
    emitAppEvent: emitAppEventDep, // F-36.4 creator_signed_up
    internalGate, // F-36.6
    ...(attributionEnabled ? { attributionEnabled } : {}), // F-37 gclid rail
    ...(telemetryStep ? { telemetryStep } : {}), // F-38.4 server-recorded steps
    createRun: runtime.createRun, // F-37 sign-up conversion enqueue
    ...(adsUploadFunction ? { adsUploadFunction } : {}),
    authMethods, // F-43.1 — both-mode delivery iff the platform advertises it
  });
  const adminCtx = (operator: string): AdminContext => ({ pool, operator, internalIdentities });
  const signerCtx = (): SignerApiCtx => ({
    pool,
    getPdf,
    signingEmail,
    ...(encryptedStore
      ? { signedDownload: (key: string, ttl: number) => blobStore.signedDownload(key, ttl), isEncrypted: (key: string) => blobStore.isEncrypted(key) }
      : {}), // #40 DD-95
  });

  // ── cron dep builders ───────────────────────────────────────────────────────
  const timestampProvider = (): TimestampProvider => createOtsProvider({});

  // F-29.6 — the email-trigger inbound ctx (reply_received / bounced). Mirrors the
  // former reconciler's seams (raw-MIME fetch, live-DNS artifact assembly, run
  // creation) plus the notify surface (emailProvider / operatorDomain / baseUrl).
  const inboundEmailCtx = (): InboundEmailCtx => ({
    pool,
    emailProvider,
    operatorDomain,
    baseUrl,
    fetchRawMime,
    artifact: createDefaultTimestampAssemblyDeps(),
    createRun: runtime.createRun,
    // F-6.2a — the SES receipt verdicts are always recorded (AC-62); the SPF/DMARC
    // REJECTION is opt-in and OFF by default (record-only), so an operator can watch
    // real verdicts before turning it on. Set KYSIGNED_ENFORCE_SENDER_AUTH=true to enforce.
    enforceSenderAuth: env.KYSIGNED_ENFORCE_SENDER_AUTH === 'true',
    ...(signingMailboxId ? { signingMailboxId } : {}),
    emitAppEvent: emitAppEventDep, // F-36
    internalGate, // F-36.6
  });

  const reminderSendCtx = (): ReminderSendCtx => ({
    pool,
    emailProvider,
    baseUrl,
    operatorDomain,
    signingEmail,
    unsubscribeMailto,
  });

  const expirationStorage = (): ExpirationStorage => ({ deletePdf });

  // The F-9.1 completion-distribution `prepareBundle` seam: gather the canonical
  // PDF (blob store) + each signed signer's raw `.eml` (run402 inbound store) +
  // its signature artifact, then assemble the deterministic bundle PDF.
  const prepareBundle = async (
    envelope: Envelope,
    signers: EnvelopeSigner[],
  ): Promise<PreparedBundle | null> => {
    // Resolve D's blob key: the explicit pdf_storage_key column when set, else the
    // deterministic key derived from document_hash. The fallback is load-bearing —
    // pdf_storage_key is NOT written on create, so it is null in practice; reading
    // it directly made prepareBundle return null for EVERY envelope (the bundle
    // never assembled → "completed" on the dashboard but no completion email).
    const documentOriginal = await getPdf(resolveDocumentKey(envelope));
    if (!documentOriginal) return null;

    // Every envelope is parallel; order the bundle by when each signer signed.
    const signed = signers
      .filter((s) => s.status === 'signed')
      .sort((a, b) => (a.signed_at?.getTime() ?? 0) - (b.signed_at?.getTime() ?? 0));

    const bundleSigners: BundleSignerInput[] = [];
    for (let i = 0; i < signed.length; i++) {
      const s = signed[i]!;
      const artifact = await getSignatureArtifact(pool, envelope.id, s.email);
      if (!artifact || !artifact.message_id) return null; // evidence not ready → defer
      const rawLatin1 = await fetchRawMime(artifact.message_id);
      if (rawLatin1 == null) return null; // raw not retrievable yet → defer
      // Family B: this signer's stored cover → cover-<n>.pdf in the bundle, so the
      // verifier can reconstruct P_i = cover ++ document-original.pdf (F-10.3).
      const cover = await getPdf(`envelopes/${envelope.document_hash}/cover-${s.signing_token}.pdf`);
      if (cover == null) return null; // cover blob not retrievable yet → defer
      bundleSigners.push({
        index: i + 1,
        name: s.name,
        email: s.email,
        onBehalfOf: s.on_behalf_of,
        signingDomain: artifact.dkim_domain ?? '',
        selector: artifact.dkim_selector ?? '',
        signedAt: s.signed_at ?? artifact.created_at,
        emlSha256: artifact.sha256_eml,
        rawEml: Uint8Array.from(Buffer.from(rawLatin1, 'latin1')),
        cover,
        dkimKey: artifact.dkim_key,
        dkimObservedAt: artifact.dkim_observed_at,
        archiveStatus: artifact.archive_status,
        otsProof: artifact.ots_proof,
        tsaToken: artifact.tsa_token,
        // F-32.9 — the captured archive statement + its anchors embed in the bundle.
        archiveStatement: artifact.archive_statement,
        archiveStatementTsa: artifact.archive_statement_tsa,
        archiveStatementOts: artifact.archive_statement_ots,
        verdicts: {
          ...(artifact.spf_verdict ? { spf: artifact.spf_verdict } : {}),
          ...(artifact.dkim_verdict ? { dkim: artifact.dkim_verdict } : {}),
          ...(artifact.dmarc_verdict ? { dmarc: artifact.dmarc_verdict } : {}),
        },
      });
    }

    const assembled = await assembleBundle({
      envelope: {
        id: envelope.id,
        documentName: envelope.document_name,
        documentHash: envelope.document_hash,
        creatorEmail: envelope.sender_email,
        completedAt: envelope.completed_at ?? new Date(),
      },
      documentOriginal,
      signers: bundleSigners,
      verifierBaseUrl: baseUrl,
    });
    return { bytes: assembled.bytes, fingerprint: assembled.fingerprint };
  };

  // F-32.10 — the bounded statement wait's bound (hours). Fork-safe default 24;
  // kysigned.com can tune via env without a code change.
  const statementWaitHours = Number(env.KYSIGNED_STATEMENT_WAIT_HOURS ?? '');

  const distributeDeps = (): DistributeBundleDeps => ({
    emailProvider,
    operatorDomain,
    verifierBaseUrl: baseUrl,
    dashboardBaseUrl: baseUrl,
    prepareBundle,
    ...(linkDelivery ? { linkDelivery } : {}), // #40 F-9.10
    // F-9.3 / F-013 — schedule the ephemeral-retention run when the bundle is distributed.
    createRun: runtime.createRun,
    emitAppEvent: emitAppEventDep, // F-36 envelope_completed
    internalGate, // F-36.6
    // F-32.10 — sealing gates on statement capture (spec 0.71.0). Real-default
    // wiring (DD-17): the same providers/archive deps the receipt path uses, the
    // pinned production statement JWKS by default, alerts to the operator address.
    statementGate: (p, e) =>
      evaluateStatementGate(p, e, {
        ...createDefaultTimestampAssemblyDeps(),
        emailProvider,
        operatorDomain,
        alertEmail: operatorAlertEmail,
        createRun: runtime.createRun,
        ...(Number.isFinite(statementWaitHours) && statementWaitHours > 0
          ? { waitHours: statementWaitHours }
          : {}),
      }),
  });

  return {
    pool,
    emailProvider,
    sessionConfig,
    ...(signingMailboxId ? { signingMailboxId } : {}),
    ...(notificationMailboxId ? { notificationMailboxId } : {}),
    signingEmail,
    baseUrl,
    operatorDomain,
    unsubscribeMailto,
    signupGrantAlertThreshold,
    operatorAlertEmail,
    operatorEmails,
    internalIdentities,
    internalGate,
    projectId,
    getPdf,
    storePdf,
    deletePdf,
    blobStore,
    ...(encryptedStore
      ? {
          expireLinkedRecord: (id: string) => expireLinkedRecord(pool, encryptedStore, id, new Date()),
          sweepLinkedRecords: (now: Date) => sweepExpiredRecords(pool, encryptedStore, now),
        }
      : {}),
    ...(encryptedStore ? { signerPdfThresholdBytes: SIZED_BLOB_THRESHOLD_BYTES } : {}), // #40 DD-95
    ...(encryptedStore
      ? {
          recordAccess: {
            store: createSqlRecordAccessStore(pool),
            signedDownload: (key: string, ttl: number) => encryptedStore.signedDownload(key, ttl),
            emailProvider,
            operatorDomain,
            baseUrl,
            proofTtlMs: (sessionTtlDays ?? 7) * 24 * 60 * 60 * 1000,
          },
        }
      : {}),
    accountDeletionStorage: (): DeletionStorage => ({
      deletePdf,
      ...(encryptedStore
        ? { deleteLinkedRecords: (ids: string[], email: string) => deleteLinkedRecordsForAccount(pool, encryptedStore, ids, email, new Date()) }
        : {}),
    }),
    ...(editorUploads ? { editorUploads } : {}),
    probePdfUrlSize: (url: string) => probePdfUrlSize(url),
    ...(recordCeilingBytes ? { recordCeilingBytes } : {}),
    ...(encryptedStore ? { removeEncrypted: (key: string) => encryptedStore.remove(key) } : {}),
    fetchRawMime,
    createRun: runtime.createRun,
    emitAppEvent: emitAppEventDep,
    deliveryBackstop,
    ...(testResetSecret ? { testResetSecret } : {}),
    ...(testResetPattern ? { testResetPattern } : {}),
    keyArchiveCacheMax: resolveKeyArchiveCacheMax(env.KYSIGNED_KEY_ARCHIVE_CACHE_MAX),
    ...(x402 ? { x402 } : {}),
    ...(runtime.readPaymentContext ? { readPaymentContext: runtime.readPaymentContext } : {}),
    healthChecks,
    signerDomainCheck, // F-3.9
    checkDomain, // F-3.9 / DD-87
    apiContext,
    authCtx,
    authMethods,
    ...(telemetry ? { telemetry } : {}), // F-38 funnel-telemetry rail
    adminCtx,
    signerCtx,
    inboundEmailCtx,
    distributeDeps,
    reminderSendCtx,
    expirationStorage,
    timestampProvider,
  };
}
