// Throwaway labeling aid (TECH_SPEC §6.1) — NOT part of the shipped app, not imported by
// anything else. Dumps candidate golden-set rows from the REAL db for Sumit to hand-confirm.
//
// Usage: node --env-file-if-exists=.env eval/seed_golden.js [outPath=eval/golden.candidates.jsonl]
//
// Sources, per §6.1 (weighted toward the messy, human-verified corrections):
//   1. override_events — every correction is human-verified by construction. Newest event per
//      distinct merchant_norm (a re-correction supersedes the old label, same as merchant_overrides).
//   2. confident, untouched LLM tags — category_source='llm', confidence >= CONFIDENCE_AUTO,
//      needs_review=0, and never overridden. Stand-in for "zero-shot already works"; capped to
//      at most the override count so the set stays weighted toward the hard cases (§6.1).
//
// §9 Q2 (rule-sourced income rows): EXCLUDED. backfillIncome() writes category_source='rule',
// which is a conservative heuristic, not a human confirmation — leaning per the spec's own
// note, this script only draws from 'override'-sourced events and confident 'llm' tags.

import { writeFileSync } from 'node:fs';
import { openDb, all } from '../src/db.js';
import { normMerchant } from '../src/normalize.js';
import { CONFIDENCE_AUTO } from '../src/categorize.js';

const outPath = process.argv[2] ?? new URL('./golden.candidates.jsonl', import.meta.url).pathname;

const db = openDb();

// --- Source 1: override_events, newest per merchant_norm. -----------------------------------
const events = all(
  db,
  `SELECT oe.id, oe.txn_id, oe.merchant_raw, oe.merchant_norm, oe.amount_paise, oe.account, oe.ts,
          c.name AS golden_category, t.txn_ts AS joined_txn_ts
     FROM override_events oe
     JOIN categories c ON c.id = oe.new_category_id
     LEFT JOIN transactions t ON t.id = oe.txn_id`,
);
const newestByNorm = new Map();
for (const e of events) {
  const cur = newestByNorm.get(e.merchant_norm);
  if (!cur || e.ts > cur.ts || (e.ts === cur.ts && e.id > cur.id)) newestByNorm.set(e.merchant_norm, e);
}
const overrideRows = [...newestByNorm.values()].map((e) => ({
  txn_id: e.txn_id ?? null,
  merchant_raw: e.merchant_raw,
  amount_paise: e.amount_paise,
  // txn may have been deleted/re-ingested since — fall back to the correction's own ts (§ deliverable A).
  txn_ts: e.joined_txn_ts ?? e.ts,
  account: e.account ?? null,
  golden_category: e.golden_category,
  _source: 'override',
}));

// --- Source 2: confident, untouched LLM tags. ------------------------------------------------
const overriddenNorms = new Set(all(db, 'SELECT merchant_norm FROM merchant_overrides').map((r) => r.merchant_norm));
const confidentTxns = all(
  db,
  `SELECT t.id AS txn_id, t.merchant_raw, t.amount_paise, t.txn_ts, t.account, c.name AS golden_category
     FROM transactions t
     JOIN categories c ON c.id = t.category_id
    WHERE t.category_source = 'llm' AND t.confidence >= ? AND t.needs_review = 0`,
  CONFIDENCE_AUTO,
);
const llmRowsAll = confidentTxns
  .filter((t) => t.merchant_raw && !overriddenNorms.has(normMerchant(t.merchant_raw)) && !newestByNorm.has(normMerchant(t.merchant_raw)))
  .map((t) => ({
    txn_id: t.txn_id,
    merchant_raw: t.merchant_raw,
    amount_paise: t.amount_paise,
    txn_ts: t.txn_ts,
    account: t.account ?? null,
    golden_category: t.golden_category,
    _source: 'llm-confident',
  }));

// Dedup by merchant_norm within source 2 itself (keep first seen), then cap to the override count.
const seenLlmNorm = new Set();
const llmRowsDeduped = llmRowsAll.filter((r) => {
  const n = normMerchant(r.merchant_raw);
  if (seenLlmNorm.has(n)) return false;
  seenLlmNorm.add(n);
  return true;
});
const cap = overrideRows.length; // §6.1 weighting: llm-confident never outnumbers override rows
const llmRows = llmRowsDeduped.slice(0, cap);

const candidates = [...overrideRows, ...llmRows];
writeFileSync(outPath, candidates.map((r) => JSON.stringify(r)).join('\n') + (candidates.length ? '\n' : ''));

console.error(`override rows: ${overrideRows.length}`);
console.error(`llm-confident rows: ${llmRows.length} (capped at ${cap}; ${llmRowsDeduped.length} available before cap)`);
console.error(`total candidates: ${candidates.length}`);
console.error(`wrote: ${outPath}`);
console.error(
  'Next: review each line, correct "golden_category" where wrong, delete the "_source" field or ' +
  'leave it (the eval ignores unknown fields), then save the confirmed set as eval/golden.jsonl.',
);
