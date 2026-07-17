// Statement-first ingestion (the priority path). Uses injected fakes for the PDF fetch +
// extractor so no real network/PDF is needed. EXPENSE_KEY is required to encrypt passwords.
process.env.EXPENSE_KEY = 'a'.repeat(64);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testDb } from './helpers/testdb.js';
import { storeEmails, ingestStatements } from '../src/ingest.js';
import { setSecret } from '../src/secrets.js';
import { StatementPasswordError } from '../src/parse/pdf.js';

const sbiStatement = {
  id: 's1', source: 'gmail-api', from_addr: 'Statements@sbicard.com',
  subject: 'Transaction statement', received_ts: 1767206400, body_text: '',
};
const getPdfBuffer = async () => Buffer.from('fake-pdf-bytes');
// extractPdfRows returns rows of {x,w,str} cells shaped like a real SBI Card statement
// (sbi-cc dispatches to the card parser: 'Transaction Details' gate + trailing C/D marker).
const c = (x, str) => ({ x, w: 0, str });
const extractPdfRows = async () => [
  [c(179, 'Transaction Details')],
  [c(25, '07 Jul 26'), c(71, 'SWIGGY'), c(381, '456.00'), c(415, 'D')],
  [c(25, '08 Jul 26'), c(71, 'AMAZON'), c(369, '1,000.00'), c(415, 'D')],
  [c(25, '09 Jul 26'), c(71, 'PAYMENT RECEIVED'), c(369, '5,000.00'), c(415, 'C')],
];

test('statement waits for a password, then ingests settled lines, idempotently', async () => {
  const db = testDb();
  storeEmails(db, [sbiStatement]);

  // no password yet -> reported, not processed
  let r = await ingestStatements(db, { getPdfBuffer, extractPdfRows });
  assert.deepEqual(r.needsPassword, ['sbi-cc']);
  assert.equal(r.created, 0);

  // password entered (encrypted at rest) -> ingests the two debits, skips the credit
  setSecret(db, 'stmt_pw:sbi-cc', 'PAN+DOB');
  r = await ingestStatements(db, { getPdfBuffer, extractPdfRows });
  assert.equal(r.created, 2);

  // re-run does not duplicate the settled ledger
  r = await ingestStatements(db, { getPdfBuffer, extractPdfRows });
  assert.equal(r.created, 0);
});

test('a wrong password is reported (badPassword), not treated as done', async () => {
  const db = testDb();
  storeEmails(db, [sbiStatement]);
  setSecret(db, 'stmt_pw:sbi-cc', 'wrong');
  const boom = async () => { throw new StatementPasswordError('incorrect'); };
  const r = await ingestStatements(db, { getPdfBuffer, extractPdfRows: boom });
  assert.deepEqual(r.badPassword, ['sbi-cc']);
  assert.equal(r.created, 0);
});
