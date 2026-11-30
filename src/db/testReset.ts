/**
 * testReset — test-only purge of a single identity across the four account
 * tables so a fresh trial grant (F-13.4) can re-fire. Backs the F-28
 * test-account reset endpoint; NEVER reachable without KYSIGNED_TEST_RESET_SECRET.
 *
 * Identity match is trim+lowercase (matching userCredits.normalizeEmail) — the
 * exact form the email/sender_email columns are stored under. NOT normalizeInbox
 * (whose gmail-dot / +tag stripping would fail to match stored rows). The
 * signup_grant ledger row is caught by its `email` column, which re-opens the
 * one-grant-per-normalized-email trap (F-13.6). envelope_signers are removed by the
 * ON DELETE CASCADE FK on envelopes; signature_artifacts is NOT cascaded, so it is
 * deleted FIRST (scoped to the identity's envelopes) or the envelope delete would
 * FK-fail for any identity that has a completed/signed envelope.
 *
 * #179 — a "never-seen state" also means the identity's creator API keys (F-30)
 * and everything #40 keeps for its envelopes: the linked records and their link
 * rows (no foreign key to envelopes, so they are read and deleted BEFORE the
 * envelopes go), the stored documents, covers and signer PDFs at their real keys
 * (both backends: pdf_blobs and encrypted_objects), its editor uploads, and its
 * download proofs and challenges. Deleting an encrypted_objects row is the
 * deletion (DD-88: the key exists only there), so this stays a database-only
 * purge inside kysigned's own tables (F-28.2). A document another sender's
 * envelope still uses (it is content-addressed, stored once) is kept.
 */
import type { DbPool } from './pool.js';
import { normalizeInbox } from '../api/signerInboxGuard.js';
import { documentBlobKey } from '../pdf/documentKey.js';
import { coverBlobKey, signerPdfBlobKey } from '../pdf/blobKeys.js';

export interface ResetReport {
  identity: string;
  signatureArtifactsDeleted: number;
  envelopesDeleted: number;
  authSessionsDeleted: number;
  userCreditsDeleted: number;
  creditLedgerDeleted: number;
  /** F-37 — pending captures + the establishment stamp (keyed by normalizeInbox). */
  attributionCapturesDeleted: number;
  creatorAttributionDeleted: number;
  /** #179 — F-30 creator API keys. */
  apiKeysDeleted: number;
  /** #179 — #40 linked records and their per-party link rows. */
  linkedRecordsDeleted: number;
  recordLinksDeleted: number;
  /** #179 — stored documents, covers, signer PDFs and records, in each backend. */
  encryptedObjectsDeleted: number;
  pdfBlobsDeleted: number;
  /** #179 — the identity's web-editor uploads, download proofs and challenges. */
  editorUploadsDeleted: number;
  downloadProofsDeleted: number;
  downloadChallengesDeleted: number;
}

function normalizeIdentity(email: string): string {
  return email.trim().toLowerCase();
}

