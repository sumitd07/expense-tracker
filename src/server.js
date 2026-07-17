// Local dashboard server. Binds to 127.0.0.1 ONLY — this app is single-user and local;
// financial data never listens on a network interface. (Privacy posture is structural.)
//
// Endpoints:
// - GET  /api/summary?period=day|week|month   totals by category, MoM, coverage, review count
// - GET  /api/review?limit=N                  low-confidence + ambiguous queue (cap 500)
// - GET  /review                              dedicated review-queue page
// - POST /api/correct        {txnId, categoryId}   -> sticky override + fix row
// - POST /api/exclude        {txnId, reason}   reason: 'transfer' | 'failed' | null (null restores)
//                                             -> manually exclude/restore a txn from spend
// - GET  /api/categories                      taxonomy list
// - POST /api/categories     {name, kind?}    add a category; kind in expense|investment|income|transfer
//                                             (default 'expense'); existing name -> returns existing row unchanged
// - DELETE /api/categories/:id                delete + re-queue its transactions
// - GET  /oauth/start                         begin Gmail OAuth (loopback)
// - GET  /oauth/callback                      exchange code, store refresh token (encrypted)
// - GET  /api/status                          reactive UI status: gmail connected?, which banks are locked

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, all, get } from './db.js';
import { summary, sectionSummary, categoriesOverview, categoryDetail, transactionsLedger, reviewQueue, latestTxnTs } from './summary.js';
import { applyCorrection, CONFIDENCE_AUTO } from './categorize.js';
import { setSecret, getSecret } from './secrets.js';
import { STATEMENT_BANKS } from './normalize.js';
import { authUrl, exchangeCode } from './adapters/gmail.js';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const PORT = Number(process.env.PORT ?? 8321);
const REDIRECT_URI = `http://127.0.0.1:${PORT}/oauth/callback`;

const db = openDb();

// Mirrors schema.sql's categories.kind domain (D-002 Overview split) plus 'income'.
const VALID_CATEGORY_KINDS = ['expense', 'investment', 'income', 'transfer'];

// no-store everywhere: the app is local-only and tiny, and heuristic browser caching of the
// HTML meant shipped changes didn't show up until a hard refresh — freshness beats cache here.
const NO_STORE = { 'cache-control': 'no-store' };

function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', ...NO_STORE });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
    });
  });
}

// --- Taxonomy: deleting a category must not orphan its transactions (BUILD_BRIEF). ---
function deleteCategory(id) {
  const tx = db.prepare('BEGIN'); tx.run();
  try {
    db.prepare('DELETE FROM merchant_overrides WHERE category_id = ?').run(id);
    db.prepare('UPDATE transactions SET category_id = NULL, category_source = NULL, confidence = NULL, needs_review = 1 WHERE category_id = ?').run(id);
    db.prepare('DELETE FROM categories WHERE id = ?').run(id);
    db.prepare('COMMIT').run();
  } catch (e) {
    db.prepare('ROLLBACK').run();
    throw e;
  }
}

