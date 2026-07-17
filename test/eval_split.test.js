import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitHeldOut, buildRetrievalPool } from '../eval/harness.js';

test('splitHeldOut is deterministic — same input twice gives an identical split', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ txn_id: i + 1, merchant_raw: `M${i}` }));
  const a = splitHeldOut(rows);
  const b = splitHeldOut(rows);
  assert.deepEqual(a.heldOut.map((r) => r.txn_id), b.heldOut.map((r) => r.txn_id));
  assert.deepEqual(a.rest.map((r) => r.txn_id), b.rest.map((r) => r.txn_id));
});

test('splitHeldOut lands roughly `fraction` of rows in heldOut', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ txn_id: i + 1, merchant_raw: `M${i}` }));
  const { heldOut, rest } = splitHeldOut(rows, { fraction: 0.2 });
  assert.equal(heldOut.length + rest.length, 100);
  assert.ok(heldOut.length >= 15 && heldOut.length <= 25, `expected ~20 held out, got ${heldOut.length}`);
});

test('splitHeldOut still splits deterministically for rows without a txn_id (hashes merchant_raw)', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ merchant_raw: `UPI/MERCHANT-${i}` }));
  const a = splitHeldOut(rows);
  const b = splitHeldOut(rows);
  assert.deepEqual(a.heldOut, b.heldOut);
  assert.deepEqual(a.rest, b.rest);
  assert.equal(a.heldOut.length + a.rest.length, 30);
});

test('splitHeldOut partitions every row into exactly one of heldOut/rest', () => {
  const rows = Array.from({ length: 17 }, (_, i) => ({ txn_id: i * 3 + 1, merchant_raw: `M${i}` }));
  const { heldOut, rest } = splitHeldOut(rows);
  const seen = new Set([...heldOut, ...rest].map((r) => r.txn_id));
  assert.equal(seen.size, 17);
});

test('buildRetrievalPool excludes exactly the events whose txn_id is in the held-out set', () => {
  const events = [
    { id: 1, txn_id: 10, merchant_raw: 'A', merchant_norm: 'A', ts: 100, category_name: 'Shopping' },
    { id: 2, txn_id: 20, merchant_raw: 'B', merchant_norm: 'B', ts: 200, category_name: 'Food' },
    { id: 3, txn_id: 30, merchant_raw: 'C', merchant_norm: 'C', ts: 300, category_name: 'Rent' },
  ];
  const pool = buildRetrievalPool(events, [20]);
  assert.deepEqual(pool.map((e) => e.id), [1, 3]);
});

test('buildRetrievalPool keeps events with a null/missing txn_id (nothing to leak)', () => {
  const events = [
    { id: 1, txn_id: null, merchant_raw: 'A', merchant_norm: 'A', ts: 100, category_name: 'Shopping' },
    { id: 2, txn_id: 20, merchant_raw: 'B', merchant_norm: 'B', ts: 200, category_name: 'Food' },
  ];
  const pool = buildRetrievalPool(events, [20]);
  assert.deepEqual(pool.map((e) => e.id), [1]);
});

test('buildRetrievalPool keeps only the retrieval-relevant fields', () => {
  const events = [{ id: 1, txn_id: 5, merchant_raw: 'A', merchant_norm: 'A', ts: 100, category_name: 'Shopping', amount_paise: 999 }];
  const pool = buildRetrievalPool(events, []);
  assert.deepEqual(pool[0], { id: 1, merchant_raw: 'A', merchant_norm: 'A', ts: 100, category_name: 'Shopping' });
});
