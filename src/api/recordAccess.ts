/**
 * recordAccess — #40 (spec 0.80.0 F-9.10, AC-318/AC-319, plan 87.11, DD-93).
 *
 * The record page's API. The link alone downloads nothing: before the first
 * download the party proves they control the address the record was sent to,
 * with kysigned's OWN confirmation email (never a platform sign-in, which would
 * create a user for the address):
 *   - a 6-digit code, 15-minute life, bound to its link and to the browser that
 *     asked (the hash of a challenge cookie); at most 10 wrong codes per link for
 *     its whole life, after which only the emailed link confirms (so a forwarded
 *     link gets at most 10 guesses at a million codes, and the real party is
 *     never locked out);
 *   - or the emailed confirm link, which confirms on a button press (a POST: a
 *     mail scanner opening it neither uses it up nor receives the proof).
 * At most 5 confirmation emails an hour per address and per link. A confirmation
 * leaves a proof (a browser cookie whose hash maps to the address) for as long as
 * a sign-in session lasts; it is NOT an account and unlocks only records
 * addressed to that email. Someone signed in to kysigned as that address
 * downloads directly.
 *
 * A download returns a 60-second signed URL plus the record's key and iv (the
 * browser decrypts, DD-93/DD-95), and is issued only while at least 60 s of the
 * hold remain, so no URL outlives the end (F-9.10: no gap). Unknown, altered and
 * expired links get plain answers that reveal nothing about any envelope.
 */
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { EmailProvider } from '../email/types.js';
import type { SignedDownload } from '../db/encryptedStore.js';
import { templates } from '../email/templates.js';

export const MAX_WRONG_CODES_PER_LINK = 10;
export const MAX_CONFIRMATIONS_PER_HOUR = 5;
export const DOWNLOAD_URL_TTL_SECONDS = 60;
export const CODE_TTL_MS = 15 * 60 * 1000;

export interface ChallengeRow {
  id: string;
  link_token_hash: string;
  email: string;
  code_hash: string;
  confirm_token_hash: string;
  browser_hash: string;
  expires_at: Date;
  created_at: Date;
}

export interface LinkView {
  token_hash: string;
  envelope_id: string;
  email: string;
  role: string;
  wrong_codes: number;
  storage_key: string;
  byte_count: number;
  filename: string;
  expires_at: Date;
  deleted_at: Date | null;
}

export interface RecordAccessStore {
  findLink(token: string): Promise<LinkView | null>;
  countChallengesSince(field: 'email' | 'link', value: string, since: Date): Promise<number>;
  createChallenge(c: ChallengeRow): Promise<void>;
  latestChallenge(linkHash: string, browserHash: string, now: Date): Promise<ChallengeRow | null>;
  challengeByConfirm(confirmHash: string, now: Date): Promise<ChallengeRow | null>;
  markChallengeUsed(id: string): Promise<void>;
  bumpWrongCodes(linkHash: string): Promise<number>;
  createProof(tokenHash: string, email: string, expiresAt: Date): Promise<void>;
  proofEmail(tokenHash: string, now: Date): Promise<string | null>;
}

export interface RecordAccessCtx {
  store: RecordAccessStore;
  signedDownload: (key: string, ttlSeconds: number) => Promise<SignedDownload | null>;
  emailProvider: EmailProvider;
  operatorDomain: string;
  baseUrl: string;
  /** How long a proof lasts: a sign-in session's lifetime (F-18). */
  proofTtlMs: number;
  now?: () => Date;
}

type Result = { status: number; body: Record<string, unknown> };

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const codeHash = (challengeId: string, code: string) => sha(`${challengeId}:${code}`);
const UNKNOWN: Result = { status: 404, body: { state: 'unknown', code: 'not_found' } };
const EXPIRED: Result = { status: 410, body: { state: 'expired', code: 'state_record_expired' } };

function nowOf(ctx: RecordAccessCtx): Date {
  return (ctx.now ?? (() => new Date()))();
}

/** The link, or the plain answer for an unknown / altered / expired / deleted one. */
async function liveLink(ctx: RecordAccessCtx, token: string, marginMs = 0): Promise<LinkView | Result> {
  const link = await ctx.store.findLink(token);
  if (!link || link.email === '') return link ? EXPIRED : UNKNOWN; // a blanked link: its record went with an account
  if (link.deleted_at || link.expires_at.getTime() - marginMs <= nowOf(ctx).getTime()) return EXPIRED;
  return link;
}

const isResult = (x: LinkView | Result): x is Result => 'status' in x && 'body' in x;

export async function recordStatus(ctx: RecordAccessCtx, token: string): Promise<Result> {
  const link = await liveLink(ctx, token);
  if (isResult(link)) return link;
  return { status: 200, body: { state: 'live', size_bytes: link.byte_count, expires_at: link.expires_at.toISOString() } };
}

