/**
 * signerDomainCheck tests (F-3.9 / #113, DD-86; AC-311, AC-313).
 *
 * Every lookup goes to an injected FAKE resolver: no test here ever reaches
 * real DNS. The fake answers per `<method> <host>` with a value, a DNS error
 * code, a synchronous throw, or a lookup that never settles (until cancelled).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkSignerDomains,
  checkOneDomain,
  checkOneDomainResult,
  normalizeDomain,
  DOMAIN_CHECK_BUDGET_MS,
  type DomainResolver,
  type DomainCheckDeps,
} from './signerDomainCheck.js';
import { withCreateIdempotency } from './idempotentCreate.js';
import type { DbPool } from '../db/pool.js';

type Method = 'resolveMx' | 'resolve4' | 'resolve6' | 'resolveTxt';
type Answer = { value: unknown } | { code: string } | 'hang' | 'throw';

function dnsError(code: string): Error {
  return Object.assign(new Error(`query ${code}`), { code });
}

interface FakeResolver extends DomainResolver {
  calls: Array<{ method: Method; host: string }>;
  cancelled: number;
}

/** answers: `<method> <host>` → Answer. Unlisted lookups answer ENODATA. */
function fakeResolver(answers: Record<string, Answer>): FakeResolver {
  const calls: Array<{ method: Method; host: string }> = [];
  const hanging: Array<(e: Error) => void> = [];
  const r: FakeResolver = {
    calls,
    cancelled: 0,
    cancel() {
      r.cancelled += 1;
      for (const reject of hanging.splice(0)) reject(dnsError('ECANCELLED'));
    },
  } as FakeResolver;
  for (const method of ['resolveMx', 'resolve4', 'resolve6', 'resolveTxt'] as Method[]) {
    (r as unknown as Record<string, unknown>)[method] = (host: string) => {
      calls.push({ method, host });
      const a = answers[`${method} ${host}`] ?? { code: 'ENODATA' };
      if (a === 'throw') throw new Error('resolver exploded synchronously');
      if (a === 'hang') return new Promise((_res, rej) => hanging.push(rej));
      if ('code' in a) return Promise.reject(dnsError(a.code));
      return Promise.resolve(a.value);
    };
  }
  return r;
}

/** A well-configured domain: MX, SPF and DMARC all present. */
function healthy(domain: string): Record<string, Answer> {
  return {
    [`resolveMx ${domain}`]: { value: [{ exchange: `mx.${domain}`, priority: 10 }] },
    [`resolve4 ${domain}`]: { value: ['192.0.2.1'] },
    [`resolveTxt ${domain}`]: { value: [['v=spf1 include:_spf.', domain, ' ~all']] },
    [`resolveTxt _dmarc.${domain}`]: { value: [['v=DMARC1; p=none']] },
  };
}

/** A fake clock: the budget timer fires only when the test says so. */
function fakeClock() {
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h: unknown) => {
      (h as { cleared: boolean }).cleared = true;
    },
    fire() {
      for (const t of timers) if (!t.cleared) t.fn();
    },
  };
}

function deps(resolver: DomainResolver, extra: Partial<DomainCheckDeps> = {}): DomainCheckDeps {
  return { createResolver: () => resolver, ...extra };
}

async function warningsFor(email: string, answers: Record<string, Answer>): Promise<string[]> {
  const out = await checkSignerDomains([email], deps(fakeResolver(answers)));
  return out.find((e) => e.email === email)?.warnings ?? [];
}

