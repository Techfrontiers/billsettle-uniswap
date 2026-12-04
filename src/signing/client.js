// Signing client — the Agent Loop's only way to move money. It never sees
// the private key; it asks the Signing Service (a separate process) to
// authorize, then to sign, then confirms after verifying the receipt
// on-chain. The HMAC returned by /authorize is sent back with /sign so the
// server can verify the request was not tampered with in transit.

import { SIGNING_URL } from '../config.js';

async function post(path, body) {
  const res = await fetch(`${SIGNING_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, reason: data.reason || 'SIGNING_ERROR', detail: data.detail || `HTTP ${res.status}` };
  }
  return data;
}

export async function health() {
  const res = await fetch(`${SIGNING_URL}/health`);
  return res.json();
}

export async function authorize({ purchase, decision, operation }) {
  return post('/authorize', { purchase, decision, operation });
}

// Generic sign — the server re-verifies the authorization, the HMAC and
// that the operation is identical to the authorized one before sending.
export async function sign({ authId, operation, hmac: authHmac }) {
  return post('/sign', { authId, operation, hmac: authHmac });
}

export async function signSwap({ authId, operation, hmac: authHmac }) {
  if (operation.kind !== 'swap') throw new Error('signSwap needs a swap operation');
  return sign({ authId, operation, hmac: authHmac });
}

export async function signPayment({ authId, operation, hmac: authHmac }) {
  if (operation.kind !== 'payment') throw new Error('signPayment needs a payment operation');
  return sign({ authId, operation, hmac: authHmac });
}

export async function confirm(authId) {
  return post('/confirm', { authId });
}
