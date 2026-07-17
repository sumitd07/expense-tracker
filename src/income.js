// Income taxonomy + a conservative rule classifier for CREDIT narrations.
//
// Income is just another `kind` of category (see schema.sql): categories are decoupled from the
// Expenses/Investments/Income split and applied fluidly — a category carries a `kind`, and a
// transaction inherits its category's kind. In practice the mapping is mutually exclusive (a
// "Salary" category never lands on a debit), but nothing structurally forbids it.
//
// Bank credit narrations carry per-transaction reference numbers (NEFT*...*CHASH00017126109*...),
// so merchant-grouping can't collapse them the way it does for card spend — which is why every
// credit imported as Uncategorized. These rules match on the stable, human part of the narration
// and are intentionally conservative: only high-signal tokens map to a named category; everything
// else falls to "Other Income" (still income, just unlabelled), never a confident wrong label.

export const INCOME_CATEGORIES = ['Salary', 'Interest', 'Dividends', 'Refunds & Cashback', 'Other Income'];

// User-confirmed income sources whose narration has no generic keyword. Same spirit as the
// hardcoded bank senders in normalize.js — known financial entities, editable as they change.
const SALARY_SOURCES = /BAZAARVOICE/;

// Returns an INCOME_CATEGORIES name for a credit narration. Never returns null — a non-transfer
// credit is income by definition; we just may not know which kind, hence "Other Income".
export function classifyIncome(narration) {
  const s = (narration || '').toUpperCase();
  if (/INTEREST|(?:^|[^A-Z])INT\b/.test(s)) return 'Interest';
  if (/DIVIDEND|\bDIV\b|ZERODHA|BROKING/.test(s)) return 'Dividends';
  if (/REFUND|CASHBACK|REVERSAL|\bREV\b|RET_U3|RET_/.test(s)) return 'Refunds & Cashback';
  if (SALARY_SOURCES.test(s) || /SALARY|\bSAL\b/.test(s)) return 'Salary';
  return 'Other Income';
}

// One-time, idempotent backfill: label every not-yet-categorized, non-transfer credit using the
// rules above. Only touches rows with category_id IS NULL, so re-running is a no-op and it never
// overrules a user/LLM decision. Marked category_source='rule' (not 'llm') and left out of the
// review queue — heuristic-but-safe; the user can recategorize any row from the Transactions page.
export function backfillIncome(db) {
  const catId = new Map(
    db.prepare("SELECT id, name FROM categories WHERE kind = 'income'").all().map((r) => [r.name, r.id]),
  );
  const rows = db.prepare(
    "SELECT id, merchant_raw FROM transactions WHERE direction = 'credit' AND internal_transfer = 0 AND category_id IS NULL",
  ).all();
  if (!rows.length) return 0;
  const upd = db.prepare("UPDATE transactions SET category_id = ?, category_source = 'rule', confidence = NULL, needs_review = 0 WHERE id = ?");
  let n = 0;
  db.prepare('BEGIN').run();
  try {
    for (const r of rows) {
      const id = catId.get(classifyIncome(r.merchant_raw));
      if (id) { upd.run(id, r.id); n++; }
    }
    db.prepare('COMMIT').run();
  } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
  return n;
}
