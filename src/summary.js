// Read model for the dashboard. Pure SQL over the db; no mutation. Money in paise.
//
// Two definitions that matter (both trace to D-002):
//  - "Countable spend": settled lines (truth) PLUS provisional alerts not yet superseded by a
//    settled twin. A provisional with settled_id set is already represented by its settled
//    line, so counting both would double-count. This is what the totals/charts show.
//  - "Coverage" (the input-gate metric, target >=90%): categorized settled spend / total
//    settled spend, within the period. The statement is the denominator of all spend; the
//    numerator is how much of it we actually have a category for. Low coverage => the top-3
//    answer is a confident lie (LEARNING_LOG success-metric note).

import { all, get } from './db.js';
import { merchantLabel, normMerchant } from './normalize.js';

// What counts as spend: a DEBIT that isn't an internal own-account transfer, and is either a
// settled line or a provisional alert not yet superseded. Credits (money in) and matched
// internal transfers are excluded — they aren't consumption.
const COUNTABLE = "(t.direction = 'debit' AND t.internal_transfer = 0 AND t.excluded_reason IS NULL AND (t.status = 'settled' OR (t.status = 'provisional' AND t.settled_id IS NULL)))";

// Period bounds in the machine's local time (single-user app runs in IST). Returns unix seconds.
export function periodBounds(period, now = new Date()) {
  const d = new Date(now);
  if (period === 'day') {
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    return span(from, addDays(from, 1));
  }
  if (period === 'week') {
    const dow = (d.getDay() + 6) % 7; // Monday = 0
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow);
    return span(from, addDays(from, 7));
  }
  // month (default)
  const from = new Date(d.getFullYear(), d.getMonth(), 1);
  const to = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  return span(from, to);
}

function previousBounds(period, from) {
  const start = new Date(from * 1000);
  if (period === 'day') return span(addDays(start, -1), start);
  if (period === 'week') return span(addDays(start, -7), start);
  const prev = new Date(start.getFullYear(), start.getMonth() - 1, 1);
  return span(prev, start);
}

const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const span = (from, to) => ({ from: Math.floor(from / 1000), to: Math.floor(to / 1000) });

function totalSpend(db, from, to) {
  const row = get(
    db,
    `SELECT COALESCE(SUM(t.amount_paise), 0) AS total FROM transactions t
     WHERE ${COUNTABLE} AND t.txn_ts >= ? AND t.txn_ts < ?`,
    from, to,
  );
  return row.total;
}

export function categoryBreakdown(db, from, to) {
  return all(
    db,
    `SELECT COALESCE(c.name, 'Uncategorized') AS category,
            SUM(t.amount_paise) AS amount_paise
       FROM transactions t
       LEFT JOIN categories c ON c.id = t.category_id
      WHERE ${COUNTABLE} AND t.txn_ts >= ? AND t.txn_ts < ?
      GROUP BY c.id
      ORDER BY amount_paise DESC`,
    from, to,
  );
}

// Daily spend series for the over-time line chart.
export function spendOverTime(db, from, to) {
  return all(
    db,
    `SELECT CAST((t.txn_ts - ?) / 86400 AS INTEGER) AS day_index,
            SUM(t.amount_paise) AS amount_paise
       FROM transactions t
      WHERE ${COUNTABLE} AND t.txn_ts >= ? AND t.txn_ts < ?
      GROUP BY day_index ORDER BY day_index`,
    from, from, to,
  );
}

// Per-account money flow for the period: spend (countable debits) and credits (money in,
// settled). Internal own-account transfers are excluded from BOTH sides — they're movement,
// not consumption or income — so a card's spend is its purchases and a bank's credits are
// real inflows (salary, refunds), not bill payments bouncing between own accounts.
export function accountBreakdown(db, from, to) {
  return all(
    db,
    `SELECT t.account,
            SUM(CASE WHEN ${COUNTABLE} THEN t.amount_paise ELSE 0 END) AS spend_paise,
            SUM(CASE WHEN t.direction = 'credit' AND t.status = 'settled' AND t.internal_transfer = 0
                     AND t.excluded_reason IS NULL
                     THEN t.amount_paise ELSE 0 END) AS credits_paise
       FROM transactions t
      WHERE t.txn_ts >= ? AND t.txn_ts < ? AND t.account IS NOT NULL
      GROUP BY t.account
     HAVING spend_paise > 0 OR credits_paise > 0
      ORDER BY spend_paise DESC`,
    from, to,
  );
}

