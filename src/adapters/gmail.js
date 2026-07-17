// Gmail API adapter (D-001: OAuth in testing mode, swap-ready).
// This is the ONLY file that knows about Gmail. It emits RawEmail objects via makeRawEmail().
// A future forwarding-ingest adapter replaces this file and nothing else changes.
//
// Uses plain fetch against the REST API — no googleapis dependency (keep deps near zero).
//
// SECURITY (BUILD_BRIEF non-negotiables):
// - refresh token lives encrypted in the secrets table, decrypted only in memory
// - testing-mode refresh tokens expire every 7 days: refresh failures throw ReauthNeeded so
//   the dashboard can offer one-click re-auth instead of turning into a debugging session

import { makeRawEmail, classify } from '../normalize.js';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const OAUTH_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN = 'https://oauth2.googleapis.com/token';
export const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

// Thrown when the refresh token is dead (7-day testing-mode expiry). Caught in server.js to
// render the one-click re-auth path. Carries no secret material.
export class ReauthNeeded extends Error {
  constructor(msg = 'Gmail re-auth needed (refresh token expired or revoked)') {
    super(msg);
    this.name = 'ReauthNeeded';
    this.reauth = true;
  }
}

// --- OAuth loopback flow (http://127.0.0.1:PORT/oauth/callback) ---

export function authUrl({ clientId, redirectUri, state }) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent', // force a refresh_token every time (testing-mode tokens are short-lived)
    ...(state ? { state } : {}),
  });
  return `${OAUTH_AUTH}?${q}`;
}

// Exchange the one-time auth code for tokens. Returns { access_token, refresh_token, expires_in }.
export async function exchangeCode({ code, clientId, clientSecret, redirectUri, fetchImpl = fetch }) {
  const res = await fetchImpl(OAUTH_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: clientId, client_secret: clientSecret,
      redirect_uri: redirectUri, grant_type: 'authorization_code',
    }),
  });
  if (!res.ok) throw new Error(`OAuth code exchange failed: HTTP ${res.status}`);
  return res.json();
}

// Trade the stored refresh token for a fresh access token. invalid_grant => ReauthNeeded.
export async function refreshAccessToken({ refreshToken, clientId, clientSecret, fetchImpl = fetch }) {
  const res = await fetchImpl(OAUTH_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken, client_id: clientId,
      client_secret: clientSecret, grant_type: 'refresh_token',
    }),
  });
  if (res.status === 400 || res.status === 401) throw new ReauthNeeded();
  if (!res.ok) throw new Error(`token refresh failed: HTTP ${res.status}`);
  const data = await res.json();
  return data.access_token;
}

// --- Message fetch ---

async function api(path, { accessToken, fetchImpl }) {
  const res = await fetchImpl(`${API}${path}`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (res.status === 401) throw new ReauthNeeded('Gmail access token rejected');
  if (!res.ok) throw new Error(`Gmail API ${path.split('?')[0]} -> HTTP ${res.status}`);
  return res.json();
}

// List message ids matching a Gmail search query, following pagination.
export async function listMessages({ accessToken, query, max = 500, fetchImpl = fetch }) {
  const ids = [];
  let pageToken;
  do {
    const q = new URLSearchParams({ q: query, maxResults: '100' });
    if (pageToken) q.set('pageToken', pageToken);
    const data = await api(`/messages?${q}`, { accessToken, fetchImpl });
    for (const m of data.messages ?? []) ids.push(m.id);
    pageToken = data.nextPageToken;
  } while (pageToken && ids.length < max);
  return ids.slice(0, max);
}

export function getMessage({ accessToken, id, fetchImpl = fetch }) {
  return api(`/messages/${id}?format=full`, { accessToken, fetchImpl });
}

// Find the first PDF attachment in a message payload (statements arrive this way).
export function findPdfAttachment(payload) {
  if (!payload) return null;
  const isPdf = payload.mimeType === 'application/pdf' ||
    /\.pdf$/i.test(payload.filename ?? '');
  if (isPdf && payload.body?.attachmentId) {
    return { attachmentId: payload.body.attachmentId, filename: payload.filename ?? 'statement.pdf' };
  }
  for (const part of payload.parts ?? []) {
    const found = findPdfAttachment(part);
    if (found) return found;
  }
  return null;
}

// Download an attachment's bytes -> Buffer. (Attachment data isn't inlined in getMessage.)
export async function getAttachment({ accessToken, messageId, attachmentId, fetchImpl = fetch }) {
  const data = await api(`/messages/${messageId}/attachments/${attachmentId}`, { accessToken, fetchImpl });
  return Buffer.from(data.data, 'base64url');
}

// Convenience the statement pipeline injects: message id -> its PDF bytes (or null if none).
export async function getStatementPdf({ accessToken, messageId, fetchImpl = fetch }) {
  const msg = await getMessage({ accessToken, id: messageId, fetchImpl });
  const att = findPdfAttachment(msg.payload);
  if (!att) return null;
  return getAttachment({ accessToken, messageId, attachmentId: att.attachmentId, fetchImpl });
}

// The adapter's public surface: a Gmail query -> normalized RawEmail[]. Downstream never
// learns this came from Gmail. `onEmail` (optional) streams each email so large backfills
// don't buffer everything in memory.
export async function fetchNewEmails({ accessToken, query, max = 500, onEmail, fetchImpl = fetch }) {
  const ids = await listMessages({ accessToken, query, max, fetchImpl });
  const emails = [];
  for (const id of ids) {
    const msg = await getMessage({ accessToken, id, fetchImpl });
    const email = toRawEmail(msg);
    if (onEmail) await onEmail(email);
    emails.push(email);
  }
  return emails;
}

// Historical backfill (replaces Takeout — D-002): same code path, wider query window.
export function backfill({ accessToken, query, days = 365, fetchImpl = fetch, onEmail }) {
  const q = `${query} newer_than:${days}d`;
  return fetchNewEmails({ accessToken, query: q, onEmail, fetchImpl });
}

// Exported for tests: convert a Gmail API message resource -> RawEmail.
export function toRawEmail(msg, source = 'gmail-api') {
  const headers = Object.fromEntries(
    (msg.payload?.headers ?? []).map((h) => [h.name.toLowerCase(), h.value]),
  );
  const email = makeRawEmail({
    id: msg.id,
    source,
    from_addr: headers.from ?? '',
    subject: headers.subject ?? '',
    received_ts: Math.floor(Number(msg.internalDate) / 1000), // Gmail gives ms as a string
    body_text: extractText(msg.payload),
  });
  return { ...email, kind: classify(email) };
}

// Indian bank alerts are frequently HTML-only (no text/plain part). Prefer text/plain when
// present; otherwise flatten the HTML to text so the pure parsers have something to match.
// Normalizing to text is the adapter's job — parsers never see markup.
function extractText(payload) {
  const plain = findPartData(payload, 'text/plain');
  if (plain) return decode(plain);
  const html = findPartData(payload, 'text/html');
  if (html) return htmlToText(decode(html));
  return '';
}

function findPartData(payload, mime) {
  if (!payload) return null;
  if (payload.mimeType === mime && payload.body?.data) return payload.body.data;
  for (const part of payload.parts ?? []) {
    const found = findPartData(part, mime);
    if (found) return found;
  }
  return null;
}

const decode = (data) => Buffer.from(data, 'base64url').toString('utf8');

export function htmlToText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|table|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&rsquo;|&apos;/gi, "'")
    .replace(/&#8377;|&#x20b9;/gi, '₹')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}
