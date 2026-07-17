import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { detectInternalTransfers } from '../src/ingest.js';
import { parseStatementCredits } from '../src/parse/statement.js';

const insTxn = (db) => db.prepare(
  "INSERT INTO transactions (account, amount_paise, merchant_raw, txn_ts, status, direction) VALUES (?, ?, ?, ?, 'settled', ?)",
);

test('debit on one account matched to a credit on another = internal transfer', () => {
  const db = testDb();
  const ins = insTxn(db);
  ins.run('kotak-bank', 500000, 'TFR TO SBI', 1000, 'debit');       // ₹5000 out of Kotak
  ins.run('sbi-savings', 500000, 'TFR FROM KOTAK', 1000 + 3600, 'credit'); // into SBI 1h later
  ins.run('kotak-bank', 12345, 'SWIGGY', 2000, 'debit');            // a real expense, no match

  const r = detectInternalTransfers(db);
  assert.equal(r.pairs, 1);
  assert.equal(r.movedPaise, 500000);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions WHERE internal_transfer = 1').get().n, 2);
  assert.equal(db.prepare("SELECT internal_transfer i FROM transactions WHERE merchant_raw = 'SWIGGY'").get().i, 0);
});

test('same-account debit+credit is NOT a transfer (needs to cross accounts)', () => {
  const db = testDb();
  const ins = insTxn(db);
  ins.run('kotak-bank', 500000, 'x', 1000, 'debit');
  ins.run('kotak-bank', 500000, 'y', 1000, 'credit');
  assert.equal(detectInternalTransfers(db).pairs, 0);
});

test('outside the time window is not matched', () => {
  const db = testDb();
  const ins = insTxn(db);
  ins.run('kotak-bank', 500000, 'x', 0, 'debit');
  ins.run('sbi-savings', 500000, 'y', 10 * 24 * 3600, 'credit');
  assert.equal(detectInternalTransfers(db).pairs, 0);
});

test('parseStatementCredits captures the SBI credit column', () => {
  const cell = (x, str, w = 0) => ({ x, w, str });
  const header = [cell(24, 'Date'), cell(126, 'Transaction Reference'), cell(297, 'Ref.No./Chq.No.'),
    cell(397, 'Credit'), cell(468, 'Debit'), cell(532, 'Balance')];
  const creditRow = [cell(19, '02-05-26'), cell(62, 'NEFT SALARY'), cell(430, '50,000.00', 35), cell(542, '60,000.00', 40)];
  const credits = parseStatementCredits([header, creditRow], 'sbi-savings');
  assert.equal(credits.length, 1);
  assert.equal(credits[0].amount_paise, 5000000);
  assert.equal(credits[0].direction, 'credit');
});
