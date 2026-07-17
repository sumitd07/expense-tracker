import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retrieveExamples, SIMILARITY_FLOOR } from '../src/llm.js';

const txn = { merchant_raw: 'AAAAAAAAAA' }; // norm: 'AAAAAAAAAA' (10 chars)

test('ranks by similarity descending', () => {
  const events = [
    { id: 1, ts: 100, merchant_norm: 'M1', merchant_raw: 'AAAAAXXXXX' }, // shared prefix 5/10 = 0.5
    { id: 2, ts: 100, merchant_norm: 'M2', merchant_raw: 'AAAAAAAAAA' }, // exact = 1.0
    { id: 3, ts: 100, merchant_norm: 'M3', merchant_raw: 'AAAXXXXXXX' }, // shared prefix 3/10 = 0.3 (== floor, excluded)
  ];
  const out = retrieveExamples(txn, events, { k: 5 });
  assert.deepEqual(out.map((e) => e.id), [2, 1]); // M3 filtered: score 0.3 is not > SIMILARITY_FLOOR
});

test('filters anything at or below SIMILARITY_FLOOR', () => {
  const events = [
    { id: 1, ts: 100, merchant_norm: 'M1', merchant_raw: 'AXXXXXXXXX' }, // 1/10 = 0.1, below floor
    { id: 2, ts: 100, merchant_norm: 'M2', merchant_raw: 'ZZZZZZZZZZ' }, // 0
  ];
  const out = retrieveExamples(txn, events, { k: 5 });
  assert.deepEqual(out, []);
  assert.ok(SIMILARITY_FLOOR > 0.1);
});

test('k caps the number of results', () => {
  const events = [
    { id: 1, ts: 100, merchant_norm: 'M1', merchant_raw: 'AAAAAAAAAA' },
    { id: 2, ts: 100, merchant_norm: 'M2', merchant_raw: 'AAAAAAAAAX' },
    { id: 3, ts: 100, merchant_norm: 'M3', merchant_raw: 'AAAAAAAXXX' },
  ];
  const out = retrieveExamples(txn, events, { k: 2 });
  assert.equal(out.length, 2);
});

test('k=0 returns []', () => {
  const events = [{ id: 1, ts: 100, merchant_norm: 'M1', merchant_raw: 'AAAAAAAAAA' }];
  assert.deepEqual(retrieveExamples(txn, events, { k: 0 }), []);
});

test('dedupes to the NEWEST event per merchant_norm', () => {
  const events = [
    { id: 1, ts: 100, merchant_norm: 'SAME', merchant_raw: 'AAAAAAAAAA' },
    { id: 2, ts: 200, merchant_norm: 'SAME', merchant_raw: 'AAAAAAAAAA' }, // newer -> wins
  ];
  const out = retrieveExamples(txn, events, { k: 5 });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 2);
});

test('deterministic tie-break on ascending id when scores are equal', () => {
  const events = [
    { id: 4, ts: 100, merchant_norm: 'D', merchant_raw: 'AAAAAYYYYY' }, // 0.5
    { id: 3, ts: 100, merchant_norm: 'C', merchant_raw: 'AAAAAXXXXX' }, // 0.5
  ];
  const out = retrieveExamples(txn, events, { k: 5 });
  assert.deepEqual(out.map((e) => e.id), [3, 4]);
});
