import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openWallet } from './d1.js';
import { expireStale, grantCredits, MAX_COST, reserveCredits, settleCredits, STALE_MS, walletBalance } from '../src/wallet.js';

// Opens a wallet database with these accounts and starting balances.
async function world(balances) {
  const w = openWallet(balances);
  for (const [accountId, amount] of Object.entries(balances)) {
    if (amount) assert.equal((await grantCredits(w.db, { grantId: `seed-${accountId}-0001`, accountId, amount })).ok, true);
  }
  return {
    ...w,
    balance: (id) => walletBalance(w.db, id),
    reserve: (id, requestId, cost, now) => reserveCredits(w.db, id, requestId, 'render', cost, now),
    settle: (id, requestId, charged) => settleCredits(w.db, id, requestId, charged),
    rows: () => w.sqlite.prepare('SELECT status, reserved, charged FROM credit_requests ORDER BY rowid').all().map((r) => ({ ...r })),
    count: (table) => w.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,
  };
}

test('the schema can be applied twice', async () => {
  const { readFileSync } = await import('node:fs');
  const w = await world({ ann: 100 });
  w.sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  assert.equal(await w.balance('ann'), 100);
});

test('a new account starts at zero and nothing is created for it', async () => {
  const w = await world({ ann: 0 });
  assert.equal(await w.balance('ann'), 0);
  assert.equal(w.count('credit_wallets'), 0);
});

test('grants are idempotent, and the same id with other contents is a conflict', async () => {
  const w = await world({ ann: 0, bob: 0 });
  const grant = { grantId: 'pay-event-0001', accountId: 'ann', amount: 400 };
  assert.deepEqual(await grantCredits(w.db, grant), { ok: true, duplicate: false, balance: 400 });
  assert.deepEqual(await grantCredits(w.db, grant), { ok: true, duplicate: true, balance: 400 });
  assert.deepEqual(await grantCredits(w.db, { ...grant, amount: 500 }), { ok: false, error: 'grant_conflict' });
  assert.deepEqual(await grantCredits(w.db, { ...grant, accountId: 'bob' }), { ok: false, error: 'grant_conflict' });
  assert.deepEqual(await grantCredits(w.db, { grantId: 'pay-event-0002', accountId: 'nobody', amount: 5 }), { ok: false, error: 'no_account' });
  for (const amount of [0, -1, 1.5, '5', 2e9, NaN]) {
    assert.deepEqual(await grantCredits(w.db, { ...grant, grantId: 'pay-event-0003', amount }), { ok: false, error: 'bad_grant' });
  }
  assert.equal((await grantCredits(w.db, { ...grant, grantId: 'x' })).error, 'bad_grant');
  assert.equal(await w.balance('ann'), 400);
  assert.equal(await w.balance('bob'), 0);
  assert.equal(w.count('credit_grants'), 1);
});

test('reserve takes the price first; settle keeps what was delivered and returns the rest', async () => {
  const w = await world({ ann: 100 });
  const id = randomUUID();
  assert.equal(await w.reserve('ann', id, 80), 'reserved');
  assert.equal(await w.balance('ann'), 20);
  assert.equal(await w.settle('ann', id, 60), true);
  assert.equal(await w.balance('ann'), 40);
  assert.deepEqual(w.rows(), [{ status: 'settled', reserved: 80, charged: 60 }]);
});

test('a failed operation settles at zero and returns everything', async () => {
  const w = await world({ ann: 100 });
  const id = randomUUID();
  await w.reserve('ann', id, 80);
  assert.equal(await w.settle('ann', id, 0), true);
  assert.equal(await w.balance('ann'), 100);
});

test('the same request id is paid once, also in parallel and after it was settled', async () => {
  const w = await world({ ann: 100 });
  const id = randomUUID();
  const all = await Promise.all([1, 2, 3, 4].map(() => w.reserve('ann', id, 20)));
  assert.deepEqual(all.sort(), ['duplicate', 'duplicate', 'duplicate', 'reserved']);
  assert.equal(await w.balance('ann'), 80);
  await w.settle('ann', id, 20);
  assert.equal(await w.reserve('ann', id, 20), 'duplicate');
  assert.equal(await w.reserve('ann', id.toUpperCase(), 20), 'duplicate');
  assert.equal(await w.balance('ann'), 80);
});

test('request ids are per account, and one account cannot spend or settle for another', async () => {
  const w = await world({ ann: 100, bob: 100 });
  const id = randomUUID();
  assert.equal(await w.reserve('ann', id, 20), 'reserved');
  assert.equal(await w.settle('bob', id, 0), false);
  assert.equal(await w.reserve('bob', id, 30), 'reserved');
  assert.equal(await w.balance('ann'), 80);
  assert.equal(await w.balance('bob'), 70);
});

