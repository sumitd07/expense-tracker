// LLM client. Provider-agnostic on purpose: model choice is decided EMPIRICALLY by the
// golden-set eval (D-003), not by preference. Configure via env:
//   LLM_URL   e.g. an OpenAI-compatible /chat/completions endpoint (frontier or self-hosted OSS)
//   LLM_MODEL model name
//   LLM_KEY   api key (from env only — never in code or db)
//
// SECURITY: send transaction FIELDS only (merchant, amount, date, account label) —
// never raw email bodies (they can contain account numbers). buildMessages() below is the
// single choke point that decides what leaves the machine; keep it that way.

import { merchantSim } from './reconcile.js';

export const K_DEFAULT = 3;          // TECH_SPEC §5 token-budget cap
export const SIMILARITY_FLOOR = 0.3; // below this, a "similar" example is noise; tune vs eval

// Top-K override_events most similar to txn.merchant_raw, by merchantSim(). Deterministic.
// Collapses history to the NEWEST event per merchant_norm (a re-correction supersedes older ones —
// mirrors merchant_overrides overwrite semantics; this is the chosen answer to §9 Q3), then ranks
// distinct merchants by similarity, tie-breaking on ascending event id (§5 reproducibility).
export function retrieveExamples(txn, overrideEvents, { k = K_DEFAULT } = {}) {
  if (k <= 0) return [];
  const newestByNorm = new Map();
  for (const e of overrideEvents) {
    const cur = newestByNorm.get(e.merchant_norm);
    if (!cur || e.ts > cur.ts || (e.ts === cur.ts && e.id > cur.id)) newestByNorm.set(e.merchant_norm, e);
  }
  return [...newestByNorm.values()]
    .map((e) => ({ e, score: merchantSim(txn.merchant_raw, e.merchant_raw) }))
    .filter((x) => x.score > SIMILARITY_FLOOR)
    .sort((a, b) => b.score - a.score || a.e.id - b.e.id)
    .slice(0, k)
    .map((x) => x.e);
}

const SYSTEM = [
  'You categorize personal expenses for an Indian user.',
  'Use ONLY the categories in the provided list — never invent a name that is close to an existing one.',
  'When the merchant matches a known-merchant mapping, reuse that mapping.',
  'The "similar past corrections" block (if present) is EXAMPLES to reason from — how similar-looking',
  'strings were resolved before — not a mapping to apply blindly like known-merchant mappings.',
  'Propose a new category (isNew: true) ONLY when nothing in the list reasonably fits.',
  'Respond with STRICT JSON and nothing else: {"category": string, "confidence": number 0..1, "isNew": boolean}.',
  'confidence is your calibrated certainty in the chosen category.',
].join(' ');

// Render the "similar past corrections" block shared by buildMessages/buildBatchMessages.
// `examples` are ALREADY RESOLVED to {merchant_raw, category[, items]} — never txn fields,
// amounts, ids, or timestamps (privacy choke point, TECH_SPEC §7).
function examplesBlock(examples, { withItems = false } = {}) {
  if (!examples.length) return '';
  const lines = examples.map((ex, i) => {
    const suffix = withItems && ex.items ? ` [nearest to item ${ex.items.join(', ')}]` : '';
    return `${i + 1}. "${ex.merchant_raw}" -> ${ex.category}${suffix}`;
  });
  return `Similar past corrections (may help with unfamiliar merchants — not a rule, use judgment):\n${lines.join('\n')}`;
}

// Build the exact payload sent to the model. Exported + pure so the eval and tests can
// assert we never leak more than {merchant, amount, date, account}.
export function buildMessages({ txn, categories, knownMerchants, examples = [] }) {
  const amountRupees = (txn.amount_paise / 100).toFixed(2);
  const dateIso = new Date(txn.txn_ts * 1000).toISOString().slice(0, 10);
  const cats = categories.map((c) => c.name).join(', ');
  const known = knownMerchants
    .map((k) => `${k.merchant_raw} -> ${catName(categories, k.category_id)}`)
    .filter((s) => !s.endsWith('-> ?'))
    .slice(0, 60)
    .join('\n');
  const user = [
    `merchant: ${txn.merchant_raw ?? ''}`,
    `amount: ₹${amountRupees}`,
    `date: ${dateIso}`,
    `account: ${txn.account ?? ''}`,
    '',
    `categories: [${cats}]`,
    known ? `known merchants:\n${known}` : 'known merchants: (none yet)',
    ...(examples.length ? [examplesBlock(examples)] : []),
  ].join('\n');
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: user },
  ];
}

function catName(categories, id) {
  return categories.find((c) => c.id === id)?.name ?? '?';
}

// Parse the model's reply into the categorizer's contract. Tolerant of code fences and
// stray prose around the JSON; throws only when there is no JSON object at all.
export function parseLlmReply(content) {
  const match = String(content).match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`LLM reply had no JSON object: ${String(content).slice(0, 120)}`);
  const obj = JSON.parse(match[0]);
  if (typeof obj.category !== 'string') throw new Error('LLM reply missing "category"');
  const confidence = Number(obj.confidence);
  return {
    category: obj.category.trim(),
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
    isNew: obj.isNew === true,
  };
}

// --- Batch categorization: many merchants per request (fits a rate-limited free tier). ---

const BATCH_SYSTEM = [
  'You categorize personal expenses for an Indian user.',
  'Use ONLY the categories in the provided list — do not invent near-duplicates.',
  'Reuse a known-merchant mapping when the merchant matches.',
  'The "similar past corrections" block (if present) is EXAMPLES to reason from — how similar-looking',
  'strings were resolved before — not a mapping to apply blindly like known-merchant mappings.',
  'Indian statement descriptions are messy (UPI/PCD/NEFT refs) — infer the real merchant.',
  'Propose a new category (isNew true) ONLY when nothing in the list fits.',
  'Return STRICT JSON: {"results":[{"i":<index>,"category":<string>,"confidence":<0..1>,"isNew":<bool>}]}, exactly one entry per input index.',
].join(' ');

