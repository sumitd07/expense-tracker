// PURE. Reconciliation: match provisional txns (alerts) to settled statement lines.
// Statement is canonical (D-002): on conflict the statement wins; coverage denominator
// is the sum of statement lines.
//
// Heuristic (decided round 5): exact amount + timestamp window + fuzzy merchant.
// Ambiguous (multiple candidates score equally) -> review queue, human decides.

import { normMerchant } from './normalize.js';

const WINDOW_S = 3 * 24 * 3600; // statements often post 1-3 days after the alert

/**
 * @param {Array} provisionals  provisional transactions
 * @param {Array} settled       statement-line transactions
 * @returns {{matches: Array<{provisional, settled}>, ambiguous: Array<{provisional, candidates}>, unmatchedProvisionals: Array, unmatchedSettled: Array}}
 */
export function reconcile(provisionals, settled, { windowS = WINDOW_S } = {}) {
  const taken = new Set();
  const matches = [];
  const ambiguous = [];
  const unmatchedProvisionals = [];

  for (const p of provisionals) {
    const candidates = settled.filter(
      (s) =>
        !taken.has(s.id) &&
        s.amount_paise === p.amount_paise &&
        Math.abs(s.txn_ts - p.txn_ts) <= windowS,
    );
    if (candidates.length === 0) {
      unmatchedProvisionals.push(p);
      continue;
    }
    if (candidates.length === 1) {
      taken.add(candidates[0].id);
      matches.push({ provisional: p, settled: candidates[0] });
      continue;
    }
    // Tie-break on merchant similarity; if still tied, humans decide (HITL by design).
    const scored = candidates
      .map((s) => ({ s, score: merchantSim(p.merchant_raw, s.merchant_raw) }))
      .sort((a, b) => b.score - a.score);
    if (scored[0].score > scored[1].score) {
      taken.add(scored[0].s.id);
      matches.push({ provisional: p, settled: scored[0].s });
    } else {
      ambiguous.push({ provisional: p, candidates: scored.map((x) => x.s) });
    }
  }

  const unmatchedSettled = settled.filter((s) => !taken.has(s.id));
  return { matches, ambiguous, unmatchedProvisionals, unmatchedSettled };
}

// Cheap similarity on normalized merchant strings: shared-prefix ratio.
// Good enough to break ties; not trying to be clever (corrections are a feature).
export function merchantSim(a, b) {
  const x = normMerchant(a);
  const y = normMerchant(b);
  if (!x || !y) return 0;
  let i = 0;
  while (i < Math.min(x.length, y.length) && x[i] === y[i]) i++;
  return i / Math.max(x.length, y.length);
}
