// Encrypted secret storage (privacy rule #1: credentials can't be leaked).
// AES-256-GCM; key comes from EXPENSE_KEY env var (32-byte hex). Generate once:
//   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
// The key lives in the user's shell env / .env (gitignored) — NEVER in the db or code.

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { get } from './db.js';

function key() {
  const k = process.env.EXPENSE_KEY;
  if (!k || k.length !== 64) throw new Error('EXPENSE_KEY env var missing (32-byte hex)');
  return Buffer.from(k, 'hex');
}

export function setSecret(db, name, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  db.prepare('INSERT OR REPLACE INTO secrets (name, value_enc, iv, tag) VALUES (?, ?, ?, ?)').run(
    name, enc, iv, cipher.getAuthTag(),
  );
}

export function getSecret(db, name) {
  const row = get(db, 'SELECT value_enc, iv, tag FROM secrets WHERE name = ?', name);
  if (!row) return null;
  const decipher = createDecipheriv('aes-256-gcm', key(), row.iv);
  decipher.setAuthTag(row.tag);
  return Buffer.concat([decipher.update(row.value_enc), decipher.final()]).toString('utf8');
}
