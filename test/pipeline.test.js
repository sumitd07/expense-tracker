// End-to-end (in-memory): alert email -> provisional txn -> statement -> settled txn ->
// reconcile -> categorize -> dashboard summary. This is the "data flows end-to-end" gate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { storeEmails, parseUnprocessed, ingestStatement, reconcileAll, categorizePending } from '../src/ingest.js';
import { summary } from '../src/summary.js';
import { parseIndianDate } from '../src/parse/alerts.js';

function seedCategories(db) {
  db.prepare("INSERT INTO categories (name, created_by) VALUES ('Food & Dining', 'llm-default')").run();
  db.prepare("INSERT INTO categories (name, created_by) VALUES ('Rent', 'llm-default')").run();
}

const alertEmail = {
  id: 'g1', source: 'gmail-api', from_addr: 'alerts@hdfcbank.net', subject: 'Txn',
  received_ts: parseIndianDate('07-07-2026'), kind: 'alert',
  body_text: 'Rs.456.00 spent on HDFC Bank Card 1234 at SWIGGY BANGALORE on 07-07-2026. Avl limit ...',
};

test('full pipeline: alert reconciles to statement, gets categorized, shows in summary', async () => {
  const db = testDb();
  seedCategories(db);

  // 1. store + parse the alert -> one provisional txn
  assert.equal(storeEmails(db, [alertEmail]).stored, 1);
  assert.equal(parseUnprocessed(db).created, 1);

  // idempotency: re-storing the same email adds nothing
  assert.equal(storeEmails(db, [alertEmail]).stored, 0);

  // 2. the statement PDF arrives (truth). Inject a fake extractor.
  const extractText = async () => '07/07/2026 SWIGGY BANGALORE 456.00 Dr\n';
  const r = await ingestStatement(db, { emailId: null, buffer: Buffer.from('pdf'), account: 'hdfc-cc', password: null, extractText });
  assert.equal(r.created, 1);

  // 3. reconcile: the provisional alert matches the settled statement line
  const rec = reconcileAll(db);
  assert.equal(rec.matched, 1);

  // 4. categorize (fake LLM) — only the settled line remains uncategorized/uncounted
  const llm = async () => ({ category: 'Food & Dining', confidence: 0.95, isNew: false });
  const c = await categorizePending(db, { llm });
  assert.equal(c.categorized, 1);

  // 5. summary for the month of the txn: no double count, full coverage
  const now = new Date('2026-07-15T00:00:00');
  const s = summary(db, { period: 'month', now });
  assert.equal(s.total_paise, 45600, 'provisional was superseded — counted once');
  assert.equal(s.top3[0].category, 'Food & Dining');
  assert.equal(s.coverage.pct, 1);
  assert.equal(s.reviewCount, 0);
});

test('low-confidence tag lands in the review queue and counts as needs-review', async () => {
  const db = testDb();
  seedCategories(db);
  storeEmails(db, [alertEmail]);
  parseUnprocessed(db);
  const llm = async () => ({ category: 'Food & Dining', confidence: 0.4, isNew: false });
  await categorizePending(db, { llm });
  const s = summary(db, { period: 'month', now: new Date('2026-07-15T00:00:00') });
  assert.equal(s.reviewCount, 1);
});
