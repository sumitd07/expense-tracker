// PURE. Credit-card statement parsers (SBI Card, SBM/Niyo Global Card).
//
// Card statements are NOT bank statements: there is no Balance column to anchor the
// completeness guardrail on, and debit/credit is signalled differently per issuer —
// SBI Card marks each row with a trailing C/D letter; SBM uses separate Purchase/Debit
// and Payment/Credit columns with '-' placeholders. Purchases are spend (debit);
// payments/cashback/refunds are credits — stored so bill payments from a bank account
// can be matched as internal transfers and netted out of spend.
//
// Each parser returns BOTH directions; the statement.js dispatch filters per caller.
// The guardrail equivalent of the banks' balance math is the statement's own summary
// block: captured debits must equal (purchases + fees/finance charges) and captured
// credits must equal payments/credits — verified to the paisa on real statements.

import { parseAmountPaise } from '../normalize.js';
import { parseIndianDate } from './alerts.js';

const isAmount = (s) => /^[\d,]+\.\d{2}$/.test(s);

// --- SBI Card ------------------------------------------------------------------------
// Row shape: [date] [description...] [orig-currency amount?] [INR amount] [C|D]
// Fee rows (FORGN CURR MARKUP, IGST) carry no date — they belong to the transaction
// above, so they inherit the last seen date. Rows before 'Transaction Details' are
// summary/limits noise and never match the amount+marker tail anyway; the gate is
// defense in depth.

const SBI_DATE = /^\d{1,2}\s+[A-Za-z]{3}\s+\d{2,4}$/;

export function parseSbiCardRows(rows, account = 'sbi-cc') {
  const out = [];
  let inTable = false;
  let lastTs = null;
  for (const cells of rows) {
    if (!inTable) {
      if (cells.some((c) => /transaction details/i.test(c.str))) inTable = true;
      continue;
    }
    if (cells.length < 2) continue;
    const marker = cells[cells.length - 1].str;
    const amt = cells[cells.length - 2].str;
    if (!/^[CD]$/.test(marker) || !isAmount(amt)) continue;

    const hasDate = SBI_DATE.test(cells[0].str);
    const txn_ts = hasDate ? parseIndianDate(cells[0].str) : lastTs;
    if (!txn_ts) continue;
    lastTs = txn_ts;

    const merchant_raw = cells
      .slice(hasDate ? 1 : 0, -2)
      .map((c) => c.str)
      .join(' ')
      .replace(/\s*\(Pay in EMIs\)/gi, '')
      .replace(/\s+[\d.,]+\s+[A-Z]{3}$/, '') // original foreign amount, e.g. '23.60 USD'
      .trim();

    out.push({
      account,
      amount_paise: parseAmountPaise(amt),
      merchant_raw: merchant_raw || `${account} txn`,
      txn_ts,
      status: 'settled',
      direction: marker === 'C' ? 'credit' : 'debit',
    });
  }
  return out;
}

// ACCOUNT SUMMARY row: Previous Balance | Payments/Reversals/Credits | Purchases & Other
// Debits | Fee,Taxes & Interest (in x order; Total Outstanding sits apart on the right).
// Debits in the transaction table = purchases + fees; credits = payments column.
export function sbiCardSummary(rows) {
  const hi = rows.findIndex((r) => r.some((c) => /account summary/i.test(c.str)));
  if (hi < 0) return null;
  for (let i = hi; i < Math.min(hi + 20, rows.length); i++) {
    const amts = rows[i].filter((c) => isAmount(c.str)).map((c) => parseAmountPaise(c.str));
    if (amts.length >= 4) {
      const [, credits, purchases, fees] = amts;
      return { implied_debits: purchases + fees, implied_credits: credits };
    }
  }
  return null;
}

// --- SBM / Niyo Global Card ----------------------------------------------------------
// Columnar: Date | Transaction Description/Narration | Purchase/Debit | Payment/Credit,
// with '-' in whichever amount column is empty. The 'Calculation summary' block above
// the table reuses the same column labels, so only a header row that also contains
// 'Date' (re)sets the column positions — repeated page headers keep working.

const SBM_DATE = /^\d{1,2}-[A-Za-z]{3}-\d{4}$/;

export function parseSbmCardRows(rows, account = 'sbm-card') {
  const out = [];
  let cols = null; // { debitX, creditX }
  for (const cells of rows) {
    const debitHdr = cells.find((c) => /purchase\/debit/i.test(c.str));
    const creditHdr = cells.find((c) => /payment\/credit/i.test(c.str));
    if (debitHdr && creditHdr && cells.some((c) => /^date$/i.test(c.str))) {
      cols = { debitX: debitHdr.x, creditX: creditHdr.x };
      continue;
    }
    if (!cols || !SBM_DATE.test(cells[0].str)) continue;
    const txn_ts = parseIndianDate(cells[0].str);
    if (!txn_ts) continue;

    const merchant_raw = cells
      .slice(1)
      .filter((c) => !isAmount(c.str) && c.str !== '-')
      .map((c) => c.str)
      .join(' ')
      .trim() || `${account} txn`;

    for (const c of cells.slice(1)) {
      if (!isAmount(c.str)) continue;
      const amount_paise = parseAmountPaise(c.str);
      if (!(amount_paise > 0)) continue;
      const direction = Math.abs(c.x - cols.creditX) < Math.abs(c.x - cols.debitX) ? 'credit' : 'debit';
      out.push({ account, amount_paise, merchant_raw, txn_ts, status: 'settled', direction });
    }
  }
  return out;
}

// 'Calculation summary' values row (5 amounts, in x order):
// Opening Balance | Purchase/Debits | Finance Charges | Payment/Credit | Total Amount Due.
// Finance-charge rows appear in the transaction table too, so implied debits include them.
export function sbmCardSummary(rows) {
  const hi = rows.findIndex((r) => r.some((c) => /calculation summary/i.test(c.str)));
  if (hi < 0) return null;
  for (let i = hi; i < Math.min(hi + 8, rows.length); i++) {
    const amts = rows[i].filter((c) => isAmount(c.str)).map((c) => parseAmountPaise(c.str));
    if (amts.length >= 5) {
      const [, purchases, finance, credits] = amts;
      return { implied_debits: purchases + finance, implied_credits: credits };
    }
  }
  return null;
}

// --- Dispatch table used by parse/statement.js ---------------------------------------
export const CARD_PARSERS = {
  'sbi-cc': { parse: parseSbiCardRows, summary: sbiCardSummary },
  'sbm-card': { parse: parseSbmCardRows, summary: sbmCardSummary },
};