async function handleApi(req, res, url) {
  const { pathname, searchParams } = url;

  // anchor: explicit YYYY-MM from month nav, else default to the latest month with data.
  const resolveAnchor = (period) => {
    const m = searchParams.get('anchor');
    if (m && /^\d{4}-\d{2}$/.test(m)) return new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1, 1);
    if (period === 'month') { const ts = latestTxnTs(db); return ts ? new Date(ts * 1000) : new Date(); }
    return undefined;
  };

  if (req.method === 'GET' && pathname === '/api/summary') {
    const period = searchParams.get('period') ?? 'month';
    const anchor = resolveAnchor(period);
    // `section` (expenses|investments|income) => the Overview's per-section payload; without it,
    // the legacy whole-dashboard shape (kept for back-compat).
    const section = searchParams.get('section');
    if (section) return sendJson(res, 200, sectionSummary(db, { section, period, anchor }));
    return sendJson(res, 200, summary(db, { period, anchor }));
  }
  // Categories page: cards (current amount + 6-month sparkline series + delta) for every category.
  if (req.method === 'GET' && pathname === '/api/categories-overview') {
    return sendJson(res, 200, { categories: categoriesOverview(db, { anchor: resolveAnchor('month') }) });
  }
  // One category's drill-down: monthly trend + merchant breakdown for the anchored month.
  if (req.method === 'GET' && pathname === '/api/category') {
    const name = searchParams.get('name');
    if (!name) return sendJson(res, 400, { error: 'name required' });
    return sendJson(res, 200, categoryDetail(db, name, { anchor: resolveAnchor('month') }));
  }
  // Transactions ledger for a month: filterable by category, sortable by date|amount.
  if (req.method === 'GET' && pathname === '/api/transactions') {
    return sendJson(res, 200, transactionsLedger(db, {
      anchor: resolveAnchor('month'),
      category: searchParams.get('category') ?? 'all',
      sort: searchParams.get('sort') ?? 'date',
      view: searchParams.get('view') ?? 'ledger',
    }));
  }
  if (req.method === 'GET' && pathname === '/api/review') {
    const limit = Math.min(Number(searchParams.get('limit')) || 100, 500);
    return sendJson(res, 200, { queue: reviewQueue(db, limit) });
  }
  if (req.method === 'POST' && pathname === '/api/correct') {
    const { txnId, categoryId, sourcePage } = await readBody(req);
    if (!txnId || !categoryId) return sendJson(res, 400, { error: 'txnId and categoryId required' });
    applyCorrection(db, txnId, categoryId, sourcePage); // sets sticky override too; logs override_events
    return sendJson(res, 200, { ok: true });
  }
  // Manual exclusion: user says a txn isn't spend (own-money transfer or a failed/reversed
  // line) that the auto transfer-matcher didn't catch. reason=null restores it to spend/review.
  if (req.method === 'POST' && pathname === '/api/exclude') {
    const { txnId, reason } = await readBody(req);
    const VALID_REASONS = ['transfer', 'failed', null];
    if (!txnId || !VALID_REASONS.includes(reason ?? null)) return sendJson(res, 400, { error: 'txnId required and reason must be transfer|failed|null' });
    const txn = get(db, 'SELECT id, category_id FROM transactions WHERE id = ?', txnId);
    if (!txn) return sendJson(res, 404, { error: 'transaction not found' });
    if (reason == null) {
      // Restore: reconstruct the original review gate (uncategorized, or LLM-tagged below the
      // confidence bar) so exclude->restore round-trips don't silently drop a row from review.
      db.prepare(`UPDATE transactions SET excluded_reason = NULL,
          needs_review = CASE WHEN category_id IS NULL THEN 1
                              WHEN confidence IS NOT NULL AND confidence < ${CONFIDENCE_AUTO} THEN 1
                              ELSE 0 END WHERE id = ?`).run(txnId);
    } else {
      // Excluding a row takes it out of the review queue — it's no longer spend to categorize.
      db.prepare('UPDATE transactions SET excluded_reason = ?, needs_review = 0 WHERE id = ?').run(reason, txnId);
    }
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'GET' && pathname === '/api/categories') {
    return sendJson(res, 200, { categories: all(db, 'SELECT id, name, created_by, kind FROM categories ORDER BY name') });
  }
  if (req.method === 'POST' && pathname === '/api/categories') {
    const { name, kind } = await readBody(req);
    if (!name || !name.trim()) return sendJson(res, 400, { error: 'name required' });
    if (kind !== undefined && !VALID_CATEGORY_KINDS.includes(kind)) return sendJson(res, 400, { error: 'bad kind' });
    db.prepare("INSERT OR IGNORE INTO categories (name, created_by, kind) VALUES (?, 'user', ?)").run(name.trim(), kind ?? 'expense');
    // INSERT OR IGNORE means an existing name returns its EXISTING stored kind, not the requested one.
    return sendJson(res, 200, { category: get(db, 'SELECT id, name, kind FROM categories WHERE name = ?', name.trim()) });
  }
  if (req.method === 'DELETE' && pathname.startsWith('/api/categories/')) {
    const id = Number(pathname.split('/').pop());
    if (!id) return sendJson(res, 400, { error: 'bad id' });
    deleteCategory(id);
    return sendJson(res, 200, { ok: true });
  }
  // Statement passwords: report only whether each bank's password is SET, never its value.
  if (req.method === 'GET' && pathname === '/api/statement-passwords') {
    const banks = STATEMENT_BANKS.map((b) => ({ ...b, set: !!getSecret(db, `stmt_pw:${b.bank}`) }));
    return sendJson(res, 200, { banks });
  }
  // Store a statement password (encrypted at rest, AES-256-GCM). Value never echoed or logged.
  if (req.method === 'POST' && pathname === '/api/statement-password') {
    const { bank, password } = await readBody(req);
    if (!bank || !password) return sendJson(res, 400, { error: 'bank and password required' });
    if (!STATEMENT_BANKS.some((b) => b.bank === bank)) return sendJson(res, 400, { error: 'unknown bank' });
    setSecret(db, `stmt_pw:${bank}`, password);
    return sendJson(res, 200, { ok: true });
  }
  // Reactive status for the global chip/banner (DESIGN_REQUIREMENTS §3.3-3.4): reports only
  // booleans/labels the UI needs to decide silent-vs-loud — never secret material itself.
  if (req.method === 'GET' && pathname === '/api/status') {
    const lockedBanks = STATEMENT_BANKS.filter((b) => !getSecret(db, `stmt_pw:${b.bank}`));
    return sendJson(res, 200, {
      gmail: { connected: !!getSecret(db, 'gmail_refresh_token') },
      lockedBanks,
    });
  }
  return sendJson(res, 404, { error: 'not found' });
}

// --- OAuth loopback (Gmail). Refresh token is a secret: encrypted at rest, never logged. ---
async function handleOAuth(req, res, url) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return sendJson(res, 500, { error: 'GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET not set' });
  }
  if (url.pathname === '/oauth/start') {
    res.writeHead(302, { location: authUrl({ clientId, redirectUri: REDIRECT_URI }) });
    return res.end();
  }
  if (url.pathname === '/oauth/callback') {
    const code = url.searchParams.get('code');
    if (!code) { res.writeHead(400); return res.end('missing code'); }
    try {
      const tok = await exchangeCode({ code, clientId, clientSecret, redirectUri: REDIRECT_URI });
      if (tok.refresh_token) setSecret(db, 'gmail_refresh_token', tok.refresh_token);
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<p>Gmail connected. Refresh token stored (encrypted). You can close this tab.</p>');
    } catch (e) {
      res.writeHead(500, { 'content-type': 'text/html' });
      return res.end('<p>OAuth failed. Try again from the dashboard.</p>'); // no error detail (privacy)
    }
  }
  res.writeHead(404); res.end();
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html', ...NO_STORE });
      return res.end(readFileSync(join(PUBLIC, 'index.html')));
    }
    if (url.pathname === '/review' || url.pathname === '/review.html') {
      res.writeHead(200, { 'content-type': 'text/html', ...NO_STORE });
      return res.end(readFileSync(join(PUBLIC, 'review.html')));
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/oauth/')) return await handleOAuth(req, res, url);
    res.writeHead(404); res.end();
  } catch (e) {
    sendJson(res, 500, { error: 'internal error' }); // never leak stack/financial data
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`dashboard: http://127.0.0.1:${PORT}`);
});
