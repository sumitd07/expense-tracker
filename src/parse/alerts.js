// PURE. Bank transaction-alert email -> provisional transaction. No I/O.
// One entry per bank format in PATTERNS; parsing failures return null (never throw) —
// unparseable alerts land in the review queue, they don't crash ingestion.
//
// These patterns are a STARTING SET drawn from common Indian bank alert layouts. Bank
// formats are messy and change (LEARNING_LOG: "parsing is where reality diverges") — grab
// real samples from Sumit's banks, add a fixture to alerts.test.js, THEN adjust the regex.
// A pattern only wins if it yields amount > 0, so a loose regex can't fabricate a txn.

import { parseAmountPaise } from '../normalize.js';

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// India is UTC+5:30. Alerts rarely carry a time; we anchor to local midnight of the stated
// date. The reconciler's ±3-day window absorbs the resulting coarseness.
const IST_OFFSET_S = 5.5 * 3600;

// Accepts dd-mm-yyyy, dd/mm/yy, dd-Mon-yyyy, dd Mon yy (the forms Indian banks actually use).
export function parseIndianDate(s) {
  if (!s) return null;
  const t = s.trim();
  let m = t.match(/^(\d{1,2})[-/\s]([A-Za-z]{3})[A-Za-z]*[-/\s](\d{2,4})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon === undefined) return null;
    return toTs(Number(m[1]), mon, m[3]);
  }
  m = t.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
  if (m) return toTs(Number(m[1]), Number(m[2]) - 1, m[3]);
  return null;
}

function toTs(day, monthIdx, yearRaw) {
  let year = Number(yearRaw);
  if (year < 100) year += 2000;
  if (!(day >= 1 && day <= 31) || monthIdx < 0 || monthIdx > 11) return null;
  return Math.floor(Date.UTC(year, monthIdx, day) / 1000) - IST_OFFSET_S;
}

const dateGroup = '(\\d{1,2}[-/\\s][A-Za-z]{3}[-/\\s]\\d{2,4}|\\d{1,2}[-/]\\d{1,2}[-/]\\d{2,4})';

export const PATTERNS = [
  // HDFC credit card: "Rs.1234.56 spent on HDFC Bank Card 1234 at MERCHANT on 07-07-2026..."
  {
    account: 'hdfc-cc',
    match: new RegExp(`Rs\\.?\\s?([\\d,]+(?:\\.\\d{1,2})?)\\s+spent\\s+on\\s+HDFC[^]*?Card\\s+\\w*\\d+\\s+at\\s+(.+?)\\s+on\\s+${dateGroup}`, 'is'),
    extract: (m) => ({ amount_paise: parseAmountPaise(m[1]), merchant_raw: m[2].trim(), txn_ts: parseIndianDate(m[3]) }),
  },
  // HDFC account debit: "Rs.500.00 debited from a/c XX1234 on 07-07-26 to MERCHANT"
  {
    account: 'hdfc-bank',
    match: new RegExp(`Rs\\.?\\s?([\\d,]+(?:\\.\\d{1,2})?)\\s+debited\\s+from\\s+a/c[^]*?on\\s+${dateGroup}\\s+to\\s+(.+?)(?:\\.|\\n|$)`, 'is'),
    groups: { amount: 1, date: 2, merchant: 3 },
  },
  // ICICI card: "INR 1,234.00 spent on ICICI Bank Card XX1234 on 07-Jul-26 at MERCHANT."
  {
    account: 'icici-cc',
    match: new RegExp(`INR\\s+([\\d,]+(?:\\.\\d{1,2})?)\\s+spent\\s+(?:using|on)\\s+ICICI[^]*?Card\\s+\\w*\\d+\\s+on\\s+${dateGroup}\\s+at\\s+(.+?)(?:\\.|\\n|$)`, 'is'),
    groups: { amount: 1, date: 2, merchant: 3 },
  },
  // SBI card: "Rs.500.00 spent on your SBI Credit Card ending 1234 at MERCHANT on 07/07/26"
  {
    account: 'sbi-cc',
    match: new RegExp(`Rs\\.?\\s?([\\d,]+(?:\\.\\d{1,2})?)\\s+spent\\s+on\\s+your\\s+SBI[^]*?at\\s+(.+?)\\s+on\\s+${dateGroup}`, 'is'),
    groups: { amount: 1, merchant: 2, date: 3 },
  },
  // Axis: "Spent Card no. XX1234 INR 1234.00 07-07-2026 MERCHANT Avl Lmt..."
  {
    account: 'axis-cc',
    match: new RegExp(`Spent\\s+Card\\s+no\\.?\\s+\\w*\\d+\\s+INR\\s+([\\d,]+(?:\\.\\d{1,2})?)\\s+${dateGroup}\\s+(.+?)\\s+(?:Avl|Available|$)`, 'is'),
    groups: { amount: 1, date: 2, merchant: 3 },
  },
  // Generic UPI debit fallback: "Rs.200 debited ... UPI ... to MERCHANT on 07-07-2026"
  {
    account: 'upi',
    match: new RegExp(`Rs\\.?\\s?([\\d,]+(?:\\.\\d{1,2})?)\\s+debited[^]*?UPI[^]*?(?:to|;)\\s*(.+?)\\s+on\\s+${dateGroup}`, 'is'),
    groups: { amount: 1, merchant: 2, date: 3 },
  },
];

/** @returns {{account:string, amount_paise:number, merchant_raw:string, txn_ts:number}|null} */
export function parseAlert(rawEmail) {
  const body = rawEmail?.body_text ?? '';
  for (const p of PATTERNS) {
    const m = body.match(p.match);
    if (!m) continue;
    const g = p.groups ?? { amount: 1, merchant: 2, date: 3 };
    const t = {
      amount_paise: parseAmountPaise(m[g.amount]),
      merchant_raw: (m[g.merchant] ?? '').trim(),
      txn_ts: parseIndianDate(m[g.date]),
    };
    if (t.amount_paise > 0 && t.txn_ts && t.merchant_raw) {
      return { account: p.account, ...t };
    }
  }
  return null;
}
