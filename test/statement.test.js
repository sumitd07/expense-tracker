import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStatementText, parseStatement } from '../src/parse/statement.js';
import { parseIndianDate } from '../src/parse/alerts.js';

const SAMPLE = `
HDFC Bank Credit Card Statement
Date        Description                 Amount
07/07/2026  AMAZON INDIA                1,234.56 Dr
08/07/2026  SWIGGY BANGALORE            456.00
05/07/2026  PAYMENT RECEIVED            5,000.00 Cr
09/07/2026 10/07/2026 UBER TRIP 123     289.00 Dr
Total                                   9,999.00
`;

test('parseStatementText extracts debit lines and skips credits', () => {
  const rows = parseStatementText(SAMPLE, 'hdfc-cc');
  const merchants = rows.map((r) => r.merchant_raw);
  assert.ok(merchants.includes('AMAZON INDIA'));
  assert.ok(merchants.includes('SWIGGY BANGALORE'));
  assert.ok(merchants.includes('UBER TRIP 123'));
  assert.ok(!merchants.includes('PAYMENT RECEIVED'), 'credits are not spend');
  assert.equal(rows.every((r) => r.status === 'settled'), true);
});

test('amounts parse to paise and date uses the transaction date', () => {
  const rows = parseStatementText(SAMPLE, 'hdfc-cc');
  const amazon = rows.find((r) => r.merchant_raw === 'AMAZON INDIA');
  assert.equal(amazon.amount_paise, 123456);
  assert.equal(amazon.txn_ts, parseIndianDate('07/07/2026'));
});

test('parseStatement injects the PDF extractor (dependency boundary)', async () => {
  const extractText = async (buf, pw) => {
    assert.equal(pw, 'PAN1234');           // password passed through, from secrets
    return 'x1\n07/07/2026 AMAZON 100.00 Dr\n';
  };
  const rows = await parseStatement({ buffer: Buffer.from('pdf'), account: 'hdfc-cc', password: 'PAN1234', extractText });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount_paise, 10000);
});

test('parseStatement without an injected extractor fails loudly (dep not chosen)', async () => {
  await assert.rejects(parseStatement({ buffer: Buffer.from('x'), account: 'hdfc-cc' }), /extractText/);
});