test('the balance never goes below zero, also with parallel requests', async () => {
  const w = await world({ ann: 45, bob: 0 });
  const all = await Promise.all([1, 2, 3].map(() => w.reserve('ann', randomUUID(), 20)));
  assert.deepEqual(all.sort(), ['insufficient', 'reserved', 'reserved']);
  assert.equal(await w.balance('ann'), 5);
  assert.equal(await w.reserve('bob', randomUUID(), 1), 'insufficient');
  assert.throws(() => w.sqlite.prepare('UPDATE credit_wallets SET balance = -1').run());
});

test('an operation that died is refunded once, and its late result cannot charge again', async () => {
  const w = await world({ ann: 100 });
  const id = randomUUID();
  assert.equal(await w.reserve('ann', id, 30, Date.now() - 2 * STALE_MS), 'reserved');
  assert.equal(await w.balance('ann'), 70);
  assert.equal(await expireStale(w.db, 'ann'), true);
  assert.equal(await expireStale(w.db, 'ann'), false);
  assert.equal(await w.settle('ann', id, 30), false);
  assert.equal(await w.balance('ann'), 100);
  assert.deepEqual(w.rows(), [{ status: 'expired', reserved: 30, charged: 0 }]);
  assert.equal(await w.reserve('ann', id, 30), 'duplicate');
});

test('a reservation that is still fresh is not refunded', async () => {
  const w = await world({ ann: 100 });
  await w.reserve('ann', randomUUID(), 30);
  assert.equal(await expireStale(w.db, 'ann'), false);
  assert.equal(await w.balance('ann'), 70);
});

test('a stuck reservation is released when it would block a new request', async () => {
  const w = await world({ ann: 40 });
  assert.equal(await w.reserve('ann', randomUUID(), 40, Date.now() - 2 * STALE_MS), 'reserved');
  assert.equal(await w.reserve('ann', randomUUID(), 20), 'reserved');
  assert.equal(await w.balance('ann'), 20);
});

test('a request closes once and cannot keep more than was reserved', async () => {
  const w = await world({ ann: 100 });
  const id = randomUUID();
  await w.reserve('ann', id, 20);
  assert.equal(await w.settle('ann', id, 21), false);
  assert.equal(await w.balance('ann'), 80);
  assert.equal(await w.settle('ann', id, 5), true);
  assert.equal(await w.settle('ann', id, 0), false);
  assert.equal(await w.balance('ann'), 95);
});

test('bad input is refused before any credit moves', async () => {
  const w = await world({ ann: 100 });
  for (const id of [undefined, '', 123, 'not-a-uuid', '1234567812345678123456781234567812345678']) {
    await assert.rejects(w.reserve('ann', id, 20), TypeError);
    await assert.rejects(w.settle('ann', id, 20), TypeError);
  }
  for (const cost of [0, -1, 1.5, '20', NaN, null, MAX_COST + 1]) await assert.rejects(w.reserve('ann', randomUUID(), cost), RangeError);
  const id = randomUUID();
  await w.reserve('ann', id, 20);
  for (const charged of [-1, 1.5, '5', NaN, undefined]) await assert.rejects(w.settle('ann', id, charged), RangeError);
  assert.equal(await w.balance('ann'), 80);
});

test('the database itself refuses what the module would never write', async () => {
  const w = await world({ ann: 100 });
  const id = randomUUID();
  await w.reserve('ann', id, 20);
  await w.settle('ann', id, 5);
  const insert = (reserved, status = 'reserved') => () =>
    w.sqlite.prepare('INSERT INTO credit_requests (account_id, request_id, kind, reserved, status, created_at) VALUES (?, ?, ?, ?, ?, 1)')
      .run('ann', randomUUID(), 'render', reserved, status);
  assert.throws(() => w.sqlite.prepare("UPDATE credit_requests SET status = 'reserved', charged = NULL, settled_at = NULL").run(), /immutable/);
  assert.throws(() => w.sqlite.prepare('UPDATE credit_requests SET reserved = 1').run(), /immutable/);
  assert.throws(insert(1, 'settled'), /bad_state/);
  assert.throws(insert(9999), /insufficient_credits/);
  assert.throws(insert(1.5), /cannot store REAL value in INTEGER column/);
  assert.equal(await w.balance('ann'), 95);
});

test('deleting an account removes its wallet, grants and requests only', async () => {
  const w = await world({ ann: 100, bob: 100 });
  await w.reserve('ann', randomUUID(), 20);
  await w.reserve('bob', randomUUID(), 20);
  w.sqlite.prepare("DELETE FROM accounts WHERE id = 'ann'").run();
  for (const table of ['credit_wallets', 'credit_grants', 'credit_requests']) assert.equal(w.count(table), 1);
  assert.equal(await w.balance('ann'), 0);
  assert.equal(await w.balance('bob'), 80);
});
