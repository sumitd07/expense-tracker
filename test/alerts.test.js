import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAlert, parseIndianDate } from '../src/parse/alerts.js';

const email = (body_text) => ({ body_text });

test('parseIndianDate handles the formats Indian banks send', () => {
  assert.equal(parseIndianDate('07-07-2026'), parseIndianDate('07/07/26'));
  assert.equal(parseIndianDate('07-Jul-2026'), parseIndianDate('07-07-2026'));
  assert.equal(parseIndianDate('7-jul-26'), parseIndianDate('07-07-2026'));
  assert.equal(parseIndianDate('garbage'), null);
});

test('HDFC credit-card alert', () => {
  const t = parseAlert(email('Rs.1,234.56 spent on HDFC Bank Card 1234 at AMAZON INDIA on 07-07-2026. Avl limit ...'));
  assert.equal(t.account, 'hdfc-cc');
  assert.equal(t.amount_paise, 123456);
  assert.equal(t.merchant_raw, 'AMAZON INDIA');
  assert.equal(t.txn_ts, parseIndianDate('07-07-2026'));
});

test('HDFC account debit', () => {
  const t = parseAlert(email('Rs.500.00 debited from a/c XX1234 on 07-07-26 to KIRANA STORE.'));
  assert.equal(t.account, 'hdfc-bank');
  assert.equal(t.amount_paise, 50000);
  assert.equal(t.merchant_raw, 'KIRANA STORE');
});

test('ICICI card alert', () => {
  const t = parseAlert(email('INR 1,234.00 spent using ICICI Bank Card XX1234 on 07-Jul-26 at FLIPKART.'));
  assert.equal(t.account, 'icici-cc');
  assert.equal(t.amount_paise, 123400);
  assert.equal(t.merchant_raw, 'FLIPKART');
});

test('SBI card alert', () => {
  const t = parseAlert(email('Rs.500.00 spent on your SBI Credit Card ending 1234 at BIG BAZAAR on 07/07/26'));
  assert.equal(t.account, 'sbi-cc');
  assert.equal(t.amount_paise, 50000);
  assert.equal(t.merchant_raw, 'BIG BAZAAR');
});

test('Axis card alert', () => {
  const t = parseAlert(email('Spent Card no. XX1234 INR 1234.00 07-07-2026 SWIGGY Avl Lmt INR 50000'));
  assert.equal(t.account, 'axis-cc');
  assert.equal(t.amount_paise, 123400);
  assert.equal(t.merchant_raw, 'SWIGGY');
});

test('generic UPI debit fallback', () => {
  const t = parseAlert(email('Rs.200.00 debited from a/c via UPI to ramesh kirana on 07-07-2026'));
  assert.equal(t.account, 'upi');
  assert.equal(t.amount_paise, 20000);
  assert.equal(t.merchant_raw, 'ramesh kirana');
});

test('unparseable alert returns null (lands in review, never crashes)', () => {
  assert.equal(parseAlert(email('Your OTP is 123456. Do not share it.')), null);
  assert.equal(parseAlert(email('')), null);
});
