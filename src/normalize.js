// PURE. No I/O. The ingestion-adapter contract lives here (BUILD_BRIEF: adapter boundary).
// Every source (gmail-api, forward, mbox) must produce a RawEmail via makeRawEmail().
// Downstream code never knows which source produced it. That boundary IS the product strategy.

/** @typedef {{id:string, source:string, from_addr:string, subject:string, received_ts:number, kind:string, body_text:string}} RawEmail */

const KINDS = ['alert', 'statement', 'receipt', 'unknown'];
const SOURCES = ['gmail-api', 'forward', 'mbox'];

export function makeRawEmail({ id, source, from_addr, subject = '', received_ts, kind = 'unknown', body_text = '' }) {
  if (!id || typeof id !== 'string') throw new Error('RawEmail: id required');
  if (!SOURCES.includes(source)) throw new Error(`RawEmail: bad source ${source}`);
  if (!from_addr) throw new Error('RawEmail: from_addr required');
  if (!Number.isInteger(received_ts)) throw new Error('RawEmail: received_ts must be unix seconds (integer)');
  if (!KINDS.includes(kind)) throw new Error(`RawEmail: bad kind ${kind}`);
  return { id, source, from_addr, subject, received_ts, kind, body_text };
}

// Monthly statement PDFs are the TRUTH source and the priority path (D-002 + Sumit's call
// 2026-07-08: statements contain the full preceding month; alerts are optional garnish).
// Each source maps a bank's statement email -> the account label and the encrypted-password
// key ('stmt_pw:<bank>') the ingester uses to decrypt the attached PDF.
// Senders/subjects confirmed from Sumit's real Gmail (SBI Card, SBI a/c, Kotak, SBM).
export const STATEMENT_SOURCES = [
  { bank: 'sbi-cc', account: 'sbi-cc', label: 'SBI Card',
    match: (e) => from(e).includes('statements@sbicard.com') },
  { bank: 'sbi-savings', account: 'sbi-savings', label: 'SBI Account',
    match: (e) => from(e).includes('cbssbi.cas@') || /e-account statement for your sbi account/i.test(e.subject ?? '') },
  { bank: 'kotak-bank', account: 'kotak-bank', label: 'Kotak Bank',
    match: (e) => from(e).includes('bankstatements@kotak') || /statement for kotak a\/c/i.test(e.subject ?? '') },
  // SBM's card statements come from info@ ("Global Credit Card monthly e-Statement"), NOT
  // estatements@ — that address sends the savings-account e-statement, a different document
  // with (likely) a different password. The user's stored 'stmt_pw:sbm-bank' is the CARD
  // password (dashboard row), so the card keeps that key; savings gets its own.
  { bank: 'sbm-bank', account: 'sbm-card', label: 'SBM / Niyo Card',
    match: (e) => from(e).includes('info@sbmbank') && /global credit card.*e-statement/i.test(e.subject ?? '') },
  { bank: 'sbm-savings', account: 'sbm-savings', label: 'SBM Savings',
    match: (e) => from(e).includes('estatements@sbmbank') || /sbm bank e-statement/i.test(e.subject ?? '') },
];

// Transaction alerts (provisional real-time feed). Kept minimal — statements are canonical.
export const ALERT_RULES = [
  { match: (e) => from(e).includes('onlinesbicard@sbicard.com') },
  { match: (e) => from(e).includes('bankalerts@kotak.com') },
  { match: (e) => from(e).includes('@alerts.sbi.co.in') },
];

const from = (e) => (e.from_addr ?? '').toLowerCase();

// The statement source (bank/account/password-key) for an email, or null.
export function statementSource(email) {
  return STATEMENT_SOURCES.find((s) => s.match(email)) ?? null;
}

export function classify(email) {
  if (statementSource(email)) return 'statement';
  if (ALERT_RULES.some((r) => r.match(email))) return 'alert';
  return 'unknown';
}

// Distinct list of banks that email statements — drives the password-entry UI.
export const STATEMENT_BANKS = STATEMENT_SOURCES.map((s) => ({ bank: s.bank, label: s.label }));

// Normalize merchant strings for override lookups: uppercase, strip payment-gateway
// prefixes and non-alphanumerics. 'Razorpay*Xyz Pvt-Ltd' -> 'XYZPVTLTD'
export function normMerchant(raw) {
  if (!raw) return '';
  return raw
    .toUpperCase()
    .replace(/^(RAZORPAY|PAYTM|PAYU|BILLDESK|CCAVENUE|UPI|POS)[\s*\-:]*/i, '')
    .replace(/[^A-Z0-9]/g, '');
}

// A human-readable merchant label for the UI (merchant list, ledger). Bank narrations are noisy
// ('CAS*Swiggy Bengaluru IND', 'PCD/3633/HUNGER INC', 'UPI/DESAI LIQUOR A/YESB/…'); this strips
// gateway/rail prefixes, trailing reference/location noise, and title-cases what's left. Best-effort
// display only — grouping/identity still uses normMerchant(); amounts are never touched.
export function merchantLabel(raw) {
  if (!raw || /^null$/i.test(String(raw).trim())) return 'Unknown'; // some statement lines carry a literal "NULL"
  let s = String(raw)
    .replace(/^(UPI|NEFT|IMPS|RTGS|POS|PCD|CAS|IFT|ACH|VISA|MPS|ATOM|BIL)[\s/*\-:]+/i, '')
    .replace(/^\d{3,}[\s/*\-:]+/, '')                 // leading terminal/ref ids ('3633/…')
    .split(/[\/*]/)[0]                                // first segment before a / or *
    .replace(/\b(BENGALURU|BANGALORE|MUMBAI|DELHI|GURGAON|NOIDA|PUNE|CHENNAI|HYDERABAD|IND|MAH|KA|IN)\b/gi, '')
    .replace(/\b[A-Z0-9]{10,}\b/g, '')                // long all-caps reference tokens
    .replace(/[\-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length < 2) return String(raw).slice(0, 28); // fall back to the raw if we stripped too much
  if (s.length > 32) {
    // Cut at the last space at-or-before 32 so we don't chop a word in half; if there's no
    // space that early (one long token), fall back to a hard cut.
    const cut = s.slice(0, 32);
    const lastSpace = cut.lastIndexOf(' ');
    s = (lastSpace > 0 ? cut.slice(0, lastSpace) : cut) + '…';
  }
  // Title-case, preserving short acronyms.
  return s.split(' ').map((w) => (w.length <= 3 && w === w.toUpperCase() ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(' ');
}

// Money: parse '₹1,234.56' / 'INR 1234.56' / 'Rs.1234' -> integer paise.
export function parseAmountPaise(s) {
  const m = String(s).replace(/[,\s]/g, '').match(/(?:₹|INR|RS\.?)?(\d+)(?:\.(\d{1,2}))?/i);
  if (!m) return null;
  const paise = (m[2] ?? '0').padEnd(2, '0');
  return Number(m[1]) * 100 + Number(paise);
}
