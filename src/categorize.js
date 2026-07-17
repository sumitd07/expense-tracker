// Categorization (D-003, final):
//   1. Sticky override check — user corrections are permanent; the LLM CANNOT overrule.
//   2. Otherwise LLM, constrained to the user's CURRENT taxonomy; it must reuse existing
//      categories and known merchants, and may propose a new category only when nothing fits.
//   3. Confidence gate: >= CONFIDENCE_AUTO auto-applies; below it -> review queue.
//
// Time and db are injected; no I/O besides the passed-in db and llm function (testable).

export const CONFIDENCE_AUTO = 0.8; // tune against the golden set, not by vibes

import { normMerchant } from './normalize.js';
import { all, get, CATEGORY_KINDS } from './db.js';
import { K_DEFAULT, retrieveExamples } from './llm.js';

/**
 * @param {object} txn  {merchant_raw, amount_paise, txn_ts, account}
 * @param {object} deps {db, llm, env}  llm: async ({txn, categories, knownMerchants, examples}) => {category, confidence, isNew}
 * @returns {Promise<{category_id:number, category_source:string, confidence:number|null, needs_review:boolean}>}
 */
export async function categorize(txn, { db, llm, env = process.env }) {
  // 1. Sticky override wins, always.
  const override = get(
    db,
    'SELECT category_id FROM merchant_overrides WHERE merchant_norm = ?',
    normMerchant(txn.merchant_raw),
  );
  if (override) {
    return { category_id: override.category_id, category_source: 'override', confidence: null, needs_review: false };
  }

  // 2. LLM, constrained to current taxonomy + known merchant mappings.
  const categories = all(db, 'SELECT id, name FROM categories');
  const knownMerchants = all(
    db,
    `SELECT DISTINCT merchant_raw, category_id FROM transactions
     WHERE category_id IS NOT NULL AND merchant_raw IS NOT NULL LIMIT 200`,
  );

  // 2b. Few-shot retrieval (TECH_SPEC §5): surface similar past corrections as worked
  // examples. FEWSHOT_K=0 disables cleanly (kill switch per §8 M3 rollback plan).
  const k = Number(env.FEWSHOT_K ?? K_DEFAULT);
  let examples = [];
  if (k > 0) {
    const events = all(db, 'SELECT id, merchant_raw, merchant_norm, new_category_id, ts FROM override_events');
    examples = retrieveExamples(txn, events, { k })
      .map((e) => {
        const cat = categories.find((c) => c.id === e.new_category_id);
        return cat ? { merchant_raw: e.merchant_raw, category: cat.name } : null;
      })
      .filter(Boolean);
  }

  const out = await llm({ txn, categories, knownMerchants, examples });

  let categoryId = categories.find((c) => c.name === out.category)?.id;
  if (!categoryId && out.isNew) {
    // New category allowed only when nothing fits — flag for review so the user ratifies it.
    db.prepare("INSERT INTO categories (name, created_by) VALUES (?, 'llm')").run(out.category);
    categoryId = get(db, 'SELECT id FROM categories WHERE name = ?', out.category).id;
    return { category_id: categoryId, category_source: 'llm', confidence: out.confidence, needs_review: true };
  }
  if (!categoryId) throw new Error(`LLM returned unknown category '${out.category}' without isNew flag`);

  return {
    category_id: categoryId,
    category_source: 'llm',
    confidence: out.confidence,
    needs_review: out.confidence < CONFIDENCE_AUTO,
  };
}

// Resolve an LLM category decision to a row update (shared by batch categorization). Unknown
// categories without isNew go to Miscellaneous + review rather than throwing — a batch of 25
// shouldn't die on one odd answer. New categories are created and flagged for the user to ratify.
export function resolveCategory(db, out) {
  const categories = all(db, 'SELECT id, name FROM categories');
  let categoryId = categories.find((c) => c.name === out.category)?.id;
  if (!categoryId && out.isNew && out.category) {
    db.prepare("INSERT OR IGNORE INTO categories (name, created_by) VALUES (?, 'llm')").run(out.category);
    categoryId = get(db, 'SELECT id FROM categories WHERE name = ?', out.category).id;
    return { category_id: categoryId, category_source: 'llm', confidence: out.confidence, needs_review: true };
  }
  if (!categoryId) {
    const misc = get(db, "SELECT id FROM categories WHERE name = 'Miscellaneous'");
    return { category_id: misc?.id ?? null, category_source: 'llm', confidence: out.confidence ?? 0, needs_review: true };
  }
  return {
    category_id: categoryId,
    category_source: 'llm',
    confidence: out.confidence,
    needs_review: out.confidence < CONFIDENCE_AUTO,
  };
}

// Sensible starter taxonomy for an Indian personal budget. The LLM is constrained to these
// (plus anything the user adds); the user owns it and can edit/delete freely (D-003).
export const DEFAULT_CATEGORIES = [
  'Food & Dining', 'Groceries', 'Transport & Fuel', 'Shopping', 'Bills & Utilities',
  'Rent & Housing', 'Entertainment', 'Health & Medical', 'Travel', 'Education',
  'Investments', 'Transfers', 'Cash Withdrawal', 'Fees & Charges', 'Subscriptions',
  'Insurance', 'Miscellaneous',
];

export function seedDefaultCategories(db) {
  const insert = db.prepare("INSERT OR IGNORE INTO categories (name, created_by) VALUES (?, 'llm-default')");
  const setKind = db.prepare("UPDATE categories SET kind = ? WHERE name = ? AND kind = 'expense'");
  let added = 0;
  for (const name of DEFAULT_CATEGORIES) {
    added += insert.run(name).changes;
    if (CATEGORY_KINDS[name]) setKind.run(CATEGORY_KINDS[name], name); // Investments/Transfers aren't 'expense'
  }
  return added;
}

// Recording a manual correction = setting the sticky override + fixing the row + logging an
// append-only override_events row (TECH_SPEC §4 — the retrieval/eval corpus). All three writes
// happen in one transaction so a partial failure never leaves the override table and the log
// out of sync.
export function applyCorrection(db, txnId, categoryId, sourcePage = 'unknown') {
  const txn = get(db, 'SELECT merchant_raw, amount_paise, account, category_id FROM transactions WHERE id = ?', txnId);
  if (!txn) throw new Error(`no transaction ${txnId}`);
  const merchantNorm = normMerchant(txn.merchant_raw);
  db.prepare('BEGIN').run();
  try {
    db.prepare(
      'INSERT OR REPLACE INTO merchant_overrides (merchant_norm, category_id) VALUES (?, ?)',
    ).run(merchantNorm, categoryId);
    db.prepare(
      "UPDATE transactions SET category_id = ?, category_source = 'manual', confidence = NULL, needs_review = 0 WHERE id = ?",
    ).run(categoryId, txnId);
    db.prepare(
      `INSERT INTO override_events
         (txn_id, merchant_raw, merchant_norm, amount_paise, account, old_category_id, new_category_id, source_page, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(txnId, txn.merchant_raw, merchantNorm, txn.amount_paise, txn.account, txn.category_id, categoryId, sourcePage, Math.floor(Date.now() / 1000));
    db.prepare('COMMIT').run();
  } catch (e) {
    db.prepare('ROLLBACK').run();
    throw e;
  }
}
