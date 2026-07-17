// Card statement parsers (SBI Card, SBM/Niyo). Fixtures are SANITIZED — fake merchants
// and amounts, but cell x-positions mirror the real PDFs so the column/marker logic is
// exercised for real. Validated against 12 real statements (all reconciled to the paisa).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { parseSbiCardRows, parseSbmCardRows, sbiCardSummary, sbmCardSummary } from '../src/parse/cards.js';
import { parseStatementRows, parseStatementCredits } from '../src/parse/statement.js';
import { detectInternalTransfers } from '../src/ingest.js';
import { parseIndianDate } from '../src/parse/alerts.js';
import { statementSource, classify } from '../src/normalize.js';

const c = (x, str, w = 0) => ({ x, w, str });

// --- SBI Card fixture: summary block + txn table with the real quirks -----------------
const sbiRows = [
  [c(185, 'ACCOUNT SUMMARY')],
  [c(368, '8,050.00')], // Total Outstanding (its own row, right side)
  // Previous Balance | Payments/Credits | Purchases & Other Debits | Fee/Taxes & Interest
  [c(36, '10,000.00'), c(119, '5,000.00'), c(203, '3,050.00'), c(287, '50.00')],
  [c(179, 'Transaction Details')],
  [c(25, '11 May 26'), c(71, 'PAYMENT RECEIVED 000000000DSBI0XXXXXXX'), c(369, '5,000.00'), c(415, 'C')],
  [c(71, 'FORGN CURR MARKUP DB (EXCL TAX'), c(209, '7.63)'), c(385, '42.37'), c(415, 'D')],
  [c(71, 'IGST DB @ 18.00%'), c(385, '7.63'), c(415, 'D')],
  [c(25, '14 May 26'), c(71, 'ACME SAAS SAN FRANCISCO CA'), c(246, '12.00 USD'), c(374, '1,050.00'), c(415, 'D')],
  [c(25, '20 May 26'), c(71, 'FOODPLACE'), c(164, 'BENGALURU'), c(218, 'IND (Pay in EMIs)'), c(374, '2,000.00'), c(415, 'D')],
];

test('SBI Card: debits + credits parsed, markers respected', () => {
  const txns = parseSbiCardRows(sbiRows);
  assert.equal(txns.length, 5);
  const credits = txns.filter((t) => t.direction === 'credit');
  assert.equal(credits.length, 1);
  assert.equal(credits[0].amount_paise, 500000);
  assert.match(credits[0].merchant_raw, /PAYMENT RECEIVED/);
});

test('SBI Card: dateless fee rows inherit the previous row date', () => {
  const txns = parseSbiCardRows(sbiRows);
  const fee = txns.find((t) => /IGST/.test(t.merchant_raw));
  assert.equal(fee.txn_ts, parseIndianDate('11 May 26'));
  assert.equal(fee.direction, 'debit');
  assert.equal(fee.amount_paise, 763);
});

test('SBI Card: foreign txn uses INR amount, USD cell stripped from merchant', () => {
  const t = parseSbiCardRows(sbiRows).find((x) => /ACME/.test(x.merchant_raw));
  assert.equal(t.amount_paise, 105000);
  assert.equal(t.merchant_raw, 'ACME SAAS SAN FRANCISCO CA');
});

test('SBI Card: "(Pay in EMIs)" noise stripped; summary rows never parsed as txns', () => {
  const txns = parseSbiCardRows(sbiRows);
  const t = txns.find((x) => /FOODPLACE/.test(x.merchant_raw));
  assert.equal(t.merchant_raw, 'FOODPLACE BENGALURU IND');
  // nothing from before 'Transaction Details' leaked in
  assert.equal(txns.some((x) => x.amount_paise === 1000000), false);
});

test('SBI Card: summary guardrail = purchases + fees (debits) / payments (credits)', () => {
  const s = sbiCardSummary(sbiRows);
  assert.equal(s.implied_debits, 305000 + 5000);
  assert.equal(s.implied_credits, 500000);
  const txns = parseSbiCardRows(sbiRows);
  const deb = txns.filter((t) => t.direction === 'debit').reduce((a, t) => a + t.amount_paise, 0);
  assert.equal(deb, s.implied_debits); // captured matches the statement's own math
});

// --- SBM/Niyo fixture: calculation-summary trap + '-' placeholder columns --------------
const sbmRows = [
  [c(240, 'Calculation summary')],
  [c(44, 'Opening'), c(253, 'Finance'), c(457, 'Total Amount')],
  // same column labels as the txn header but NO 'Date' cell — must not set columns
  [c(148, 'Purchase/Debits'), c(356, 'Payment/Credit')],
  [c(44, 'Balance'), c(253, 'Charges'), c(457, 'Due')],
  // Opening | Purchases | Finance | Credits | Total Due
  [c(44, '0.00'), c(148, '1500.00'), c(253, '25.00'), c(356, '300.00'), c(457, '1225.00')],
  [c(263, 'Transactions')],
  [c(44, 'Date'), c(122, 'Transaction Description/Narration'), c(366, 'Purchase/Debit'), c(466, 'Payment/Credit')],
  [c(44, '22-Dec-2025'), c(122, 'COFFEE SHOP MUMBAI IN'), c(366, '500.00'), c(466, '-')],
  [c(44, '23-Dec-2025'), c(122, 'REFUND MERCHANT XY'), c(366, '-'), c(466, '300.00')],
  [c(44, '25-Dec-2025'), c(122, 'GROCERY MART HK'), c(366, '1000.00'), c(466, '-')],
  [c(44, '26-Dec-2025'), c(122, 'MARKUP FEE'), c(366, '25.00'), c(466, '-')],
];

