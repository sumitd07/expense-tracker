// Statement PDF -> settled transactions (the TRUTH source: conflict winner + coverage denominator, D-002).
//
// DEPENDENCY BOUNDARY (BUILD_BRIEF: the ONLY place a dep is allowed): actual PDF text
// extraction + password decryption is injected as `extractText(buffer, password)`. The
// parser below is PURE and works on already-extracted text, so it is fully unit-testable
// today WITHOUT committing to a library. Library choice (pdfjs-dist vs pdf-parse) is still
// deferred to a real statement + Sumit's sign-off — see LEARNING_LOG "PDF extraction".
//
// PDF passwords come from the encrypted secrets table ('stmt_pw:<bank>'), decrypted only in
// memory, passed here, NEVER logged. Indian statement passwords are deterministic (PAN/DOB).

import { parseAmountPaise } from '../normalize.js';
import { parseIndianDate } from './alerts.js';
import { CARD_PARSERS } from './cards.js';

export { CARD_PARSERS };

// A transaction row on a statement: a date, a description, an amount, and a debit/credit
// marker. We keep DEBITS (spend); credits (payments, refunds, cashback) are not spend and
// would corrupt the coverage denominator.
const DATE = '(\\d{1,2}[-/][A-Za-z]{3}[-/]\\d{2,4}|\\d{1,2}[-/]\\d{1,2}[-/]\\d{2,4})';
const AMOUNT = '([\\d,]+\\.\\d{2})';
const ROW = new RegExp(`^\\s*${DATE}\\s+(?:${DATE}\\s+)?(.+?)\\s+${AMOUNT}\\s*(Cr|Dr|CR|DR)?\\s*$`);

/**
 * Pure: extracted statement text -> settled Transaction[]. Skips credits.
 * @returns {{account:string, amount_paise:number, merchant_raw:string, txn_ts:number, status:'settled'}[]}
 */
export function parseStatementText(text, account) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(ROW);
    if (!m) continue;
    const marker = (m[5] || '').toLowerCase();
    if (marker === 'cr') continue; // credit — not spend
    const txn_ts = parseIndianDate(m[1]); // txn date; a posting date (m[2]) is ignored if present
    const merchant_raw = m[3].trim();
    const amount_paise = parseAmountPaise(m[4]);
    if (txn_ts && amount_paise > 0 && merchant_raw) {
      out.push({ account, amount_paise, merchant_raw, txn_ts, status: 'settled' });
    }
  }
  return out;
}

// --- Column-aware parsing (statements are tables; empty columns collapse in flat text, so
// we classify each amount as Debit vs Credit by its right-edge x against the column headers).
// rows: from pdf.js extractPdfRows — each row is [{x, w, str}] in reading order.

const isAmount = (s) => /^\d[\d,]*\.\d{2}$/.test(s);
const rightEdge = (c) => c.x + (c.w || 0);

// Per-bank column config. Banks differ only in the debit-column label and the date format;
// the mechanics (find header, classify amounts by which column they sit under) are identical.
// Note SBI orders Credit-then-Debit, Kotak orders Withdrawal-then-Deposit — reading the real
// header x's (not a fixed order) is what makes one function serve both.
export const COLUMN_CONFIG = {
  'kotak-bank': { debitRe: /withdrawal/i, creditRe: /deposit/i, dateRe: /^\d{1,2}\s+[A-Za-z]{3}\s+\d{4}$/ },
  'sbi-savings': { debitRe: /^debit$/i, creditRe: /^credit$/i, dateRe: /^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}$/ },
  // SBM: 4-digit year REQUIRED — the Fixed Deposit table below the txn table uses 2-digit
  // years ('17-05-26') and would otherwise parse as transactions.
  'sbm-savings': { debitRe: /withdrawal/i, creditRe: /deposit/i, dateRe: /^\d{1,2}-\d{1,2}-\d{4}$/ },
};

