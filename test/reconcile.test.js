import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../src/reconcile.js';

const T0 = 1767206400;
const txn = (id, amount_paise, txn_ts, merchant_raw) => ({ id, amount_paise, txn_ts, merchant_raw });

test('unique amount+window match reconciles', () => {
  const r = reconcile(
    [txn('p1', 45600, T0, 'SWIGGY*ORDER')],
    [txn('s1', 45600, T0 + 86400, 'SWIGGY BANGALORE')],
  );
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].settled.id, 's1');
});

test('same-amount collision resolves on merchant similarity', () => {
  const r = reconcile(
    [txn('p1', 50000, T0, 'UPI-SWIGGY')],
    [txn('s1', 50000, T0 + 3600, 'ZOMATO LTD'), txn('s2', 50000, T0 + 3600, 'SWIGGY LTD')],
  );
  assert.equal(r.matches[0].settled.id, 's2');
});

test('true ambiguity goes to humans, not guesses', () => {
  const r = reconcile(
    [txn('p1', 50000, T0, 'UPI-PAYMENT')],
    [txn('s1', 50000, T0 + 3600, 'MERCHANT A'), txn('s2', 50000, T0 + 7200, 'MERCHANT B')],
  );
  assert.equal(r.matches.length, 0);
  assert.equal(r.ambiguous.length, 1);
  assert.equal(r.ambiguous[0].candidates.length, 2);
});

test('statement lines with no alert are unmatchedSettled (missed-alert coverage gap)', () => {
  const r = reconcile([], [txn('s1', 99900, T0, 'AMAZON')]);
  assert.equal(r.unmatchedSettled.length, 1);
});

test('outside the time window is not a match', () => {
  const r = reconcile(
    [txn('p1', 45600, T0, 'X')],
    [txn('s1', 45600, T0 + 10 * 86400, 'X')],
  );
  assert.equal(r.matches.length, 0);
});
