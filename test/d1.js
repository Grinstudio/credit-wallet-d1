// An in-memory stand-in for the D1 binding, on the SQLite that ships with Node.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function openWallet(accounts = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const db = {
    prepare: (sql) => ({
      bind: (...args) => ({
        first: async () => sqlite.prepare(sql).get(...args) ?? null,
        run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
      }),
    }),
  };
  for (const id of Object.keys(accounts)) sqlite.prepare('INSERT INTO accounts (id) VALUES (?)').run(id);
  return { sqlite, db };
}
