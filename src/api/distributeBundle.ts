/**
 * distributeEnvelopeBundle — F-9.1 / AC-4 / AC-24 (Phase 10, spec v0.4.0).
 *
 * When an envelope's last signer reaches `signed`, assemble the evidence bundle
 * (Phase 9) and email it — as an attachment — to EVERY party with a role-scoped
 * body: the creator gets a dashboard link, signers get none (AC-24). If the creator
 * is also a signer, they receive ONE email (the creator variant), deduped by email.
 *
 * **Idempotent + fail-proof + at-least-once.** Order is complete → assemble → send
 * → mark-distributed:
 *   - `completeEnvelopeForBundle` stamps a STABLE completed_at (re-runs don't move
 *     it, so the bundle + retention clock are stable).
 *   - each signer's send is guarded by `completion_email_provider_msg_id` (a
 *     re-run skips an already-emailed signer — no duplicate), and the msg id lets
 *     the SES webhook mark delivered/bounced (feeding F-9.3 retention).
 *   - `markCompletionDistributed` is stamped ONLY when every recipient was emailed;
 *     a partial failure leaves it NULL so the completion backstop
 *     (getEnvelopesNeedingCompletion) retries — never losing the bundle (a rare
 *     duplicate to the unguarded creator on retry is acceptable).
 *
 * The bundle bytes are produced by an injected `prepareBundle` seam (gather inputs
 * + assembleBundle); resolving the canonical PDF + raw `.eml`s from the blob /
 * run402 stores is Phase 14. Returning null = inputs not ready → deferred (retry).
 */
import type { DbPool } from '../db/pool.js';
import type { Envelope, EnvelopeSigner } from '../db/types.js';
import {
  getEnvelope,
  getEnvelopeSigners,
  completeEnvelopeForBundle,
  markCompletionEmailSent,
  markCompletionDistributed,
} from '../db/envelopes.js';
import { templates } from '../email/templates.js';
import type { EmailMessage, EmailProvider } from '../email/types.js';
import type { CreateRun } from '../functions/runs.js';
import { scheduleCompletionRetention, RETENTION_INITIAL_DELAY } from './retentionSchedule.js';
import { scheduleCompletionWebhook } from './webhookDeliver.js';
import type { EmitAppEvent } from '../integrations/appEvents.js';
import type { InternalSubjectGate } from '../integrations/internalSubject.js';
import type { StatementGateResult } from './statementGate.js';

export interface PreparedBundle {
  bytes: Uint8Array;
  /** The F-8.2 fingerprint, printed in the completion email. */
  fingerprint: string;
}

/**
 * #40 (F-9.1 / F-9.2 / F-9.10, DD-92) — delivery by link for a record too large to
 * email. Absent on a fork without file storage: every record is attached.
 */
export interface LinkDelivery {
  /** A record larger than this (its ACTUAL size, F-9.2) goes by link. */
  emailCeilingBytes: number;
  /** Store the record encrypted, once per envelope (a retry reuses it). */
  storeRecord(envelopeId: string, bytes: Uint8Array, filename: string, expiresAt: Date): Promise<void>;
  /** When the hold ends: completion + 30 days (shorter for internal-test envelopes). */
  expiresAt(envelope: Envelope): Date;
  /** The parties whose link email already went out (kept on a retry). */
  sentEmails(envelopeId: string): Promise<Set<string>>;
  /** Mint (or replace, for a party not yet emailed) a party's link; returns the token. */
  mintLink(envelopeId: string, email: string, role: 'creator' | 'signee'): Promise<string>;
  markLinkSent(envelopeId: string, email: string): Promise<void>;
  /** Schedule the deletion run at the end of the hold (idempotent). */
  scheduleExpiry(envelopeId: string, at: Date): Promise<void>;
  /** Origin of the record page (<origin>/record/<token>). */
  recordBaseUrl: string;
}

export interface DistributeBundleDeps {
  /** #40 — delivery by link for a record over the email ceiling. */
  linkDelivery?: LinkDelivery;
  emailProvider: EmailProvider;
  operatorDomain: string;
  /** Verifier apex (e.g. `https://kysigned.com`) — the email's verify URL. */
  verifierBaseUrl: string;
  /** Dashboard apex (e.g. `https://kysigned.com`) — the creator's dashboard link. */
  dashboardBaseUrl: string;
  /** Gather inputs + assemble the bundle. Null → inputs not ready (defer/retry). */
  prepareBundle: (envelope: Envelope, signers: EnvelopeSigner[]) => Promise<PreparedBundle | null>;
  /** F-9.3 / F-013 — schedule the ephemeral-retention run when distribution
   *  completes (deletes the stored document + covers once everyone has their copy,
   *  or at the 30-day cap). Optional — a fork without run402 leaves it unwired and
   *  relies on the daily retention_sweep backstop. */
  createRun?: CreateRun;
  /** F-36 — emit envelope_completed into the project event feed (DD-43 seam,
   *  never throws). Optional in this narrow deps; prod (config.ts) wires it. */
  emitAppEvent?: EmitAppEvent;
  /** F-36.6 — the DD-49 internal-subject gate: an internal envelope distributes
   *  normally but its `envelope_completed` is suppressed (logged, never emitted). */
  internalGate?: InternalSubjectGate;
  /**
   * F-32.10 — the bounded statement wait (spec 0.71.0). `waiting` defers
   * distribution (the gate schedules its own re-check); `ready`/`waived` proceed.
   * Prod wires `evaluateStatementGate` (config.ts); unwired (a fork without the
   * statement machinery) distributes exactly as before.
   */
  statementGate?: (pool: DbPool, envelope: Envelope) => Promise<StatementGateResult>;
}

