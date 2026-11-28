/**
 * config.test — env → AppDeps wiring that isn't covered by the unit suites for
 * the seams themselves. Currently: the F-18.1 session-lifetime knob.
 *
 * `buildAppDeps` is pure over (env, runtime); the run402 runtime is injected, so
 * a tiny structural fake lets us assert the env flows into `sessionConfig`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAppDeps, type AppEnv, type Run402Runtime } from './config.js';
import { isOperator } from '../api/auth/operator.js';
import { isInternalIdentity } from '../api/auth/internalIdentity.js';

type SentEmail = {
  projectId: string;
  opts: {
    to: string;
    subject: string;
    html: string;
    text?: string;
    mailbox?: string;
  };
};

function fakeRuntime(sent: SentEmail[] = []): Run402Runtime {
  // Only the pool + email provider wrap these at construction time; nothing is
  // invoked, so structural stubs suffice.
  return {
    adminDb: () => ({ sql: async () => ({ rows: [], rowCount: 0 }) }),
    sdk: {
      email: {
        send: async (projectId: string, opts: SentEmail['opts']) => {
          sent.push({ projectId, opts });
          return { message_id: 'msg_1' };
        },
        getRaw: async () => ({ content_type: 'message/rfc822', bytes: new Uint8Array() }),
        list: async () => [],
      },
    },
    createRun: async () => ({ id: 'fnrun_test' }),
  } as unknown as Run402Runtime;
}

const baseEnv: AppEnv = { RUN402_PROJECT_ID: 'proj', RUN402_ANON_KEY: 'anon' };

describe('buildAppDeps — F-18.1 session lifetime', () => {
  it('KYSIGNED_SESSION_TTL_DAYS=30 → sessionConfig.sessionTtlDays = 30 (kysigned.com)', () => {
    const deps = buildAppDeps({ ...baseEnv, KYSIGNED_SESSION_TTL_DAYS: '30' }, fakeRuntime());
    assert.equal(deps.sessionConfig.sessionTtlDays, 30);
  });

  it('unset → sessionTtlDays undefined (forker falls to the session.ts default)', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.equal(deps.sessionConfig.sessionTtlDays, undefined);
  });
});

describe('buildAppDeps — F-38 telemetry gate (fork default OFF)', () => {
  it('fresh fork: no KYSIGNED_TELEMETRY → deps.telemetry is undefined (zero collection)', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.equal(deps.telemetry, undefined);
  });

  it('KYSIGNED_TELEMETRY=1 → collection ctx built over the shared pool + own host', () => {
    const deps = buildAppDeps({ ...baseEnv, KYSIGNED_TELEMETRY: '1', KYSIGNED_BASE_URL: 'https://kysigned.com' }, fakeRuntime());
    assert.ok(deps.telemetry, 'telemetry ctx must be built when the flag is on');
    assert.equal(deps.telemetry!.pool, deps.pool, 'must reuse the shared pool');
    assert.equal(deps.telemetry!.ownHost, 'kysigned.com');
    assert.equal(typeof deps.telemetry!.limiter.allow, 'function');
  });

  it('the enabled authCtx carries telemetryStep storing the identifier-free signin row (F-38.4)', async () => {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    const runtime = fakeRuntime();
    (runtime as unknown as { adminDb: unknown }).adminDb = {
      sql: async (text: string, values?: unknown[]) => {
        queries.push({ sql: text, values: values ?? [] });
        return { rows: [], row_count: 1 };
      },
    };
    const deps = buildAppDeps({ ...baseEnv, KYSIGNED_TELEMETRY: '1' }, runtime);
    const authCtx = deps.authCtx();
    assert.equal(typeof authCtx.telemetryStep, 'function');
    await authCtx.telemetryStep!('send_ok', { paid: true, country: 'IL' });
    const insert = queries.find((q) => /INSERT INTO telemetry_events/i.test(q.sql));
    assert.ok(insert, 'the step must store a telemetry row');

    // F-41.5 (AC-250) — session_created carries the sign-in METHOD in the
    // element column; a method-less step stores element null, never a guess.
    await authCtx.telemetryStep!('session_created', { method: 'google' });
    const withMethod = queries[queries.length - 1]!;
    assert.ok(withMethod.values.includes('google'), 'the method value reaches the stored row (element column)');
  });

  it('a telemetryStep store failure is swallowed (never gates auth)', async () => {
    const runtime = fakeRuntime();
    (runtime as unknown as { adminDb: unknown }).adminDb = {
      sql: async () => {
        throw new Error('db down');
      },
    };
    const deps = buildAppDeps({ ...baseEnv, KYSIGNED_TELEMETRY: '1' }, runtime);
    await assert.doesNotReject(() => deps.authCtx().telemetryStep!('session_created'));
  });

  it('fresh fork: authCtx carries NO telemetryStep', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.equal(deps.authCtx().telemetryStep, undefined);
  });

  it("KYSIGNED_TELEMETRY 'true' works; anything else stays off", () => {
    assert.ok(buildAppDeps({ ...baseEnv, KYSIGNED_TELEMETRY: 'true' }, fakeRuntime()).telemetry);
    assert.equal(buildAppDeps({ ...baseEnv, KYSIGNED_TELEMETRY: '0' }, fakeRuntime()).telemetry, undefined);
    assert.equal(buildAppDeps({ ...baseEnv, KYSIGNED_TELEMETRY: 'yes' }, fakeRuntime()).telemetry, undefined);
  });
});

describe('buildAppDeps — F-32.7/F-16.6 operator alert address', () => {
  it('KYSIGNED_OPERATOR_ALERT_EMAIL routes operator alerts to an external inbox', () => {
    const deps = buildAppDeps({ ...baseEnv, KYSIGNED_OPERATOR_ALERT_EMAIL: 'barry@kychee.com' }, fakeRuntime());
    assert.equal(deps.operatorAlertEmail, 'barry@kychee.com');
  });

  it('unset → info@<operatorDomain> (forker default: the in-project human inbox)', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.equal(deps.operatorAlertEmail, `info@${deps.operatorDomain}`);
  });
});

describe('buildAppDeps — F-36 app-events seam (DD-43)', () => {
  it('wires emitAppEvent; without a runtime events surface it resolves as a no-op (never throws)', async () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.equal(typeof deps.emitAppEvent, 'function');
    await assert.doesNotReject(
      deps.emitAppEvent('signature_completed', ['env-1'], { envelope_id: 'env-1' }),
    );
  });

  it('routes through a present runtime emitter with the derived idempotency key', async () => {
    const calls: Array<{ type: string; opts?: { idempotencyKey?: string } }> = [];
    const runtime = fakeRuntime();
    (runtime as { emitEvent?: unknown }).emitEvent = async (
      type: string,
      _payload?: Record<string, unknown>,
      opts?: { idempotencyKey?: string },
    ) => {
      calls.push({ type, opts });
      return {};
    };
    const deps = buildAppDeps(baseEnv, runtime);
    await deps.emitAppEvent('envelope_completed', ['env-7'], { envelope_id: 'env-7' });
    assert.deepEqual(calls, [
      { type: 'envelope_completed', opts: { idempotencyKey: 'envelope_completed:env-7' } },
    ]);
  });
});

describe('buildAppDeps — F-33.1 operator allowlist', () => {
  it('KYSIGNED_OPERATOR_EMAILS parses to the operator allowlist', () => {
    const deps = buildAppDeps({ ...baseEnv, KYSIGNED_OPERATOR_EMAILS: 'op@kychee.com, ops2@kychee.com' }, fakeRuntime());
    assert.deepEqual(deps.operatorEmails, ['op@kychee.com', 'ops2@kychee.com']);
  });

  it('unset → empty allowlist (fail-closed: a fresh install/fork has no operators, AC-181)', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.deepEqual(deps.operatorEmails, []);
  });
});

describe('F-33.4 / AC-181 — forkable operator surface, fail-closed by default', () => {
  it('a fresh fork (no operator config) has an EMPTY allowlist → every session is locked out', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.deepEqual(deps.operatorEmails, []); // the public template bakes in NO operator identity
    assert.equal(isOperator('anyone@fork.example', deps.operatorEmails ?? []), false); // fail-closed
    assert.equal(isOperator('barry@kychee.com', deps.operatorEmails ?? []), false);
  });

  it('a fork grants operator access purely by configuring its own allowlist (no code change)', () => {
    const deps = buildAppDeps({ ...baseEnv, KYSIGNED_OPERATOR_EMAILS: 'ops@lawfirm.example' }, fakeRuntime());
    assert.equal(isOperator('ops@lawfirm.example', deps.operatorEmails ?? []), true);
    assert.equal(isOperator('stranger@lawfirm.example', deps.operatorEmails ?? []), false);
  });
});

describe('buildAppDeps — F-36.6 internal-subject gate (DD-49)', () => {
  it('wires internalGate over the configured rules; a fresh fork (empty list) matches nobody', () => {
    const configured = buildAppDeps(
      { ...baseEnv, KYSIGNED_INTERNAL_IDENTITIES: '@kychee.com, redteam-*@kysigned.com' },
      fakeRuntime(),
    );
    assert.equal(configured.internalGate.account('barry@kychee.com'), true);
    assert.equal(configured.internalGate.account('redteam-pilot@kysigned.com'), true);
    assert.equal(configured.internalGate.account('customer@example.com'), false);

    const fork = buildAppDeps(baseEnv, fakeRuntime());
    assert.equal(fork.internalGate.account('barry@kychee.com'), false, 'empty rules match nobody');
  });

  it('threads the SAME gate into every identity-bearing ctx (auth, api, inbound, distribute)', () => {
    const deps = buildAppDeps(
      { ...baseEnv, KYSIGNED_INTERNAL_IDENTITIES: '@kychee.com' },
      fakeRuntime(),
    );
    assert.equal(deps.authCtx().internalGate, deps.internalGate);
    assert.equal(deps.apiContext('creator@x.com').internalGate, deps.internalGate);
    assert.equal(deps.inboundEmailCtx().internalGate, deps.internalGate);
    assert.equal(deps.distributeDeps().internalGate, deps.internalGate);
  });

  it('wires the F-32.10 statement gate into distributeDeps (DD-17: no orphan seam)', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.equal(typeof deps.distributeDeps().statementGate, 'function', 'statementGate must be wired in prod config');
  });
});

describe('buildAppDeps — F-35 internal-identity list', () => {
  it('KYSIGNED_INTERNAL_IDENTITIES parses to the console internal-identity rules', () => {
    const deps = buildAppDeps(
      { ...baseEnv, KYSIGNED_INTERNAL_IDENTITIES: '@kychee.com, volinskey@gmail.com, redteam-*@kysigned.com' },
      fakeRuntime(),
    );
    assert.deepEqual(deps.internalIdentities, ['@kychee.com', 'volinskey@gmail.com', 'redteam-*@kysigned.com']);
  });

  it('unset → empty list (fork default: the exclude-internal toggle then hides only internal_test)', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.deepEqual(deps.internalIdentities, []);
  });
});

describe('F-35.5 / AC-192 — forkable exclude-internal, empty by default', () => {
  it('a fresh fork (no internal-identity config) ships an EMPTY list → excludes no identity', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.deepEqual(deps.internalIdentities, []); // the public template bakes in NO identity
    assert.equal(isInternalIdentity('barry@kychee.com', deps.internalIdentities ?? []), false);
    assert.equal(isInternalIdentity('anyone@fork.example', deps.internalIdentities ?? []), false);
  });

  it('a fork starts excluding an identity purely by configuring its own list (no code change)', () => {
    const deps = buildAppDeps(
      { ...baseEnv, KYSIGNED_INTERNAL_IDENTITIES: '@lawfirm.example, redteam-*@lawfirm.example' },
      fakeRuntime(),
    );
    assert.equal(isInternalIdentity('ops@lawfirm.example', deps.internalIdentities ?? []), true);
    assert.equal(isInternalIdentity('redteam-bot@lawfirm.example', deps.internalIdentities ?? []), true);
    assert.equal(isInternalIdentity('client@customer.example', deps.internalIdentities ?? []), false);
  });
});

describe('buildAppDeps — run402 up generated env', () => {
  it('uses generated Run402 origin and mailbox ids for clone deployments', () => {
    const deps = buildAppDeps(
      {
        ...baseEnv,
        RUN402_PUBLIC_ORIGIN: 'https://kysigned5.run402.com',
        RUN402_MAILBOX_FORWARD_TO_SIGN_ID: 'mbx_forward',
        RUN402_MAILBOX_FORWARD_TO_SIGN_ADDRESS: 'forward-to-sign@kysigned5.mail.run402.com',
        RUN402_MAILBOX_NOTIFICATIONS_ID: 'mbx_notifications',
        RUN402_MAILBOX_NOTIFICATIONS_ADDRESS: 'notifications@kysigned5.mail.run402.com',
      },
      fakeRuntime(),
    );

    assert.equal(deps.baseUrl, 'https://kysigned5.run402.com');
    assert.equal(deps.operatorDomain, 'kysigned5.mail.run402.com');
    assert.equal(deps.signingMailboxId, 'mbx_forward');
    assert.equal(deps.notificationMailboxId, 'mbx_notifications');
    assert.equal(deps.signingEmail, 'forward-to-sign@kysigned5.mail.run402.com');
    assert.equal(deps.apiContext('creator@example.com').signingEmail, 'forward-to-sign@kysigned5.mail.run402.com');
    assert.equal(deps.signerCtx().signingEmail, 'forward-to-sign@kysigned5.mail.run402.com');
    assert.equal(deps.reminderSendCtx().signingEmail, 'forward-to-sign@kysigned5.mail.run402.com');
  });

  it('maps generated Core product From addresses to configured mailbox ids', async () => {
    const sent: SentEmail[] = [];
    const deps = buildAppDeps(
      {
        ...baseEnv,
        RUN402_PUBLIC_ORIGIN: 'https://kysigned5.run402.com',
        RUN402_MAILBOX_FORWARD_TO_SIGN_ID: 'mbx_forward',
        RUN402_MAILBOX_FORWARD_TO_SIGN_ADDRESS: 'forward-to-sign@kysigned5.mail.run402.com',
        RUN402_MAILBOX_NOTIFICATIONS_ID: 'mbx_notifications',
        RUN402_MAILBOX_NOTIFICATIONS_ADDRESS: 'notifications@kysigned5.mail.run402.com',
      },
      fakeRuntime(sent),
    );

    await deps.emailProvider.send({
      to: 'signer@example.com',
      from: 'forward-to-sign@kysigned5.mail.run402.com',
      subject: 'Signature requested',
      html: '<p>x</p>',
      text: 'x',
    });
    await deps.emailProvider.send({
      to: 'creator@example.com',
      from: 'notifications@kysigned5.mail.run402.com',
      subject: 'Status',
      html: '<p>x</p>',
      text: 'x',
    });

    assert.equal(sent[0]?.opts.mailbox, 'mbx_forward');
    assert.equal(sent[1]?.opts.mailbox, 'mbx_notifications');
  });

  it('keeps explicit Kysigned env higher priority than generated defaults', () => {
    const deps = buildAppDeps(
      {
        ...baseEnv,
        KYSIGNED_BASE_URL: 'https://sign.example.com',
        KYSIGNED_OPERATOR_DOMAIN: 'example.com',
        KYSIGNED_SIGNING_EMAIL: 'sign@example.com',
        KYSIGNED_SIGNING_MAILBOX_ID: 'mbx_explicit',
        KYSIGNED_NOTIFICATION_MAILBOX_ID: 'mbx_notify_explicit',
        RUN402_PUBLIC_ORIGIN: 'https://kysigned5.run402.com',
        RUN402_MAILBOX_FORWARD_TO_SIGN_ID: 'mbx_generated',
        RUN402_MAILBOX_FORWARD_TO_SIGN_ADDRESS: 'forward-to-sign@kysigned5.mail.run402.com',
        RUN402_MAILBOX_NOTIFICATIONS_ID: 'mbx_notify_generated',
      },
      fakeRuntime(),
    );

    assert.equal(deps.baseUrl, 'https://sign.example.com');
    assert.equal(deps.operatorDomain, 'example.com');
    assert.equal(deps.signingMailboxId, 'mbx_explicit');
    assert.equal(deps.notificationMailboxId, 'mbx_notify_explicit');
    assert.equal(deps.signingEmail, 'sign@example.com');
  });
});

describe('#40 DD-89 the document seam is wired by size (plan 87.4)', () => {
  function runtimeWithStorage(withAssets: boolean) {
    const sql: string[] = [];
    const uploads: Array<{ key: string; sizeBytes: number }> = [];
    const runtime = fakeRuntime();
    (runtime as unknown as { adminDb: unknown }).adminDb = {
      sql: async (text: string) => {
        sql.push(text.replace(/\s+/g, ' '));
        return { rows: [], row_count: 1 };
      },
    };
    if (withAssets) {
      (runtime as unknown as { assets: unknown }).assets = {
        createUpload: async (key: string, o: { sizeBytes: number }) => {
          uploads.push({ key, sizeBytes: o.sizeBytes });
          return { upload_id: 'up1', parts: [] };
        },
        completeUpload: async () => ({ status: 'completed' }),
        getUpload: async () => ({ status: 'completed' }),
        sign: async () => ({ signed_url: 'https://cdn.test/x' }),
        delete: async () => ({}),
      };
    }
    return { runtime, sql, uploads };
  }

  it('with file storage: a 10 MB document goes to the encrypted store and a 1 MB one to pdf_blobs', async () => {
    const { runtime, sql, uploads } = runtimeWithStorage(true);
    const deps = buildAppDeps(baseEnv, runtime);
    await deps.storePdf('envelopes/big/document.pdf', new Uint8Array(10_000_000));
    assert.deepEqual(uploads, [{ key: 'envelopes/big/document.pdf', sizeBytes: 10_000_016 }]);
    assert.ok(sql.some((s) => /INSERT INTO encrypted_objects/.test(s)));
    assert.ok(!sql.some((s) => /INSERT INTO pdf_blobs/.test(s)));
    await deps.storePdf('envelopes/small/document.pdf', new Uint8Array(1_000_000));
    assert.ok(sql.some((s) => /INSERT INTO pdf_blobs/.test(s)));
    assert.equal(uploads.length, 1);
    assert.equal(typeof deps.removeEncrypted, 'function');
  });

  it('a fork without file storage keeps even a 10 MB document in pdf_blobs, and has no removeEncrypted', async () => {
    const { runtime, sql } = runtimeWithStorage(false);
    const deps = buildAppDeps(baseEnv, runtime);
    await deps.storePdf('envelopes/big/document.pdf', new Uint8Array(10_000_000));
    assert.ok(sql.some((s) => /INSERT INTO pdf_blobs/.test(s)));
    assert.equal(deps.removeEncrypted, undefined);
  });
});

describe('#40 F-3.5 the record ceiling is operator config (plan 87.5, DD-91)', () => {
  it('KYSIGNED_RECORD_CEILING_BYTES reaches the create context; absent or invalid leaves the 50 MiB default', () => {
    const set = buildAppDeps({ ...baseEnv, KYSIGNED_RECORD_CEILING_BYTES: '20000000' }, fakeRuntime());
    assert.equal(set.apiContext('a@b.com').bundleSizeCeilingBytes, 20_000_000);
    for (const bad of [undefined, '', 'abc', '-5', '0', '1.5']) {
      const d = buildAppDeps({ ...baseEnv, ...(bad === undefined ? {} : { KYSIGNED_RECORD_CEILING_BYTES: bad }) }, fakeRuntime());
      assert.equal(d.apiContext('a@b.com').bundleSizeCeilingBytes, undefined, `value ${String(bad)}`);
    }
  });
});

describe('#40 F-9.10 delivery by link is wired where file storage exists (plan 87.10, DD-92)', () => {
  function withAssets(env: AppEnv = baseEnv) {
    const runs: unknown[] = [];
    const runtime = fakeRuntime();
    (runtime as unknown as { assets: unknown }).assets = {
      createUpload: async () => ({ upload_id: 'u', parts: [] }),
      completeUpload: async () => ({ status: 'completed' }),
      getUpload: async () => ({ status: 'completed' }),
      sign: async () => ({ signed_url: 'https://cdn.test/x' }),
      delete: async () => ({}),
    };
    (runtime as unknown as { createRun: unknown }).createRun = async (o: unknown) => { runs.push(o); return { runId: 'r', deduplicated: false }; };
    return { deps: buildAppDeps(env, runtime), runs };
  }
  const completed = new Date('2026-11-28T10:00:00.000Z');

  it('the link port: 15 MiB ceiling, a 30-day end, the record page origin, and record_expire scheduled at the end', async () => {
    const { deps, runs } = withAssets();
    const ld = deps.distributeDeps().linkDelivery!;
    assert.equal(ld.emailCeilingBytes, 15 * 1024 * 1024);
    const end = ld.expiresAt({ id: 'e1', completed_at: completed, internal_test: false } as never);
    assert.equal(end.toISOString(), new Date(completed.getTime() + 30 * 86_400_000).toISOString());
    assert.equal(ld.recordBaseUrl, 'https://kysigned.com');
    await ld.scheduleExpiry('e1', end);
    assert.deepEqual(runs, [{ eventType: 'record_expire', idempotencyKey: 'e1:record-expire', payload: { envelope_id: 'e1' }, runAt: end.toISOString() }]);
    assert.equal(typeof deps.expireLinkedRecord, 'function');
    assert.equal(typeof deps.sweepLinkedRecords, 'function');
    assert.equal(typeof deps.accountDeletionStorage().deleteLinkedRecords, 'function');
  });

  it('an internal-test envelope uses the operator\'s short hold (KYSIGNED_TEST_RECORD_HOLD_SECONDS); others keep 30 days', () => {
    const { deps } = withAssets({ ...baseEnv, KYSIGNED_TEST_RECORD_HOLD_SECONDS: '120' });
    const ld = deps.distributeDeps().linkDelivery!;
    assert.equal(ld.expiresAt({ id: 'e', completed_at: completed, internal_test: true } as never).getTime(), completed.getTime() + 120_000);
    assert.equal(ld.expiresAt({ id: 'e', completed_at: completed, internal_test: false } as never).getTime(), completed.getTime() + 30 * 86_400_000);
  });

  it('without file storage: no link port (every record is attached), no record expiry', () => {
    const deps = buildAppDeps(baseEnv, fakeRuntime());
    assert.equal(deps.distributeDeps().linkDelivery, undefined);
    assert.equal(deps.expireLinkedRecord, undefined);
    assert.equal(deps.accountDeletionStorage().deleteLinkedRecords, undefined);
  });
});
