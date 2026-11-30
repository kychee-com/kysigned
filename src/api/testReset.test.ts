/**
 * Test-account reset endpoint tests (F-28 / AC-116).
 *
 * A secret-gated, identity-scoped, test-only purge that clears a single
 * pattern-matched test identity across the four account tables (envelopes,
 * auth_sessions, user_credits, credit_ledger — incl. the signup_grant ledger
 * row) so a fresh trial grant (F-13.4) can re-fire. Guardrails: inert without a
 * reset secret (404), refuses a wrong secret (401), refuses any identity outside
 * the configured pattern with ZERO mutation (403).
 *
 * Identity match is trim+lowercase — the exact form the email/sender_email
 * columns are stored under (userCredits.normalizeEmail); NOT normalizeInbox
 * (which strips gmail-dots/+tags and would miss stored rows). envelope_signers
 * cascade via the ON DELETE CASCADE FK on envelopes, so only the four tables are
 * deleted here.
 *
 * In-memory mock pool matching the pattern from userCredits.test.ts.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resetTestAccount } from '../db/testReset.js';
import { handleTestResetUser } from './testReset.js';
import type { DbPool } from '../db/pool.js';

type Row = Record<string, unknown>;

function createInMemoryPool(): DbPool & {
  _envelopes: Array<{ id: string; sender_email: string; document_hash?: string }>;
  _signers: Array<{ envelope_id: string; signing_token: string }>;
  _apiKeys: Array<{ creator_email: string }>;
  _linkedRecords: Array<{ envelope_id: string; storage_key: string }>;
  _recordLinks: Array<{ envelope_id: string; email: string }>;
  _encryptedObjects: Array<{ storage_key: string }>;
  _pdfBlobs: Array<{ storage_key: string }>;
  _editorUploads: Array<{ owner_kind: string; owner_ref: string }>;
  _downloadProofs: Array<{ email: string }>;
  _downloadChallenges: Array<{ email: string }>;
  _signatureArtifacts: Array<{ envelope_id: string }>;
  _authSessions: Array<{ email: string }>;
  _userCredits: Array<{ email: string }>;
  _creditLedger: Array<{ email: string; source: string }>;
  _attributionCaptures: Array<{ normalized_email: string }>;
  _creatorAttribution: Array<{ normalized_email: string }>;
  _queries: string[];
} {
  const envelopes: Array<{ id: string; sender_email: string; document_hash?: string }> = [];
  const signers: Array<{ envelope_id: string; signing_token: string }> = [];
  const apiKeys: Array<{ creator_email: string }> = [];
  const linkedRecords: Array<{ envelope_id: string; storage_key: string }> = [];
  const recordLinks: Array<{ envelope_id: string; email: string }> = [];
  const encryptedObjects: Array<{ storage_key: string }> = [];
  const pdfBlobs: Array<{ storage_key: string }> = [];
  const editorUploads: Array<{ owner_kind: string; owner_ref: string }> = [];
  const downloadProofs: Array<{ email: string }> = [];
  const downloadChallenges: Array<{ email: string }> = [];
  const signatureArtifacts: Array<{ envelope_id: string }> = [];
  const authSessions: Array<{ email: string }> = [];
  const userCredits: Array<{ email: string }> = [];
  const creditLedger: Array<{ email: string; source: string }> = [];
  const attributionCaptures: Array<{ normalized_email: string }> = [];
  const creatorAttribution: Array<{ normalized_email: string }> = [];
  const queries: string[] = [];

  function del(arr: Array<Record<string, unknown>>, col: string, value: string) {
    const before = arr.length;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i]![col] === value) arr.splice(i, 1);
    }
    return { rows: [], rowCount: before - arr.length } as unknown as import('pg').QueryResult;
  }
  function delIn(arr: Row[], col: string, values: unknown) {
    const set = new Set(values as string[]);
    const before = arr.length;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (set.has(arr[i]![col] as string)) arr.splice(i, 1);
    }
    return { rows: [], rowCount: before - arr.length } as unknown as import('pg').QueryResult;
  }
  const rows = (r: Row[]) => ({ rows: r, rowCount: r.length }) as unknown as import('pg').QueryResult;

  return {
    _envelopes: envelopes,
    _signers: signers,
    _apiKeys: apiKeys,
    _linkedRecords: linkedRecords,
    _recordLinks: recordLinks,
    _encryptedObjects: encryptedObjects,
    _pdfBlobs: pdfBlobs,
    _editorUploads: editorUploads,
    _downloadProofs: downloadProofs,
    _downloadChallenges: downloadChallenges,
    _signatureArtifacts: signatureArtifacts,
    _authSessions: authSessions,
    _userCredits: userCredits,
    _creditLedger: creditLedger,
    _attributionCaptures: attributionCaptures,
    _creatorAttribution: creatorAttribution,
    _queries: queries,
    async query(text: string, values?: unknown[]) {
      const t = text.trim();
      const v = values ?? [];
      queries.push(t);
      const id = v[0] as string;
      // signature_artifacts references envelopes(id) WITHOUT ON DELETE CASCADE, so the reset
      // deletes it FIRST, scoped to the identity's envelopes (envelope_id IN (SELECT id ...)).
      if (/DELETE FROM signature_artifacts WHERE envelope_id IN \(SELECT id FROM envelopes WHERE sender_email = \$1\)/.test(t)) {
        const envIds = new Set(envelopes.filter((e) => e.sender_email === id).map((e) => e.id));
        const before = signatureArtifacts.length;
        for (let i = signatureArtifacts.length - 1; i >= 0; i--) {
          if (envIds.has(signatureArtifacts[i]!.envelope_id)) signatureArtifacts.splice(i, 1);
        }
        return { rows: [], rowCount: before - signatureArtifacts.length } as unknown as import('pg').QueryResult;
      }
      // #179 — the identity's envelopes, their signers and their #40 records, read BEFORE the envelope delete.
      if (/^SELECT id, document_hash FROM envelopes WHERE sender_email = \$1$/.test(t)) {
        return rows(envelopes.filter((e) => e.sender_email === id).map((e) => ({ id: e.id, document_hash: e.document_hash ?? 'h-' + e.id })));
      }
      if (/^SELECT envelope_id, signing_token FROM envelope_signers WHERE envelope_id = ANY\(\$1::uuid\[\]\)$/.test(t)) {
        const ids = new Set(v[0] as string[]);
        return rows(signers.filter((s) => ids.has(s.envelope_id)));
      }
      if (/^SELECT storage_key FROM linked_records WHERE envelope_id = ANY\(\$1::uuid\[\]\)$/.test(t)) {
        const ids = new Set(v[0] as string[]);
        return rows(linkedRecords.filter((r) => ids.has(r.envelope_id)).map((r) => ({ storage_key: r.storage_key })));
      }
      if (/^SELECT DISTINCT document_hash FROM envelopes WHERE document_hash = ANY\(\$1::text\[\]\) AND sender_email <> \$2$/.test(t)) {
        const hashes = new Set(v[0] as string[]);
        const out = new Set(envelopes.filter((e) => e.sender_email !== v[1] && hashes.has(e.document_hash ?? 'h-' + e.id)).map((e) => e.document_hash));
        return rows([...out].map((h) => ({ document_hash: h })));
      }
      if (/^DELETE FROM encrypted_objects WHERE storage_key = ANY\(\$1::text\[\]\)$/.test(t)) return delIn(encryptedObjects as never, 'storage_key', v[0]);
      if (/^DELETE FROM pdf_blobs WHERE storage_key = ANY\(\$1::text\[\]\)$/.test(t)) return delIn(pdfBlobs as never, 'storage_key', v[0]);
      if (/^DELETE FROM linked_records WHERE envelope_id = ANY\(\$1::uuid\[\]\)$/.test(t)) return delIn(linkedRecords as never, 'envelope_id', v[0]);
      if (/^DELETE FROM record_links WHERE envelope_id = ANY\(\$1::uuid\[\]\)$/.test(t)) return delIn(recordLinks as never, 'envelope_id', v[0]);
      if (/^DELETE FROM api_keys WHERE creator_email = \$1$/.test(t)) return del(apiKeys as never, 'creator_email', id);
      if (/^DELETE FROM editor_uploads WHERE owner_kind = 'session' AND owner_ref = \$1$/.test(t)) {
        const before = editorUploads.length;
        for (let i = editorUploads.length - 1; i >= 0; i--) {
          if (editorUploads[i]!.owner_kind === 'session' && editorUploads[i]!.owner_ref === id) editorUploads.splice(i, 1);
        }
        return { rows: [], rowCount: before - editorUploads.length } as unknown as import('pg').QueryResult;
      }
      if (/^DELETE FROM download_proofs WHERE email = \$1$/.test(t)) return del(downloadProofs as never, 'email', id);
      if (/^DELETE FROM download_challenges WHERE email = \$1$/.test(t)) return del(downloadChallenges as never, 'email', id);
      if (/DELETE FROM envelopes WHERE sender_email = \$1/.test(t)) return del(envelopes as never, 'sender_email', id);
      if (/DELETE FROM auth_sessions WHERE email = \$1/.test(t)) return del(authSessions as never, 'email', id);
      if (/DELETE FROM user_credits WHERE email = \$1/.test(t)) return del(userCredits as never, 'email', id);
      if (/DELETE FROM credit_ledger WHERE email = \$1/.test(t)) return del(creditLedger as never, 'email', id);
      // F-37: attribution rows key by the NORMALIZED inbox (normalizeInbox form).
      if (/DELETE FROM attribution_captures WHERE normalized_email = \$1/.test(t)) return del(attributionCaptures as never, 'normalized_email', id);
      if (/DELETE FROM creator_attribution WHERE normalized_email = \$1/.test(t)) return del(creatorAttribution as never, 'normalized_email', id);
      throw new Error(`Unexpected query: ${t}`);
    },
    async end() {},
  };
}

describe('resetTestAccount — DAO purge across the four tables (F-28 / AC-116)', () => {
  it('purges the identity from all four tables (trim+lowercase match), leaving others', async () => {
    const pool = createInMemoryPool();
    pool._envelopes.push({ id: 'e1', sender_email: 'redteam@kysigned.com' }, { id: 'e2', sender_email: 'other@x.com' });
    // e1 is a COMPLETED redteam envelope → it has a signature_artifact. This is the FK
    // that (without this fix) makes the envelope delete fail — signature_artifacts has no
    // ON DELETE CASCADE, so it must be purged first.
    pool._signatureArtifacts.push({ envelope_id: 'e1' }, { envelope_id: 'e2' });
    pool._authSessions.push({ email: 'redteam@kysigned.com' });
    pool._userCredits.push({ email: 'redteam@kysigned.com' });
    pool._creditLedger.push(
      { email: 'redteam@kysigned.com', source: 'signup_grant' },
      { email: 'redteam@kysigned.com', source: 'envelope' },
      { email: 'other@x.com', source: 'signup_grant' },
    );

    // mixed case + surrounding whitespace → normalizes to the stored form
    const r = await resetTestAccount(pool, '  RedTeam@Kysigned.com ');

    assert.equal(r.identity, 'redteam@kysigned.com');
    assert.equal(r.signatureArtifactsDeleted, 1); // e1's artifact — the FK-cascade gap this fix closes
    assert.equal(r.envelopesDeleted, 1);
    assert.equal(r.authSessionsDeleted, 1);
    assert.equal(r.userCreditsDeleted, 1);
    assert.equal(r.creditLedgerDeleted, 2); // includes the signup_grant row → trap re-opens
    assert.equal(pool._signatureArtifacts.length, 1); // other@x.com's artifact (e2) survives
    assert.equal(pool._envelopes.length, 1); // other@x.com envelope survives
    assert.equal(pool._creditLedger.length, 1); // other@x.com ledger survives
    assert.equal(pool._userCredits.length, 0);
  });

  it('F-37: purges the identity\'s attribution rows keyed by the NORMALIZED inbox (gmail dots/+tags collapse)', async () => {
    const pool = createInMemoryPool();
    pool._attributionCaptures.push(
      { normalized_email: 'redteam@gmail.com' },
      { normalized_email: 'other@x.com' },
    );
    pool._creatorAttribution.push(
      { normalized_email: 'redteam@gmail.com' },
      { normalized_email: 'other@x.com' },
    );
    // The stored key is the normalizeInbox form — a dotted/+tagged sign-in variant
    // must still purge it (trim+lowercase alone would MISS these rows).
    const r = await resetTestAccount(pool, ' Red.Team+probe@GMail.com ');
    assert.equal(r.attributionCapturesDeleted, 1);
    assert.equal(r.creatorAttributionDeleted, 1);
    assert.equal(pool._attributionCaptures.length, 1, "other identity's capture survives");
    assert.equal(pool._creatorAttribution.length, 1, "other identity's stamp survives");
  });

  it('#179: purges the identity\'s API keys, its #40 records, links, stored objects, uploads and download proofs, leaving others', async () => {
    const pool = createInMemoryPool();
    const me = 'redteam-paywall@kysigned.com';
    pool._envelopes.push(
      { id: 'e1', sender_email: me, document_hash: 'hmine' },
      { id: 'e2', sender_email: me, document_hash: 'hshared' },
      { id: 'e3', sender_email: 'other@x.com', document_hash: 'hshared' },
    );
    pool._signers.push(
      { envelope_id: 'e1', signing_token: 't1' },
      { envelope_id: 'e2', signing_token: 't2' },
      { envelope_id: 'e3', signing_token: 't3' },
    );
    pool._apiKeys.push({ creator_email: me }, { creator_email: me }, { creator_email: 'other@x.com' });
    pool._linkedRecords.push(
      { envelope_id: 'e1', storage_key: 'records/e1/record.pdf' },
      { envelope_id: 'e3', storage_key: 'records/e3/record.pdf' },
    );
    pool._recordLinks.push({ envelope_id: 'e1', email: me }, { envelope_id: 'e1', email: 'signer@y.com' }, { envelope_id: 'e3', email: 'z@z.com' });
    pool._encryptedObjects.push(
      { storage_key: 'records/e1/record.pdf' },
      { storage_key: 'envelopes/hmine/document.pdf' },
      { storage_key: 'envelopes/hmine/cover-t1.pdf' },
      { storage_key: 'envelopes/hmine/signer-t1.pdf' },
      { storage_key: 'envelopes/hshared/document.pdf' }, // still e3's document: must survive
      { storage_key: 'envelopes/hshared/cover-t3.pdf' },
      { storage_key: 'records/e3/record.pdf' },
    );
    pool._pdfBlobs.push({ storage_key: 'envelopes/hshared/cover-t2.pdf' }, { storage_key: 'envelopes/hshared/cover-t3.pdf' });
    pool._editorUploads.push(
      { owner_kind: 'session', owner_ref: me },
      { owner_kind: 'session', owner_ref: 'other@x.com' },
      { owner_kind: 'guest', owner_ref: 'guest' },
    );
    pool._downloadProofs.push({ email: me }, { email: 'other@x.com' });
    pool._downloadChallenges.push({ email: me }, { email: 'other@x.com' });

    const r = await resetTestAccount(pool, ' RedTeam-Paywall@kysigned.com ');

    assert.equal(r.apiKeysDeleted, 2, 'a key the identity minted stops working after a reset');
    assert.deepEqual(pool._apiKeys, [{ creator_email: 'other@x.com' }]);
    assert.equal(r.linkedRecordsDeleted, 1);
    assert.deepEqual(pool._linkedRecords.map((x) => x.envelope_id), ['e3']);
    assert.equal(r.recordLinksDeleted, 2);
    assert.deepEqual(pool._recordLinks.map((x) => x.envelope_id), ['e3']);
    assert.deepEqual(
      pool._encryptedObjects.map((x) => x.storage_key).sort(),
      ['envelopes/hshared/cover-t3.pdf', 'envelopes/hshared/document.pdf', 'records/e3/record.pdf'],
      'the record, the unshared document and the per-signer files go; a document another sender still uses stays',
    );
    assert.equal(r.encryptedObjectsDeleted, 4);
    assert.deepEqual(pool._pdfBlobs.map((x) => x.storage_key), ['envelopes/hshared/cover-t3.pdf']);
    assert.equal(r.pdfBlobsDeleted, 1);
    assert.equal(r.editorUploadsDeleted, 1);
    assert.equal(pool._editorUploads.length, 2, "another creator's and guests' uploads survive");
    assert.equal(r.downloadProofsDeleted, 1);
    assert.equal(r.downloadChallengesDeleted, 1);
    assert.equal(r.envelopesDeleted, 2);
    assert.deepEqual(pool._envelopes.map((e) => e.id), ['e3']);
    // The records are read before the envelopes go (their ids are the only link).
    const firstEnvDelete = pool._queries.findIndex((q) => q.startsWith('DELETE FROM envelopes'));
    const recordDelete = pool._queries.findIndex((q) => q.startsWith('DELETE FROM linked_records'));
    assert.ok(recordDelete >= 0 && recordDelete < firstEnvDelete);
  });

  it('returns zero counts for an identity with no rows (idempotent)', async () => {
    const pool = createInMemoryPool();
    const r = await resetTestAccount(pool, 'nobody@kysigned.com');
    assert.equal(r.signatureArtifactsDeleted, 0);
    assert.equal(r.envelopesDeleted, 0);
    assert.equal(r.authSessionsDeleted, 0);
    assert.equal(r.userCreditsDeleted, 0);
    assert.equal(r.creditLedgerDeleted, 0);
  });
});

describe('handleTestResetUser — secret + identity gating (F-28 / AC-116)', () => {
  const pattern = /^redteam.*@kysigned\.com$/;

  it('with the secret and a pattern-matched identity, purges and returns 200', async () => {
    const pool = createInMemoryPool();
    pool._userCredits.push({ email: 'redteam@kysigned.com' });
    pool._creditLedger.push({ email: 'redteam@kysigned.com', source: 'signup_grant' });

    const r = await handleTestResetUser(
      { pool, resetSecret: 'S3CRET', identityPattern: pattern },
      { email: 'redteam@kysigned.com', secret: 'S3CRET' },
    );

    assert.equal(r.status, 200);
    assert.equal(pool._userCredits.length, 0);
    assert.equal(pool._creditLedger.length, 0);
  });

  it('refuses an identity outside the pattern with 403 and ZERO mutation', async () => {
    const pool = createInMemoryPool();
    pool._userCredits.push({ email: 'realuser@example.com' });

    const r = await handleTestResetUser(
      { pool, resetSecret: 'S3CRET', identityPattern: pattern },
      { email: 'realuser@example.com', secret: 'S3CRET' },
    );

    assert.equal(r.status, 403);
    assert.equal(pool._userCredits.length, 1); // real user untouched
    assert.equal(pool._queries.length, 0); // no DELETE was ever issued
  });

  it('is disabled (404) when no reset secret is configured — cannot reach any data', async () => {
    const pool = createInMemoryPool();
    pool._userCredits.push({ email: 'redteam@kysigned.com' });

    const r = await handleTestResetUser(
      { pool, resetSecret: undefined, identityPattern: pattern },
      { email: 'redteam@kysigned.com', secret: 'anything' },
    );

    assert.equal(r.status, 404);
    assert.equal(pool._userCredits.length, 1); // untouched
    assert.equal(pool._queries.length, 0);
  });

  it('rejects a wrong secret with 401 and zero mutation', async () => {
    const pool = createInMemoryPool();
    pool._userCredits.push({ email: 'redteam@kysigned.com' });

    const r = await handleTestResetUser(
      { pool, resetSecret: 'S3CRET', identityPattern: pattern },
      { email: 'redteam@kysigned.com', secret: 'WRONG' },
    );

    assert.equal(r.status, 401);
    assert.equal(pool._userCredits.length, 1);
    assert.equal(pool._queries.length, 0);
  });

  it('fail-closed: with a secret but NO pattern configured, refuses all (403)', async () => {
    const pool = createInMemoryPool();
    pool._userCredits.push({ email: 'redteam@kysigned.com' });

    const r = await handleTestResetUser(
      { pool, resetSecret: 'S3CRET', identityPattern: undefined },
      { email: 'redteam@kysigned.com', secret: 'S3CRET' },
    );

    assert.equal(r.status, 403);
    assert.equal(pool._userCredits.length, 1);
  });
});
