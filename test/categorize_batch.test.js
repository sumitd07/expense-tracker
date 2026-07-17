import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { seedDefaultCategories, DEFAULT_CATEGORIES } from '../src/categorize.js';
import { categorizeByMerchant, categorizeAllBatched } from '../src/ingest.js';
import { parseBatchReply } from '../src/llm.js';

test('seedDefaultCategories seeds the taxonomy, idempotently', () => {
  const db = testDb();
  assert.equal(seedDefaultCategories(db), DEFAULT_CATEGORIES.length);
  assert.equal(seedDefaultCategories(db), 0); // second run adds nothing
});

test('categorizeByMerchant: one LLM call per unique merchant, applied to all its txns', async () => {
  const db = testDb();
  seedDefaultCategories(db);
  const ins = db.prepare("INSERT INTO transactions (merchant_raw, amount_paise, txn_ts, status) VALUES (?, ?, ?, 'settled')");
  ins.run('SWIGGY', 10000, 1767206400);
  ins.run('SWIGGY', 20000, 1767206400);
  ins.run('SWIGGY', 30000, 1767206400);
  ins.run('AMAZON', 50000, 1767206400);

  let calls = 0;
  const llm = async ({ txn }) => {
    calls++;
    return { category: /SWIGGY/.test(txn.merchant_raw) ? 'Food & Dining' : 'Shopping', confidence: 0.95, isNew: false };
  };
  const r = await categorizeByMerchant(db, { llm });

  assert.equal(r.uniqueMerchants, 2);
  assert.equal(r.llmCalls, 2, 'deduped: 4 txns -> 2 calls');
  assert.equal(calls, 2);
  assert.equal(r.categorized, 4, 'all 4 txns categorized');
  const uncategorized = db.prepare('SELECT COUNT(*) n FROM transactions WHERE category_id IS NULL').get().n;
  assert.equal(uncategorized, 0);
});

test('parseBatchReply aligns results by index and fills gaps with low confidence', () => {
  const out = parseBatchReply('{"results":[{"i":1,"category":"Rent & Housing","confidence":0.9,"isNew":false}]}', 3);
  assert.equal(out.length, 3);
  assert.deepEqual(out[1], { category: 'Rent & Housing', confidence: 0.9, isNew: false });
  assert.equal(out[0].category, null); // missing -> low-confidence, goes to review
  assert.equal(out[0].confidence, 0);
});

test('categorizeAllBatched: one LLM call for a whole chunk, applied per merchant', async () => {
  const db = testDb();
  seedDefaultCategories(db);
  const ins = db.prepare("INSERT INTO transactions (merchant_raw, amount_paise, txn_ts, status) VALUES (?, ?, ?, 'settled')");
  ins.run('SWIGGY', 10000, 1767206400);
  ins.run('SWIGGY', 20000, 1767206400);
  ins.run('UBER', 30000, 1767206400);
  ins.run('LIC PREMIUM', 500000, 1767206400);

  let calls = 0;
  const llmBatch = async ({ items }) => {
    calls++;
    return items.map((t) => ({
      category: /SWIGGY/.test(t.merchant_raw) ? 'Food & Dining' : /UBER/.test(t.merchant_raw) ? 'Transport & Fuel' : 'Insurance',
      confidence: 0.9, isNew: false,
    }));
  };
  const r = await categorizeAllBatched(db, { llmBatch, batchSize: 25 });
  assert.equal(calls, 1, '3 unique merchants in one batch = one call');
  assert.equal(r.categorized, 4);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM transactions WHERE category_id IS NULL').get().n, 0);
});
