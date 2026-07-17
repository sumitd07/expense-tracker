import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages, buildBatchMessages, parseLlmReply, llmCategorize } from '../src/llm.js';

const txn = { merchant_raw: 'SWIGGY*ORDER', amount_paise: 45600, txn_ts: 1767206400, account: 'hdfc-cc' };
const categories = [{ id: 1, name: 'Food & Dining' }, { id: 2, name: 'Rent' }];

test('buildMessages sends ONLY transaction fields — never raw email content', () => {
  const [, user] = buildMessages({ txn, categories, knownMerchants: [{ merchant_raw: 'SWIGGY*ORDER', category_id: 1 }] });
  assert.match(user.content, /merchant: SWIGGY\*ORDER/);
  assert.match(user.content, /amount: ₹456\.00/);
  assert.match(user.content, /account: hdfc-cc/);
  assert.match(user.content, /Food & Dining/);
  // The payload must not contain anything resembling an email body / account number.
  assert.doesNotMatch(user.content, /body_text|from_addr|@|A\/c No/i);
});

test('parseLlmReply tolerates code fences and stray prose', () => {
  assert.deepEqual(parseLlmReply('```json\n{"category":"Rent","confidence":0.9,"isNew":false}\n```'),
    { category: 'Rent', confidence: 0.9, isNew: false });
  assert.deepEqual(parseLlmReply('Sure! {"category":"Food & Dining","confidence":1.5,"isNew":true} hope that helps'),
    { category: 'Food & Dining', confidence: 1, isNew: true }); // confidence clamped to [0,1]
});

test('parseLlmReply throws when there is no JSON at all', () => {
  assert.throws(() => parseLlmReply('I cannot help with that'), /no JSON/);
});

test('llmCategorize posts to the OpenAI-compatible endpoint and parses the reply', async () => {
  let captured;
  const fetchImpl = async (url, opts) => {
    captured = { url, body: JSON.parse(opts.body), auth: opts.headers.authorization };
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"category":"Food & Dining","confidence":0.95,"isNew":false}' } }] }) };
  };
  const out = await llmCategorize({ txn, categories, knownMerchants: [] },
    { fetchImpl, env: { LLM_URL: 'http://llm/x', LLM_MODEL: 'm', LLM_KEY: 'sk-test' } });
  assert.deepEqual(out, { category: 'Food & Dining', confidence: 0.95, isNew: false });
  assert.equal(captured.url, 'http://llm/x');
  assert.equal(captured.body.temperature, 0);          // determinism vs tagging drift
  assert.equal(captured.auth, 'Bearer sk-test');
});

test('buildMessages renders the "Similar past corrections" block, and it stays privacy-clean', () => {
  const [, user] = buildMessages({
    txn, categories, knownMerchants: [],
    examples: [{ merchant_raw: 'UPI/DESAI LIQUOR A/YESB', category: 'Shopping' }],
  });
  assert.match(user.content, /Similar past corrections/);
  assert.match(user.content, /1\. "UPI\/DESAI LIQUOR A\/YESB" -> Shopping/);
  // Privacy (§7): the examples block carries ONLY merchant string + category name — never
  // amount/account/ids. Isolate the block and assert no rupee sign or numeric id nearby.
  const block = user.content.slice(user.content.indexOf('Similar past corrections'));
  assert.doesNotMatch(block, /₹/);
  assert.doesNotMatch(block, /account:/i);
  assert.doesNotMatch(block, /\bhdfc-cc\b/);
});

test('buildMessages omits the examples block when there are none', () => {
  const [, user] = buildMessages({ txn, categories, knownMerchants: [] });
  assert.doesNotMatch(user.content, /Similar past corrections/);
});

test('buildBatchMessages renders examples with the [nearest to item ...] annotation', () => {
  const items = [txn, { ...txn, merchant_raw: 'UPI/RAJ WINES A/HDFC' }];
  const [, user] = buildBatchMessages({
    items, categories, knownMerchants: [],
    examples: [{ merchant_raw: 'UPI/DESAI LIQUOR A/YESB', category: 'Shopping', items: [0, 1] }],
  });
  assert.match(user.content, /Similar past corrections/);
  assert.match(user.content, /1\. "UPI\/DESAI LIQUOR A\/YESB" -> Shopping \[nearest to item 0, 1\]/);
});

test('llmCategorize surfaces HTTP errors without echoing the body', async () => {
  const fetchImpl = async () => ({ ok: false, status: 429 });
  await assert.rejects(
    llmCategorize({ txn, categories, knownMerchants: [] }, { fetchImpl, env: { LLM_URL: 'u', LLM_MODEL: 'm' } }),
    /HTTP 429/,
  );
});
