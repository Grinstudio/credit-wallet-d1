// Prepaid credit wallet on Cloudflare D1. Schema and money invariants: ../schema.sql.
//
// The life of one paid operation:
//   reserveCredits  -> the price is fixed and taken before the work starts
//   (the work runs)
//   settleCredits   -> keep what was delivered, return the rest
//   expireStale     -> or, if the worker died, return everything after STALE_MS
//
// `db` is a D1 binding. D1 has no interactive transactions, so every step is one conditional statement.

export const STALE_MS = 15 * 60 * 1000;  // an operation that never finished is refunded after this long
export const MAX_COST = 100_000;         // sanity ceiling for one operation, in credits
export const MAX_AMOUNT = 1_000_000_000; // sanity ceiling for one top-up and for a balance

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GRANT_ID = /^[A-Za-z0-9_.:-]{8,100}$/;
const intIn = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

// The same request id in another letter case is still the same request.
function requestKey(requestId) {
  if (typeof requestId !== 'string' || !UUID.test(requestId)) throw new TypeError('requestId must be a UUID');
  return requestId.toLowerCase();
}

export async function walletBalance(db, accountId) {
  const row = await db.prepare('SELECT balance FROM credit_wallets WHERE account_id = ?').bind(accountId).first();
  return row ? Number(row.balance) : 0;
}

// Refunds operations that never finished. Safe to repeat: a request leaves 'reserved' only once.
export async function expireStale(db, accountId, now = Date.now()) {
  const result = await db
    .prepare(
      `UPDATE credit_requests SET status = 'expired', charged = 0, settled_at = ?
        WHERE account_id = ? AND status = 'reserved' AND created_at < ?`,
    )
    .bind(now, accountId, now - STALE_MS)
    .run();
  return result.meta.changes > 0;
}

// Trusted top-up, idempotent by grantId (for example a payment event id). Call it only from verified server code.
export async function grantCredits(db, { grantId, accountId, amount }, now = Date.now()) {
  if (typeof grantId !== 'string' || !GRANT_ID.test(grantId) || typeof accountId !== 'string' || !accountId ||
      !intIn(amount, 1, MAX_AMOUNT)) {
    return { ok: false, error: 'bad_grant' };
  }
  const result = await db
    .prepare(
      `INSERT INTO credit_grants (id, account_id, amount, created_at)
       SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM accounts WHERE id = ?)
       ON CONFLICT(id) DO NOTHING`,
    )
    .bind(grantId, accountId, amount, now, accountId)
    .run();
  const balance = await walletBalance(db, accountId);
  if (result.meta.changes > 0) return { ok: true, duplicate: false, balance };
  const same = await db.prepare('SELECT account_id, amount FROM credit_grants WHERE id = ?').bind(grantId).first();
  if (!same) return { ok: false, error: 'no_account' };
  // The same id with other contents is a bug or an attack, not a retry: say so instead of reporting success.
  if (same.account_id !== accountId || same.amount !== amount) return { ok: false, error: 'grant_conflict' };
  return { ok: true, duplicate: true, balance };
}

// Takes `cost` credits for requestId in one statement. Returns 'reserved' | 'duplicate' | 'insufficient'.
// Start the work only on 'reserved'.
export async function reserveCredits(db, accountId, requestId, kind, cost, now = Date.now()) {
  const id = requestKey(requestId);
  if (!intIn(cost, 1, MAX_COST)) throw new RangeError(`cost must be an integer from 1 to ${MAX_COST}`);
  const attempt = async () => {
    const result = await db
      .prepare(
        `INSERT INTO credit_requests (account_id, request_id, kind, reserved, status, created_at)
         SELECT ?, ?, ?, ?, 'reserved', ?
          WHERE EXISTS (SELECT 1 FROM credit_wallets WHERE account_id = ? AND balance >= ?)
         ON CONFLICT(account_id, request_id) DO NOTHING`,
      )
      .bind(accountId, id, kind, cost, now, accountId, cost)
      .run();
    return result.meta.changes > 0;
  };
  const seen = async () =>
    Boolean(await db.prepare('SELECT 1 AS present FROM credit_requests WHERE account_id = ? AND request_id = ?').bind(accountId, id).first());
  if (await attempt()) return 'reserved';
  if (await seen()) return 'duplicate';
  // The credits may be locked by an operation that died; give them back once and try again.
  if (await expireStale(db, accountId, now)) {
    if (await attempt()) return 'reserved';
    if (await seen()) return 'duplicate';
  }
  return 'insufficient';
}

// Keeps `charged` of the reservation and returns the rest. True only if this call closed the request:
// false means it was already settled or expired, or `charged` is more than was reserved.
export async function settleCredits(db, accountId, requestId, charged, now = Date.now()) {
  const id = requestKey(requestId);
  if (!intIn(charged, 0, MAX_COST)) throw new RangeError(`charged must be an integer from 0 to ${MAX_COST}`);
  const result = await db
    .prepare(
      `UPDATE credit_requests SET status = 'settled', charged = ?, settled_at = ?
        WHERE account_id = ? AND request_id = ? AND status = 'reserved' AND ? <= reserved`,
    )
    .bind(charged, now, accountId, id, charged)
    .run();
  return result.meta.changes > 0;
}