export async function requestConfirmation(ctx: RecordAccessCtx, token: string, browserToken: string): Promise<Result> {
  const link = await liveLink(ctx, token);
  if (isResult(link)) return link;
  const now = nowOf(ctx);
  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  if (
    (await ctx.store.countChallengesSince('email', link.email, hourAgo)) >= MAX_CONFIRMATIONS_PER_HOUR ||
    (await ctx.store.countChallengesSince('link', link.token_hash, hourAgo)) >= MAX_CONFIRMATIONS_PER_HOUR
  ) {
    return {
      status: 429,
      body: { code: 'rate_size_confirmations', error: 'Too many confirmation emails for this address. Try again in an hour.' },
    };
  }
  const id = randomUUID();
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const confirmToken = randomBytes(32).toString('base64url');
  await ctx.store.createChallenge({
    id,
    link_token_hash: link.token_hash,
    email: link.email,
    code_hash: codeHash(id, code),
    confirm_token_hash: sha(confirmToken),
    browser_hash: sha(browserToken),
    expires_at: new Date(now.getTime() + CODE_TTL_MS),
    created_at: now,
  });
  const t = templates.recordConfirmation({
    code,
    // ?r= brings the person back to their own record after the Confirm press.
    confirmUrl: `${ctx.baseUrl.replace(/\/+$/, '')}/record-confirm/${confirmToken}?r=${encodeURIComponent(token)}`,
    minutes: CODE_TTL_MS / 60_000,
    operatorDomain: ctx.operatorDomain,
  });
  await ctx.emailProvider.send({ to: link.email, subject: t.subject, html: t.html, text: t.text, from: t.from, replyTo: t.replyTo });
  return { status: 200, body: { sent: true } };
}

async function newProof(ctx: RecordAccessCtx, email: string): Promise<string> {
  const proof = randomBytes(32).toString('base64url');
  await ctx.store.createProof(sha(proof), email, new Date(nowOf(ctx).getTime() + ctx.proofTtlMs));
  return proof;
}

export async function confirmCode(
  ctx: RecordAccessCtx,
  token: string,
  code: string,
  browserToken: string,
): Promise<Result & { proofToken?: string }> {
  const link = await liveLink(ctx, token);
  if (isResult(link)) return link;
  if (link.wrong_codes >= MAX_WRONG_CODES_PER_LINK) {
    return {
      status: 429,
      body: { code: 'rate_size_codes', error: 'Too many wrong codes for this link. Use the link in the confirmation email instead.' },
    };
  }
  const now = nowOf(ctx);
  const challenge = await ctx.store.latestChallenge(link.token_hash, sha(browserToken), now);
  if (!challenge || typeof code !== 'string' || codeHash(challenge.id, code.trim()) !== challenge.code_hash) {
    await ctx.store.bumpWrongCodes(link.token_hash);
    return { status: 400, body: { code: 'validation_code', error: 'That code is not right, or has expired.' } };
  }
  await ctx.store.markChallengeUsed(challenge.id);
  return { status: 200, body: { confirmed: true }, proofToken: await newProof(ctx, challenge.email) };
}

export async function confirmByLink(ctx: RecordAccessCtx, confirmToken: string): Promise<Result & { proofToken?: string }> {
  const challenge = typeof confirmToken === 'string' ? await ctx.store.challengeByConfirm(sha(confirmToken), nowOf(ctx)) : null;
  if (!challenge) {
    return { status: 410, body: { code: 'state_confirmation_expired', error: 'This confirmation link has expired or was already used.' } };
  }
  await ctx.store.markChallengeUsed(challenge.id);
  return { status: 200, body: { confirmed: true }, proofToken: await newProof(ctx, challenge.email) };
}

export async function recordDownload(
  ctx: RecordAccessCtx,
  token: string,
  proofToken: string | null,
  sessionEmail: string | null,
): Promise<Result> {
  // No URL is issued in the last 60 s of the hold, so none can outlive the end.
  const link = await liveLink(ctx, token, DOWNLOAD_URL_TTL_SECONDS * 1000);
  if (isResult(link)) return link;
  const now = nowOf(ctx);
  const proven = proofToken ? await ctx.store.proofEmail(sha(proofToken), now) : null;
  const who = (proven ?? sessionEmail ?? '').trim().toLowerCase();
  if (!who) {
    return { status: 401, body: { code: 'auth_required', error: 'Confirm your email address to download this record.' } };
  }
  if (who !== link.email) {
    return { status: 403, body: { code: 'auth_wrong_address', error: 'This link belongs to a different email address.' } };
  }
  const dl = await ctx.signedDownload(link.storage_key, DOWNLOAD_URL_TTL_SECONDS);
  if (!dl) return EXPIRED;
  return { status: 200, body: { url: dl.url, key: dl.keyB64, iv: dl.nonceB64, filename: link.filename, size_bytes: dl.byteCount } };
}