describe('F-3.9 signerDomainCheck — cannot receive', () => {
  it('a null MX (exchange "") cannot receive', async () => {
    assert.deepEqual(
      await warningsFor('a@nullmx.test', { 'resolveMx nullmx.test': { value: [{ exchange: '', priority: 0 }] } }),
      ['cannot_receive'],
    );
  });
  it('a null MX written as "." cannot receive', async () => {
    assert.deepEqual(
      await warningsFor('a@nullmx.test', { 'resolveMx nullmx.test': { value: [{ exchange: '.', priority: 0 }] } }),
      ['cannot_receive'],
    );
  });
  it('a domain that does not exist (ENOTFOUND everywhere) cannot receive', async () => {
    const nx: Record<string, Answer> = {};
    for (const m of ['resolveMx', 'resolve4', 'resolve6', 'resolveTxt']) nx[`${m} nope.test`] = { code: 'ENOTFOUND' };
    nx['resolveTxt _dmarc.nope.test'] = { code: 'ENOTFOUND' };
    assert.deepEqual(await warningsFor('a@nope.test', nx), ['cannot_receive']);
  });
  it('no MX and no A/AAAA cannot receive', async () => {
    assert.deepEqual(await warningsFor('a@bare.test', {}), ['cannot_receive']);
  });
  it('no MX but an A record CAN receive (the implicit MX fallback)', async () => {
    const w = await warningsFor('a@ahost.test', {
      'resolve4 ahost.test': { value: ['192.0.2.7'] },
      'resolveTxt ahost.test': { value: [['v=spf1 -all']] },
    });
    assert.ok(!w.includes('cannot_receive'));
  });
  it('no MX but an AAAA record CAN receive', async () => {
    const w = await warningsFor('a@six.test', {
      'resolve6 six.test': { value: ['2001:db8::1'] },
      'resolveTxt six.test': { value: [['v=spf1 -all']] },
    });
    assert.ok(!w.includes('cannot_receive'));
  });
  it('cannot-receive suppresses the other two warnings (a disposable null-MX domain gets cannot_receive only)', async () => {
    assert.deepEqual(
      await warningsFor('a@mailinator.com', { 'resolveMx mailinator.com': { value: [{ exchange: '', priority: 0 }] } }),
      ['cannot_receive'],
    );
  });
});

describe('F-3.9 signerDomainCheck — disposable and no sender protection', () => {
  it('a disposable domain is warned without needing any lookup answer', async () => {
    const r = fakeResolver({ ...healthy('mailinator.com') });
    const out = await checkSignerDomains(['x@mailinator.com'], deps(r));
    assert.deepEqual(out, [{ email: 'x@mailinator.com', warnings: ['disposable'] }]);
  });
  it('neither SPF nor DMARC → no_sender_protection', async () => {
    assert.deepEqual(
      await warningsFor('a@small.test', {
        'resolveMx small.test': { value: [{ exchange: 'mx.small.test', priority: 5 }] },
        'resolveTxt small.test': { value: [['google-site-verification=abc']] },
        'resolveTxt _dmarc.small.test': { code: 'ENOTFOUND' },
      }),
      ['no_sender_protection'],
    );
  });
  it('SPF alone is enough protection', async () => {
    assert.deepEqual(
      await warningsFor('a@spf.test', {
        'resolveMx spf.test': { value: [{ exchange: 'mx.spf.test', priority: 5 }] },
        'resolveTxt spf.test': { value: [['v=spf1 -all']] },
      }),
      [],
    );
  });
  it('DMARC alone is enough protection', async () => {
    assert.deepEqual(
      await warningsFor('a@dmarc.test', {
        'resolveMx dmarc.test': { value: [{ exchange: 'mx.dmarc.test', priority: 5 }] },
        'resolveTxt _dmarc.dmarc.test': { value: [['v=DMARC1; p=reject']] },
      }),
      [],
    );
  });
  it('SPF / DMARC tags match case-insensitively and multi-string TXT records are joined', async () => {
    assert.deepEqual(
      await warningsFor('a@case.test', {
        'resolveMx case.test': { value: [{ exchange: 'mx.case.test', priority: 5 }] },
        'resolveTxt case.test': { value: [['V=SP', 'F1 include:x ~all']] },
      }),
      [],
    );
    assert.deepEqual(
      await warningsFor('a@case2.test', {
        'resolveMx case2.test': { value: [{ exchange: 'mx.case2.test', priority: 5 }] },
        'resolveTxt _dmarc.case2.test': { value: [['v=dmarc1', '; p=none']] },
      }),
      [],
    );
  });
  it('a well-configured (gmail-like) domain gives no warnings and no entry', async () => {
    const out = await checkSignerDomains(['someone@gmail.test'], deps(fakeResolver(healthy('gmail.test'))));
    assert.deepEqual(out, []);
  });
});

