// Column-aware Kotak parser. Rows mirror the REAL x-layout observed in Sumit's statement
// (header + column x-positions), with sanitized values. Debit = amount whose right edge is
// left of the Deposit column; credits/transfers-in are excluded from spend.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseKotakStatement, extractAccountId } from '../src/parse/statement.js';
import { parseIndianDate } from '../src/parse/alerts.js';

const cell = (x, str, w = 0) => ({ x, w, str });
const header = [
  cell(44, '#'), cell(75, 'Date'), cell(124, 'Description'), cell(280, 'Chq/Ref. No.'),
  cell(355, 'Withdrawal (Dr.)'), cell(429, 'Deposit (Cr.)'), cell(498, 'Balance'),
];
// Debit row: amount right-edge (391+30=421) is LEFT of Deposit header (429) -> withdrawal.
const debitRow = [cell(39, '1'), cell(73, '01 Jun 2026'), cell(119, 'PCD/3633/SWIGGYSTORE'),
  cell(280, '615106146338'), cell(391, '456.00', 30), cell(500, '12,000.00', 35)];
// Credit row: amount right-edge (460+35=495) is RIGHT of Deposit header -> deposit, not spend.
const creditRow = [cell(39, '2'), cell(73, '02 Jun 2026'), cell(119, 'NEFT SALARY'),
  cell(280, 'REF99'), cell(460, '50,000.00', 35), cell(500, '62,000.00', 35)];

test('parses a debit as spend', () => {
  const txns = parseKotakStatement([header, debitRow], 'kotak-bank');
  assert.equal(txns.length, 1);
  assert.equal(txns[0].amount_paise, 45600);
  assert.equal(txns[0].txn_ts, parseIndianDate('01 Jun 2026'));
  assert.match(txns[0].merchant_raw, /SWIGGYSTORE/);
  assert.equal(txns[0].status, 'settled');
});

test('excludes a credit (deposit column) from spend', () => {
  const txns = parseKotakStatement([header, creditRow], 'kotak-bank');
  assert.equal(txns.length, 0);
});

test('mixed rows: only the debit is captured', () => {
  const txns = parseKotakStatement([header, debitRow, creditRow], 'kotak-bank');
  assert.equal(txns.length, 1);
  assert.equal(txns[0].amount_paise, 45600);
});

test('no header row -> no transactions (never guess)', () => {
  assert.deepEqual(parseKotakStatement([debitRow], 'kotak-bank'), []);
});

test('extractAccountId splits Kotak accounts by last-4 of the account number', () => {
  // full number (real format) and masked form both key to the last 4 digits
  assert.equal(extractAccountId([[cell(0, 'Account No.'), cell(120, '9990001234')]], 'kotak-bank', 'kotak-bank'), 'kotak-1234');
  assert.equal(extractAccountId([[cell(0, 'Account No.'), cell(120, '9990005678')]], 'kotak-bank', 'kotak-bank'), 'kotak-5678');
  assert.equal(extractAccountId([[cell(0, 'no number here')]], 'kotak-bank', 'kotak-bank'), 'kotak-bank'); // fallback
});
