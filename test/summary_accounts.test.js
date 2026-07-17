// Per-account expenses/credits breakdown (dashboard "By account" table).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { accountBreakdown } from '../src/summary.js';

const ins = (db) => db.prepare(
  "INSERT INTO transactions (account, amount_paise, merchant_raw, txn_ts, status, direction, internal_transfer) VALUES (?, ?, ?, ?, ?, ?, ?)",
);

test('accountBreakdown: spend and credits per account, internal transfers out of both sides', () => {
  const db = testDb();
  const i = ins(db);
  i.run('sbi-cc', 100000, 'ACME', 1000, 'settled', 'debit', 0);          // card purchase -> spend
  i.run('sbi-cc', 50000, 'CASHBACK', 1000, 'settled', 'credit', 0);      // card credit -> credits
  i.run('sbi-cc', 999999, 'PAYMENT RECEIVED', 1000, 'settled', 'credit', 1); // netted bill payment -> excluded
  i.run('sbi-savings', 999999, 'SBI CARD PAY', 1000, 'settled', 'debit', 1); // its bank side -> excluded
  i.run('sbi-savings', 700000, 'SALARY', 1000, 'settled', 'credit', 0);  // real inflow -> credits
  i.run('kotak-1234', 20000, 'SWIGGY', 1000, 'settled', 'debit', 0);

  const rows = accountBreakdown(db, 0, 2000);
  const by = Object.fromEntries(rows.map((r) => [r.account, r]));
  assert.equal(by['sbi-cc'].spend_paise, 100000);
  assert.equal(by['sbi-cc'].credits_paise, 50000);
  assert.equal(by['sbi-savings'].spend_paise, 0);       // only the excluded bill payment
  assert.equal(by['sbi-savings'].credits_paise, 700000);
  assert.equal(by['kotak-1234'].spend_paise, 20000);
  assert.equal(rows[0].account, 'sbi-cc'); // ordered by spend desc
});

test('accountBreakdown: respects the period window and drops all-zero accounts', () => {
  const db = testDb();
  const i = ins(db);
  i.run('kotak-1234', 20000, 'OLD', 100, 'settled', 'debit', 0);   // before window
  i.run('sbm-card', 30000, 'IN-WINDOW', 1500, 'settled', 'debit', 0);
  const rows = accountBreakdown(db, 1000, 2000);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, 'sbm-card');
});
