// In-memory DB per test, loaded from schema.sql (single source of schema truth).
import { openDb } from '../../src/db.js';

export function testDb() {
  return openDb(':memory:');
}