test('SBM card: debit vs credit decided by column position, - placeholders skipped', () => {
  const txns = parseSbmCardRows(sbmRows);
  assert.equal(txns.length, 4);
  // If the summary header (no Date cell) had set the columns, 500.00@366 would flip to credit.
  const coffee = txns.find((t) => /COFFEE/.test(t.merchant_raw));
  assert.equal(coffee.direction, 'debit');
  assert.equal(coffee.amount_paise, 50000);
  const refund = txns.find((t) => /REFUND/.test(t.merchant_raw));
  assert.equal(refund.direction, 'credit');
  assert.equal(refund.amount_paise, 30000);
  assert.equal(refund.txn_ts, parseIndianDate('23-Dec-2025'));
});

test('SBM card: summary guardrail = purchases + finance charges', () => {
  const s = sbmCardSummary(sbmRows);
  assert.equal(s.implied_debits, 150000 + 2500);
  assert.equal(s.implied_credits, 30000);
  const deb = parseSbmCardRows(sbmRows).filter((t) => t.direction === 'debit').reduce((a, t) => a + t.amount_paise, 0);
  assert.equal(deb, s.implied_debits);
});

test('SBM card: "No Record Found" month parses to zero transactions', () => {
  const rows = [
    [c(44, 'Date'), c(122, 'Transaction Description/Narration'), c(366, 'Purchase/Debit'), c(466, 'Payment/Credit')],
    [c(200, 'No Record Found')],
  ];
  assert.equal(parseSbmCardRows(rows).length, 0);
});

test('dispatch: parseStatementRows returns card debits, parseStatementCredits card credits', () => {
  const debits = parseStatementRows(sbiRows, 'sbi-cc');
  assert.equal(debits.length, 4);
  assert.ok(debits.every((t) => t.direction === 'debit'));
  const credits = parseStatementCredits(sbmRows, 'sbm-card');
  assert.equal(credits.length, 1);
  assert.equal(credits[0].direction, 'credit');
});

test('classify: SBM card statement email is a statement; FD receipt from same sender is not', () => {
  const card = { from_addr: 'info@sbmbank.co.in', subject: 'Your Global Credit Card monthly e-Statement is here!' };
  assert.equal(classify(card), 'statement');
  assert.equal(statementSource(card).account, 'sbm-card');
  assert.equal(statementSource(card).bank, 'sbm-bank'); // the user's stored password key
  const fd = { from_addr: 'info@sbmbank.co.in', subject: 'Your SBM Bank Fixed Deposit Receipt' };
  assert.equal(classify(fd), 'unknown');
  const savings = { from_addr: 'SBM Bank India <estatements@sbmbank.co.in>', subject: 'Your SBM Bank e-Statement for the period 1 May 2026 to 31 May 2026' };
  assert.equal(statementSource(savings).account, 'sbm-savings');
});

test('bill payment nets out: bank debit ↔ card payment credit become an internal transfer', () => {
  const db = testDb();
  const ins = db.prepare(
    "INSERT INTO transactions (account, amount_paise, merchant_raw, txn_ts, status, direction) VALUES (?, ?, ?, ?, 'settled', ?)",
  );
  const T = 1000000;
  ins.run('kotak-1234', 6308300, 'SBI CARD PAYMENT BILLDESK', T, 'debit'); // bank side of the bill payment
  ins.run('sbi-cc', 6308300, 'PAYMENT RECEIVED 000000000DSBI0XX', T + 24 * 3600, 'credit'); // card side
  ins.run('sbi-cc', 105000, 'ACME SAAS SAN FRANCISCO CA', T, 'debit'); // a real card purchase

  const r = detectInternalTransfers(db);
  assert.equal(r.pairs, 1);
  assert.equal(r.movedPaise, 6308300);
  // both sides of the payment excluded from spend; the purchase still counts
  assert.equal(db.prepare("SELECT internal_transfer i FROM transactions WHERE merchant_raw LIKE 'SBI CARD PAYMENT%'").get().i, 1);
  assert.equal(db.prepare("SELECT internal_transfer i FROM transactions WHERE merchant_raw LIKE 'PAYMENT RECEIVED%'").get().i, 1);
  assert.equal(db.prepare("SELECT internal_transfer i FROM transactions WHERE merchant_raw LIKE 'ACME%'").get().i, 0);
});
