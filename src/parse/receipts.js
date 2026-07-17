// PURE. Merchant receipt email -> enrichment record (itemization + category hints).
// Receipts are the LOWEST-priority source (D-002): they enrich matched transactions,
// they never create settled ones. Unmatched receipts are informational, not spend.
//
// TODO(build-session, buffer block): start with 2-3 high-volume merchants (e.g. Amazon,
// Swiggy/Zomato). This is deliberately last — the dashboard works without it.

/** @returns {{merchant_raw:string, amount_paise:number, txn_ts:number, items:string[]}|null} */
export function parseReceipt(rawEmail) {
  return null; // no-op until buffer block
}