export async function resetTestAccount(pool: DbPool, email: string): Promise<ResetReport> {
  const identity = normalizeIdentity(email);
  // #179 — what hangs off the identity's envelopes, read while the envelopes still exist.
  const envs = (await pool.query(`SELECT id, document_hash FROM envelopes WHERE sender_email = $1`, [identity]))
    .rows as Array<{ id: string; document_hash: string }>;
  const envelopeIds = envs.map((e) => e.id);
  const objectKeys: string[] = [];
  let linked = 0;
  let links = 0;
  if (envelopeIds.length > 0) {
    const signers = (
      await pool.query(`SELECT envelope_id, signing_token FROM envelope_signers WHERE envelope_id = ANY($1::uuid[])`, [envelopeIds])
    ).rows as Array<{ envelope_id: string; signing_token: string }>;
    const hashOf = new Map(envs.map((e) => [e.id, e.document_hash]));
    for (const s of signers) {
      const hash = hashOf.get(s.envelope_id);
      if (hash) objectKeys.push(coverBlobKey(hash, s.signing_token), signerPdfBlobKey(hash, s.signing_token));
    }
    const hashes = [...new Set(envs.map((e) => e.document_hash).filter(Boolean))];
    const stillUsed = new Set(
      (
        await pool.query(
          `SELECT DISTINCT document_hash FROM envelopes WHERE document_hash = ANY($1::text[]) AND sender_email <> $2`,
          [hashes, identity],
        )
      ).rows.map((r) => (r as { document_hash: string }).document_hash),
    );
    for (const h of hashes) if (!stillUsed.has(h)) objectKeys.push(documentBlobKey(h));
    const records = (await pool.query(`SELECT storage_key FROM linked_records WHERE envelope_id = ANY($1::uuid[])`, [envelopeIds]))
      .rows as Array<{ storage_key: string }>;
    objectKeys.push(...records.map((r) => r.storage_key));
    linked = (await pool.query(`DELETE FROM linked_records WHERE envelope_id = ANY($1::uuid[])`, [envelopeIds])).rowCount ?? 0;
    links = (await pool.query(`DELETE FROM record_links WHERE envelope_id = ANY($1::uuid[])`, [envelopeIds])).rowCount ?? 0;
  }
  let encObjects = 0;
  let blobs = 0;
  if (objectKeys.length > 0) {
    encObjects = (await pool.query(`DELETE FROM encrypted_objects WHERE storage_key = ANY($1::text[])`, [objectKeys])).rowCount ?? 0;
    blobs = (await pool.query(`DELETE FROM pdf_blobs WHERE storage_key = ANY($1::text[])`, [objectKeys])).rowCount ?? 0;
  }
  const keys = await pool.query(`DELETE FROM api_keys WHERE creator_email = $1`, [identity]);
  const uploads = await pool.query(`DELETE FROM editor_uploads WHERE owner_kind = 'session' AND owner_ref = $1`, [identity]);
  const proofs = await pool.query(`DELETE FROM download_proofs WHERE email = $1`, [identity]);
  const challenges = await pool.query(`DELETE FROM download_challenges WHERE email = $1`, [identity]);
  // signature_artifacts references envelopes(id) with NO ON DELETE CASCADE, so it MUST be
  // deleted before the envelopes (scoped to the identity's own envelopes) — otherwise the
  // envelope delete FK-fails for any identity that has a completed/signed envelope.
  const art = await pool.query(
    `DELETE FROM signature_artifacts WHERE envelope_id IN (SELECT id FROM envelopes WHERE sender_email = $1)`,
    [identity],
  );
  const env = await pool.query(`DELETE FROM envelopes WHERE sender_email = $1`, [identity]);
  const sess = await pool.query(`DELETE FROM auth_sessions WHERE email = $1`, [identity]);
  const cred = await pool.query(`DELETE FROM user_credits WHERE email = $1`, [identity]);
  const ledg = await pool.query(`DELETE FROM credit_ledger WHERE email = $1`, [identity]);
  // F-37 — attribution rows key by the NORMALIZED inbox (normalizeInbox — the
  // same F-3.2a form the capture/bind DAO writes), NOT the trim+lowercase form
  // above: a dotted/+tagged sign-in variant must still purge its rows so a
  // reset identity re-establishes fresh (organic or newly-attributed).
  const inbox = normalizeInbox(identity);
  const capt = await pool.query(`DELETE FROM attribution_captures WHERE normalized_email = $1`, [inbox]);
  const attr = await pool.query(`DELETE FROM creator_attribution WHERE normalized_email = $1`, [inbox]);
  return {
    identity,
    signatureArtifactsDeleted: art.rowCount ?? 0,
    envelopesDeleted: env.rowCount ?? 0,
    authSessionsDeleted: sess.rowCount ?? 0,
    userCreditsDeleted: cred.rowCount ?? 0,
    creditLedgerDeleted: ledg.rowCount ?? 0,
    attributionCapturesDeleted: capt.rowCount ?? 0,
    creatorAttributionDeleted: attr.rowCount ?? 0,
    apiKeysDeleted: keys.rowCount ?? 0,
    linkedRecordsDeleted: linked,
    recordLinksDeleted: links,
    encryptedObjectsDeleted: encObjects,
    pdfBlobsDeleted: blobs,
    editorUploadsDeleted: uploads.rowCount ?? 0,
    downloadProofsDeleted: proofs.rowCount ?? 0,
    downloadChallengesDeleted: challenges.rowCount ?? 0,
  };
}