// Extract ONE money column (debit or credit) from a columnar statement. An amount belongs to a
// column when its RIGHT EDGE is right of that column's header and at/left of the next column's
// header. Right edge, not left, because amounts are right-aligned (a bigger number grows
// leftward while its right edge stays put). `colRe` picks the column; `direction` labels output.
function parseColumn(rows, { account, colRe, dateRe, direction }) {
  const isHeader = (r) => r.some((c) => colRe.test(c.str)) && r.some((c) => /balance/i.test(c.str)) && r.length >= 4;
  const hi = rows.findIndex(isHeader);
  if (hi < 0) return [];

  const header = [...rows[hi]].sort((a, b) => a.x - b.x);
  const colX = header.find((c) => colRe.test(c.str)).x;
  const nextCol = header.find((c) => c.x > colX); // header immediately right of this column
  const nextX = nextCol ? nextCol.x : Infinity;

  // A narration-only row: description text that rendered on its own line (no date, no
  // amounts, everything left of the money columns). SBI puts long narrations on such a row
  // ABOVE the date+amounts row, with a second overflow line BELOW it — same-row extraction
  // sees nothing and used to fall back to '<account> txn', losing the merchant entirely.
  const isNarrationOnly = (cells) =>
    cells.length > 0 &&
    cells.every((c) => !isAmount(c.str) && !dateRe.test(c.str) && c.x < colX) &&
    cells.some((c) => /[A-Za-z]/.test(c.str));
  const rowText = (cells) => cells.map((c) => c.str).join(' ').trim();
  // A txn row (any direction) with no inline narration of its own — the row above it is
  // that txn's wrapped line 1, not the previous txn's overflow.
  const isBareTxnRow = (cells) =>
    !!cells &&
    cells.some((c) => dateRe.test(c.str) && c.x < colX) &&
    cells.some((c) => isAmount(c.str)) &&
    !cells.some((c) => c.x < colX && !dateRe.test(c.str) && !isAmount(c.str) && /[A-Za-z]/.test(c.str));

  const out = [];
  for (let i = hi + 1; i < rows.length; i++) {
    const cells = rows[i];
    if (isHeader(cells)) continue; // repeated header on a later page
    const dateCell = cells.find((c) => dateRe.test(c.str) && c.x < colX);
    if (!dateCell) continue;
    const txn_ts = parseIndianDate(dateCell.str);
    if (!txn_ts) continue;

    const amt = cells.find((c) => isAmount(c.str) && rightEdge(c) > colX && rightEdge(c) <= nextX);
    if (!amt) continue; // amount is in another column (or none) — not this direction
    const amount_paise = parseAmountPaise(amt.str);
    if (!(amount_paise > 0)) continue;

    let merchant_raw = cells
      .filter((c) => c !== dateCell && c.x < amt.x && /[A-Za-z]/.test(c.str) && !isAmount(c.str))
      .map((c) => c.str).join(' ').trim();
    if (!merchant_raw && i - 1 > hi && isNarrationOnly(rows[i - 1])) {
      // Wrapped narration: line 1 sits above this row; take the overflow line below only
      // when line 1 was found (it never appears alone) and it isn't the next txn's line 1 —
      // i.e. the row after it is not itself a merchant-less txn row waiting for that line.
      merchant_raw = rowText(rows[i - 1]);
      if (i + 1 < rows.length && isNarrationOnly(rows[i + 1]) && !isBareTxnRow(rows[i + 2])) {
        merchant_raw += ' ' + rowText(rows[i + 1]);
      }
    }
    merchant_raw = merchant_raw || `${account} txn`;
    out.push({ account, amount_paise, merchant_raw, txn_ts, status: 'settled', direction });
  }
  return out;
}

// Debits (spend). A debit is an amount sitting in the debit column.
export const parseColumnarStatement = (rows, { account, debitRe, dateRe }) =>
  parseColumn(rows, { account, colRe: debitRe, dateRe, direction: 'debit' });
// Credits (money in) — needed to detect internal transfers between own accounts.
export const parseColumnarCredits = (rows, { account, creditRe, dateRe }) =>
  parseColumn(rows, { account, colRe: creditRe, dateRe, direction: 'credit' });

