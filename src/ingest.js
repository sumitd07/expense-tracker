// The pipeline that wires the boundaries together: adapter -> raw_emails -> parsers ->
// transactions -> reconcile -> categorize. Each step is idempotent so re-running a fetch
// never double-counts spend (the whole app's numbers depend on this).
//
// I/O lives here; the parsers/reconciler/categorizer it calls stay pure.

import { all, get } from './db.js';
import { classify, statementSource, normMerchant } from './normalize.js';
import { getSecret } from './secrets.js';
import { parseAlert } from './parse/alerts.js';
import { parseReceipt } from './parse/receipts.js';
import { parseStatement, parseStatementText, parseStatementRows, parseStatementCredits, extractAccountId, impliedDebitsFromBalance, COLUMN_CONFIG, CARD_PARSERS } from './parse/statement.js';
import { StatementPasswordError } from './parse/pdf.js';
import { reconcile } from './reconcile.js';
import { categorize, resolveCategory } from './categorize.js';
import { K_DEFAULT, retrieveExamples } from './llm.js';

// 1. Store fetched RawEmails. INSERT OR IGNORE on the gmail message id = idempotent.
export function storeEmails(db, emails) {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO raw_emails (id, source, from_addr, subject, received_ts, kind, body_text)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  let stored = 0;
  for (const e of emails) {
    const kind = e.kind && e.kind !== 'unknown' ? e.kind : classify(e);
    const info = stmt.run(e.id, e.source, e.from_addr, e.subject ?? '', e.received_ts, kind, e.body_text ?? '');
    stored += info.changes;
  }
  return { stored, seen: emails.length };
}

// 2. Turn unprocessed alert/receipt emails into transactions. Statements are handled
// separately (they arrive as PDF attachments — see ingestStatement). `processed` gates
// idempotency; a raw email is parsed exactly once.
export function parseUnprocessed(db) {
  const rows = all(db, "SELECT * FROM raw_emails WHERE processed = 0 AND kind IN ('alert','receipt','unknown')");
  const insert = db.prepare(
    `INSERT INTO transactions (email_id, account, amount_paise, merchant_raw, txn_ts, status)
     VALUES (?, ?, ?, ?, ?, 'provisional')`,
  );
  const markDone = db.prepare('UPDATE raw_emails SET processed = 1 WHERE id = ?');
  let created = 0;
  for (const e of rows) {
    if (e.kind === 'alert' || e.kind === 'unknown') {
      const t = parseAlert(e);
      if (t) {
        insert.run(e.id, t.account, t.amount_paise, t.merchant_raw, t.txn_ts);
        created++;
      }
    } else if (e.kind === 'receipt') {
      parseReceipt(e); // enrichment only (no-op until buffer block) — never creates spend
    }
    markDone.run(e.id);
  }
  return { created, processed: rows.length };
}

// 2b. Statement PDF -> settled (TRUTH) transactions. `extractText` is the injected PDF
// dependency boundary (see parse/statement.js). Idempotent per (email_id) so re-ingesting
// the same statement email does not duplicate the settled ledger.
export async function ingestStatement(db, { emailId, buffer, account, password, extractText }) {
  const already = get(db, "SELECT 1 AS x FROM transactions WHERE email_id = ? AND status = 'settled' LIMIT 1", emailId);
  if (already) return { created: 0, skipped: true };
  const txns = await parseStatement({ buffer, account, password, extractText });
  const insert = db.prepare(
    `INSERT INTO transactions (email_id, account, amount_paise, merchant_raw, txn_ts, status)
     VALUES (?, ?, ?, ?, ?, 'settled')`,
  );
  for (const t of txns) insert.run(emailId ?? null, t.account, t.amount_paise, t.merchant_raw, t.txn_ts);
  if (emailId) db.prepare('UPDATE raw_emails SET processed = 1 WHERE id = ?').run(emailId);
  return { created: txns.length, skipped: false };
}

