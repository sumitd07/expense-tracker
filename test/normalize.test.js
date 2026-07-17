import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRawEmail, normMerchant, parseAmountPaise } from '../src/normalize.js';

test('makeRawEmail enforces the adapter contract', () => {
  const e = makeRawEmail({ id: 'x1', source: 'gmail-api', from_addr: 'a@b.c', received_ts: 1767206400 });
  assert.equal(e.kind, 'unknown');
  assert.throws(() => makeRawEmail({ id: 'x', source: 'imap', from_addr: 'a@b.c', received_ts: 1 }), /bad source/);
  assert.throws(() => makeRawEmail({ id: 'x', source: 'gmail-api', from_addr: 'a@b.c', received_ts: 1.5 }), /unix seconds/);
});

test('normMerchant strips gateway prefixes and punctuation', () => {
  assert.equal(normMerchant('Razorpay*Xyz Pvt-Ltd'), 'XYZPVTLTD');
  assert.equal(normMerchant('SWIGGY*ORDER'), 'SWIGGYORDER');
  assert.equal(normMerchant('UPI-ramesh kirana'), 'RAMESHKIRANA');
  assert.equal(normMerchant(null), '');
});

test('parseAmountPaise handles Indian formats, returns integer paise', () => {
  assert.equal(parseAmountPaise('₹1,234.56'), 123456);
  assert.equal(parseAmountPaise('INR 450'), 45000);
  assert.equal(parseAmountPaise('Rs.99.5'), 9950);
  assert.equal(parseAmountPaise('no money here'), null);
});
