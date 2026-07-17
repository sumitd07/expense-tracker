// Income taxonomy: classifyIncome's rule branches, and backfillIncome's one-time labeling pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { classifyIncome, backfillIncome } from '../src/income.js';

test('classifyIncome: each rule branch, plus the unknown/empty fallback', () => {
  const cases = [
    ['INTEREST CREDIT', 'Interest'],
    ['SB INT.COLLECTED QTR', 'Interest'],
    ['DIVIDEND PAYOUT ABC LTD', 'Dividends'],
    ['ZERODHA BROKING LTD', 'Dividends'],
    ['UPI CASHBACK OFFER', 'Refunds & Cashback'],
    ['NEFT REVERSAL CHARGE', 'Refunds & Cashback'],
    ['SALARY CREDIT JULY', 'Salary'],
    ['BAZAARVOICE INDIA PVT LTD', 'Salary'],
    ['RANDOM UPI TXN XYZ123', 'Other Income'],
    [null, 'Other Income'],
    ['', 'Other Income'],
  ];
  for (const [narration, expected] of cases) {
    assert.equal(classifyIncome(narration), expected, `narration=${narration}`);
  }
});

test('backfillIncome: labels only uncategorized non-transfer credits, idempotently', () => {
  const db = testDb();
  const salaryId = db.prepare("SELECT id FROM categories WHERE name = 'Salary'").get().id;
  const interestId = db.prepare("SELECT id FROM categories WHERE name = 'Interest'").get().id;

  const ins = db.prepare(
    `INSERT INTO transactions (account, amount_paise, merchant_raw, txn_ts, status, direction, internal_transfer, category_id)
     VALUES (?, ?, ?, ?, 'settled', ?, ?, ?)`,
  );
  const rSalary = ins.run('sbi-savings', 700000, 'SALARY CREDIT JULY', 1000, 'credit', 0, null);
  const rDebit = ins.run('sbi-savings', 50000, 'SWIGGY', 1000, 'debit', 0, null); // debit -> skipped
  const rTransfer = ins.run('sbi-savings', 500000, 'SALARY LOOKALIKE', 1000, 'credit', 1, null); // internal transfer -> skipped
  const rPrecat = ins.run('sbi-savings', 20000, 'RANDOM CREDIT', 1000, 'credit', 0, interestId); // already categorized -> skipped

  const n = backfillIncome(db);
  assert.equal(n, 1); // only rSalary qualifies

  const row = (id) => ({ ...db.prepare(
    'SELECT category_id, category_source, needs_review FROM transactions WHERE id = ?',
  ).get(id) });
  assert.deepEqual(row(rSalary.lastInsertRowid), { category_id: salaryId, category_source: 'rule', needs_review: 0 });
  assert.deepEqual(
    [rDebit, rTransfer, rPrecat].map((r) => row(r.lastInsertRowid).category_id),
    [null, null, interestId],
  );

  assert.equal(backfillIncome(db), 0); // second run: nothing left to label
});
