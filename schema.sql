-- Single source of schema truth. Loaded by the app AND by every test DB.
-- Money is stored as integer paise (no floats, ever). Time is unix seconds.

CREATE TABLE IF NOT EXISTS raw_emails (
  id           TEXT PRIMARY KEY,          -- gmail message id (idempotency key: INSERT OR IGNORE)
  source       TEXT NOT NULL,             -- 'gmail-api' | 'forward' | 'mbox'  (ingestion adapter tag)
  from_addr    TEXT NOT NULL,
  subject      TEXT,
  received_ts  INTEGER NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'unknown',  -- 'alert' | 'statement' | 'receipt' | 'unknown'
  body_text    TEXT,                      -- text/plain part; parsers work on this
  processed    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS categories (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT UNIQUE NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'user',  -- 'user' | 'llm-default' | 'llm'
  -- Overview section a category's spend belongs to. The Overview partitions every countable
  -- transaction into exactly one of three mutually-exclusive, jointly-exhaustive sections:
  --   Income      = money in  (direction='credit'; determined by direction, not this column)
  --   Investments = debits into assets (kind='investment')  — money moved, not consumed
  --   Expenses    = every other debit (kind='expense')       — actual consumption
  -- 'transfer' is the excluded bucket: own-account movement that is neither spend nor income
  -- (mirrors transactions.internal_transfer — see D-002/§6.6). Never appears in a section total.
  kind       TEXT NOT NULL DEFAULT 'expense'  -- 'expense' | 'investment' | 'transfer'
);

CREATE TABLE IF NOT EXISTS transactions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id        TEXT REFERENCES raw_emails(id),
  account         TEXT,                    -- bank/instrument label, e.g. 'hdfc-cc'
  amount_paise    INTEGER NOT NULL,
  currency        TEXT NOT NULL DEFAULT 'INR',
  merchant_raw    TEXT,                    -- as seen in email, e.g. 'RAZORPAY*XYZPVT'
  txn_ts          INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'provisional', -- 'provisional' (alert) | 'settled' (statement line)
  settled_id      INTEGER REFERENCES transactions(id), -- provisional -> its matched settled row
  category_id     INTEGER REFERENCES categories(id),
  confidence      REAL,                    -- LLM confidence 0..1; NULL when category_source != 'llm'
  category_source TEXT,                    -- 'llm' | 'override' | 'manual'
  needs_review    INTEGER NOT NULL DEFAULT 0,
  direction       TEXT NOT NULL DEFAULT 'debit',   -- 'debit' (spend) | 'credit' (money in)
  internal_transfer INTEGER NOT NULL DEFAULT 0,    -- 1 = matched debit<->credit across own accounts; excluded from spend
  excluded_reason TEXT                             -- NULL = not excluded; 'transfer' = user-flagged own-money movement; 'failed' = failed/reversed txn
);

-- Sticky user overrides: once set, the LLM can NEVER overrule (D-003).
CREATE TABLE IF NOT EXISTS merchant_overrides (
  merchant_norm TEXT PRIMARY KEY,          -- normalized merchant string (see normalize.js)
  category_id   INTEGER NOT NULL REFERENCES categories(id)
);

-- Encrypted secrets: OAuth refresh token, per-bank statement PDF passwords.
-- Values are AES-256-GCM encrypted with key from EXPENSE_KEY env var. Never store plaintext.
CREATE TABLE IF NOT EXISTS secrets (
  name      TEXT PRIMARY KEY,              -- e.g. 'gmail_refresh_token', 'stmt_pw:hdfc'
  value_enc BLOB NOT NULL,
  iv        BLOB NOT NULL,
  tag       BLOB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_txn_ts ON transactions(txn_ts);
CREATE INDEX IF NOT EXISTS idx_txn_status ON transactions(status);

-- Append-only correction history (TECH_SPEC §4). Never UPDATEd/DELETEd — this is the
-- retrieval/eval corpus. merchant_overrides stays the O(1) hot path; this logs every event.
CREATE TABLE IF NOT EXISTS override_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  txn_id        INTEGER REFERENCES transactions(id),
  merchant_raw  TEXT NOT NULL,
  merchant_norm TEXT NOT NULL,
  amount_paise  INTEGER NOT NULL,
  account       TEXT,
  old_category_id INTEGER REFERENCES categories(id),
  new_category_id INTEGER NOT NULL REFERENCES categories(id),
  source_page   TEXT NOT NULL,
  ts            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_override_events_merchant ON override_events(merchant_norm);
CREATE INDEX IF NOT EXISTS idx_override_events_ts ON override_events(ts);
