// Decision log — every decision the agent makes, good or bad, is written
// here (JSON lines). This is the audit trail: what was offered, what the
// Policy Engine decided, and what happened on-chain (swap tx + payment tx
// + explorer links). A decision with no log entry did not happen.

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = process.env.BILLSETTLE_UNISWAP_DATA_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data');
const LOG_FILE = join(DATA_DIR, 'decisions.jsonl');

export function appendDecision(entry) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    appendFileSync(LOG_FILE, JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\n');
  } catch {
    // Logging must never break a purchase decision.
  }
}
