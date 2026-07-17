// SBI savings parser. Rows mirror the REAL SBI layout (Credit BEFORE Debit — reversed vs
// Kotak), sanitized values. Verifies column order is read from the header, not assumed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSbiStatement, impliedDebitsFromBalance, COLUMN_CONFIG } from '../src/parse/statement.js';
import * as statementModule from '../src/parse/statement.js';
import { parseIndianDate } from '../src/parse/alerts.js';

const cell = (x, str, w = 0) => ({ x, w, str });
const header = [
  cell(24, 'Date'), cell(126, 'Transaction Reference'), cell(297, 'Ref.No./Chq.No.'),
  cell(397, 'Credit'), cell(468, 'Debit'), cell(532, 'Balance'),
];
// Debit row: amount right-edge (486+40=526) is in the Debit column (468,532] -> spend.
const debitRow = [cell(19, '01-05-26'), cell(62, 'TFR/DR/123/SWIGGYSTORE/PU'),
  cell(367, '-'), cell(436, '0'), cell(486, '1,234.56', 40), cell(542, '10,000.00', 40)];
// Credit row: amount right-edge (430+35=465) is in the Credit column (<=468) -> not spend.
const creditRow = [cell(19, '02-05-26'), cell(62, 'NEFT/CR/SALARY'),
  cell(430, '50,000.00', 35), cell(542, '60,000.00', 40)];

test('SBI debit (Debit column) is captured as spend', () => {
  const txns = parseSbiStatement([header, debitRow], 'sbi-savings');
  assert.equal(txns.length, 1);
  assert.equal(txns[0].amount_paise, 123456);
  assert.equal(txns[0].txn_ts, parseIndianDate('01-05-26'));
  assert.match(txns[0].merchant_raw, /SWIGGYSTORE/);
});

test('SBI credit (Credit column, left of Debit) is excluded', () => {
  assert.equal(parseSbiStatement([header, creditRow], 'sbi-savings').length, 0);
});

test('mixed rows: only the debit is spend', () => {
  const txns = parseSbiStatement([header, debitRow, creditRow], 'sbi-savings');
  assert.equal(txns.length, 1);
  assert.equal(txns[0].amount_paise, 123456);
});

test('balance guardrail: implied debits equal the sum of balance decreases', () => {
  // opening 10,000 -> debit 1,234.56 (bal 8,765.44) -> credit 500 (bal 9,265.44) -> debit 265.44 (bal 9,000)
  const openRow = [cell(19, 'Opening Balance'), cell(542, '10,000.00', 40)];
  const d1 = [cell(19, '01-05-26'), cell(62, 'A'), cell(486, '1,234.56', 40), cell(542, '8,765.44', 40)];
  const cr = [cell(19, '02-05-26'), cell(62, 'B'), cell(430, '500.00', 35), cell(542, '9,265.44', 40)];
  const d2 = [cell(19, '03-05-26'), cell(62, 'C'), cell(486, '265.44', 40), cell(542, '9,000.00', 40)];
  const implied = impliedDebitsFromBalance([openRow, header, d1, cr, d2], COLUMN_CONFIG['sbi-savings']);
  assert.equal(implied, 150000); // 1,234.56 + 265.44 = ₹1,500.00 in paise
});

test('wrapped narration: line above the amounts row (plus overflow below) is recovered', () => {
  // SBI renders long narrations on their own row ABOVE the date+amounts row, with an
  // optional second overflow line below — same-row extraction alone loses the merchant.
  const narr1 = [cell(62, 'UPI/DR/612000000000/ZERODHA B/HDFC/zerodha@hdfc')];
  const amtRow = [cell(19, '03-05-26'), cell(367, '-'), cell(436, '0'), cell(481, '50,000.00', 40), cell(542, '5,000.00', 40)];
  const narr2 = [cell(62, 'ROKING LTD/Payment')];
  const nextTxn = [cell(19, '04-05-26'), cell(62, 'UPI/DR/613/SWIGGY/x'),
    cell(367, '-'), cell(436, '0'), cell(486, '500.00', 30), cell(542, '4,500.00', 40)];
  const txns = parseSbiStatement([header, narr1, amtRow, narr2, nextTxn], 'sbi-savings');
  assert.equal(txns.length, 2);
  assert.equal(txns[0].merchant_raw, 'UPI/DR/612000000000/ZERODHA B/HDFC/zerodha@hdfc ROKING LTD/Payment');
  assert.equal(txns[0].amount_paise, 5000000);
  assert.match(txns[1].merchant_raw, /SWIGGY/); // next txn keeps its own inline narration
});

