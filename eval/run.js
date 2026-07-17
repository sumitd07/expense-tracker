// Golden-set eval (D-003 / TECH_SPEC §6). BEFORE/AFTER on a held-out slice (§6.3):
//   before = retrieval OFF (today's baseline, still a useful regression check post-M3)
//   after  = retrieval ON, drawing examples from override_events with the held-out txns excluded
// Classification = exact match vs golden label. No LLM-as-judge (§6.2 — unnecessary for closed-set).
//
// Usage: LLM_URL=... LLM_MODEL=... LLM_KEY=... npm run eval
// Golden set: eval/golden.jsonl — ~50-100 REAL transactions hand-confirmed by Sumit
// (seed candidates with eval/seed_golden.js; see TECH_SPEC §6.1). Rerun on EVERY prompt/model
// change; record scores in LEARNING_LOG.md. §6.5: after must meet or beat before to ship.

import { existsSync, readFileSync } from 'node:fs';
import { llmCategorize, retrieveExamples, K_DEFAULT } from '../src/llm.js';
import { splitHeldOut, buildRetrievalPool } from './harness.js';
import { openDb, all } from '../src/db.js';

const goldenPath = new URL('./golden.jsonl', import.meta.url);
if (!existsSync(goldenPath) || !readFileSync(goldenPath, 'utf8').trim()) {
  console.log(
    'eval/golden.jsonl is missing or empty. This is expected until Sumit hand-confirms a golden set.\n' +
    'Run: node --env-file-if-exists=.env eval/seed_golden.js   (seeds candidates from override_events + confident LLM tags)\n' +
    'Then review/edit each line and save the confirmed set as eval/golden.jsonl.',
  );
  process.exit(0);
}

const rows = readFileSync(goldenPath, 'utf8').trim().split('\n').map(JSON.parse);
const categories = [...new Set(rows.map((r) => r.golden_category))].map((name, i) => ({ id: i + 1, name }));

const { heldOut, rest } = splitHeldOut(rows);
if (!heldOut.length) {
  console.log(`golden set too small to hold out a slice (${rows.length} rows) — add more rows via eval/seed_golden.js.`);
  process.exit(0);
}

// Retrieval pool for the "after" run: override_events joined to category names, held-out
// txn_ids excluded (§6.3 — never show the model the answer it's being scored on).
const db = openDb();
const pool = all(
  db,
  `SELECT oe.id, oe.txn_id, oe.merchant_raw, oe.merchant_norm, oe.ts, c.name AS category_name
     FROM override_events oe
     JOIN categories c ON c.id = oe.new_category_id`,
);
const heldOutTxnIds = heldOut.filter((r) => Number.isInteger(r.txn_id)).map((r) => r.txn_id);
const retrievalPool = buildRetrievalPool(pool, heldOutTxnIds);
const k = Number(process.env.FEWSHOT_K ?? K_DEFAULT);

// Free-tier LLMs (gemini-flash-lite) cap requests-per-minute, so the eval's per-row calls trip
// 429s if fired back-to-back. Pace every call (EVAL_DELAY_MS) and retry 429/503 with exponential
// backoff instead of crashing the whole run on the first rate limit.
const DELAY_MS = Number(process.env.EVAL_DELAY_MS ?? 4000);
const MAX_RETRIES = Number(process.env.EVAL_MAX_RETRIES ?? 5);
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function categorizeWithRetry(args) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await llmCategorize(args);
    } catch (e) {
      const retryable = e.status === 429 || e.status === 503;
      if (!retryable || attempt >= MAX_RETRIES) throw e;
      const backoff = DELAY_MS * 2 ** attempt;
      console.error(`  rate limited (HTTP ${e.status}); waiting ${(backoff / 1000).toFixed(0)}s (retry ${attempt + 1}/${MAX_RETRIES})…`);
      await sleep(backoff);
    }
  }
}

async function runSlice(rowsToScore, { withRetrieval }) {
  let correct = 0;
  const failures = [];
  for (const [i, r] of rowsToScore.entries()) {
    if (i > 0) await sleep(DELAY_MS); // stay under the free-tier RPM ceiling
    const examples = withRetrieval
      ? retrieveExamples(r, retrievalPool, { k }).map((e) => ({ merchant_raw: e.merchant_raw, category: e.category_name }))
      : [];
    const out = await categorizeWithRetry({ txn: r, categories, knownMerchants: [], examples });
    if (out.category === r.golden_category) correct++;
    else failures.push({ merchant: r.merchant_raw, expected: r.golden_category, got: out.category, conf: out.confidence });
  }
  return { correct, n: rowsToScore.length, failures };
}

const before = await runSlice(heldOut, { withRetrieval: false });
const after = await runSlice(heldOut, { withRetrieval: true });

const pct = (r) => `${r.correct}/${r.n} (${((r.correct / r.n) * 100).toFixed(1)}%)`;
console.log(`held-out slice: n=${heldOut.length} (of ${rows.length} total, ${rest.length} used only as retrieval corpus)`);
console.log(`before (retrieval OFF): ${pct(before)}`);
console.log(`after  (retrieval ON, k=${k}): ${pct(after)}`);
console.log(
  after.correct >= before.correct
    ? 'after >= before — ship gate (§6.5) passes on this run.'
    : 'after < before — ship gate (§6.5) FAILS: retrieval regressed the held-out slice, do not ship.',
);

if (after.failures.length) {
  console.log('\nfailures (after / retrieval ON):');
  console.table(after.failures);
}
