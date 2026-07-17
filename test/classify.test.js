import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, statementSource } from '../src/normalize.js';

const e = (from_addr, subject = '') => ({ from_addr, subject });

test('statement emails from real banks classify as statement with the right account', () => {
  assert.equal(classify(e('Statements@sbicard.com')), 'statement');
  assert.equal(statementSource(e('Statements@sbicard.com')).account, 'sbi-cc');

  assert.equal(statementSource(e('x', 'E-account statement for your SBI account(s)')).account, 'sbi-savings');
  assert.equal(statementSource(e('BankStatements@kotak.bank.in', 'Your Jul 2026 statement for Kotak A/c X1234')).account, 'kotak-bank');
  // estatements@ is the SAVINGS e-statement; the card statement comes from info@ (see normalize.js)
  assert.equal(statementSource(e('estatements@sbmbank.co.in', 'Your SBM Bank e-Statement for the period ...')).account, 'sbm-savings');
  assert.equal(statementSource(e('info@sbmbank.co.in', 'Your Global Credit Card monthly e-Statement is here!')).account, 'sbm-card');
});

test('alert senders classify as alert, not statement', () => {
  assert.equal(classify(e('onlinesbicard@sbicard.com')), 'alert');
  assert.equal(classify(e('BankAlerts@kotak.com')), 'alert');
  assert.equal(statementSource(e('onlinesbicard@sbicard.com')), null);
});

test('unrelated mail is unknown', () => {
  assert.equal(classify(e('info@the-ken.com', 'Daily newsletter')), 'unknown');
});
