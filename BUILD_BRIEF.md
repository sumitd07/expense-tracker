# BUILD BRIEF — Personal Expense Tracker (weekend build with Fable)

> Hand this file to Fable at the start of the build session, alongside LEARNING_LOG.md.
> All architectural decisions below are FINAL (D-000 to D-003 in the learning log). Do not relitigate them; if one proves impossible, stop and surface it — don't silently work around.

## What this is

Single-user web app for Sumit (India). Ingests expenses from his Gmail, categorizes them with an LLM, shows a dashboard that kills his spending blindspot.

**Problem:** no visibility into spend across 2–3 bank accounts and many payment methods — biggest drains, hidden charges, and category spends unknown while monthly expenses grow.

**Success metric:** Sumit can name his top 3 spend categories unprompted, with month-over-month movement. Input gate: ≥90% of statement-line spend captured and categorized.

## Scope

Must-have (the weekend): Gmail ingestion · LLM categorization with manual override · dashboard with graphs + day/week/month filters · tight security.
Explicitly deferred: savings recommendations, monthly email report, SMS ingestion (native app), forwarding-ingest architecture (product scale). Insights view (top drains) — include only if Sunday PM has slack.

## Architecture (decided)

```
Gmail API (OAuth, testing mode)          ← weekend mechanism; swap-ready
        │
  INGESTION ADAPTER  ← hard boundary: every source emits the same
        │              normalized RawEmail object; downstream never
        │              knows the source. Future sources: inbound
        │              forwarding, mbox. Swapping = one module.
        ▼
  PARSERS (pure functions, no I/O — parse per email type)
   ├─ bank transaction alerts  → provisional Transaction
   ├─ statement PDFs (password-protected) → settled Transactions (TRUTH)
   └─ merchant receipts        → enrichment records
        ▼
  RECONCILER  — statement lines are canonical (conflict winner +
   coverage denominator). Match alerts/receipts to statement lines by
   amount + timestamp window (± hours) + fuzzy merchant string.
   Ambiguous/unmatched → review queue. Human corrections final.
        ▼
  CATEGORIZER (LLM-first)
   – constrained to user's current taxonomy; must reuse existing
     categories AND known merchant mappings before creating anything new
   – user corrections = permanent sticky overrides, LLM cannot overrule
   – confidence-gated: high-confidence auto-applies, low-confidence
     queues for review
   – model chosen empirically by golden-set eval (see below); frontier
     API acceptable (UX > privacy — conscious, decided)
        ▼
  DASHBOARD  — monthly view; category breakdown; MoM movement;
   day/week/month filters; coverage indicator (captured vs statement
   total); review queue for low-confidence tags & unmatched txns;
   taxonomy editor (add/edit/delete; LLM seeds sensible defaults)
```

Data sources by role: **statement PDF = truth** (auto-emailed monthly by banks) · **alerts = real-time provisional** · **receipts = enrichment**. Historical backfill = fetch old statement/alert emails already in Gmail via the same adapter.

## Security requirements (must-have, non-negotiable)

- OAuth refresh token and statement-PDF passwords are secrets: encrypted at rest, never logged, never in client code.
- Note: testing-mode refresh tokens expire every 7 days — build the re-auth flow as a one-click path, not a debugging session.
- Single-user auth on the app itself (it displays financial data).
- No plaintext transaction data in logs or error messages.
- LLM calls send transaction fields only (merchant, amount, date) — never raw email bodies with account numbers.

## Categorization eval (build this FIRST on Sunday, before wiring the LLM)

1. Golden set: ~100 real transactions hand-labeled by Sumit.
2. Score = exact match, predicted vs golden label. No LLM-as-judge.
3. Run against 2–3 candidate models; pick on accuracy, then cost.
4. Keep the eval runnable in one command — rerun on every prompt change.

## Weekend plan (log estimates vs actuals in LEARNING_LOG.md)

| Block | Goal | Est. |
|---|---|---|
| Sat AM | OAuth flow + Gmail fetch + ingestion adapter + normalized RawEmail | 3h |
| Sat PM | Parsers: one bank's alert format + one bank's statement PDF (incl. password) + schema | 4h |
| Sun AM | Golden set labeling + eval harness + LLM categorizer + overrides | 3h |
| Sun PM | Dashboard (charts, filters, coverage) + review queue + taxonomy editor | 4h |
| Buffer | Reconciler ambiguity handling, second bank format, insights view | slack |

Definition of done: real Gmail data flows end-to-end; last full month visible on dashboard with ≥90% of statement lines captured; eval score recorded; secrets encrypted; estimates-vs-actuals table filled in.

## Instructions to Fable

1. Read this file and LEARNING_LOG.md fully before writing code.
2. Sumit is a PM, not a coder: explain choices at the architecture level, ask before adding dependencies, keep the stack boring and small.
3. Maintain the adapter and parser boundaries above — they are the product strategy expressed as code structure.
4. After each block, append to LEARNING_LOG.md: actual time, surprises, anything cut. This log is the point of the project as much as the app is.
5. Parsing is where reality will diverge from plan (bank email formats are messy). When a format breaks assumptions, log it — those are the best interview stories.