describe('F-3.9 signerDomainCheck — mixed outcomes never invent a warning', () => {
  it('MX has no data and the A lookup errors → no cannot_receive', async () => {
    const w = await warningsFor('a@mixed.test', {
      'resolve4 mixed.test': { code: 'ESERVFAIL' },
      'resolveTxt mixed.test': { value: [['v=spf1 -all']] },
    });
    assert.deepEqual(w, []);
  });
  it('MX has no data and the AAAA lookup errors → no cannot_receive', async () => {
    const w = await warningsFor('a@mixed6.test', {
      'resolve6 mixed6.test': { code: 'ETIMEOUT' },
      'resolveTxt mixed6.test': { value: [['v=spf1 -all']] },
    });
    assert.deepEqual(w, []);
  });
  it('SPF definitely absent but the _dmarc lookup errors → no notice', async () => {
    const w = await warningsFor('a@half.test', {
      'resolveMx half.test': { value: [{ exchange: 'mx.half.test', priority: 5 }] },
      'resolveTxt _dmarc.half.test': { code: 'ESERVFAIL' },
    });
    assert.deepEqual(w, []);
  });
  it('DMARC definitely absent but the SPF lookup errors → no notice (the reverse)', async () => {
    const w = await warningsFor('a@half2.test', {
      'resolveMx half2.test': { value: [{ exchange: 'mx.half2.test', priority: 5 }] },
      'resolveTxt half2.test': { code: 'ETIMEOUT' },
      'resolveTxt _dmarc.half2.test': { code: 'ENOTFOUND' },
    });
    assert.deepEqual(w, []);
  });
  it('SPF definitely absent but the _dmarc lookup is still open at the budget → no notice', async () => {
    const clock = fakeClock();
    const r = fakeResolver({
      'resolveMx open.test': { value: [{ exchange: 'mx.open.test', priority: 5 }] },
      'resolveTxt _dmarc.open.test': 'hang',
    });
    const p = checkSignerDomains(['a@open.test'], deps(r, clock));
    await new Promise((res) => setImmediate(res));
    clock.fire();
    assert.deepEqual(await p, []);
  });
  it('a resolver that throws synchronously → no warnings, and the check still resolves', async () => {
    const r = fakeResolver({ 'resolveMx boom.test': 'throw', 'resolve4 boom.test': 'throw', 'resolveTxt boom.test': 'throw' });
    assert.deepEqual(await checkSignerDomains(['a@boom.test'], deps(r)), []);
  });
  it('a resolver factory that throws → no DNS warnings, disposable still given', async () => {
    const out = await checkSignerDomains(['a@mailinator.com', 'b@fine.test'], {
      createResolver: () => {
        throw new Error('no resolver');
      },
    });
    assert.deepEqual(out, [{ email: 'a@mailinator.com', warnings: ['disposable'] }]);
  });
});

describe('F-3.9 signerDomainCheck — per domain, ASCII form, parallel, bounded', () => {
  it('one lookup set per distinct domain, however many signers share it', async () => {
    const r = fakeResolver({ ...healthy('acme.test') });
    await checkSignerDomains(['a@acme.test', 'b@ACME.test', 'c@acme.test'], deps(r));
    assert.equal(r.calls.filter((c) => c.method === 'resolveMx').length, 1);
    assert.equal(r.calls.length, 6); // MX, A, AAAA, TXT, _dmarc TXT, and the parent's _dmarc.test (#186)
  });
  it('a non-ASCII domain is checked in its ASCII (punycode) form', async () => {
    const r = fakeResolver({});
    await checkSignerDomains(['a@bücher.test'], deps(r));
    const hosts = new Set(r.calls.map((c) => c.host));
    assert.ok(hosts.has('xn--bcher-kva.test'));
    assert.ok(hosts.has('_dmarc.xn--bcher-kva.test'));
    assert.ok(![...hosts].some((h) => /ü/.test(h)));
  });
  it('a malformed address is not looked up', async () => {
    const r = fakeResolver({});
    assert.deepEqual(await checkSignerDomains(['not-an-address', 'a@', '@x.test'], deps(r)), []);
    assert.equal(r.calls.length, 0);
  });
  it('all lookups start in parallel, and those open at the budget are cancelled', async () => {
    const clock = fakeClock();
    const answers: Record<string, Answer> = {};
    for (const d of ['p1.test', 'p2.test']) {
      for (const m of ['resolveMx', 'resolve4', 'resolve6', 'resolveTxt']) answers[`${m} ${d}`] = 'hang';
      answers[`resolveTxt _dmarc.${d}`] = 'hang';
    }
    const r = fakeResolver(answers);
    const p = checkSignerDomains(['a@p1.test', 'b@p2.test'], deps(r, clock));
    // Every lookup has been STARTED before any answered (none ever will):
    // five per domain, plus ONE `_dmarc.test` the two share as their parent (#186).
    assert.equal(r.calls.length, 11);
    assert.equal(r.cancelled, 0);
    clock.fire();
    assert.deepEqual(await p, []);
    assert.equal(r.cancelled, 1);
  });
  it('normalizeDomain accepts a valid domain (ASCII form) and refuses a non-domain', () => {
    assert.equal(normalizeDomain('Gmail.COM'), 'gmail.com');
    assert.equal(normalizeDomain('bücher.test'), 'xn--bcher-kva.test');
    for (const bad of ['', 'localhost', 'a b.com', 'x@y.com', '-x.com', '..', 'com.', '1.2.3.4', 42, undefined]) {
      assert.equal(normalizeDomain(bad as never), null, String(bad));
    }
  });
  it('checkOneDomain refuses a non-domain without any lookup', async () => {
    const r = fakeResolver({});
    assert.deepEqual(await checkOneDomain('not a domain', deps(r)), []);
    assert.equal(r.calls.length, 0);
  });
  it('checkOneDomain answers for one domain', async () => {
    assert.deepEqual(await checkOneDomain('bare.test', deps(fakeResolver({}))), ['cannot_receive']);
  });
});

