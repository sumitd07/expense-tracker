// PDF text extraction — the ONE dependency (D-004: pdfjs-dist, pure JS, no native build).
// This is the impure extractor injected into parse/statement.js's parseStatement(). It
// decrypts password-protected statements and reconstructs text lines so the pure
// parseStatementText() has date/description/amount columns to match.
//
// SECURITY: the password is used only to open the document, never logged and never returned.
// Wrong/missing password throws a typed, password-free error the UI can act on.

import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

export class StatementPasswordError extends Error {
  constructor(kind) {
    super(kind === 'incorrect' ? 'Statement password is incorrect' : 'Statement password is required');
    this.name = 'StatementPasswordError';
    this.kind = kind; // 'needed' | 'incorrect'
  }
}

async function openPdf(buffer, password) {
  try {
    return await pdfjs.getDocument({
      data: new Uint8Array(buffer),
      password: password ?? undefined,
      isEvalSupported: false, // don't eval font programs — defense in depth on untrusted PDFs
      useSystemFonts: false,
    }).promise;
  } catch (err) {
    if (err?.name === 'PasswordException') {
      // code 1 = need password, 2 = incorrect (pdfjs PasswordResponses)
      throw new StatementPasswordError(err.code === 2 ? 'incorrect' : 'needed');
    }
    throw new Error(`PDF parse failed: ${err?.name ?? 'unknown'}`); // no body/password in message
  }
}

// pdfjs -> rows WITH x-positions preserved. Each row is an array of {x, str} cells, in
// reading order (top-to-bottom, left-to-right). Column-aware parsers need x to tell which
// column (Debit vs Credit) an amount sits in — text alone loses that when a column is empty.
export async function extractPdfRows(buffer, password = null) {
  const doc = await openPdf(buffer, password);
  const rows = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const byY = new Map();
    for (const it of content.items) {
      if (!it.str || !it.str.trim()) continue;
      const y = Math.round(it.transform[5]);
      if (!byY.has(y)) byY.set(y, []);
      // x = left edge; width lets column-aware parsers use the right edge (amounts are
      // right-aligned within their column, so the right edge is the stable column signal).
      byY.get(y).push({ x: it.transform[4], w: it.width ?? 0, str: it.str.trim() });
    }
    for (const [, cells] of [...byY.entries()].sort((a, b) => b[0] - a[0])) {
      rows.push(cells.sort((a, b) => a.x - b.x));
    }
  }
  await doc.cleanup();
  return rows;
}

// Plain text (line per row) — derived from the same row model. Kept for parsers/tests that
// don't need columns and for the discovery probes.
export async function extractPdfText(buffer, password = null) {
  const rows = await extractPdfRows(buffer, password);
  return rows.map((cells) => cells.map((c) => c.str).join(' ').replace(/\s+/g, ' ').trim()).join('\n');
}