test('narration-only row is not stolen by a txn that already has inline text', () => {
  const withText = [cell(19, '01-05-26'), cell(62, 'ATM WDL'),
    cell(367, '-'), cell(436, '0'), cell(486, '900.00', 30), cell(542, '9,100.00', 40)];
  const narr = [cell(62, 'UPI/DR/614/DECATHLON/UTIB/decathlon@axis')];
  const noText = [cell(19, '02-05-26'), cell(367, '-'), cell(436, '0'), cell(481, '5,397.00', 40), cell(542, '3,703.00', 40)];
  const txns = parseSbiStatement([header, withText, narr, noText], 'sbi-savings');
  assert.equal(txns.length, 2);
  assert.equal(txns[0].merchant_raw, 'ATM WDL');
  assert.match(txns[1].merchant_raw, /DECATHLON/);
});

test('two adjacent wrapped txns: each gets its own narration line, no stealing', () => {
  const narrA = [cell(62, 'UPI/DR/111/PAYTM MONEY/ICIC/paytmmoney@icici')];
  const amtA = [cell(19, '05-05-26'), cell(367, '-'), cell(436, '0'), cell(481, '20,000.00', 40), cell(542, '9,000.00', 40)];
  const narrB = [cell(62, 'UPI/DR/222/NARENDRA/HDFC/naren.look')];
  const amtB = [cell(19, '06-05-26'), cell(367, '-'), cell(436, '0'), cell(481, '3,000.00', 40), cell(542, '6,000.00', 40)];
  const txns = parseSbiStatement([header, narrA, amtA, narrB, amtB], 'sbi-savings');
  assert.equal(txns.length, 2);
  assert.equal(txns[0].merchant_raw, 'UPI/DR/111/PAYTM MONEY/ICIC/paytmmoney@icici');
  assert.equal(txns[1].merchant_raw, 'UPI/DR/222/NARENDRA/HDFC/naren.look');
});

// --- SBM savings (Withdrawal/Deposit columns; FD table below uses 2-digit years) --------
test('SBM savings: txn rows parse, FD-table rows (2-digit years) are excluded', () => {
  const h = [cell(63, 'Date'), cell(170, 'Narration'), cell(285, 'Chq/Ref No.'),
    cell(363, 'Withdrawal (Dr)'), cell(456, 'Deposit (Cr)'), cell(538, 'Balance')];
  const bf = [cell(49, '01-05-2026'), cell(118, 'B/F'), cell(435, '-'), cell(511, '-'), cell(561, '609.61')];
  const wd = [cell(49, '03-05-2026'), cell(118, 'UPI/WINT WEALTH/pay'), cell(400, '25,000.00', 30), cell(511, '-'), cell(561, '-24,390.39')];
  const fdRow = [cell(43, '20012418483027'), cell(175, '17-05-26'), cell(261, '5,767.00'), cell(360, '6,188.00'), cell(429, '17-05-27')];
  const { parseStatementRows, parseStatementCredits } = statementModule;
  const debits = parseStatementRows([h, bf, wd, fdRow], 'sbm-savings');
  assert.equal(debits.length, 1);
  assert.equal(debits[0].amount_paise, 2500000);
  assert.match(debits[0].merchant_raw, /WINT WEALTH/);
  assert.equal(parseStatementCredits([h, bf, wd, fdRow], 'sbm-savings').length, 0); // '-' and FD rows are not credits
});