describe('#186 F-3.9 no sender protection counts a parent domain\'s DMARC record (AC-326)', () => {
  const noSpf = (d: string): Record<string, Answer> => ({
    [`resolveMx ${d}`]: { value: [{ exchange: `mx.${d}`, priority: 5 }] },
    [`resolveTxt ${d}`]: { value: [['google-site-verification=abc']] },
    [`resolveTxt _dmarc.${d}`]: { code: 'ENOTFOUND' },
  });
  const dmarcHosts = (r: FakeResolver) => r.calls.filter((c) => c.host.startsWith('_dmarc.')).map((c) => c.host);

  it('a subdomain with no SPF or DMARC of its own, under a parent publishing DMARC, gets no warning', async () => {
    assert.deepEqual(
      await warningsFor('a@simulator.parent.test', {
        ...noSpf('simulator.parent.test'),
        'resolveTxt _dmarc.parent.test': { value: [['v=DMARC1; p=quarantine; rua=mailto:x@parent.test']] },
      }),
      [],
    );
  });
  it('no SPF and no DMARC at the domain or any parent keeps the warning', async () => {
    assert.deepEqual(
      await warningsFor('a@deep.sub.none.test', {
        ...noSpf('deep.sub.none.test'),
        'resolveTxt _dmarc.sub.none.test': { code: 'ENOTFOUND' },
        'resolveTxt _dmarc.none.test': { code: 'ENODATA' },
        'resolveTxt _dmarc.test': { code: 'ENOTFOUND' },
      }),
      ['no_sender_protection'],
    );
  });
  it('a parent record asking nothing for subdomains (sp=none) still counts', async () => {
    assert.deepEqual(
      await warningsFor('a@info.cern.test', {
        ...noSpf('info.cern.test'),
        'resolveTxt _dmarc.cern.test': { value: [['v=DMARC1; p=quarantine; sp=none; pct=100']] },
      }),
      [],
    );
  });
  it('nothing found, and one parent lookup errors → no warning', async () => {
    assert.deepEqual(
      await warningsFor('a@sub.flaky.test', {
        ...noSpf('sub.flaky.test'),
        'resolveTxt _dmarc.test': { code: 'ESERVFAIL' },
      }),
      [],
    );
  });
  it('nothing found, and one parent lookup is still open at the budget → no warning, and it is cancelled', async () => {
    const clock = fakeClock();
    const r = fakeResolver({ ...noSpf('sub.slow.test'), 'resolveTxt _dmarc.slow.test': 'hang' });
    const p = checkSignerDomains(['a@sub.slow.test'], deps(r, clock));
    await new Promise((res) => setImmediate(res));
    clock.fire();
    assert.deepEqual(await p, []);
    assert.equal(r.cancelled, 1);
  });
  it('a record at one parent counts even when another parent lookup errors', async () => {
    assert.deepEqual(
      await warningsFor('a@x.org.test', {
        ...noSpf('x.org.test'),
        'resolveTxt _dmarc.org.test': { value: [['v=DMARC1; p=reject']] },
        'resolveTxt _dmarc.test': { code: 'ETIMEOUT' },
      }),
      [],
    );
  });
  it('the parents looked up are those of at most seven labels, nearest first, down to the top-level domain', async () => {
    const r = fakeResolver({});
    await checkSignerDomains(['a@a.b.c.d.e.f.g.h.i.j.mail.example.test'], deps(r));
    assert.deepEqual(dmarcHosts(r), [
      '_dmarc.a.b.c.d.e.f.g.h.i.j.mail.example.test',
      '_dmarc.g.h.i.j.mail.example.test',
      '_dmarc.h.i.j.mail.example.test',
      '_dmarc.i.j.mail.example.test',
      '_dmarc.j.mail.example.test',
      '_dmarc.mail.example.test',
      '_dmarc.example.test',
      '_dmarc.test',
    ]);
    const r2 = fakeResolver({});
    await checkSignerDomains(['a@sub.example.test'], deps(r2));
    assert.deepEqual(dmarcHosts(r2), ['_dmarc.sub.example.test', '_dmarc.example.test', '_dmarc.test']);
  });
  it('one _dmarc lookup per distinct name per request, however many signer domains share it', async () => {
    const r = fakeResolver({});
    await checkSignerDomains(['a@x.example.test', 'b@y.example.test', 'c@example.test'], deps(r));
    const hosts = dmarcHosts(r);
    assert.deepEqual([...hosts].sort(), ['_dmarc.example.test', '_dmarc.test', '_dmarc.x.example.test', '_dmarc.y.example.test']);
  });
});

