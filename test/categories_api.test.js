// POST /api/categories is gaining an optional `kind`. The handler in src/server.js opens the
// real expenses.db and starts listening at import time (no test-friendly seam, and refactoring
// the entrypoint is out of scope) — so importing server.js here would touch real data, which is
// forbidden. Instead we pin down the DB-level invariants the new handler relies on: the
// categories table accepts all four kinds, INSERT OR IGNORE preserves an existing row's kind
// (mirroring "existing name -> returns existing row unchanged"), and the default kind is 'expense'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { get } from '../src/db.js';

const insertCategory = (db, name, kind) =>
  db.prepare("INSERT OR IGNORE INTO categories (name, created_by, kind) VALUES (?, 'user', ?)").run(name, kind);

test('categories.kind accepts all four taxonomy values', () => {
  const db = testDb();
  for (const kind of ['expense', 'investment', 'income', 'transfer']) {
    insertCategory(db, `Test-${kind}`, kind);
    assert.equal(get(db, 'SELECT kind FROM categories WHERE name = ?', `Test-${kind}`).kind, kind);
  }
});

test('categories.kind defaults to expense when omitted from the INSERT', () => {
  const db = testDb();
  db.prepare("INSERT INTO categories (name, created_by) VALUES ('Test-default', 'user')").run();
  assert.equal(get(db, 'SELECT kind FROM categories WHERE name = ?', 'Test-default').kind, 'expense');
});

test('INSERT OR IGNORE on an existing name preserves its stored kind (does not overwrite)', () => {
  const db = testDb();
  insertCategory(db, 'Groceries', 'expense');
  // Simulate a create-with-kind request for an already-existing category with a different kind:
  // OR IGNORE must no-op, leaving the original kind untouched.
  insertCategory(db, 'Groceries', 'investment');
  const row = get(db, 'SELECT id, name, kind FROM categories WHERE name = ?', 'Groceries');
  assert.equal(row.kind, 'expense');
});

test('creating a category with a new name and an explicit kind stores that kind', () => {
  const db = testDb();
  insertCategory(db, 'Mutual Funds', 'investment');
  const row = get(db, 'SELECT id, name, kind FROM categories WHERE name = ?', 'Mutual Funds');
  assert.deepEqual({ name: row.name, kind: row.kind }, { name: 'Mutual Funds', kind: 'investment' });
});
