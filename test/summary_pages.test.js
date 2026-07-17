// Categories page + drill-down + ledger: newer summary.js exports (D-002/§5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { categoriesOverview, categoryDetail, transactionsLedger } from '../src/summary.js';

const ts = (y, m, d, h = 12) => Math.floor(new Date(y, m, d, h).getTime() / 1000);
const ANCHOR = new Date(2026, 6, 15, 12); // July 2026

// Two months, two expense categories, one income credit, one internal transfer, one
// out-of-6-month-window category. Fixed mid-month timestamps keep month windows deterministic.
function seed(db) {
  const catId = (name, kind = 'expense') => {
    db.prepare('INSERT INTO categories (name, kind) VALUES (?, ?)').run(name, kind);
    return db.prepare('SELECT id FROM categories WHERE name = ?').get(name).id;
  };
  const foodId = catId('Food');
  const shopId = catId('Shopping');
  const travelId = catId('Travel');
  const salaryId = db.prepare("SELECT id FROM categories WHERE name = 'Salary'").get().id;

  const ins = db.prepare(
    `INSERT INTO transactions (account, amount_paise, merchant_raw, txn_ts, status, direction, internal_transfer, category_id)
     VALUES (?, ?, ?, ?, 'settled', ?, ?, ?)`,
  );
  // July (anchored/current month)
  ins.run('kotak', 150000, 'SWIGGY', ts(2026, 6, 5), 'debit', 0, foodId);
  ins.run('kotak', 50000, 'ZOMATO', ts(2026, 6, 10), 'debit', 0, foodId);
  ins.run('kotak', 999999, 'SELF TFR', ts(2026, 6, 12), 'debit', 1, foodId); // internal transfer, must be excluded everywhere
  ins.run('kotak', 200000, 'AMAZON', ts(2026, 6, 15), 'debit', 0, shopId);
  ins.run('sbi-savings', 700000, 'SALARY CREDIT', ts(2026, 6, 20), 'credit', 0, salaryId);
  ins.run('kotak', 30000, 'MISC PAYEE', ts(2026, 6, 25), 'debit', 0, null); // uncategorized

  // June (previous month) — only Food has prior activity, giving it a real MoM delta
  ins.run('kotak', 100000, 'SWIGGY', ts(2026, 5, 15), 'debit', 0, foodId);

  // Far outside the 6-month window ending July 2026
  ins.run('kotak', 80000, 'FLIGHT', ts(2024, 0, 15), 'debit', 0, travelId);
}

test('categoriesOverview: current-month amount, series, delta; excludes stale categories', () => {
  const db = testDb();
  seed(db);
  const by = Object.fromEntries(categoriesOverview(db, { anchor: ANCHOR }).map((r) => [r.name, r]));

  assert.deepEqual(
    { amount: by.Food.amount_paise, delta: by.Food.delta, lastTwoMonths: by.Food.series.slice(-2) },
    { amount: 200000, delta: 1, lastTwoMonths: [100000, 200000] }, // internal transfer excluded from the 200000
  );
  assert.equal(by.Shopping.delta, null); // no June activity -> base below the delta-noise floor
  assert.equal(by.Travel, undefined); // only Jan 2024 activity -> outside the 6-month window
});

test('categoryDetail: month amount, merchant breakdown with shares, transfers excluded', () => {
  const db = testDb();
  seed(db);
  const detail = categoryDetail(db, 'Food', { anchor: ANCHOR });

  assert.deepEqual({ amount: detail.amount_paise, delta: detail.delta }, { amount: 200000, delta: 1 });
  assert.deepEqual(detail.merchants.map((m) => m.amount_paise), [150000, 50000]); // desc; SELF TFR excluded
  assert.equal(Math.round((detail.merchants[0].pct + detail.merchants[1].pct) * 100), 100); // shares sum to ~1
});

test('transactionsLedger: in-month settled rows, category filter, both sort orders', () => {
  const db = testDb();
  seed(db);

  const all = transactionsLedger(db, { anchor: ANCHOR });
  assert.deepEqual([all.count, all.sum_paise], [5, 270000]); // transfer excluded; 700000 credit - 430000 debits

  const food = transactionsLedger(db, { anchor: ANCHOR, category: 'Food' });
  assert.deepEqual([food.count, food.sum_paise], [2, -200000]);

  const uncategorized = transactionsLedger(db, { anchor: ANCHOR, category: 'Uncategorized' });
  assert.equal(uncategorized.count, 1);

  const byAmount = transactionsLedger(db, { anchor: ANCHOR, sort: 'amount' });
  assert.deepEqual(byAmount.rows.map((r) => r.amount_paise), [700000, 200000, 150000, 50000, 30000]);

  const byDate = transactionsLedger(db, { anchor: ANCHOR, sort: 'date' });
  assert.deepEqual(byDate.rows.map((r) => r.amount_paise), [30000, 700000, 200000, 50000, 150000]);
});