// Completeness guardrail: the Balance column only drops on debits, so the sum of every
// balance-decrease equals the statement's own implied debit total. Compare it to what the
// parser captured — a mismatch means a format quirk made us drop/misparse rows (protects the
// coverage metric before we trust the numbers). Returns implied debit paise, or null if the
// statement has no header/opening balance to anchor on.
export function impliedDebitsFromBalance(rows, { debitRe, dateRe }) {
  const isHeader = (r) => r.some((c) => debitRe.test(c.str)) && r.some((c) => /balance/i.test(c.str)) && r.length >= 4;
  const hi = rows.findIndex(isHeader);
  if (hi < 0) return null;
  const balances = [];
  for (let i = hi + 1; i < rows.length; i++) {
    if (isHeader(rows[i])) continue;
    if (!rows[i].some((c) => dateRe.test(c.str))) continue;
    const amts = rows[i].filter((c) => isAmount(c.str)).sort((a, b) => rightEdge(a) - rightEdge(b));
    if (amts.length) balances.push(parseAmountPaise(amts[amts.length - 1].str)); // Balance = last column
  }
  const openRow = rows.find((r) => /opening balance/i.test(r.map((c) => c.str).join(' ')));
  const openAmt = openRow?.filter((c) => isAmount(c.str)).map((c) => parseAmountPaise(c.str)).pop();
  const seq = openAmt != null ? [openAmt, ...balances] : balances;
  let decreases = 0;
  for (let i = 1; i < seq.length; i++) { const d = seq[i - 1] - seq[i]; if (d > 0) decreases += d; }
  return decreases;
}

export const parseKotakStatement = (rows, account = 'kotak-bank') =>
  parseColumnarStatement(rows, { account, ...COLUMN_CONFIG['kotak-bank'] });
export const parseSbiStatement = (rows, account = 'sbi-savings') =>
  parseColumnarStatement(rows, { account, ...COLUMN_CONFIG['sbi-savings'] });

// Dispatch by account: card statements via their dedicated parsers, bank statements via
// the column parser, else the flat-text parser.
export function parseStatementRows(rows, account) {
  if (CARD_PARSERS[account]) return CARD_PARSERS[account].parse(rows, account).filter((t) => t.direction === 'debit');
  if (COLUMN_CONFIG[account]) return parseColumnarStatement(rows, { account, ...COLUMN_CONFIG[account] });
  const text = rows.map((r) => r.map((c) => c.str).join(' ')).join('\n');
  return parseStatementText(text, account);
}

// Credits (money in) — card payments/refunds + column-aware banks; feeds internal-transfer
// matching so card bill payments net out against card purchases instead of double-counting.
export function parseStatementCredits(rows, account) {
  if (CARD_PARSERS[account]) return CARD_PARSERS[account].parse(rows, account).filter((t) => t.direction === 'credit');
  if (COLUMN_CONFIG[account]) return parseColumnarCredits(rows, { account, ...COLUMN_CONFIG[account] });
  return [];
}

// The account a statement belongs to, as a stable per-account id (bank + last 4 digits), so
// multiple accounts at the same bank are distinguished (a transfer between them needs them to
// be different accounts). Falls back to the source's default label when no number is found.
export function extractAccountId(rows, bank, fallback) {
  const text = rows.map((r) => r.map((c) => c.str).join(' ')).join('\n');
  if (bank === 'kotak-bank') {
    // Kotak prints the FULL account number ("Account No. 9990001234"). Key by last 4.
    const m = text.match(/Account\s*No\.?\s*[X*x]*(\d{4,})/i);
    if (m) return `kotak-${m[1].slice(-4)}`;
  }
  // Single-account banks keep their stable default label.
  return fallback;
}

/**
 * The impure entry point wired by the ingest pipeline. `extractText` is injected so this
 * module stays dependency-free until the library is chosen.
 * @param {Buffer} buffer            raw PDF bytes
 * @param {string} account           bank/instrument label
 * @param {string|null} password     decrypted statement password (from secrets)
 * @param {(buf:Buffer, pw:string|null)=>Promise<string>} extractText  PDF -> text
 */
export async function parseStatement({ buffer, account, password = null, extractText }) {
  if (typeof extractText !== 'function') {
    throw new Error('parseStatement: no PDF extractText injected (dependency not yet chosen — see LEARNING_LOG)');
  }
  const text = await extractText(buffer, password);
  return parseStatementText(text, account);
}
