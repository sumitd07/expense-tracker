// Pure eval helpers (TECH_SPEC §6.3). No I/O — plain arrays in, plain arrays out — so the
// split logic is unit-testable without a DB and so eval/run.js stays a thin orchestrator.

// Deterministic held-out split. §6.3: "split the golden set once, by transaction id — not
// randomly re-split per run." Same input -> same split every run, forever, no seed to track.
// Split key is `txn_id` when present (stable identity from the DB); rows without a txn_id
// (e.g. a golden row hand-entered with no matching transaction) fall back to a stable hash of
// merchant_raw so they still land deterministically instead of being silently excluded.
export function splitHeldOut(rows, { fraction = 0.2 } = {}) {
  const bucket = Math.max(1, Math.round(1 / fraction)); // fraction=0.2 -> every 5th row
  const heldOut = [];
  const rest = [];
  for (const r of rows) {
    const key = Number.isInteger(r.txn_id) ? r.txn_id : hashString(String(r.merchant_raw));
    (key % bucket === 0 ? heldOut : rest).push(r);
  }
  return { heldOut, rest };
}

// Tiny stable string hash (djb2). Only needs to be deterministic across runs, not cryptographic.
function hashString(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}

// The retrieval pool for an "after" eval run: override_events joined to category names, minus
// any event whose txn_id is in the held-out set (§6.3 — never show the model the answer it's
// being scored on). heldOutTxnIds is any iterable of txn_ids; events with a null/missing txn_id
// are never held-out material (nothing to leak) and are kept.
export function buildRetrievalPool(overrideEventsWithNames, heldOutTxnIds) {
  const excluded = new Set(heldOutTxnIds);
  return overrideEventsWithNames
    .filter((e) => !(Number.isInteger(e.txn_id) && excluded.has(e.txn_id)))
    .map((e) => ({ id: e.id, merchant_raw: e.merchant_raw, merchant_norm: e.merchant_norm, ts: e.ts, category_name: e.category_name }));
}