export type DistributeAction =
  | 'distributed' // every party emailed + marked distributed
  | 'already_distributed' // completion_distributed_at was already set
  | 'not_ready' // missing / not all signed yet
  | 'deferred' // bundle inputs not ready — retry next tick
  | 'partial' // some sends failed — left undistributed for retry
  | 'waiting_statements'; // F-32.10 bounded wait — the gate's re-check run resumes it

export interface DistributeResult {
  envelopeId: string;
  action: DistributeAction;
  recipients: number;
  sent: number;
}

interface Recipient {
  email: string;
  name: string;
  role: 'creator' | 'signee';
  signerId?: string;
  /** Already emailed (provider msg id present) — skip on a retry. */
  alreadySent?: boolean;
}

/** Deduped party list: every signer + the creator, creator==signer merged (AC-24). */
function buildRecipients(envelope: Envelope, signers: EnvelopeSigner[]): Recipient[] {
  const byEmail = new Map<string, Recipient>();
  for (const s of signers) {
    byEmail.set(s.email.toLowerCase(), {
      email: s.email,
      name: s.name || s.email,
      role: 'signee',
      signerId: s.id,
      alreadySent: s.completion_email_provider_msg_id != null,
    });
  }
  const creatorEmail = envelope.sender_email;
  if (creatorEmail) {
    const key = creatorEmail.toLowerCase();
    const existing = byEmail.get(key);
    if (existing) {
      existing.role = 'creator'; // creator==signer → one email, creator variant + dashboard link
    } else {
      byEmail.set(key, { email: creatorEmail, name: creatorEmail, role: 'creator' });
    }
  }
  return [...byEmail.values()];
}

function bundleFilename(documentName: string): string {
  const base = documentName.replace(/[^A-Za-z0-9._ -]/g, '').replace(/\s+/g, '-').slice(0, 80) || 'document';
  return `${base}-evidence-bundle.pdf`;
}