export function coverage(db, from, to) {
  const row = get(
    db,
    `SELECT COALESCE(SUM(amount_paise), 0) AS total,
            COALESCE(SUM(CASE WHEN category_id IS NOT NULL THEN amount_paise ELSE 0 END), 0) AS categorized
       FROM transactions
      WHERE status = 'settled' AND direction = 'debit' AND internal_transfer = 0 AND excluded_reason IS NULL AND txn_ts >= ? AND txn_ts < ?`,
    from, to,
  );
  const pct = row.total > 0 ? row.categorized / row.total : null;
  return { categorizedPaise: row.categorized, totalStatementPaise: row.total, pct };
}

export function reviewQueue(db, limit = 100) {
  const rows = all(
    db,
    `SELECT t.id, t.merchant_raw, t.amount_paise, t.txn_ts, t.account, t.direction,
            t.confidence, t.category_source, t.status,
            c.name AS category
       FROM transactions t
       LEFT JOIN categories c ON c.id = t.category_id
      WHERE t.needs_review = 1
      ORDER BY t.txn_ts DESC LIMIT ?`,
    limit,
  );
  return rows.map((r) => ({ ...r, merchant: merchantLabel(r.merchant_raw) }));
}

// Most recent transaction timestamp (for defaulting the view to the month that has data).
export function latestTxnTs(db) {
  const row = get(db, `SELECT MAX(txn_ts) AS ts FROM transactions t WHERE ${COUNTABLE}`);
  return row?.ts ?? null;
}

// ---------------------------------------------------------------------------
// Overview sections: Expenses | Investments | Income (mutually exclusive, exhaustive).
//
// Every countable transaction belongs to exactly ONE section. The partition:
//   Income      — money in:  a settled/live credit that isn't an own-account transfer.
//   Investments — debits into assets (category kind='investment'): moved, not consumed.
//   Expenses    — every other countable debit: actual consumption.
// The excluded bucket is 'transfer' (internal_transfer=1 OR category kind='transfer') — own-money
// movement that is neither spend, income, nor investment, so it never lands in a section total.
// ---------------------------------------------------------------------------

export const SECTIONS = ['expenses', 'investments', 'income'];

// Below this prior-month base a MoM % is noise, not signal (₹2 -> ₹1,450 is "72400%", a confident
// lie). Under it we report no delta ("—") rather than an absurd number. ₹200 in paise.
const MIN_DELTA_BASE = 20000;
const momDelta = (cur, prev) => (prev >= MIN_DELTA_BASE ? (cur - prev) / prev : null);

// Rows still settling: a settled statement line, or a provisional alert not yet superseded by one.
const LIVE = "(t.status = 'settled' OR (t.status = 'provisional' AND t.settled_id IS NULL))";

// A transaction's section is its CATEGORY's kind — categories are fluid across the split. When a
// row has no category yet, fall back to its direction (credit => income, debit => expense) so the
// partition stays exhaustive before categorization catches up. Requires `categories c` joined as c.
const KIND = "COALESCE(c.kind, CASE WHEN t.direction = 'credit' THEN 'income' ELSE 'expense' END)";

// SQL predicate selecting a section's transactions. Requires `categories c` LEFT JOINed on t.
// 'transfer'-kind rows (and internal_transfer=1) belong to no section — own-money movement.
function sectionWhere(section) {
  return `t.internal_transfer = 0 AND t.excluded_reason IS NULL AND ${KIND} = '${section === 'income' ? 'income' : section === 'investments' ? 'investment' : 'expense'}' AND ${LIVE}`;
}

const FROM_JOIN = 'FROM transactions t LEFT JOIN categories c ON c.id = t.category_id';

function sectionTotal(db, section, from, to) {
  return get(db,
    `SELECT COALESCE(SUM(t.amount_paise), 0) AS total ${FROM_JOIN}
      WHERE ${sectionWhere(section)} AND t.txn_ts >= ? AND t.txn_ts < ?`, from, to).total;
}

function sectionByCategory(db, section, from, to) {
  return all(db,
    `SELECT COALESCE(c.name, 'Uncategorized') AS category,
            SUM(t.amount_paise) AS amount_paise ${FROM_JOIN}
      WHERE ${sectionWhere(section)} AND t.txn_ts >= ? AND t.txn_ts < ?
      GROUP BY c.id ORDER BY amount_paise DESC`, from, to);
}

