import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, toStroops, fromStroops, rollLedger, recordSpend, settleSpend, defaultPolicy, REASON } from '../src/policy.js';
import { parseRequirement } from '../src/x402.js';

const DEST = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const OTHER = 'GCKAGNNSTYE2KGAZMNQK7NIEBZBXYGGCYVYOA3IJOWOYLOEBQDGLUKNM';

const policy = (over = {}) => ({ ...defaultPolicy(), maxPerPayment: '10', maxDaily: '50', ...over });
const ledger = (spent = '0') => ({ day: new Date().toISOString().slice(0, 10), spentTodayStroops: toStroops(spent).toString(), entries: [] });

test('stroop conversion round-trips', () => {
  assert.equal(toStroops('1'), 10000000n);
  assert.equal(toStroops('0.0000001'), 1n);
  assert.equal(fromStroops(10000000n), '1.0000000');
  assert.equal(toStroops('1.12345678'), null, '8 decimals must be rejected');
  assert.equal(toStroops('abc'), null);
  assert.equal(toStroops('-1'), null);
});

test('a normal payment is allowed', () => {
  const r = evaluate(policy(), ledger(), { destination: DEST, amount: '1' });
  assert.equal(r.allowed, true);
  assert.equal(r.reason, REASON.OK);
});

test('amount over the per-payment cap is refused', () => {
  const r = evaluate(policy(), ledger(), { destination: DEST, amount: '10.0000001' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.OVER_PER_PAYMENT);
});

test('amount exactly at the per-payment cap is allowed', () => {
  const r = evaluate(policy(), ledger(), { destination: DEST, amount: '10' });
  assert.equal(r.allowed, true);
});

test('daily cap is enforced across payments', () => {
  const r = evaluate(policy(), ledger('45'), { destination: DEST, amount: '6' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.OVER_DAILY);
});

test('daily cap allows the exact remaining amount', () => {
  const r = evaluate(policy(), ledger('45'), { destination: DEST, amount: '5' });
  assert.equal(r.allowed, true);
});

test('zero and negative amounts are refused', () => {
  assert.equal(evaluate(policy(), ledger(), { destination: DEST, amount: '0' }).reason, REASON.AMOUNT_NON_POSITIVE);
  assert.equal(evaluate(policy(), ledger(), { destination: DEST, amount: '-1' }).reason, REASON.AMOUNT_INVALID);
});

test('a malformed destination is refused before anything else is trusted', () => {
  const r = evaluate(policy(), ledger(), { destination: 'not-a-key', amount: '1' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.DESTINATION_INVALID);
});

test('an allowlist blocks destinations outside it', () => {
  const p = policy({ allowedDestinations: [DEST] });
  assert.equal(evaluate(p, ledger(), { destination: DEST, amount: '1' }).allowed, true);
  const r = evaluate(p, ledger(), { destination: OTHER, amount: '1' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.DESTINATION_NOT_ALLOWED);
});

test('an asset allowlist blocks other assets', () => {
  const p = policy({ allowedAssets: ['XLM'] });
  const r = evaluate(p, ledger(), { destination: DEST, amount: '1', asset: 'USDC:GABC' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.ASSET_NOT_ALLOWED);
});

test('an expired policy refuses everything', () => {
  const p = policy({ expiresAt: '2020-01-01T00:00:00Z' });
  const r = evaluate(p, ledger(), { destination: DEST, amount: '1' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.POLICY_EXPIRED);
});

test('a corrupt policy is refused rather than crashing', () => {
  assert.equal(evaluate(null, ledger(), { destination: DEST, amount: '1' }).reason, REASON.LEDGER_CORRUPT);
  assert.equal(evaluate({ maxPerPayment: 'x' }, ledger(), { destination: DEST, amount: '1' }).reason, REASON.LEDGER_CORRUPT);
});

test('the ledger rolls over at the UTC day boundary', () => {
  const old = { day: '2020-01-01', spentTodayStroops: '500000000', entries: [{ amount: '50' }] };
  const rolled = rollLedger(old, new Date('2026-12-21T00:00:00Z'));
  assert.equal(rolled.day, '2026-12-21');
  assert.equal(rolled.spentTodayStroops, '0');
  assert.equal(rolled.entries.length, 0);
});

test('the ledger keeps the same day untouched', () => {
  const today = new Date().toISOString().slice(0, 10);
  const same = { day: today, spentTodayStroops: '10000000', entries: [{ amount: '1' }] };
  const rolled = rollLedger(same);
  assert.equal(rolled.spentTodayStroops, '10000000');
  assert.equal(rolled.entries.length, 1);
});

test('recordSpend accumulates and appends', () => {
  const l0 = ledger('0');
  const l1 = recordSpend(l0, { destination: DEST, amount: '1.5', asset: 'XLM' }, 'abc123');
  assert.equal(l1.spentTodayStroops, '15000000');
  assert.equal(l1.entries.length, 1);
  assert.equal(l1.entries[0].txHash, 'abc123');
  const l2 = recordSpend(l1, { destination: DEST, amount: '2', asset: 'XLM' }, 'def456');
  assert.equal(l2.spentTodayStroops, '35000000');
  assert.equal(l2.entries.length, 2);
});

test('a pending reservation still holds the daily cap', () => {
  const l0 = ledger('0');
  const l1 = recordSpend(l0, { destination: DEST, amount: '5', asset: 'XLM' }, null, new Date(), 'pending');
  assert.equal(l1.spentTodayStroops, '50000000');
  // A second payment must see the reservation and be refused by the daily cap.
  const r = evaluate(policy({ maxDaily: '6' }), l1, { destination: DEST, amount: '2' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, REASON.OVER_DAILY);
});

test('settling a reservation to failed releases the cap', () => {
  const l0 = ledger('0');
  const l1 = recordSpend(l0, { destination: DEST, amount: '5', asset: 'XLM' }, null, new Date(), 'pending');
  const l2 = settleSpend(l1, 0, 'failed', null);
  assert.equal(l2.spentTodayStroops, '0');
  assert.equal(l2.entries[0].state, 'failed');
});

test('settling a reservation to confirmed records the hash and keeps the cap', () => {
  const l0 = ledger('0');
  const l1 = recordSpend(l0, { destination: DEST, amount: '2', asset: 'XLM' }, null, new Date(), 'pending');
  const l2 = settleSpend(l1, 0, 'confirmed', 'deadbeef');
  assert.equal(l2.spentTodayStroops, '20000000');
  assert.equal(l2.entries[0].txHash, 'deadbeef');
  assert.equal(l2.entries[0].state, 'confirmed');
});

test('a failed reservation does not block a later payment', () => {
  const l0 = ledger('0');
  const l1 = recordSpend(l0, { destination: DEST, amount: '50', asset: 'XLM' }, null, new Date(), 'pending');
  const l2 = settleSpend(l1, 0, 'failed', null);
  const r = evaluate(policy({ maxDaily: '50', maxPerPayment: '50' }), l2, { destination: DEST, amount: '50' });
  assert.equal(r.allowed, true);
});

test('x402 requirement parsing accepts a well-formed body', () => {
  const r = parseRequirement({}, { payment: { destination: DEST, amount: '0.5', network: 'stellar:testnet' } });
  assert.equal(r.ok, true);
  assert.equal(r.requirement.amount, '0.5');
});

test('x402 requirement parsing refuses unknown networks and missing fields', () => {
  assert.equal(parseRequirement({}, { payment: { destination: DEST, amount: '1', network: 'ethereum:1' } }).ok, false);
  assert.equal(parseRequirement({}, { payment: { destination: DEST } }).ok, false);
  assert.equal(parseRequirement({}, {}).ok, false);
});
