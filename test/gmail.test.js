import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toRawEmail, refreshAccessToken, listMessages, authUrl, ReauthNeeded } from '../src/adapters/gmail.js';

const b64url = (s) => Buffer.from(s, 'utf8').toString('base64url');

test('toRawEmail normalizes a Gmail message into the adapter contract', () => {
  const msg = {
    id: 'm1',
    internalDate: '1767206400000',
    payload: {
      headers: [{ name: 'From', value: 'alerts@hdfcbank.net' }, { name: 'Subject', value: 'Txn alert' }],
      parts: [{ mimeType: 'text/plain', body: { data: b64url('Rs.100 spent') } }],
    },
  };
  const e = toRawEmail(msg);
  assert.equal(e.id, 'm1');
  assert.equal(e.source, 'gmail-api');
  assert.equal(e.from_addr, 'alerts@hdfcbank.net');
  assert.equal(e.received_ts, 1767206400);
  assert.equal(e.body_text, 'Rs.100 spent');
});

test('refreshAccessToken returns a fresh token', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ access_token: 'ya29.new' }) });
  const tok = await refreshAccessToken({ refreshToken: 'r', clientId: 'c', clientSecret: 's', fetchImpl });
  assert.equal(tok, 'ya29.new');
});

test('expired testing-mode refresh token surfaces ReauthNeeded (one-click re-auth path)', async () => {
  const fetchImpl = async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) });
  await assert.rejects(
    refreshAccessToken({ refreshToken: 'dead', clientId: 'c', clientSecret: 's', fetchImpl }),
    (e) => e instanceof ReauthNeeded && e.reauth === true,
  );
});

test('listMessages follows pagination', async () => {
  const pages = {
    '': { messages: [{ id: 'a' }, { id: 'b' }], nextPageToken: 'p2' },
    p2: { messages: [{ id: 'c' }] },
  };
  const fetchImpl = async (url) => {
    const token = new URL(url).searchParams.get('pageToken') ?? '';
    return { ok: true, status: 200, json: async () => pages[token] };
  };
  const ids = await listMessages({ accessToken: 't', query: 'from:x', fetchImpl });
  assert.deepEqual(ids, ['a', 'b', 'c']);
});

test('authUrl requests offline access with the readonly scope', () => {
  const u = new URL(authUrl({ clientId: 'cid', redirectUri: 'http://127.0.0.1:8321/oauth/callback' }));
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.match(u.searchParams.get('scope'), /gmail\.readonly/);
});