// The six month-windows ending at (and including) the anchored month, oldest first.
function monthWindows(anchor, n = 6) {
  const a = new Date(anchor);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const from = new Date(a.getFullYear(), a.getMonth() - i, 1);
    const to = new Date(a.getFullYear(), a.getMonth() - i + 1, 1);
    out.push({
      label: from.toLocaleString('en-IN', { month: 'short' }),
      ym: from.getFullYear() + '-' + String(from.getMonth() + 1).padStart(2, '0'),
      from: Math.floor(from / 1000), to: Math.floor(to / 1000),
    });
  }
  return out;
}

// A month is "partial" when its statement coverage is below the 90% gate (or absent) — its
// spend can't be trusted for a clean MoM comparison (C-23, §5.6). Statement completeness is a
// property of the month, so the same flag qualifies every section's trend, not just expenses.
function isMonthPartial(db, from, to) {
  const pct = coverage(db, from, to).pct;
  return pct == null || pct < 0.9;
}

// Deviation callout (Expenses only, §5.4): the single category running furthest above its own
// trailing 3-month average, past a threshold. Fires only on trustworthy data — a complete
// current month with ≥3 complete prior months — so it never alerts off a partial (a "confident
// lie"). Returns null when nothing qualifies.
function deviationAlert(db, section, windows, threshold = 0.4) {
  if (section !== 'expenses' || windows.length < 4) return null;
  const cur = windows[windows.length - 1];
  const priors = windows.slice(-4, -1); // the 3 months before current
  if (isMonthPartial(db, cur.from, cur.to)) return null;
  if (priors.some((w) => isMonthPartial(db, w.from, w.to))) return null;

  const amountByCat = (from, to) => {
    const m = new Map();
    for (const r of sectionByCategory(db, section, from, to)) m.set(r.category, r.amount_paise);
    return m;
  };
  const curMap = amountByCat(cur.from, cur.to);
  const priorMaps = priors.map((w) => amountByCat(w.from, w.to));

  let best = null;
  for (const [cat, curAmt] of curMap) {
    if (cat === 'Uncategorized') continue;
    const avg = priorMaps.reduce((a, m) => a + (m.get(cat) ?? 0), 0) / priorMaps.length;
    if (avg <= 0) continue;
    const over = (curAmt - avg) / avg;
    if (over > threshold && (!best || over > best.over)) best = { category: cat, over, avg_paise: avg, amount_paise: curAmt };
  }
  return best ? { category: best.category, pct: Math.round(best.over * 100), avg_paise: Math.round(best.avg_paise) } : null;
}