export async function distributeEnvelopeBundle(
  pool: DbPool,
  envelopeId: string,
  deps: DistributeBundleDeps,
): Promise<DistributeResult> {
  const envelope = await getEnvelope(pool, envelopeId);
  if (!envelope) return { envelopeId, action: 'not_ready', recipients: 0, sent: 0 };
  if (envelope.completion_distributed_at) {
    return { envelopeId, action: 'already_distributed', recipients: 0, sent: 0 };
  }

  const signers = await getEnvelopeSigners(pool, envelopeId);
  if (signers.length === 0 || !signers.every((s) => s.status === 'signed')) {
    return { envelopeId, action: 'not_ready', recipients: 0, sent: 0 };
  }

  // F-32.10 — the bounded statement wait, BEFORE the completion stamp so the
  // completed_at (and the retention clock) starts when distribution proceeds.
  // The gate owns its own retry cadence, interim email, and expiry alert.
  if (deps.statementGate) {
    const gate = await deps.statementGate(pool, envelope);
    if (gate.action === 'waiting') {
      return { envelopeId, action: 'waiting_statements', recipients: 0, sent: 0 };
    }
  }

  // Stamp a stable completion time first, then assemble against that envelope.
  const completed = await completeEnvelopeForBundle(pool, envelopeId);

  let prepared: PreparedBundle | null;
  try {
    prepared = await deps.prepareBundle(completed, signers);
  } catch {
    prepared = null;
  }
  if (!prepared) return { envelopeId, action: 'deferred', recipients: 0, sent: 0 };

  const recipients = buildRecipients(completed, signers);
  const verifyUrl = `${deps.verifierBaseUrl.replace(/\/+$/, '')}/verify`;

  // #40 F-9.10 — too large to email (its actual size, F-9.2): store it once,
  // encrypted, and send each party their own link instead of an attachment.
  const ld = deps.linkDelivery;
  const byLink = ld !== undefined && prepared.bytes.byteLength > ld.emailCeilingBytes;
  let linkSent = new Set<string>();
  let expiresAt: Date | null = null;
  if (byLink) {
    expiresAt = ld.expiresAt(completed);
    await ld.storeRecord(envelopeId, prepared.bytes, bundleFilename(completed.document_name), expiresAt);
    linkSent = await ld.sentEmails(envelopeId);
  }
  const attachment: NonNullable<EmailMessage['attachments']>[number] = {
    filename: bundleFilename(completed.document_name),
    content: prepared.bytes,
    contentType: 'application/pdf',
  };

  let sent = 0;
  let allOk = true;
  for (const r of recipients) {
    if (byLink ? linkSent.has(r.email.toLowerCase()) : r.alreadySent) {
      sent += 1; // counted as delivered on a prior pass — don't re-send
      continue;
    }
    const dashboardLink =
      r.role === 'creator'
        ? `${deps.dashboardBaseUrl.replace(/\/+$/, '')}/dashboard/envelope/${envelopeId}`
        : undefined;
    if (byLink) {
      const token = await ld!.mintLink(envelopeId, r.email.toLowerCase(), r.role);
      const tl = templates.completionLink({
        recipientName: r.name,
        documentName: completed.document_name,
        signerCount: signers.length,
        role: r.role,
        bundleFingerprint: prepared.fingerprint,
        verifyUrl,
        downloadUrl: `${ld!.recordBaseUrl.replace(/\/+$/, '')}/record/${token}`,
        recordBytes: prepared.bytes.byteLength,
        expiresAt: expiresAt!,
        ...(dashboardLink ? { dashboardLink } : {}),
        operatorDomain: deps.operatorDomain,
      });
      try {
        const { messageId } = await deps.emailProvider.send({ to: r.email, subject: tl.subject, html: tl.html, text: tl.text, from: tl.from, replyTo: tl.replyTo });
        await ld!.markLinkSent(envelopeId, r.email.toLowerCase());
        if (r.signerId) await markCompletionEmailSent(pool, r.signerId, messageId);
        sent += 1;
      } catch {
        allOk = false;
      }
      continue;
    }
    const t = templates.completion({
      recipientName: r.name,
      documentName: completed.document_name,
      signerCount: signers.length,
      role: r.role,
      bundleFingerprint: prepared.fingerprint,
      verifyUrl,
      dashboardLink:
        r.role === 'creator'
          ? `${deps.dashboardBaseUrl.replace(/\/+$/, '')}/dashboard/envelope/${envelopeId}`
          : undefined,
      operatorDomain: deps.operatorDomain,
    });
    const message: EmailMessage = {
      to: r.email,
      subject: t.subject,
      html: t.html,
      text: t.text,
      from: t.from,
      replyTo: t.replyTo,
      attachments: [attachment],
    };
    try {
      const { messageId } = await deps.emailProvider.send(message);
      if (r.signerId) await markCompletionEmailSent(pool, r.signerId, messageId);
      sent += 1;
    } catch {
      allOk = false; // leave undistributed → backstop retries this recipient
    }
  }

  if (allOk) {
    await markCompletionDistributed(pool, envelopeId);
    // #40 F-9.10 — the record is deleted at the end of its hold (a durable run at
    // that instant; every link also checks the time itself, so there is no gap).
    if (byLink) await ld!.scheduleExpiry(envelopeId, expiresAt!);
    // F-9.3 / F-013 — the bundle is now in every party's inbox; start the
    // ephemeral-retention chain so the stored document + covers are deleted once
    // delivery is confirmed (or at the 30-day cap). Best-effort — the daily
    // retention_sweep is the backstop if this scheduling misses.
    await scheduleCompletionRetention(deps.createRun, envelopeId, 1, RETENTION_INITIAL_DELAY);
    // F-30.3 / AC-138 — deliver the creator's completion webhook as its own
    // durable run (platform retries; never blocks the email distribution).
    // Best-effort like retention; no-op when the envelope has no webhook row.
    if (deps.createRun) await scheduleCompletionWebhook(pool, deps.createRun, envelopeId);
    // F-36 — envelope_completed, keyed by envelope alone: an envelope completes
    // once ever, and the gateway's forever-dedup absorbs re-run duplicates.
    // F-36.6 — an internal envelope (the loaded row: internal_test / rule-matched
    // creator) completes normally but never emits.
    if (deps.internalGate && (await deps.internalGate.envelope(envelopeId, completed))) {
      deps.internalGate.logSuppressed('envelope_completed', [envelopeId]);
    } else {
      await deps.emitAppEvent?.('envelope_completed', [envelopeId], {
        envelope_id: envelopeId,
        recipients: recipients.length,
      });
    }
    return { envelopeId, action: 'distributed', recipients: recipients.length, sent };
  }
  return { envelopeId, action: 'partial', recipients: recipients.length, sent };
}