export function buildBatchMessages({ items, categories, knownMerchants, examples = [] }) {
  const cats = categories.map((c) => c.name).join(', ');
  const known = knownMerchants
    .map((k) => `${k.merchant_raw} -> ${catName(categories, k.category_id)}`)
    .filter((s) => !s.endsWith('-> ?'))
    .slice(0, 80).join('\n');
  const lines = items.map((t, i) =>
    `${i}. merchant: ${t.merchant_raw ?? ''} | amount: ₹${(t.amount_paise / 100).toFixed(2)} | date: ${new Date(t.txn_ts * 1000).toISOString().slice(0, 10)} | account: ${t.account ?? ''}`,
  ).join('\n');
  const user = [
    `Categories: [${cats}]`,
    known ? `Known merchant mappings:\n${known}` : 'Known merchant mappings: (none yet)',
    '',
    ...(examples.length ? [examplesBlock(examples, { withItems: true }), ''] : []),
    'Transactions — categorize EACH by its index:',
    lines,
  ].join('\n');
  return [{ role: 'system', content: BATCH_SYSTEM }, { role: 'user', content: user }];
}

// Interim token guardrail (§5/§9 Q1 — the real per-call token number is TBD by measuring real
// batches; the spec's preferred mechanism, reducing batch size, is DEFERRED to M4 tuning). This
// is a char/4 estimate: if the assembled batch messages would exceed the ceiling, drop the
// lowest-priority examples (fewest items they apply to) until under it, rather than truncating
// silently — visibility over silent degradation, same principle as the confidence gate.
export function trimExamplesToTokenCeiling({ items, categories, knownMerchants, examples }, ceiling) {
  let trimmed = examples;
  let messages = buildBatchMessages({ items, categories, knownMerchants, examples: trimmed });
  let estTokens = JSON.stringify(messages).length / 4;
  if (estTokens <= ceiling || !trimmed.length) return { examples: trimmed, messages };
  console.warn(`[llm] batch prompt ~${Math.round(estTokens)} tokens exceeds ceiling ${ceiling}; trimming examples`);
  const byPriority = [...trimmed].sort((a, b) => (a.items?.length ?? 1) - (b.items?.length ?? 1));
  while (byPriority.length && estTokens > ceiling) {
    byPriority.shift(); // drop the example applying to the fewest items first
    messages = buildBatchMessages({ items, categories, knownMerchants, examples: byPriority });
    estTokens = JSON.stringify(messages).length / 4;
  }
  return { examples: byPriority, messages };
}

// Parse the batch reply into an array aligned to `n` inputs (by the "i" index). Missing/garbled
// entries come back as low-confidence so they land in the review queue rather than vanishing.
export function parseBatchReply(content, n) {
  const match = String(content).match(/\{[\s\S]*\}/);
  if (!match) throw new Error('batch reply had no JSON object');
  const arr = JSON.parse(match[0]).results ?? [];
  const out = Array.from({ length: n }, () => ({ category: null, confidence: 0, isNew: false }));
  for (const r of arr) {
    const i = Number(r.i);
    if (!Number.isInteger(i) || i < 0 || i >= n) continue;
    const confidence = Number(r.confidence);
    out[i] = {
      category: typeof r.category === 'string' ? r.category.trim() : null,
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
      isNew: r.isNew === true,
    };
  }
  return out;
}

export async function llmCategorizeBatch({ items, categories, knownMerchants, examples = [] }, { fetchImpl = fetch, env = process.env } = {}) {
  if (!env.LLM_URL || !env.LLM_MODEL) throw new Error('LLM_URL and LLM_MODEL must be set');
  const ceiling = Number(env.FEWSHOT_TOKEN_CEILING ?? 6000);
  const { messages } = trimExamplesToTokenCeiling({ items, categories, knownMerchants, examples }, ceiling);
  const res = await fetchImpl(env.LLM_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(env.LLM_KEY ? { authorization: `Bearer ${env.LLM_KEY}` } : {}) },
    body: JSON.stringify({
      model: env.LLM_MODEL,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages,
    }),
  });
  if (!res.ok) { const e = new Error(`LLM HTTP ${res.status}`); e.status = res.status; throw e; }
  const data = await res.json();
  return parseBatchReply(data?.choices?.[0]?.message?.content ?? '', items.length);
}

// The function the categorizer injects. Matches categorize.js's llm() contract exactly.
export async function llmCategorize({ txn, categories, knownMerchants, examples = [] }, { fetchImpl = fetch, env = process.env } = {}) {
  const url = env.LLM_URL;
  const model = env.LLM_MODEL;
  const keyPresent = env.LLM_KEY;
  if (!url || !model) throw new Error('LLM_URL and LLM_MODEL must be set');

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(keyPresent ? { authorization: `Bearer ${env.LLM_KEY}` } : {}),
    },
    body: JSON.stringify({
      model,
      temperature: 0, // determinism reduces month-to-month tagging drift (D-003 open stress test)
      response_format: { type: 'json_object' },
      messages: buildMessages({ txn, categories, knownMerchants, examples }),
    }),
  });
  if (!res.ok) {
    // Never echo the body — it may contain nothing sensitive here, but keep logs clean by rule.
    // Attach status so callers can retry rate limits (429) with backoff — matches llmCategorizeBatch.
    const e = new Error(`LLM HTTP ${res.status}`); e.status = res.status; throw e;
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content ?? '';
  return parseLlmReply(content);
}
