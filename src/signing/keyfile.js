// Agent key loading — the private key is read from a file (mode 600)
// and never logged, never committed, never sent anywhere except as a
// signing key inside the Signing Service process. The key file contains
// exactly 64 hex characters (optionally with a 0x prefix) — a raw EVM
// private key, no DER, no passphrase, no JSON keystore.
//
// Validation is ECDSA-first: the key must parse as a 64-hex private key
// and its derived address must equal the agent address in config. A key
// that parses as something else is refused, not reinterpreted.

import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { AGENT_ADDRESS } from '../config.js';

export function loadAgentKey(keyPath) {
  let raw;
  try {
    raw = readFileSync(keyPath, 'utf8').trim();
  } catch (err) {
    throw new Error(`agent key file not found: ${keyPath} (${err.code})`);
  }
  const hex = raw.startsWith('0x') ? raw.slice(2) : raw;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      `agent key file ${keyPath} is not a 64-hex EVM private key (got ${raw.length} chars)`,
    );
  }
  const wallet = new ethers.Wallet('0x' + hex);
  if (wallet.address.toLowerCase() !== AGENT_ADDRESS.toLowerCase()) {
    throw new Error(
      `agent key in ${keyPath} derives ${wallet.address}, expected agent address ${AGENT_ADDRESS} — refusing to sign with the wrong key`,
    );
  }
  return { privateKey: '0x' + hex, address: wallet.address };
}