// 2c. THE PRIORITY PATH (Sumit 2026-07-08): process statement PDFs into settled truth.
// For each unprocessed statement email: look up its bank -> account + password key, fetch the
// PDF bytes, decrypt with the encrypted per-bank password, parse, insert settled lines.
// Idempotent per email_id. Reports (not crashes) when a password is missing or wrong so the
// UI can prompt. `getPdfBuffer` and `extractPdfText` are injected (adapter + dependency
// boundaries); passwords come from the encrypted secrets table and are never logged.
export async function ingestStatements(db, { getPdfBuffer, extractPdfRows }) {
  const rows = all(db, "SELECT id, from_addr, subject FROM raw_emails WHERE processed = 0 AND kind = 'statement'");
  const result = { created: 0, needsPassword: [], badPassword: [], noPdf: 0, reconcile: [] };
  const insert = db.prepare(
    `INSERT INTO transactions (email_id, account, amount_paise, merchant_raw, txn_ts, status, direction)
     VALUES (?, ?, ?, ?, ?, 'settled', ?)`,
  );
  const markDone = db.prepare('UPDATE raw_emails SET processed = 1 WHERE id = ?');

  for (const e of rows) {
    const src = statementSource(e);
    if (!src) { markDone.run(e.id); continue; }

    const password = getSecret(db, `stmt_pw:${src.bank}`);
    if (!password) {
      if (!result.needsPassword.includes(src.bank)) result.needsPassword.push(src.bank);
      continue; // leave unprocessed — retry once the password is entered
    }

    // Skip if this statement email was already ingested (idempotency).
    if (get(db, "SELECT 1 AS x FROM transactions WHERE email_id = ? AND status = 'settled' LIMIT 1", e.id)) {
      markDone.run(e.id);
      continue;
    }

    const buffer = await getPdfBuffer(e.id);
    if (!buffer) { result.noPdf++; markDone.run(e.id); continue; }

    let rows;
    try {
      rows = await extractPdfRows(buffer, password);
    } catch (err) {
      if (err instanceof StatementPasswordError) {
        if (!result.badPassword.includes(src.bank)) result.badPassword.push(src.bank);
        continue; // wrong password — prompt the user, don't mark processed
      }
      throw err;
    }

    const txns = parseStatementRows(rows, src.account);

    // Completeness guardrail: does the captured debit total match the statement's own math?
    // Banks: balance-column decreases. Cards: the statement's summary block (purchases+fees).
    // If not, we're under-counting (a coverage-metric risk) — flag it, don't hide it.
    const cfg = COLUMN_CONFIG[src.account];
    if (cfg) {
      const implied = impliedDebitsFromBalance(rows, cfg);
      if (implied != null) {
        const captured = txns.reduce((a, t) => a + t.amount_paise, 0);
        const reconciled = Math.abs(implied - captured) < 100; // within ₹1 rounding
        result.reconcile.push({ bank: src.bank, captured_paise: captured, implied_paise: implied, reconciled });
      }
    } else if (CARD_PARSERS[src.account]) {
      const summary = CARD_PARSERS[src.account].summary(rows);
      if (summary != null) {
        const captured = txns.reduce((a, t) => a + t.amount_paise, 0);
        const reconciled = Math.abs(summary.implied_debits - captured) < 100;
        result.reconcile.push({ bank: src.bank, captured_paise: captured, implied_paise: summary.implied_debits, reconciled });
      }
    }

    // Tag with the real per-account id (distinguishes multiple accounts at the same bank).
    const accountId = extractAccountId(rows, src.bank, src.account);
    for (const t of txns) insert.run(e.id, accountId, t.amount_paise, t.merchant_raw, t.txn_ts, 'debit');
    // Credits (money in) — stored for internal-transfer matching; never counted as spend.
    const credits = parseStatementCredits(rows, src.account);
    for (const t of credits) insert.run(e.id, accountId, t.amount_paise, t.merchant_raw, t.txn_ts, 'credit');
    result.created += txns.length;
    markDone.run(e.id);
  }
  return result;
}