// The Overview payload for ONE section. Mirrors the success-sentence reading order: total, MoM,
// ranked categories WITH per-category deltas, then a 6-month trend. Expenses additionally carries
// the transfers-excluded context line, coverage trust state, and the deviation callout.
export function sectionSummary(db, { section = 'expenses', period = 'month', now = new Date(), anchor = now } = {}) {
  if (!SECTIONS.includes(section)) section = 'expenses';
  const { from, to } = periodBounds(period, anchor);
  const prev = previousBounds(period, from);

  const total = sectionTotal(db, section, from, to);
  const prevTotal = sectionTotal(db, section, prev.from, prev.to);
  const mom = momDelta(total, prevTotal);

  // Ranked categories with each one's MoM delta (the core artefact, §5.2).
  const prevByCat = new Map(sectionByCategory(db, section, prev.from, prev.to).map((r) => [r.category, r.amount_paise]));
  const byCategory = sectionByCategory(db, section, from, to).map((r) => {
    const prevAmt = prevByCat.get(r.category);
    return { ...r, prev_paise: prevAmt ?? null, delta: momDelta(r.amount_paise, prevAmt ?? 0) };
  });

  // 6-month trend of the section total, incomplete months flagged (§5.6).
  const windows = monthWindows(period === 'month' ? new Date(from * 1000) : anchor);
  const trend = windows.map((w) => ({
    label: w.label, ym: w.ym,
    amount_paise: sectionTotal(db, section, w.from, w.to),
    partial: isMonthPartial(db, w.from, w.to),
  }));

  const out = {
    section, period, from, to,
    total_paise: total, prev_total_paise: prevTotal, mom,
    byCategory, trend,
    reviewCount: get(db, 'SELECT COUNT(*) AS n FROM transactions WHERE needs_review = 1').n,
  };

  if (section === 'expenses') {
    out.internal_transfers_paise = get(db,
      `SELECT COALESCE(SUM(amount_paise), 0) AS paise FROM transactions
        WHERE (internal_transfer = 1 OR excluded_reason = 'transfer') AND direction = 'debit' AND txn_ts >= ? AND txn_ts < ?`, from, to).paise;
    out.coverage = coverage(db, from, to);
    out.deviation = deviationAlert(db, section, windows);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Categories page: every non-transfer category as a card (current-month amount + MoM delta +
// 6-month sparkline series), and a per-category drill-down (monthly trend + merchant breakdown).
// ---------------------------------------------------------------------------

const NOT_TRANSFER = `t.internal_transfer = 0 AND t.excluded_reason IS NULL AND ${KIND} != 'transfer' AND ${LIVE}`;

// All non-transfer categories with a total for one month window.
function monthCategoryTotals(db, from, to) {
  return all(db,
    `SELECT COALESCE(c.name, 'Uncategorized') AS name, COALESCE(c.kind, 'expense') AS kind,
            SUM(t.amount_paise) AS amount_paise
       ${FROM_JOIN}
      WHERE ${NOT_TRANSFER} AND t.txn_ts >= ? AND t.txn_ts < ?
      GROUP BY c.id`, from, to);
}

// Cards for the Categories page: one per category that had activity in the last 6 months, each
// with its own 6-month monthly series (for the sparkline), current-month amount, and MoM delta.
export function categoriesOverview(db, { period = 'month', now = new Date(), anchor = now } = {}) {
  const { from } = periodBounds(period, anchor);
  const windows = monthWindows(period === 'month' ? new Date(from * 1000) : anchor);
  const byCat = new Map(); // name -> { name, kind, series:[...], amount_paise, prev_paise }
  windows.forEach((w, i) => {
    for (const r of monthCategoryTotals(db, w.from, w.to)) {
      if (!byCat.has(r.name)) byCat.set(r.name, { name: r.name, kind: r.kind, series: new Array(windows.length).fill(0) });
      const e = byCat.get(r.name);
      e.kind = r.kind;
      e.series[i] = r.amount_paise;
    }
  });
  const cur = windows.length - 1;
  return [...byCat.values()]
    .map((e) => {
      const amount = e.series[cur], prev = e.series[cur - 1];
      return { name: e.name, kind: e.kind, series: e.series, amount_paise: amount,
        prev_paise: prev, delta: momDelta(amount, prev ?? 0) };
    })
    .filter((e) => e.series.some((v) => v > 0))
    .sort((a, b) => b.amount_paise - a.amount_paise);
}

// One category's drill-down for the anchored month: headline amount + MoM, 6-month trend (with
// partial-month flags), and the month's merchants ranked by spend.
export function categoryDetail(db, name, { period = 'month', now = new Date(), anchor = now } = {}) {
  const { from, to } = periodBounds(period, anchor);
  const prev = previousBounds(period, from);
  const cat = get(db, 'SELECT id, name, kind FROM categories WHERE name = ?', name);
  const catId = cat ? cat.id : null;
  // NULL id => the Uncategorized bucket (category_id IS NULL).
  const catPred = catId == null ? 't.category_id IS NULL' : 't.category_id = ?';
  const args = (a, b) => (catId == null ? [a, b] : [catId, a, b]);

  const monthTotal = (a, b) => get(db,
    `SELECT COALESCE(SUM(t.amount_paise), 0) AS total ${FROM_JOIN}
      WHERE ${NOT_TRANSFER} AND ${catPred} AND t.txn_ts >= ? AND t.txn_ts < ?`, ...args(a, b)).total;

  const amount = monthTotal(from, to);
  const prevAmount = monthTotal(prev.from, prev.to);
  const windows = monthWindows(period === 'month' ? new Date(from * 1000) : anchor);
  const trend = windows.map((w) => ({
    label: w.label, ym: w.ym, amount_paise: monthTotal(w.from, w.to), partial: isMonthPartial(db, w.from, w.to),
  }));

  // Merchants this month, grouped by normalized string; label from the largest raw variant.
  const rows = all(db,
    `SELECT t.merchant_raw, t.amount_paise ${FROM_JOIN}
      WHERE ${NOT_TRANSFER} AND ${catPred} AND t.txn_ts >= ? AND t.txn_ts < ?`, ...args(from, to));
  const groups = new Map();
  for (const r of rows) {
    const key = normMerchant(r.merchant_raw) || (r.merchant_raw || 'unknown');
    if (!groups.has(key)) groups.set(key, { amount_paise: 0, topRaw: r.merchant_raw, topAmt: -1 });
    const g = groups.get(key);
    g.amount_paise += r.amount_paise;
    if (r.amount_paise > g.topAmt) { g.topAmt = r.amount_paise; g.topRaw = r.merchant_raw; }
  }
  const merchants = [...groups.values()]
    .map((g) => ({ name: merchantLabel(g.topRaw), amount_paise: g.amount_paise, pct: amount > 0 ? g.amount_paise / amount : 0 }))
    .sort((a, b) => b.amount_paise - a.amount_paise)
    .slice(0, 12);

  return {
    name, kind: cat ? cat.kind : 'expense', from, to,
    amount_paise: amount, prev_total_paise: prevAmount,
    delta: momDelta(amount, prevAmount),
    trend, merchants,
  };
}

// Transactions ledger for one month: the full countable, non-transfer set, filterable by category
// and sortable by date or amount. Rows carry direction so the UI can sign credits vs debits.
// view='excluded' flips to everything excluded from spend (auto transfer-matched OR manually
// excluded) for the same month/sort — the "why isn't this counted" audit view; category chips
// don't apply there since exclusion cuts across categories.
export function transactionsLedger(db, { period = 'month', now = new Date(), anchor = now, category = 'all', sort = 'date', view = 'ledger' } = {}) {
  const { from, to } = periodBounds(period, anchor);
  const order = sort === 'amount' ? 't.amount_paise DESC' : 't.txn_ts DESC';
  const excluded = view === 'excluded';
  const catFilter = !excluded && category && category !== 'all'
    ? (category === 'Uncategorized' ? 'AND t.category_id IS NULL' : 'AND c.name = ?') : '';
  const scope = excluded ? `(t.excluded_reason IS NOT NULL OR t.internal_transfer = 1) AND ${LIVE}` : NOT_TRANSFER;
  const params = [];
  if (catFilter && category !== 'Uncategorized') params.push(category);
  params.push(from, to);

  const rows = all(db,
    `SELECT t.id, t.txn_ts, t.merchant_raw, t.account, t.amount_paise, t.direction,
            t.excluded_reason, t.internal_transfer,
            COALESCE(c.name, 'Uncategorized') AS category, COALESCE(c.kind, 'expense') AS kind,
            t.category_source ${FROM_JOIN}
      WHERE ${scope} ${catFilter} AND t.txn_ts >= ? AND t.txn_ts < ?
      ORDER BY ${order}`, ...params);

  return {
    from, to,
    count: rows.length,
    sum_paise: rows.reduce((a, r) => a + (r.direction === 'credit' ? r.amount_paise : -r.amount_paise), 0),
    rows: rows.map((r) => ({
      id: r.id, txn_ts: r.txn_ts, merchant: merchantLabel(r.merchant_raw), merchant_raw: r.merchant_raw,
      category: r.category, kind: r.kind, account: r.account, amount_paise: r.amount_paise, direction: r.direction,
      excluded_reason: r.excluded_reason, auto_transfer: !!r.internal_transfer,
      edited: r.category_source === 'override' || r.category_source === 'manual',
    })),
  };
}

// The whole dashboard payload for a period. `anchor` (a Date) sets which period to show —
// callers pass the latest data month so a fresh dashboard isn't blank before this month's
// statement arrives.
export function summary(db, { period = 'month', now = new Date(), anchor = now } = {}) {
  const { from, to } = periodBounds(period, anchor);
  const prev = previousBounds(period, from);
  const total = totalSpend(db, from, to);
  const prevTotal = totalSpend(db, prev.from, prev.to);
  const byCategory = categoryBreakdown(db, from, to);
  const mom = prevTotal > 0 ? (total - prevTotal) / prevTotal : null;
  const reviewCount = get(db, 'SELECT COUNT(*) AS n FROM transactions WHERE needs_review = 1').n;
  // Internal transfers moved between own accounts in this period (excluded from spend, shown for context).
  const internalTransfers = get(
    db,
    `SELECT COALESCE(SUM(amount_paise), 0) AS paise FROM transactions
      WHERE (internal_transfer = 1 OR excluded_reason = 'transfer') AND direction = 'debit' AND txn_ts >= ? AND txn_ts < ?`,
    from, to,
  ).paise;
  return {
    period,
    from,
    to,
    total_paise: total,
    prev_total_paise: prevTotal,
    internal_transfers_paise: internalTransfers,
    mom, // fractional change vs previous period; null when no prior data
    top3: byCategory.slice(0, 3),
    byCategory,
    byAccount: accountBreakdown(db, from, to),
    overTime: spendOverTime(db, from, to),
    coverage: coverage(db, from, to),
    reviewCount,
  };
}
