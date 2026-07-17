// SQLite via node:sqlite (Node 22+). Local file DB — single user, data stays on machine.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { INCOME_CATEGORIES, backfillIncome } from './income.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function openDb(path = join(ROOT, 'expenses.db')) {
  const db = new DatabaseSync(path);
  db.exec(readFileSync(join(ROOT, 'schema.sql'), 'utf8'));
  migrate(db);
  seedTypedCategories(db);
  backfillIncome(db); // label not-yet-categorized credits into the income taxonomy (idempotent)
  return db;
}

// Ensure the Income taxonomy exists (these categories are NOT in the expense DEFAULT_CATEGORIES,
// so openDb is the only place that creates them) and that every known non-expense default carries
// the right kind. Idempotent; kind is only set when still at the 'expense' default, so a kind the
// user has since changed is never clobbered. Investments/Transfers are created by the expense
// seeder (they're in DEFAULT_CATEGORIES) — here we only correct their kind if present.
export const CATEGORY_KINDS = { Investments: 'investment', Transfers: 'transfer',
  ...Object.fromEntries(INCOME_CATEGORIES.map((n) => [n, 'income'])) };

function seedTypedCategories(db) {
  const insIncome = db.prepare("INSERT OR IGNORE INTO categories (name, created_by, kind) VALUES (?, 'llm-default', 'income')");
  for (const name of INCOME_CATEGORIES) insIncome.run(name);
  const setKind = db.prepare("UPDATE categories SET kind = ? WHERE name = ? AND kind = 'expense'");
  for (const [name, kind] of Object.entries(CATEGORY_KINDS)) setKind.run(kind, name);
}

// Additive migrations for DBs created before a column existed (schema.sql's CREATE TABLE
// IF NOT EXISTS won't add columns to an existing table). Safe to run every open.
function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(transactions)').all().map((r) => r.name);
  if (!cols.includes('direction')) db.exec("ALTER TABLE transactions ADD COLUMN direction TEXT NOT NULL DEFAULT 'debit'");
  if (!cols.includes('internal_transfer')) db.exec('ALTER TABLE transactions ADD COLUMN internal_transfer INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('excluded_reason')) db.exec('ALTER TABLE transactions ADD COLUMN excluded_reason TEXT');

  // categories.kind drives the Overview's Expenses/Investments/Income split (see schema.sql).
  // The kinds themselves are seeded by seedTypedCategories(), which runs every open.
  const catCols = db.prepare('PRAGMA table_info(categories)').all().map((r) => r.name);
  if (!catCols.includes('kind')) db.exec("ALTER TABLE categories ADD COLUMN kind TEXT NOT NULL DEFAULT 'expense'");
}

// node:sqlite rows are null-prototype objects; spread to plain objects at the boundary.
export function all(db, sql, ...params) {
  return db.prepare(sql).all(...params).map((r) => ({ ...r }));
}

export function get(db, sql, ...params) {
  const row = db.prepare(sql).get(...params);
  return row ? { ...row } : null;
}
