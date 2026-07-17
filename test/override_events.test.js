import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { applyCorrection } from '../src/categorize.js';

function seed(db) {
  db.prepare("INSERT INTO categories (name, created_by) VALUES ('Food & Dining', 'llm-default')").run();
  db.prepare("INSERT INTO categories (name, created_by) VALUES ('Rent', 'llm-default')").run();
  db.prepare(
    "INSERT INTO transactions (merchant_raw, amount_paise, txn_ts, status, account) VALUES ('SWIGGY*ORDER', 45600, 1767206400, 'settled', 'hdfc-cc')",
  ).run();
}
const foodId = 1, rentId = 2;

test('applyCorrection writes exactly one override_events row, in the same transaction as the other two writes', () => {
  const db = testDb();
  seed(db);
  applyCorrection(db, 1, foodId, 'transactions');

  const events = db.prepare('SELECT * FROM override_events').all();
  assert.equal(events.length, 1);
  const ev = events[0];
  assert.equal(ev.txn_id, 1);
  assert.equal(ev.merchant_norm, 'SWIGGYORDER');
  assert.equal(ev.new_category_id, foodId);
  assert.equal(ev.old_category_id, null); // txn had no prior category
  assert.equal(ev.source_page, 'transactions');
  assert.equal(typeof ev.ts, 'number');

  const override = db.prepare('SELECT * FROM merchant_overrides WHERE merchant_norm = ?').get('SWIGGYORDER');
  assert.equal(override.category_id, foodId);

  const txn = db.prepare('SELECT * FROM transactions WHERE id = 1').get();
  assert.equal(txn.category_id, foodId);
  assert.equal(txn.category_source, 'manual');
});

test('sourcePage defaults to "unknown" when omitted', () => {
  const db = testDb();
  seed(db);
  applyCorrection(db, 1, foodId);
  const ev = db.prepare('SELECT * FROM override_events').get();
  assert.equal(ev.source_page, 'unknown');
});

test('a second correction APPENDS a second override_events row (append-only), while merchant_overrides still has one row (overwritten)', () => {
  const db = testDb();
  seed(db);
  applyCorrection(db, 1, foodId, 'review');
  applyCorrection(db, 1, rentId, 'categories');

  const events = db.prepare('SELECT * FROM override_events ORDER BY id').all();
  assert.equal(events.length, 2, 'append-only: second correction adds a row, does not replace the first');
  assert.equal(events[0].new_category_id, foodId);
  assert.equal(events[0].source_page, 'review');
  assert.equal(events[1].new_category_id, rentId);
  assert.equal(events[1].source_page, 'categories');
  assert.equal(events[1].old_category_id, foodId, 'old_category_id captures the prior state at correction time');

  const overrides = db.prepare('SELECT * FROM merchant_overrides').all();
  assert.equal(overrides.length, 1, 'merchant_overrides overwrites via INSERT OR REPLACE — still one row');
  assert.equal(overrides[0].category_id, rentId);
});
