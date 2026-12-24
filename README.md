# credit-wallet-d1

A prepaid credit wallet for services that charge per operation, on Cloudflare D1 (SQLite). Take the
price before the work, keep what was delivered, give the rest back. No balance below zero, no double
charge, no double refund, also with parallel requests and with a worker that dies half-way.

JavaScript, no dependencies. Two files: [`schema.sql`](schema.sql) and [`src/wallet.js`](src/wallet.js).

## The problem

An operation costs credits and takes a minute. The client may retry. Two tabs may start it at once.
The worker may be stopped before it answers. D1 has no interactive transactions and no row locks, so
"read the balance, check it, write it back" loses money in every one of these cases.

## How it works

The invariants live in the database, so every step is one SQL statement that applies fully or not at all.

```mermaid
stateDiagram-v2
    [*] --> reserved: reserve, the wallet is debited
    reserved --> settled: settle, the unused part is returned
    reserved --> expired: no answer for 15 minutes, all is returned
    settled --> [*]
    expired --> [*]
```

| Risk | What prevents it |
|---|---|
| The same request sent twice | `(account_id, request_id)` is the primary key |
| Two requests that together cost more than the balance | the insert is conditional on the balance; a trigger debits it in the same statement; a `CHECK` keeps it at zero or above |
| A refund repeated | a trigger lets a request leave `reserved` only once |
| A payment event delivered twice | the grant id is unique; the same id with another amount is reported as a conflict |
| A worker that died | the next request that lacks credits first returns what stale operations hold |
| Fractional or text amounts | `STRICT` tables, and checks in the module |

## Use

```js
import { grantCredits, reserveCredits, settleCredits } from './src/wallet.js';

await grantCredits(db, { grantId: 'payment-event-0001', accountId, amount: 100 });

const state = await reserveCredits(db, accountId, requestId, 'report', 12); // requestId: a UUID made by the client
if (state !== 'reserved') return state; // 'duplicate' or 'insufficient': do not start the work

const delivered = await doTheWork();
await settleCredits(db, accountId, requestId, delivered ? 12 : 0);
```

## Tests

```
npm test
```

15 tests, Node.js 24. They run the real schema on Node's built-in SQLite through a small stand-in for
the D1 binding ([`test/d1.js`](test/d1.js)).

## Limits

- An operation that runs longer than 15 minutes (`STALE_MS`) can be refunded while it still works.
  `settleCredits` then returns `false`, and the caller decides what to do with the result.
- Stale operations are returned when the account next lacks credits, or when you call `expireStale`. There
  is no background job.
- Authentication, prices and payment verification belong to the caller. Call `grantCredits` only from
  server code that has verified the payment.

## Where it comes from

Extracted and generalised from a larger private product. The code was written with AI coding agents
under my direction.

## Licence

To be decided. <!-- TODO-LICENCE -->
