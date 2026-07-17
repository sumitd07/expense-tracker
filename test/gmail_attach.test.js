import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPdfAttachment, getAttachment, getStatementPdf, htmlToText } from '../src/adapters/gmail.js';

test('findPdfAttachment finds a nested PDF part', () => {
  const payload = { mimeType: 'multipart/mixed', parts: [
    { mimeType: 'text/html', body: { data: 'x' } },
    { mimeType: 'application/pdf', filename: 'stmt.pdf', body: { attachmentId: 'att1' } },
  ] };
  assert.equal(findPdfAttachment(payload).attachmentId, 'att1');
  assert.equal(findPdfAttachment({ mimeType: 'text/plain', body: {} }), null);
});

test('getAttachment decodes base64url bytes to a Buffer', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ data: Buffer.from('PDFBYTES').toString('base64url') }) });
  const buf = await getAttachment({ accessToken: 't', messageId: 'm1', attachmentId: 'a1', fetchImpl });
  assert.equal(buf.toString(), 'PDFBYTES');
});

test('getStatementPdf fetches the message then its PDF attachment', async () => {
  const msg = { id: 'm1', payload: { parts: [{ mimeType: 'application/pdf', filename: 's.pdf', body: { attachmentId: 'att9' } }] } };
  const fetchImpl = async (url) => url.includes('/attachments/')
    ? { ok: true, status: 200, json: async () => ({ data: Buffer.from('BYTES').toString('base64url') }) }
    : { ok: true, status: 200, json: async () => msg };
  const buf = await getStatementPdf({ accessToken: 't', messageId: 'm1', fetchImpl });
  assert.equal(buf.toString(), 'BYTES');
});

test('htmlToText flattens HTML alerts (Indian banks send HTML-only)', () => {
  const t = htmlToText('<div>Rs.100 spent at <b>SHOP</b>&nbsp;on 07/07/26</div>');
  assert.match(t, /Rs\.100 spent at SHOP on 07\/07\/26/);
});
