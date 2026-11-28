/**
 * recordAccess.test.ts — #40 (spec 0.80.0 F-9.10, AC-318/AC-319, plan 87.11, DD-93).
 *
 * The link alone downloads nothing. A party proves they control the address the
 * record was sent to with kysigned's OWN confirmation email (a 6-digit code bound
 * to the link and the browser that asked, or an emailed link confirmed by a
 * button press); no account and no platform user is created. The proof (a
 * browser cookie) lasts a session's length and unlocks only records addressed to
 * that email. Someone signed in to kysigned as that address downloads directly.
 * A download hands back a 60-second signed URL plus the key (the browser
 * decrypts), issued only while 60 s of the hold remain: no gap at the end.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { EmailMessage } from '../email/types.js';
import {
  recordStatus,
  requestConfirmation,
  confirmCode,
  confirmByLink,
  recordDownload,
  MAX_WRONG_CODES_PER_LINK,
  MAX_CONFIRMATIONS_PER_HOUR,
  DOWNLOAD_URL_TTL_SECONDS,
  type RecordAccessCtx,
  type RecordAccessStore,
} from './recordAccess.js';

const T0 = new Date('2026-11-28T10:00:00.000Z');
const END = new Date(T0.getTime() + 30 * 86_400_000);
const h = (s: string) => createHash('sha256').update(s).digest('hex');
const TOKEN_A = 'A'.repeat(43);
const TOKEN_B = 'B'.repeat(43);

function memStore() {
  const links = new Map<string, { token_hash: string; envelope_id: string; email: string; role: string; wrong_codes: number }>();
  const records = new Map<string, { storage_key: string; byte_count: number; filename: string; expires_at: Date; deleted_at: Date | null }>();
  const challenges: Array<Record<string, unknown>> = [];
  const proofs = new Map<string, { email: string; expires_at: Date }>();
  const add = (token: string, envelope: string, email: string) => {
    links.set(h(token), { token_hash: h(token), envelope_id: envelope, email, role: 'signee', wrong_codes: 0 });
    if (!records.has(envelope)) records.set(envelope, { storage_key: `records/${envelope}/record.pdf`, byte_count: 23_400_000, filename: 'NDA-evidence-bundle.pdf', expires_at: END, deleted_at: null });
  };
  const store: RecordAccessStore = {
    async findLink(token) {
      const l = links.get(h(token));
      if (!l) return null;
      return { ...l, ...records.get(l.envelope_id)! };
    },
    async countChallengesSince(field, value, since) {
      return challenges.filter((c) => c[field === 'email' ? 'email' : 'link_token_hash'] === value && (c.created_at as Date) > since).length;
    },
    async createChallenge(c) { challenges.push({ ...c, used_at: null }); },
    async latestChallenge(linkHash, browserHash, now) {
      return [...challenges].reverse().find((c) => c.link_token_hash === linkHash && c.browser_hash === browserHash && !c.used_at && (c.expires_at as Date) > now) as never ?? null;
    },
    async challengeByConfirm(confirmHash, now) {
      return challenges.find((c) => c.confirm_token_hash === confirmHash && !c.used_at && (c.expires_at as Date) > now) as never ?? null;
    },
    async markChallengeUsed(id) { const c = challenges.find((x) => x.id === id); if (c) c.used_at = new Date(); },
    async bumpWrongCodes(linkHash) { const l = links.get(linkHash)!; l.wrong_codes += 1; return l.wrong_codes; },
    async createProof(tokenHash, email, expiresAt) { proofs.set(tokenHash, { email, expires_at: expiresAt }); },
    async proofEmail(tokenHash, now) { const p = proofs.get(tokenHash); return p && p.expires_at > now ? p.email : null; },
  };
  return { store, add, links, records, challenges, proofs };
}

function setup(now = T0) {
  const m = memStore();
  m.add(TOKEN_A, 'env-1', 'alice@x.com');
  m.add(TOKEN_B, 'env-1', 'bob@y.com');
  const sent: EmailMessage[] = [];
  let clock = now;
  const signed: Array<[string, number]> = [];
  const ctx: RecordAccessCtx = {
    store: m.store,
    signedDownload: async (key, ttl) => { signed.push([key, ttl]); return { url: `https://cdn.test/${key}`, keyB64: 'KEY', nonceB64: 'IV', byteCount: 23_400_000 }; },
    emailProvider: { async send(msg) { sent.push(msg); return { messageId: `m${sent.length}` }; } },
    operatorDomain: 'kysigned.com',
    baseUrl: 'https://kysigned.com',
    proofTtlMs: 7 * 86_400_000,
    now: () => clock,
  };
  const codeFrom = (i = sent.length - 1) => /\b(\d{6})\b/.exec(sent[i]!.text)![1]!;
  const confirmFrom = (i = sent.length - 1) => /record-confirm\/([A-Za-z0-9_-]{43})/.exec(sent[i]!.text)![1]!;
  return { m, ctx, sent, signed, codeFrom, confirmFrom, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}

describe('#40 the record API and the download proof (plan 87.11, DD-93)', () => {
  it('constants: 10 wrong codes per link, 5 confirmations an hour, 60-second URLs', () => {
    assert.equal(MAX_WRONG_CODES_PER_LINK, 10);
    assert.equal(MAX_CONFIRMATIONS_PER_HOUR, 5);
    assert.equal(DOWNLOAD_URL_TTL_SECONDS, 60);
  });

  it('status: a live link shows only the size and end; unknown and altered tokens get the same plain 404', async () => {
    const s = setup();
    const live = await recordStatus(s.ctx, TOKEN_A);
    assert.equal(live.status, 200);
    assert.deepEqual(live.body, { state: 'live', size_bytes: 23_400_000, expires_at: END.toISOString() });
    for (const t of ['C'.repeat(43), TOKEN_A.slice(0, 42) + 'Z', 'nope']) {
      const r = await recordStatus(s.ctx, t);
      assert.equal(r.status, 404);
      assert.deepEqual(r.body, { state: 'unknown', code: 'not_found' });
    }
  });

  it('AC-319: no proof → no URL and no key', async () => {
    const s = setup();
    const r = await recordDownload(s.ctx, TOKEN_A, null, null);
    assert.equal(r.status, 401);
    assert.ok(!('url' in r.body) && !('key' in r.body));
    assert.equal(s.signed.length, 0);
  });

  it('AC-318: a code emailed to the party\'s own address, entered in the same browser, unlocks the download; no account is created', async () => {
    const s = setup();
    const ask = await requestConfirmation(s.ctx, TOKEN_A, 'browser-1');
    assert.equal(ask.status, 200);
    assert.equal(s.sent.length, 1);
    assert.equal(s.sent[0]!.to, 'alice@x.com');
    assert.equal(s.sent[0]!.from, 'notifications@kysigned.com');
    const ok = await confirmCode(s.ctx, TOKEN_A, s.codeFrom(), 'browser-1');
    assert.equal(ok.status, 200);
    assert.ok(ok.proofToken);
    const dl = await recordDownload(s.ctx, TOKEN_A, ok.proofToken!, null);
    assert.equal(dl.status, 200);
    assert.deepEqual(dl.body, { url: 'https://cdn.test/records/env-1/record.pdf', key: 'KEY', iv: 'IV', filename: 'NDA-evidence-bundle.pdf', size_bytes: 23_400_000 });
    assert.deepEqual(s.signed, [['records/env-1/record.pdf', 60]]);
    assert.equal(s.m.proofs.size, 1, 'a proof row, not an account');
  });

  it('the emailed confirm link (confirmed by a button press, a POST) also proves the address, in whichever browser presses it', async () => {
    const s = setup();
    await requestConfirmation(s.ctx, TOKEN_A, 'browser-1');
    const ok = await confirmByLink(s.ctx, s.confirmFrom());
    assert.equal(ok.status, 200);
    assert.equal((await recordDownload(s.ctx, TOKEN_A, ok.proofToken!, null)).status, 200);
    const again = await confirmByLink(s.ctx, s.confirmFrom());
    assert.equal(again.status, 410, 'used once');
  });

  it('AC-319: a proof for another address downloads nothing (another party\'s link, or an outsider)', async () => {
    const s = setup();
    await requestConfirmation(s.ctx, TOKEN_B, 'browser-bob');
    const bob = await confirmCode(s.ctx, TOKEN_B, s.codeFrom(), 'browser-bob');
    const r = await recordDownload(s.ctx, TOKEN_A, bob.proofToken!, null);
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'auth_wrong_address');
    const outsider = await recordDownload(s.ctx, TOKEN_A, null, 'mallory@evil.test');
    assert.equal(outsider.status, 403);
  });

  it('someone signed in to kysigned as the party\'s address downloads directly', async () => {
    const s = setup();
    const r = await recordDownload(s.ctx, TOKEN_A, null, 'Alice@X.com');
    assert.equal(r.status, 200);
  });

  it('a code is bound to its link and to the browser that asked', async () => {
    const s = setup();
    await requestConfirmation(s.ctx, TOKEN_A, 'browser-1');
    const code = s.codeFrom();
    assert.equal((await confirmCode(s.ctx, TOKEN_A, code, 'browser-2')).status, 400, 'another browser');
    assert.equal((await confirmCode(s.ctx, TOKEN_B, code, 'browser-1')).status, 400, 'another link');
    assert.equal((await confirmCode(s.ctx, TOKEN_A, code, 'browser-1')).status, 200);
  });

  it('a code lives 15 minutes', async () => {
    const s = setup();
    await requestConfirmation(s.ctx, TOKEN_A, 'b');
    const code = s.codeFrom();
    s.advance(15 * 60_000 + 1);
    assert.equal((await confirmCode(s.ctx, TOKEN_A, code, 'b')).status, 400);
  });

  it('10 wrong codes per link for its whole life; an 11th is refused even if correct, while the emailed link still confirms', async () => {
    const s = setup();
    await requestConfirmation(s.ctx, TOKEN_A, 'b');
    const code = s.codeFrom();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < MAX_WRONG_CODES_PER_LINK; i++) {
      assert.equal((await confirmCode(s.ctx, TOKEN_A, wrong, 'b')).status, 400);
    }
    const locked = await confirmCode(s.ctx, TOKEN_A, code, 'b');
    assert.equal(locked.status, 429);
    assert.equal(locked.body.code, 'rate_size_codes');
    const viaLink = await confirmByLink(s.ctx, s.confirmFrom());
    assert.equal(viaLink.status, 200);
  });

  it('at most 5 confirmation emails an hour per address and per link', async () => {
    const s = setup();
    for (let i = 0; i < MAX_CONFIRMATIONS_PER_HOUR; i++) assert.equal((await requestConfirmation(s.ctx, TOKEN_A, 'b')).status, 200);
    const sixth = await requestConfirmation(s.ctx, TOKEN_A, 'b');
    assert.equal(sixth.status, 429);
    assert.equal(sixth.body.code, 'rate_size_confirmations');
    assert.equal(s.sent.length, 5);
    s.advance(60 * 60_000 + 1);
    assert.equal((await requestConfirmation(s.ctx, TOKEN_A, 'b')).status, 200);
  });

  it('no gap at the end: 61 s before it a URL is issued (60 s life), 59 s before it the expired answer', async () => {
    const early = setup(new Date(END.getTime() - 61_000));
    assert.equal((await recordDownload(early.ctx, TOKEN_A, null, 'alice@x.com')).status, 200);
    const late = setup(new Date(END.getTime() - 59_000));
    const r = await recordDownload(late.ctx, TOKEN_A, null, 'alice@x.com');
    assert.equal(r.status, 410);
    assert.equal(r.body.state, 'expired');
    assert.equal(late.signed.length, 0);
  });

  it('after the end (or once deleted) the link opens the expired page and nothing more can be requested', async () => {
    const s = setup(new Date(END.getTime() + 1));
    const st = await recordStatus(s.ctx, TOKEN_A);
    assert.equal(st.status, 410);
    assert.deepEqual(st.body, { state: 'expired', code: 'state_record_expired' });
    assert.equal((await requestConfirmation(s.ctx, TOKEN_A, 'b')).status, 410);
    assert.equal(s.sent.length, 0);
    const deleted = setup();
    deleted.m.records.get('env-1')!.deleted_at = T0;
    assert.equal((await recordStatus(deleted.ctx, TOKEN_A)).status, 410);
  });

  it('the confirmation email names the code, the confirm link, and nothing about the envelope; no em- or en-dash', async () => {
    const s = setup();
    await requestConfirmation(s.ctx, TOKEN_A, 'b');
    const m = s.sent[0]!;
    assert.match(m.text, /\b\d{6}\b/);
    assert.match(m.text, /https:\/\/kysigned\.com\/record-confirm\/[A-Za-z0-9_-]{43}/);
    assert.ok(!/NDA|env-1/.test(m.text + m.html + m.subject));
    assert.ok(![m.subject, m.html, m.text].some((x) => /[–—]/.test(x)));
  });
});

describe('#40 the emailed confirm link brings the person back to their record (plan 87.12)', () => {
  it('the confirm URL carries ?r=<the record link> so the page can continue to the download', async () => {
    const s = setup();
    await requestConfirmation(s.ctx, TOKEN_A, 'b');
    assert.match(s.sent[0]!.text, new RegExp(`/record-confirm/[A-Za-z0-9_-]{43}\\?r=${TOKEN_A}`));
  });
});
