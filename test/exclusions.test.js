// Manual exclusion (excluded_reason) + raw-merchant passthrough: user can flag a transaction as
// an own-money transfer or a failed/reversed line the auto transfer-matcher didn't catch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { sectionSummary, categoryBreakdown, coverage, transactionsLedger, reviewQueue } from '../src/summary.js';

const ts = (y, m, d, h = 12) => Math.floor(new Date(y, m, d, h).getTime() / 1000);
const ANCHOR = new Date(2026, 6, 15, 12); // July 2026

// One countable expense, one manually-excluded 'failed' debit, one manually-excluded 'transfer'
// debit, and one auto-matched internal transfer — all in the same category so a category filter
// can't accidentally be the thing hiding them.
function seed(db) {
  const catId = (name, kind = 'expense') => {
    db.prepare('INSERT INTO categories (name, kind) VALUES (?, ?)').run(name, kind);
    return db.prepare('SELECT id FROM categories WHERE name = ?').get(name).id;
  };
  const foodId = catId('Food');

  const ins = db.prepare(
    `INSERT INTO transactions (account, amount_paise, merchant_raw, txn_ts, status, direction, internal_transfer, excluded_reason, category_id)
     VALUES (?, ?, ?, ?, 'settled', ?, ?, ?, ?)`,
  );
  ins.run('kotak', 150000, 'SWIGGY', ts(2026, 6, 5), 'debit', 0, null, foodId);        // countable
  ins.run('kotak', 90000, 'FAILED TXN', ts(2026, 6, 8), 'debit', 0, 'failed', foodId);  // manually excluded
  ins.run('kotak', 500000, 'SELF MOVE', ts(2026, 6, 10), 'debit', 0, 'transfer', foodId); // manually excluded (transfer)
  ins.run('kotak', 300000, 'AUTO TFR', ts(2026, 6, 12), 'debit', 1, null, foodId);      // auto transfer-matched

  return { foodId };
}

test('manually excluded (failed) debit disappears from spend everywhere', () => {
  const db = testDb();
  seed(db);

  const section = sectionSummary(db, { section: 'expenses', anchor: ANCHOR });
  assert.equal(section.total_paise, 150000); // only SWIGGY counts; failed/transfer/auto-transfer all excluded

  const byCat = categoryBreakdown(db, section.from, section.to);
  assert.deepEqual(byCat.map((r) => [r.category, r.amount_paise]), [['Food', 150000]]);

  const cov = coverage(db, section.from, section.to);
  assert.deepEqual([cov.totalStatementPaise, cov.categorizedPaise], [150000, 150000]); // FAILED/SELF MOVE leave the denominator too

  const ledger = transactionsLedger(db, { anchor: ANCHOR });
  assert.deepEqual([ledger.count, ledger.sum_paise], [1, -150000]);
});

test("excluded_reason='transfer' debit adds into internal_transfers_paise alongside auto-matched ones", () => {
  const db = testDb();
  seed(db);

  const section = sectionSummary(db, { section: 'expenses', anchor: ANCHOR });
  assert.equal(section.internal_transfers_paise, 800000); // 500000 (manual transfer) + 300000 (auto-matched)
});

test("transactionsLedger view:'excluded' returns manual + auto-matched rows and ignores the category filter", () => {
  const db = testDb();
  seed(db);

  const excluded = transactionsLedger(db, { anchor: ANCHOR, view: 'excluded', category: 'Uncategorized' });
  assert.equal(excluded.count, 3); // FAILED TXN, SELF MOVE, AUTO TFR — 'Uncategorized' filter is ignored for this view

  const byMerchant = Object.fromEntries(excluded.rows.map((r) => [r.merchant_raw, r]));
  assert.equal(byMerchant['FAILED TXN'].excluded_reason, 'failed');
  assert.equal(byMerchant['FAILED TXN'].auto_transfer, false);
  assert.equal(byMerchant['SELF MOVE'].excluded_reason, 'transfer');
  assert.equal(byMerchant['SELF MOVE'].auto_transfer, false);
  assert.equal(byMerchant['AUTO TFR'].excluded_reason, null);
  assert.equal(byMerchant['AUTO TFR'].auto_transfer, true);

  // SWIGGY (the countable row) never shows up in the excluded view.
  assert.ok(!('SWIGGY' in byMerchant));
});

// server.js opens the real DB and listen()s at import (C-35, documented as untestable via
// endpoint tests), so this replicates the two UPDATE statements POST /api/exclude runs.
// Restore must reconstruct the ORIGINAL review gate: uncategorized or low-confidence LLM rows
// re-enter the queue, confident/manual ones don't (exclude->restore is a lossless round-trip).
test('restore semantics: needs_review reconstructs the original review gate', () => {
  const db = testDb();
  const catId = db.prepare("INSERT INTO categories (name) VALUES ('Food')").run().lastInsertRowid;
  const ins = db.prepare(
    `INSERT INTO transactions (amount_paise, merchant_raw, txn_ts, status, direction, category_id, category_source, confidence, needs_review)
     VALUES (?, ?, ?, 'settled', 'debit', ?, ?, ?, ?)`,
  );
  const confidentId = ins.run(10000, 'A', ts(2026, 6, 1), catId, 'llm', 0.95, 0).lastInsertRowid;
  const lowConfId = ins.run(15000, 'C', ts(2026, 6, 3), catId, 'llm', 0.6, 1).lastInsertRowid;
  const uncategorizedId = ins.run(20000, 'B', ts(2026, 6, 2), null, null, null, 1).lastInsertRowid;

  const exclude = db.prepare('UPDATE transactions SET excluded_reason = ?, needs_review = 0 WHERE id = ?');
  const restore = db.prepare(`UPDATE transactions SET excluded_reason = NULL,
      needs_review = CASE WHEN category_id IS NULL THEN 1
                          WHEN confidence IS NOT NULL AND confidence < 0.8 THEN 1
                          ELSE 0 END WHERE id = ?`);

  for (const id of [confidentId, lowConfId, uncategorizedId]) { exclude.run('failed', id); restore.run(id); }

  const needsReview = (id) => db.prepare('SELECT needs_review FROM transactions WHERE id = ?').get(id).needs_review;
  assert.equal(needsReview(confidentId), 0); // confidently categorized -> stays out of review
  assert.equal(needsReview(lowConfId), 1); // low-confidence LLM tag -> back into review, as before exclusion
  assert.equal(needsReview(uncategorizedId), 1); // uncategorized -> back into review
});

test('reviewQueue rows carry direction, a cleaned merchant label, and the raw narration', () => {
  const db = testDb();
  db.prepare(
    `INSERT INTO transactions (amount_paise, merchant_raw, txn_ts, status, direction, needs_review)
     VALUES (?, ?, ?, 'settled', 'credit', 1)`,
  ).run(45000, 'UPI/DESAI LIQUOR A/YESB/1234567890', ts(2026, 6, 3));

  const [row] = reviewQueue(db);
  assert.equal(row.direction, 'credit');
  assert.equal(row.merchant_raw, 'UPI/DESAI LIQUOR A/YESB/1234567890');
  assert.equal(row.merchant, 'Desai Liquor A');
});
