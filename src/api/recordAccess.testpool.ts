/**
 * recordAccess.testpool — #40 (plan 87.11): an in-memory RecordAccessStore for
 * route tests (the module's own tests carry the full behavior).
 */
import { createHash } from 'node:crypto';
import type { RecordAccessStore, ChallengeRow } from './recordAccess.js';

const h = (s: string) => createHash('sha256').update(s).digest('hex');

export function memRecordAccessStore(end: Date) {
  const links = new Map<string, { token_hash: string; envelope_id: string; email: string; role: string; wrong_codes: number }>();
  const challenges: Array<ChallengeRow & { used_at: Date | null }> = [];
  const proofs = new Map<string, { email: string; expires_at: Date }>();
  const record = { storage_key: 'records/env-1/record.pdf', byte_count: 23_400_000, filename: 'NDA-evidence-bundle.pdf', expires_at: end, deleted_at: null as Date | null };
  const store: RecordAccessStore = {
    async findLink(token) { const l = links.get(h(token)); return l ? { ...l, ...record } : null; },
    async countChallengesSince(field, value, since) {
      return challenges.filter((c) => (field === 'email' ? c.email : c.link_token_hash) === value && c.created_at > since).length;
    },
    async createChallenge(c) { challenges.push({ ...c, used_at: null }); },
    async latestChallenge(lh, bh, now) {
      return [...challenges].reverse().find((c) => c.link_token_hash === lh && c.browser_hash === bh && !c.used_at && c.expires_at > now) ?? null;
    },
    async challengeByConfirm(ch, now) { return challenges.find((c) => c.confirm_token_hash === ch && !c.used_at && c.expires_at > now) ?? null; },
    async markChallengeUsed(id) { const c = challenges.find((x) => x.id === id); if (c) c.used_at = new Date(); },
    async bumpWrongCodes(lh) { const l = links.get(lh)!; l.wrong_codes += 1; return l.wrong_codes; },
    async createProof(th, email, exp) { proofs.set(th, { email, expires_at: exp }); },
    async proofEmail(th, now) { const p = proofs.get(th); return p && p.expires_at > now ? p.email : null; },
  };
  return {
    store,
    addLink: (token: string, email: string) => links.set(h(token), { token_hash: h(token), envelope_id: 'env-1', email, role: 'signee', wrong_codes: 0 }),
  };
}