describe('F-3.9 — the spec-named AC-313 unit tests', () => {
  it('F-3.9 a DNS error or timeout gives no DNS-based warning', async () => {
    // SERVFAIL everywhere, ETIMEOUT everywhere, and lookups that never settle:
    // none may yield cannot_receive or no_sender_protection.
    for (const failure of [{ code: 'ESERVFAIL' }, { code: 'ETIMEOUT' }, 'hang'] as Answer[]) {
      const clock = fakeClock();
      const answers: Record<string, Answer> = {};
      for (const d of ['broken.test', 'mailinator.com']) {
        for (const m of ['resolveMx', 'resolve4', 'resolve6', 'resolveTxt']) answers[`${m} ${d}`] = failure;
        answers[`resolveTxt _dmarc.${d}`] = failure;
      }
      const p = checkSignerDomains(['a@broken.test', 'b@mailinator.com'], deps(fakeResolver(answers), clock));
      await new Promise((res) => setImmediate(res));
      clock.fire();
      // The disposable warning needs no lookup and is still given.
      assert.deepEqual(await p, [{ email: 'b@mailinator.com', warnings: ['disposable'] }], JSON.stringify(failure));
    }
  });

  it('F-3.9 the check adds at most 2 seconds', async () => {
    assert.equal(DOMAIN_CHECK_BUDGET_MS, 2000);
    const clock = fakeClock();
    const answers: Record<string, Answer> = {};
    const emails: string[] = [];
    for (let i = 0; i < 20; i++) {
      const d = `slow${i}.test`;
      emails.push(`s${i}@${d}`);
      for (const m of ['resolveMx', 'resolve4', 'resolve6', 'resolveTxt']) answers[`${m} ${d}`] = 'hang';
      answers[`resolveTxt _dmarc.${d}`] = 'hang';
    }
    const r = fakeResolver(answers);
    let settled = false;
    const p = checkSignerDomains(emails, deps(r, clock)).then((v) => {
      settled = true;
      return v;
    });
    // ONE budget for the whole request, not one per signer or per lookup.
    assert.equal(clock.timers.length, 1);
    assert.equal(clock.timers[0]!.ms, 2000);
    await new Promise((res) => setImmediate(res));
    assert.equal(settled, false);
    clock.fire(); // the 2-second mark
    assert.deepEqual(await p, []);
    assert.equal(settled, true);
    assert.equal(r.cancelled, 1, 'lookups still open at the budget are cancelled');
  });

  it('F-3.9 only the domain is looked up and nothing is stored', async () => {
    // (1) The resolver only ever sees domain names, never a local part.
    const r = fakeResolver({});
    await checkSignerDomains(['secret.person@acme.test', 'Other.Name@bücher.test'], deps(r));
    assert.ok(r.calls.length > 0);
    for (const c of r.calls) {
      assert.ok(!c.host.includes('@'), c.host);
      assert.ok(!/secret|person|other|name/i.test(c.host), c.host);
    }
    // (2) The module has no store dependency (no pool, no db, no fs writes, no logging).
    const src = readFileSync(join(import.meta.dirname, 'signerDomainCheck.ts'), 'utf8');
    const imports = [...src.matchAll(/^import[^;]*from\s+'([^']+)'/gm)].map((m) => m[1]);
    for (const spec of imports) {
      assert.ok(!/db|pool|fs|telemetry|events/.test(spec!), `unexpected import ${spec}`);
    }
    assert.ok(!/console\.(log|info)/.test(src), 'nothing about a check is logged at info level');
    // (3) The idempotent create stores its body WITHOUT signer_warnings, and the
    //     replay carries none.
    const stored: unknown[] = [];
    let row: { request_hash: string; response_status: number | null; response_body: unknown } | undefined;
    const pool: DbPool = {
      async query(text: string, values?: unknown[]) {
        if (/^\s*INSERT INTO idempotency_keys/.test(text)) {
          if (row) return { rows: [], rowCount: 0 } as never;
          row = { request_hash: String(values![2]), response_status: null, response_body: null };
          return { rows: [{ creator_email: values![0] }], rowCount: 1 } as never;
        }
        if (/^\s*UPDATE idempotency_keys/.test(text)) {
          stored.push(values![1]);
          row!.response_status = values![0] as number;
          row!.response_body = values![1];
          return { rows: [], rowCount: 1 } as never;
        }
        if (/^\s*SELECT/.test(text)) return { rows: row ? [row] : [], rowCount: row ? 1 : 0 } as never;
        return { rows: [], rowCount: 0 } as never;
      },
      async end() {},
    };
    const run = async () => ({
      status: 201,
      body: { envelope_id: 'e1', signer_warnings: [{ email: 'x@mailinator.com', warnings: ['disposable'] }] },
    });
    const first = await withCreateIdempotency({ pool }, 'c@example.com', 'k1', '{}', run);
    assert.deepEqual((first.body as Record<string, unknown>)['signer_warnings'], [
      { email: 'x@mailinator.com', warnings: ['disposable'] },
    ]);
    assert.equal(stored.length, 1);
    assert.ok(!/signer_warnings/.test(String(stored[0])), 'the stored body never holds signer_warnings');
    const replay = await withCreateIdempotency({ pool }, 'c@example.com', 'k1', '{}', run);
    assert.equal((replay.body as Record<string, unknown>)['signer_warnings'], undefined);
    assert.equal((replay.body as Record<string, unknown>)['envelope_id'], 'e1');
  });
});