// One-time backfill: add the CREDIT side to statements already ingested as debit-only (older
// runs). Idempotent — skips a credit that already exists for the same email/date/amount. After
// this, detectInternalTransfers can match debits to credits across accounts.
export async function backfillStatementCredits(db, { getPdfBuffer, extractPdfRows }) {
  const emails = all(db, "SELECT id FROM raw_emails WHERE kind = 'statement'");
  const insert = db.prepare(
    `INSERT INTO transactions (email_id, account, amount_paise, merchant_raw, txn_ts, status, direction)
     VALUES (?, ?, ?, ?, ?, 'settled', 'credit')`,
  );
  let added = 0;
  for (const e of emails) {
    const src = statementSource({ from_addr: '', subject: '', ...get(db, 'SELECT from_addr, subject FROM raw_emails WHERE id = ?', e.id) });
    if (!src || !COLUMN_CONFIG[src.account]) continue;
    const password = getSecret(db, `stmt_pw:${src.bank}`);
    if (!password) continue;
    const buffer = await getPdfBuffer(e.id);
    if (!buffer) continue;
    let rows;
    try { rows = await extractPdfRows(buffer, password); } catch { continue; }
    const accountId = extractAccountId(rows, src.bank, src.account);
    for (const t of parseStatementCredits(rows, src.account)) {
      const dupe = get(db, "SELECT 1 AS x FROM transactions WHERE email_id = ? AND txn_ts = ? AND amount_paise = ? AND direction = 'credit' LIMIT 1", e.id, t.txn_ts, t.amount_paise);
      if (dupe) continue;
      insert.run(e.id, accountId, t.amount_paise, t.merchant_raw, t.txn_ts);
      added++;
    }
  }
  return { added };
}

// Re-tag already-ingested statements to their real per-account id (e.g. split one 'kotak-bank'
// label into 'kotak-1234' / 'kotak-5678'). Preserves categorizations — only rewrites `account`.
// Run after the multi-account upgrade, then re-detect transfers.
export async function retagStatementAccounts(db, { getPdfBuffer, extractPdfRows }) {
  const emails = all(db, "SELECT id FROM raw_emails WHERE kind = 'statement'");
  const upd = db.prepare('UPDATE transactions SET account = ? WHERE email_id = ?');
  const result = { retagged: 0, accounts: {} };
  for (const e of emails) {
    const src = statementSource({ from_addr: '', subject: '', ...get(db, 'SELECT from_addr, subject FROM raw_emails WHERE id = ?', e.id) });
    if (!src) continue;
    const password = getSecret(db, `stmt_pw:${src.bank}`);
    if (!password) continue;
    const buffer = await getPdfBuffer(e.id);
    if (!buffer) continue;
    let rows;
    try { rows = await extractPdfRows(buffer, password); } catch { continue; }
    const accountId = extractAccountId(rows, src.bank, src.account);
    const info = upd.run(accountId, e.id);
    result.retagged += info.changes;
    result.accounts[accountId] = (result.accounts[accountId] || 0) + info.changes;
  }
  return result;
}

// Detect internal transfers between the user's OWN accounts: a debit on account A that matches
// a credit on account B (same amount, within a few days). Both sides get internal_transfer=1 so
// the dashboard excludes them from spend. Cross-account + exact amount is a strong signal; a
// real expense (e.g. rent) never has a matching credit into another of the user's accounts.
export function detectInternalTransfers(db, { windowS = 3 * 24 * 3600 } = {}) {
  const debits = all(db, "SELECT id, account, amount_paise, txn_ts FROM transactions WHERE status = 'settled' AND direction = 'debit' AND internal_transfer = 0");
  const credits = all(db, "SELECT id, account, amount_paise, txn_ts FROM transactions WHERE status = 'settled' AND direction = 'credit' AND internal_transfer = 0");
  const taken = new Set();
  const mark = db.prepare('UPDATE transactions SET internal_transfer = 1 WHERE id = ?');
  let pairs = 0;
  let movedPaise = 0;
  for (const d of debits) {
    const cands = credits
      .filter((c) => !taken.has(c.id) && c.account !== d.account && c.amount_paise === d.amount_paise && Math.abs(c.txn_ts - d.txn_ts) <= windowS)
      .sort((a, b) => Math.abs(a.txn_ts - d.txn_ts) - Math.abs(b.txn_ts - d.txn_ts));
    if (!cands.length) continue;
    taken.add(cands[0].id);
    mark.run(d.id);
    mark.run(cands[0].id);
    pairs++;
    movedPaise += d.amount_paise;
  }
  return { pairs, movedPaise };
}

