// HMAC helpers — the Signing Service and the Agent Loop share a secret
// (generated once by scripts/setup.sh, stored mode 600). Every
// authorization is an HMAC over the canonical operation, so a tampered
// request is detected before any signing happens. The secret is never
// logged and never leaves the box.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';

export function loadHmacSecret(secretPath) {
  if (!existsSync(secretPath)) {
    throw new Error(`HMAC secret file not found: ${secretPath} (run scripts/setup.sh)`);
  }
  const secret = readFileSync(secretPath, 'utf8').trim();
  if (secret.length < 32) {
    throw new Error(`HMAC secret in ${secretPath} is too short (need >= 32 chars)`);
  }
  return secret;
}

export function hmac(secret, message) {
  return createHmac('sha256', secret).update(message).digest('hex');
}

export function verifyHmac(secret, message, expectedHex) {
  const actual = hmac(secret, message);
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
