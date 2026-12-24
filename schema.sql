-- Prepaid credit wallet for Cloudflare D1 (SQLite). Safe to run repeatedly.
--
-- One balance per account, never negative. Deleting an account deletes its wallet, grants and requests.
--
-- Money invariants live in the database, so one SQL statement is enough for each step and cannot half-apply:
--   * insert a 'reserved' request  -> the wallet is debited by the same statement (trigger);
--   * leave 'reserved' (settle or expire) -> the unused part is credited back by the same statement (trigger);
--   * a request moves out of 'reserved' exactly once, so a refund cannot be repeated;
--   * (account_id, request_id) is the primary key, so a repeated request id can never reserve twice.
--
-- The tables are STRICT: a fractional or text amount is refused by SQLite itself.

-- Replace this with your own accounts table; the wallet only needs a TEXT primary key to point at.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY
) STRICT;

CREATE TABLE IF NOT EXISTS credit_wallets (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  balance    INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0 AND balance <= 1000000000),
  updated_at INTEGER NOT NULL                                  -- Unix time, ms
) STRICT;

-- Trusted top-ups. The id is the caller's idempotency key (for example a payment event id): repeating it changes nothing.
CREATE TABLE IF NOT EXISTS credit_grants (
  id         TEXT PRIMARY KEY CHECK (length(id) BETWEEN 8 AND 100),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  amount     INTEGER NOT NULL CHECK (amount > 0 AND amount <= 1000000000),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS credit_grants_account ON credit_grants (account_id, created_at);

-- One row per paid operation. reserved = the price fixed before the work; charged = what was kept after it.
CREATE TABLE IF NOT EXISTS credit_requests (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL CHECK (length(request_id) = 36),    -- client UUID, lowercase
  kind       TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 40),
  reserved   INTEGER NOT NULL CHECK (reserved > 0 AND reserved <= 100000),
  charged    INTEGER,
  status     TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','settled','expired')),
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  PRIMARY KEY (account_id, request_id),
  CHECK ((status = 'reserved' AND charged IS NULL AND settled_at IS NULL)
      OR (status <> 'reserved' AND charged >= 0 AND charged <= reserved AND settled_at IS NOT NULL))
) STRICT;
-- Finds operations that never finished (the worker died half-way) so they can be refunded.
CREATE INDEX IF NOT EXISTS credit_requests_open ON credit_requests (account_id, created_at) WHERE status = 'reserved';

-- A top-up credits the wallet in the same statement that records it. A repeated grant id inserts nothing, so it fires nothing.
CREATE TRIGGER IF NOT EXISTS credit_grant_apply AFTER INSERT ON credit_grants
FOR EACH ROW
BEGIN
  INSERT INTO credit_wallets (account_id, balance, updated_at) VALUES (NEW.account_id, NEW.amount, NEW.created_at)
  ON CONFLICT(account_id) DO UPDATE SET balance = balance + excluded.balance, updated_at = excluded.updated_at;
END;

-- A request is born 'reserved' and is paid for by the wallet at once; without the money the insert aborts.
CREATE TRIGGER IF NOT EXISTS credit_request_new BEFORE INSERT ON credit_requests
FOR EACH ROW WHEN NEW.status <> 'reserved'
BEGIN
  SELECT RAISE(ABORT, 'bad_state');
END;

CREATE TRIGGER IF NOT EXISTS credit_reserve AFTER INSERT ON credit_requests
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'insufficient_credits')
  WHERE NOT EXISTS (SELECT 1 FROM credit_wallets WHERE account_id = NEW.account_id AND balance >= NEW.reserved);
  UPDATE credit_wallets SET balance = balance - NEW.reserved, updated_at = NEW.created_at WHERE account_id = NEW.account_id;
END;

-- Only the state may change, and only once: 'reserved' -> 'settled' or 'expired'.
CREATE TRIGGER IF NOT EXISTS credit_request_frozen BEFORE UPDATE ON credit_requests
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'immutable')
  WHERE OLD.status <> 'reserved' OR NEW.account_id <> OLD.account_id OR NEW.request_id <> OLD.request_id
     OR NEW.kind <> OLD.kind OR NEW.reserved <> OLD.reserved OR NEW.created_at <> OLD.created_at;
END;

-- The part of the reservation that was not kept goes back to the wallet in the same statement.
CREATE TRIGGER IF NOT EXISTS credit_release AFTER UPDATE OF status ON credit_requests
FOR EACH ROW WHEN OLD.status = 'reserved' AND NEW.status <> 'reserved'
BEGIN
  UPDATE credit_wallets SET balance = balance + OLD.reserved - NEW.charged, updated_at = NEW.settled_at
  WHERE account_id = NEW.account_id;
END;
