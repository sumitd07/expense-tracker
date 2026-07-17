import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { categorize, applyCorrection, CONFIDENCE_AUTO } from '../src/categorize.js';

function seed(db) {
  db.prepare("INSERT INTO categories (name, created_by) VALUES ('Food & Dining', 'llm-default')").run();
  db.prepare("INSERT INTO categories (name, created_by) VALUES ('Rent', 'llm-default')").run();
}
const foodId = 1, rentId = 2;
const txn = { merchant_raw: 'SWIGGY*ORDER', amount_paise: 45600, txn_ts: 1767206400, account: 'hdfc-cc' };

test('sticky override wins — LLM is never even called', async () => {
  const db = testDb();
  seed(db);
  db.prepare('INSERT INTO merchant_overrides (merchant_norm, category_id) VALUES (?, ?)').run('SWIGGYORDER', foodId);
  const llm = async () => { throw new Error('LLM must not be called when an override exists'); };
  const out = await categorize(txn, { db, llm });
  assert.equal(out.category_id, foodId);
  assert.equal(out.category_source, 'override');
  assert.equal(out.needs_review, false);
});

test('high-confidence LLM tag auto-applies; low-confidence queues for review', async () => {
  const db = testDb();
  seed(db);
  const hi = await categorize(txn, { db, llm: async () => ({ category: 'Food & Dining', confidence: 0.95, isNew: false }) });
  assert.equal(hi.needs_review, false);
  const lo = await categorize(txn, { db, llm: async () => ({ category: 'Food & Dining', confidence: CONFIDENCE_AUTO - 0.1, isNew: false }) });
  assert.equal(lo.needs_review, true);
});

test('LLM may create a new category only via isNew, and it lands in review', async () => {
  const db = testDb();
  seed(db);
  const out = await categorize(txn, { db, llm: async () => ({ category: 'Pet Care', confidence: 0.9, isNew: true }) });
  assert.equal(out.needs_review, true);
  await assert.rejects(
    categorize(txn, { db, llm: async () => ({ category: 'Made Up', confidence: 0.9, isNew: false }) }),
    /unknown category/,
  );
});

test('applyCorrection sets the sticky override for future transactions', async () => {
  const db = testDb();
  seed(db);
  db.prepare(
    "INSERT INTO transactions (merchant_raw, amount_paise, txn_ts, status) VALUES ('SWIGGY*ORDER', 45600, 1767206400, 'settled')",
  ).run();
  applyCorrection(db, 1, rentId); // user says: actually Rent (weird, but user is law)
  const out = await categorize(txn, { db, llm: async () => { throw new Error('must not be called'); } });
  assert.equal(out.category_id, rentId);
  assert.equal(out.category_source, 'override');
});