// 3. Reconcile provisional alerts against settled statement lines (D-002: statement wins).
// Matched provisionals get settled_id set; unresolved ambiguity is flagged needs_review.
export function reconcileAll(db, opts = {}) {
  const provisionals = all(db, "SELECT * FROM transactions WHERE status = 'provisional' AND settled_id IS NULL");
  const settled = all(db, "SELECT * FROM transactions WHERE status = 'settled'");
  const r = reconcile(provisionals, settled, opts);
  const link = db.prepare('UPDATE transactions SET settled_id = ?, needs_review = 0 WHERE id = ?');
  const flag = db.prepare('UPDATE transactions SET needs_review = 1 WHERE id = ?');
  for (const m of r.matches) link.run(m.settled.id, m.provisional.id);
  for (const a of r.ambiguous) flag.run(a.provisional.id);
  return { matched: r.matches.length, ambiguous: r.ambiguous.length, unmatchedSettled: r.unmatchedSettled.length };
}

// 4b. Categorize by UNIQUE merchant — one LLM call per distinct merchant, result applied to all
// its transactions. Cuts API calls hard (matters on a rate-limited free tier) and embodies the
// D-003 "reuse known merchants" rule. `llm` is expected to already handle throttling/retries.
export async function categorizeByMerchant(db, { llm, onProgress = () => {} }) {
  const rows = all(
    db,
    `SELECT id, merchant_raw, amount_paise, txn_ts, account FROM transactions
      WHERE category_id IS NULL AND settled_id IS NULL AND direction = 'debit'`,
  );
  const groups = new Map(); // normalized merchant -> [txns]
  for (const t of rows) {
    const key = normMerchant(t.merchant_raw) || `__id${t.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  const update = db.prepare('UPDATE transactions SET category_id = ?, category_source = ?, confidence = ?, needs_review = ? WHERE id = ?');
  const flagReview = db.prepare('UPDATE transactions SET needs_review = 1 WHERE id = ?');
  const result = { categorized: 0, uniqueMerchants: groups.size, llmCalls: 0, failed: 0 };

  for (const [, txns] of groups) {
    let c;
    try {
      c = await categorize(txns[0], { db, llm }); // representative; override/gate handled inside
      result.llmCalls++;
    } catch {
      for (const t of txns) flagReview.run(t.id); // one bad reply shouldn't stall the batch
      result.failed += txns.length;
      onProgress({ ...result, total: rows.length });
      continue;
    }
    for (const t of txns) update.run(c.category_id, c.category_source, c.confidence, c.needs_review ? 1 : 0, t.id);
    result.categorized += txns.length;
    onProgress({ ...result, total: rows.length });
  }
  return result;
}

// 4c. Batched categorization — dedup by merchant, then ~batchSize merchants per LLM call.
// One call handles many transactions, which fits a rate-limited free tier (Gemini). Overrides
// are applied locally first (no LLM); the rest go to the batch. `llmBatch` is expected to
// already handle throttling/retries. Result applied to every txn sharing each merchant.
export async function categorizeAllBatched(db, { llmBatch, batchSize = 25, onProgress = () => {} }) {
  const rows = all(
    db,
    `SELECT id, merchant_raw, amount_paise, txn_ts, account FROM transactions
      WHERE category_id IS NULL AND settled_id IS NULL AND direction = 'debit'`,
  );
  const groups = new Map(); // normalized merchant -> [txns]
  for (const t of rows) {
    const key = normMerchant(t.merchant_raw) || `__id${t.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  const merchants = [...groups.entries()]; // [key, txns][]

  const update = db.prepare('UPDATE transactions SET category_id = ?, category_source = ?, confidence = ?, needs_review = ? WHERE id = ?');
  const flag = db.prepare('UPDATE transactions SET needs_review = 1 WHERE id = ?');
  const applyTo = (txns, c) => { for (const t of txns) update.run(c.category_id, c.category_source, c.confidence, c.needs_review ? 1 : 0, t.id); };
  const result = { categorized: 0, uniqueMerchants: merchants.length, llmCalls: 0, failed: 0, newCategories: 0 };

  for (let i = 0; i < merchants.length; i += batchSize) {
    const chunk = merchants.slice(i, i + batchSize);

    // Local override pass — sticky user mappings never hit the LLM (D-003).
    const toLlm = [];
    for (const [key, txns] of chunk) {
      const override = get(db, 'SELECT category_id FROM merchant_overrides WHERE merchant_norm = ?', key);
      if (override) { applyTo(txns, { category_id: override.category_id, category_source: 'override', confidence: null, needs_review: false }); result.categorized += txns.length; }
      else toLlm.push([key, txns]);
    }
    if (!toLlm.length) { onProgress({ ...result, total: rows.length }); continue; }

    const categories = all(db, 'SELECT id, name FROM categories');
    const knownMerchants = all(db, `SELECT DISTINCT merchant_raw, category_id FROM transactions WHERE category_id IS NOT NULL AND merchant_raw IS NOT NULL LIMIT 200`);
    const items = toLlm.map(([, txns]) => txns[0]);

    // Few-shot retrieval (TECH_SPEC §5), deduped across the chunk: union each item's top-K
    // retrieved events into one example per event id, tracking which item indices it applies to.
    const k = Number(process.env.FEWSHOT_K ?? K_DEFAULT);
    let examples = [];
    if (k > 0) {
      const events = all(db, 'SELECT id, merchant_raw, merchant_norm, new_category_id, ts FROM override_events');
      const byId = new Map(); // event id -> { e, items:Set }
      items.forEach((item, idx) => {
        for (const e of retrieveExamples(item, events, { k })) {
          if (!byId.has(e.id)) byId.set(e.id, { e, items: new Set() });
          byId.get(e.id).items.add(idx);
        }
      });
      examples = [...byId.values()]
        .map((x) => {
          const cat = categories.find((c) => c.id === x.e.new_category_id);
          return cat ? { merchant_raw: x.e.merchant_raw, category: cat.name, items: [...x.items].sort((a, b) => a - b) } : null;
        })
        .filter(Boolean);
    }

    let outs;
    try {
      outs = await llmBatch({ items, categories, knownMerchants, examples });
      result.llmCalls++;
    } catch {
      for (const [, txns] of toLlm) { for (const t of txns) flag.run(t.id); result.failed += txns.length; }
      onProgress({ ...result, total: rows.length });
      continue;
    }
    const before = get(db, 'SELECT COUNT(*) n FROM categories').n;
    toLlm.forEach(([, txns], k) => {
      const c = resolveCategory(db, outs[k] ?? { category: null, confidence: 0, isNew: false });
      applyTo(txns, c);
      result.categorized += txns.length;
    });
    result.newCategories += get(db, 'SELECT COUNT(*) n FROM categories').n - before;
    onProgress({ ...result, total: rows.length });
  }
  return result;
}

// 4. Categorize transactions that don't yet have a category. Settled lines are the ones the
// dashboard counts, so they're categorized; a provisional keeps its own tag until its
// settled twin supersedes it. Override -> LLM -> confidence gate all live in categorize().
export async function categorizePending(db, { llm }) {
  const rows = all(
    db,
    `SELECT id, merchant_raw, amount_paise, txn_ts, account FROM transactions
     WHERE category_id IS NULL AND settled_id IS NULL AND direction = 'debit'`,
  );
  const update = db.prepare(
    'UPDATE transactions SET category_id = ?, category_source = ?, confidence = ?, needs_review = ? WHERE id = ?',
  );
  let ok = 0;
  const failures = [];
  for (const t of rows) {
    try {
      const c = await categorize(t, { db, llm });
      update.run(c.category_id, c.category_source, c.confidence, c.needs_review ? 1 : 0, t.id);
      ok++;
    } catch (err) {
      // A single bad LLM reply must not halt the batch; the txn stays uncategorized for review.
      db.prepare('UPDATE transactions SET needs_review = 1 WHERE id = ?').run(t.id);
      failures.push({ id: t.id }); // no merchant/amount in logs (privacy rule)
    }
  }
  return { categorized: ok, failed: failures.length };
}
