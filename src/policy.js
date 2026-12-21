// Spending policy engine for an agent wallet.
//
// The policy is the whole point of this project: an agent that holds a key can move money,
// but it must not be able to move *arbitrary* money. Every payment is checked against the
// policy before a transaction is built, and every decision returns a stable reason code so
// an operator can grep the log and know exactly why a payment was refused.
//
// Reason codes are stable and documented. Do not rename them without a version bump.

export const REASON = {
  OK: 'ok',
  AMOUNT_INVALID: 'amount_invalid',
  AMOUNT_NON_POSITIVE: 'amount_non_positive',
  AMOUNT_OVER_PRECISION: 'amount_over_precision',
  OVER_PER_PAYMENT: 'over_per_payment_cap',
  OVER_DAILY: 'over_daily_cap',
  DESTINATION_NOT_ALLOWED: 'destination_not_allowlisted',
  DESTINATION_INVALID: 'destination_invalid',
  ASSET_NOT_ALLOWED: 'asset_not_allowlisted',
  POLICY_EXPIRED: 'policy_expired',
  LEDGER_CORRUPT: 'ledger_corrupt',
};

const XLM_DECIMALS = 7;

export function defaultPolicy() {
  return {
    version: 1,
    maxPerPayment: '10',
    maxDaily: '50',
    allowedDestinations: [], // empty means "any destination"
    allowedAssets: ['XLM'],
    expiresAt: null, // ISO string or null
  };
}

/** Convert a decimal string to integer stroops (1 XLM = 10^7 stroops). */
export function toStroops(amount) {
  if (typeof amount !== 'string' && typeof amount !== 'number') return null;
  const s = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  if (frac.length > XLM_DECIMALS) return null;
  const padded = (frac + '0'.repeat(XLM_DECIMALS)).slice(0, XLM_DECIMALS);
  return BigInt(whole) * BigInt(10 ** XLM_DECIMALS) + BigInt(padded);
}

export function fromStroops(stroops) {
  const v = BigInt(stroops);
  const whole = v / BigInt(10 ** XLM_DECIMALS);
  const frac = String(v % BigInt(10 ** XLM_DECIMALS)).padStart(XLM_DECIMALS, '0');
  return `${whole}.${frac}`;
}

function isValidPublicKey(s) {
  return typeof s === 'string' && /^G[A-Z2-7]{55}$/.test(s);
}

/**
 * Evaluate a payment against a policy and a spend ledger.
 * Pure function: no I/O, no network. Returns { allowed, reason, detail }.
 */
export function evaluate(policy, ledger, payment, now = new Date()) {
  if (!policy || typeof policy !== 'object') {
    return { allowed: false, reason: REASON.LEDGER_CORRUPT, detail: 'policy missing' };
  }
  if (policy.expiresAt && new Date(policy.expiresAt) <= now) {
    return { allowed: false, reason: REASON.POLICY_EXPIRED, detail: `expired ${policy.expiresAt}` };
  }

  const stroops = toStroops(payment.amount);
  if (stroops === null) {
    return { allowed: false, reason: REASON.AMOUNT_INVALID, detail: `not a decimal amount: ${payment.amount}` };
  }
  if (stroops <= 0n) {
    return { allowed: false, reason: REASON.AMOUNT_NON_POSITIVE, detail: 'amount must be > 0' };
  }

  const cap = toStroops(policy.maxPerPayment);
  if (cap === null) {
    return { allowed: false, reason: REASON.LEDGER_CORRUPT, detail: 'maxPerPayment is not a decimal amount' };
  }
  if (stroops > cap) {
    return {
      allowed: false,
      reason: REASON.OVER_PER_PAYMENT,
      detail: `amount ${payment.amount} exceeds per-payment cap ${policy.maxPerPayment}`,
    };
  }

  const dailyCap = toStroops(policy.maxDaily);
  if (dailyCap === null) {
    return { allowed: false, reason: REASON.LEDGER_CORRUPT, detail: 'maxDaily is not a decimal amount' };
  }
  const spentToday = BigInt(ledger?.spentTodayStroops ?? 0n);
  if (spentToday + stroops > dailyCap) {
    return {
      allowed: false,
      reason: REASON.OVER_DAILY,
      detail: `spent today ${fromStroops(spentToday)} + ${payment.amount} exceeds daily cap ${policy.maxDaily}`,
    };
  }

  if (!isValidPublicKey(payment.destination)) {
    return { allowed: false, reason: REASON.DESTINATION_INVALID, detail: `not a Stellar public key: ${payment.destination}` };
  }
  if (policy.allowedDestinations.length > 0 && !policy.allowedDestinations.includes(payment.destination)) {
    return {
      allowed: false,
      reason: REASON.DESTINATION_NOT_ALLOWED,
      detail: `destination not in allowlist (${policy.allowedDestinations.length} entries)`,
    };
  }

  const asset = payment.asset || 'XLM';
  if (!policy.allowedAssets.includes(asset)) {
    return {
      allowed: false,
      reason: REASON.ASSET_NOT_ALLOWED,
      detail: `asset ${asset} not in allowlist [${policy.allowedAssets.join(', ')}]`,
    };
  }

  return { allowed: true, reason: REASON.OK, detail: 'within policy' };
}

/** Roll the ledger over when the UTC day changes. Pure. */
export function rollLedger(ledger, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  if (!ledger || ledger.day !== day) {
    return { day, spentTodayStroops: '0', entries: [] };
  }
  return ledger;
}

/** Record an approved payment into the ledger. Pure, returns a new ledger.
 *  state is 'pending' (reserved before the transaction is submitted), 'confirmed'
 *  (on-chain) or 'failed' (submission rejected, reservation released).
 */
export function recordSpend(ledger, payment, txHash, now = new Date(), state = 'confirmed') {
  const rolled = rollLedger(ledger, now);
  const stroops = toStroops(payment.amount) ?? 0n;
  const entry = {
    at: now.toISOString(),
    destination: payment.destination,
    amount: String(payment.amount),
    asset: payment.asset || 'XLM',
    memo: payment.memo ?? null,
    state,
    txHash: txHash ?? null,
  };
  const entries = [...rolled.entries, entry];
  // A pending reservation still holds the daily cap, so a concurrent payment cannot
  // spend the same budget twice. A failed reservation releases it.
  const counted = entries
    .filter((e) => e.state !== 'failed')
    .reduce((sum, e) => sum + (toStroops(e.amount) ?? 0n), 0n);
  return {
    day: rolled.day,
    spentTodayStroops: String(counted),
    entries,
  };
}

/** Move a reserved entry to a final state. Pure, returns a new ledger. */
export function settleSpend(ledger, index, state, txHash = null) {
  const entries = ledger.entries.map((e, i) =>
    i === index ? { ...e, state, txHash: txHash ?? e.txHash } : e
  );
  const counted = entries
    .filter((e) => e.state !== 'failed')
    .reduce((sum, e) => sum + (toStroops(e.amount) ?? 0n), 0n);
  return { ...ledger, spentTodayStroops: String(counted), entries };
}