// ── #176 (spec 0.81.0, DD-96): "email signing may be off" ────────────────────

/** A domain whose mail goes to the given exchangers, with SPF and DMARC present. */
function mailVia(domain: string, exchangers: string[]): Record<string, Answer> {
  return {
    ...healthy(domain),
    [`resolveMx ${domain}`]: { value: exchangers.map((exchange, i) => ({ exchange, priority: 10 * (i + 1) })) },
  };
}
const GOOGLE_MX = ['aspmx.l.google.com', 'alt1.aspmx.l.google.com', 'smtp.google.com'];
const MS_MX = (d: string) => [`${d.replace(/\./g, '-')}.mail.protection.outlook.com`];
const KEY = { value: [['v=DKIM1; k=rsa; p=MIIBIjANBgkq']] };

async function detailFor(email: string, answers: Record<string, Answer>, extra: Partial<DomainCheckDeps> = {}) {
  const r = fakeResolver(answers);
  const out = await checkSignerDomains([email], deps(r, extra));
  return { entry: out.find((e) => e.email === email), r };
}

describe('#176 F-3.9 email signing may be off (AC-324, AC-325)', () => {
  it('Google Workspace with no key at google._domainkey → dkim_may_be_off, provider google_workspace', async () => {
    for (const absent of [{ code: 'ENOTFOUND' }, { code: 'ENODATA' }, { value: [] }] as Answer[]) {
      const { entry } = await detailFor('a@gw.test', { ...mailVia('gw.test', GOOGLE_MX), 'resolveTxt google._domainkey.gw.test': absent });
      assert.deepEqual(entry, { email: 'a@gw.test', warnings: ['dkim_may_be_off'], provider: 'google_workspace' }, JSON.stringify(absent));
    }
  });
  it('googlemail.com exchangers count as Google too', async () => {
    const { entry } = await detailFor('a@gw2.test', mailVia('gw2.test', ['gmr-smtp-in.l.googlemail.com']));
    assert.equal(entry?.provider, 'google_workspace');
  });
  it('Microsoft 365 with no key at either selector → dkim_may_be_off, provider microsoft_365', async () => {
    const { entry } = await detailFor('a@ms.test', {
      ...mailVia('ms.test', MS_MX('ms.test')),
      'resolveTxt selector1._domainkey.ms.test': { code: 'ENOTFOUND' },
      'resolveTxt selector2._domainkey.ms.test': { code: 'ENODATA' },
    });
    assert.deepEqual(entry, { email: 'a@ms.test', warnings: ['dkim_may_be_off'], provider: 'microsoft_365' });
  });
  it('no warning when the Google key answers', async () => {
    const { entry } = await detailFor('a@gw.test', { ...mailVia('gw.test', GOOGLE_MX), 'resolveTxt google._domainkey.gw.test': KEY });
    assert.equal(entry, undefined);
  });
  it('no warning when either Microsoft selector answers', async () => {
    for (const sel of ['selector1', 'selector2']) {
      const { entry } = await detailFor('a@ms.test', { ...mailVia('ms.test', MS_MX('ms.test')), [`resolveTxt ${sel}._domainkey.ms.test`]: KEY });
      assert.equal(entry, undefined, sel);
    }
  });
  it('no warning when the exchangers are mixed (a gateway in front of Google), and no key lookup is made', async () => {
    const { entry, r } = await detailFor('a@mix.test', mailVia('mix.test', ['aspmx.l.google.com', 'mx1.gateway.example']));
    assert.equal(entry, undefined);
    assert.ok(!r.calls.some((c) => c.host.includes('_domainkey')));
  });
  it('no warning and no key lookup for another provider', async () => {
    const { entry, r } = await detailFor('a@other.test', mailVia('other.test', ['mx.other.test']));
    assert.equal(entry, undefined);
    assert.ok(!r.calls.some((c) => c.host.includes('_domainkey')));
  });
  it("the providers' consumer domains never get it, and are not probed", async () => {
    for (const d of ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com']) {
      const mx = d.includes('google') || d === 'gmail.com' ? ['gmail-smtp-in.l.google.com'] : [`${d.replace('.', '-')}.mail.protection.outlook.com`];
      const { entry, r } = await detailFor(`a@${d}`, mailVia(d, mx));
      assert.equal(entry, undefined, d);
      assert.ok(!r.calls.some((c) => c.host.includes('_domainkey')), d);
    }
  });
  it('a cannot-receive domain gets that warning only', async () => {
    const { entry } = await detailFor('a@dead.test', { 'resolveMx dead.test': { value: [{ exchange: '', priority: 0 }] } });
    assert.deepEqual(entry?.warnings, ['cannot_receive']);
    assert.equal(entry?.provider, undefined);
  });
  it('an error on the MX lookup or on any key lookup gives no such warning', async () => {
    const base = { ...healthy('x.test') };
    const cases: Array<Record<string, Answer>> = [
      { ...base, 'resolveMx x.test': { code: 'ESERVFAIL' } },
      { ...mailVia('x.test', GOOGLE_MX), 'resolveTxt google._domainkey.x.test': { code: 'ETIMEOUT' } },
      { ...mailVia('x.test', MS_MX('x.test')), 'resolveTxt selector1._domainkey.x.test': { code: 'ESERVFAIL' } },
      { ...mailVia('x.test', MS_MX('x.test')), 'resolveTxt selector2._domainkey.x.test': 'throw' },
    ];
    for (const answers of cases) {
      const { entry } = await detailFor('a@x.test', answers);
      assert.equal(entry, undefined, JSON.stringify(Object.keys(answers)));
    }
  });
  it('a key lookup still open at the budget gives no such warning, and is cancelled', async () => {
    const clock = fakeClock();
    const r = fakeResolver({ ...mailVia('slow.test', GOOGLE_MX), 'resolveTxt google._domainkey.slow.test': 'hang' });
    const p = checkSignerDomains(['a@slow.test'], deps(r, clock));
    await new Promise((res) => setImmediate(res)); // the MX answer arrives and the key lookup starts
    assert.ok(r.calls.some((c) => c.host === 'google._domainkey.slow.test'));
    clock.fire();
    assert.deepEqual(await p, []);
    assert.equal(r.cancelled, 1);
  });
  it('combines with disposable and no-sender-protection', async () => {
    const d = 'mailinator.com';
    const { entry } = await detailFor(`a@${d}`, {
      [`resolveMx ${d}`]: { value: [{ exchange: 'aspmx.l.google.com', priority: 1 }] },
      [`resolveTxt ${d}`]: { code: 'ENODATA' },
      [`resolveTxt _dmarc.${d}`]: { code: 'ENOTFOUND' },
    });
    assert.deepEqual(entry, { email: `a@${d}`, warnings: ['disposable', 'no_sender_protection', 'dkim_may_be_off'], provider: 'google_workspace' });
  });
  it('the key names looked up are under the domain only', async () => {
    const r = fakeResolver(mailVia('acme.test', MS_MX('acme.test')));
    await checkSignerDomains(['secret.person@acme.test'], deps(r));
    const keys = r.calls.filter((c) => c.host.includes('_domainkey')).map((c) => c.host).sort();
    assert.deepEqual(keys, ['selector1._domainkey.acme.test', 'selector2._domainkey.acme.test']);
  });
  it('checkOneDomainResult answers the warnings and the provider for one domain', async () => {
    const r = fakeResolver(mailVia('gw.test', GOOGLE_MX));
    assert.deepEqual(await checkOneDomainResult('gw.test', deps(r)), { warnings: ['dkim_may_be_off'], provider: 'google_workspace' });
    assert.deepEqual(await checkOneDomainResult('not a domain', deps(fakeResolver({}))), { warnings: [] });
  });
});

