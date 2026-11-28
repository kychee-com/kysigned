/**
 * F-3.5 — size-guard tests (spec 0.80.0, #40, plan 87.5, DD-91).
 *
 * Two limits, both refused at creation with the math shown:
 *   - the DOCUMENT ceiling: each signer's PDF (document + cover allowance) must
 *     fit the 15 MiB email ceiling, since it is attached to the signing request
 *     and forwarded back (AC-314's refusal);
 *   - the RECORD ceiling: the estimated finished record may not pass 50 MiB
 *     (AC-323; AC-7 is retired).
 * Within both, the estimate says how the record will be delivered:
 * `attachment` up to the email ceiling, `download_link` above it (AC-316).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateBundleSize,
  sizeRejectionMessage,
  SIZE_GUARD_DEFAULTS,
} from './sizeGuard.ts';

const MiB = 1024 * 1024;

describe('estimateBundleSize — F-3.5 two ceilings (#40)', () => {
  it('defaults: record ceiling 50 MiB, email ceiling 15 MiB', () => {
    assert.equal(SIZE_GUARD_DEFAULTS.ceilingBytes, 50 * MiB);
    assert.equal(SIZE_GUARD_DEFAULTS.emailCeilingBytes, 15 * MiB);
  });

  it('a small document with a few signers fits and is attached', () => {
    const est = estimateBundleSize(500_000, 2);
    assert.equal(est.ok, true);
    assert.equal(est.limit, null);
    assert.equal(est.completionDelivery, 'attachment');
    assert.ok(est.estimatedBundleBytes > 500_000);
    assert.equal(est.documentBytes, 500_000);
    assert.equal(est.signerCount, 2);
  });

  it('AC-314: 3,000,000 bytes with 8 signers is over the email ceiling but within the record ceiling: accepted, by link', () => {
    const est = estimateBundleSize(3_000_000, 8);
    assert.equal(est.ok, true);
    assert.ok(est.estimatedBundleBytes > 15 * MiB);
    assert.equal(est.completionDelivery, 'download_link');
  });

  it('AC-323: 3,000,000 bytes with 12 signers passes the record ceiling: refused, limit "record"', () => {
    const est = estimateBundleSize(3_000_000, 12);
    assert.equal(est.ok, false);
    assert.equal(est.limit, 'record');
    assert.ok(est.estimatedBundleBytes > 50 * MiB);
    assert.equal(est.ceilingBytes, 50 * MiB);
  });

  it('AC-314: a 15,800,000-byte document is over the document ceiling (with the 25,000-byte cover allowance): refused, limit "document"', () => {
    const est = estimateBundleSize(15_800_000, 1);
    assert.equal(est.ok, false);
    assert.equal(est.limit, 'document');
    assert.equal(est.ceilingBytes, 15 * MiB);
  });

  it('a 15,600,000-byte document with one signer fits both ceilings, by link', () => {
    const est = estimateBundleSize(15_600_000, 1);
    assert.equal(est.ok, true);
    assert.equal(est.completionDelivery, 'download_link');
  });

  it('the largest accepted document is 15 MiB less the cover allowance (15,703,640 bytes)', () => {
    assert.equal(estimateBundleSize(15_703_640, 1).limit, null);
    assert.equal(estimateBundleSize(15_703_641, 1).limit, 'document');
  });

  it('estimate grows with signer count (each signer re-attaches the canonical PDF)', () => {
    assert.ok(estimateBundleSize(1 * MiB, 5).estimatedBundleBytes > estimateBundleSize(1 * MiB, 1).estimatedBundleBytes);
  });

  it('enough signers push an otherwise-fine document over the record ceiling', () => {
    assert.equal(estimateBundleSize(2 * MiB, 8).ok, true);
    assert.equal(estimateBundleSize(2 * MiB, 20).ok, false);
    assert.equal(estimateBundleSize(2 * MiB, 20).limit, 'record');
  });

  it('honors a record-ceiling override (operator config)', () => {
    assert.equal(estimateBundleSize(1 * MiB, 1, { ceilingBytes: 100 * MiB }).ok, true);
    const tiny = estimateBundleSize(1 * MiB, 1, { ceilingBytes: 1 * MiB });
    assert.equal(tiny.ok, false);
    assert.equal(tiny.ceilingBytes, 1 * MiB);
  });

  it('boundary: an estimate exactly at the record ceiling is allowed (<=)', () => {
    const probe = estimateBundleSize(1 * MiB, 2);
    assert.equal(estimateBundleSize(1 * MiB, 2, { ceilingBytes: probe.estimatedBundleBytes }).ok, true);
    assert.equal(estimateBundleSize(1 * MiB, 2, { ceilingBytes: probe.estimatedBundleBytes - 1 }).ok, false);
  });

  it('boundary: an estimate exactly at the email ceiling is attached, one byte over is linked', () => {
    const probe = estimateBundleSize(1 * MiB, 2);
    assert.equal(estimateBundleSize(1 * MiB, 2, { emailCeilingBytes: probe.estimatedBundleBytes }).completionDelivery, 'attachment');
    assert.equal(estimateBundleSize(1 * MiB, 2, { emailCeilingBytes: probe.estimatedBundleBytes - 1 }).completionDelivery, 'download_link');
  });
});

describe('sizeRejectionMessage — names the four quantities and the limit passed', () => {
  it('record ceiling: document size, signer count, estimated record size, the 50 MB limit', () => {
    const est = estimateBundleSize(12 * MiB, 3);
    assert.equal(est.limit, 'record');
    const msg = sizeRejectionMessage(est);
    assert.match(msg, /12\.0 MB/);
    assert.match(msg, /3 signers/);
    assert.match(msg, /estimated [\d.]+ MB signing record/);
    assert.match(msg, /50\.0 MB limit/);
  });

  it('document ceiling: says each signer\'s PDF must fit an email, and names the 15 MB limit', () => {
    const est = estimateBundleSize(15_800_000, 1);
    const msg = sizeRejectionMessage(est);
    assert.match(msg, /15\.1 MB document/);
    assert.match(msg, /1 signer\b/);
    assert.match(msg, /estimated [\d.]+ MB signing record/);
    assert.match(msg, /15\.0 MB/);
    assert.match(msg, /email/i);
  });
});