describe('#187 F-3.9 Microsoft 365 by every Exchange Online mail exchanger name (AC-327)', () => {
  it('every exchanger under mail.eo.outlook.com, no key at either selector → dkim_may_be_off, microsoft_365', async () => {
    const { entry } = await detailFor('a@northwind.test', mailVia('northwind.test', ['northwind-test.mail.eo.outlook.com']));
    assert.deepEqual(entry, { email: 'a@northwind.test', warnings: ['dkim_may_be_off'], provider: 'microsoft_365' });
  });
  it('every exchanger under mx.microsoft → microsoft_365', async () => {
    const { entry } = await detailFor('a@dane.test', mailVia('dane.test', ['dane-test.p-v1.mx.microsoft']));
    assert.equal(entry?.provider, 'microsoft_365');
  });
  it('exchangers mixing all three recognized suffixes still count as Microsoft 365', async () => {
    const { entry } = await detailFor('a@moving.test', mailVia('moving.test', [
      'moving-test.mail.protection.outlook.com', 'moving-test.mail.eo.outlook.com', 'moving-test.p-v1.mx.microsoft',
    ]));
    assert.equal(entry?.provider, 'microsoft_365');
  });
  it('a key at selector1 under mail.eo.outlook.com → no warning', async () => {
    const { entry } = await detailFor('a@signed.test', {
      ...mailVia('signed.test', ['signed-test.mail.eo.outlook.com']),
      'resolveTxt selector1._domainkey.signed.test': KEY,
    });
    assert.equal(entry, undefined);
  });
  it('the left-out clouds give no warning and no key lookup (whole name parts only)', async () => {
    for (const mx of ['gov-test.mail.protection.office365.us', 'gov-test.usgovcloud-mx.microsoft', 'de-test.mail.protection.outlook.de', 'cn-test.mail.protection.partner.outlook.cn']) {
      const { entry, r } = await detailFor('a@cloud.test', mailVia('cloud.test', [mx]));
      assert.equal(entry, undefined, mx);
      assert.ok(!r.calls.some((c) => c.host.includes('_domainkey')), mx);
    }
  });
  it('a recognized Microsoft exchanger beside a non-Microsoft one → no warning', async () => {
    const { entry, r } = await detailFor('a@gw.test', mailVia('gw.test', ['gw-test.mail.eo.outlook.com', 'mx1.gateway.example']));
    assert.equal(entry, undefined);
    assert.ok(!r.calls.some((c) => c.host.includes('_domainkey')));
  });
});
