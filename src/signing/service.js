// Signing Service — the key lives here and nowhere else.
//
// The Agent Loop never touches the private key. To move money it must:
//   1. Ask this service for an authorization (issueAuthorization): the
//      service checks the Policy Engine's verdict, binds the EXACT
//      operation (kind + purchase + transaction + amounts) into an HMAC,
//      and returns a one-time authId valid for 5 minutes.
//   2. Ask this service to sign (sign): the service re-checks the auth
//      (exists, not expired, not used, HMAC matches, operation identical
//      to the authorized one, decision was APPROVE), then executes the
//      transaction exactly once and returns the receipt.
//   3. Confirm (confirm): the loop marks the auth executed after it has
//      verified the receipt on-chain. An unconfirmed auth expires; a
//      confirmed auth can never be re-signed.
//
// Tamper cases the service must refuse (all covered by tests):
//   - a changed tx (different to/data/value) than the authorized one
//   - a changed amount (swap output or payment amount)
//   - a REJECT or NEEDS_APPROVAL decision (only APPROVE can be signed)
//   - a replayed authId, an expired auth, a forged HMAC
//   - a swap whose destination is not the Universal Router
//   - a payment whose token is not USDC on Sepolia
//
// The service itself never decides policy — it only enforces that the
// operation it executes is exactly the one the Policy Engine approved.

import { randomBytes } from 'node:crypto';
import { UNIVERSAL_ROUTER_ADDRESS, USDC_ADDRESS } from '../config.js';
import { hmac } from './hmac.js';

const AUTH_TTL_MS = 5 * 60 * 1000; // 5 minutes, matching the decision freshness rule

export function createSigningService({ hmacSecret, send }) {
  const auths = new Map(); // authId -> { purchase, decision, operation, hmac, expiresAt, used, executed }

  // Canonical form of an operation — the HMAC covers exactly this, so any
  // change to any field invalidates the authorization.
  function canonicalOperation(operation) {
    const base = {
      kind: operation.kind,
      purchaseId: operation.purchaseId,
      tx: {
        to: String(operation.tx.to).toLowerCase(),
        data: String(operation.tx.data).toLowerCase(),
        value: String(operation.tx.value ?? '0'),
      },
    };
    if (operation.kind === 'swap') {
      base.quoteId = operation.quoteId ?? null;
      base.amountOutUsdc = operation.amountOutUsdc;
      base.amountInEth = operation.amountInEth;
    } else if (operation.kind === 'payment') {
      base.sellerWallet = String(operation.sellerWallet).toLowerCase();
      base.amountUsdc = operation.amountUsdc;
    }
    return JSON.stringify(base);
  }

  function validateOperation(operation) {
    if (!operation || !operation.tx || !operation.tx.to || !operation.tx.data) {
      return { ok: false, reason: 'INVALID_OPERATION', detail: 'operation needs tx.to + tx.data' };
    }
    if (operation.kind === 'swap') {
      if (String(operation.tx.to).toLowerCase() !== UNIVERSAL_ROUTER_ADDRESS.toLowerCase()) {
        return { ok: false, reason: 'BAD_ROUTER', detail: `swap destination ${operation.tx.to} is not the Universal Router` };
      }
      if (typeof operation.amountOutUsdc !== 'number' || !(operation.amountOutUsdc > 0)) {
        return { ok: false, reason: 'INVALID_OPERATION', detail: 'swap needs a positive amountOutUsdc' };
      }
    } else if (operation.kind === 'payment') {
      if (String(operation.tx.to).toLowerCase() !== USDC_ADDRESS.toLowerCase()) {
        return { ok: false, reason: 'BAD_PAYMENT_TOKEN', detail: `payment token ${operation.tx.to} is not USDC on Sepolia` };
      }
      if (String(operation.tx.value ?? '0') !== '0') {
        return { ok: false, reason: 'INVALID_OPERATION', detail: 'USDC payment must not send ETH value' };
      }
      if (typeof operation.amountUsdc !== 'number' || !(operation.amountUsdc > 0)) {
        return { ok: false, reason: 'INVALID_OPERATION', detail: 'payment needs a positive amountUsdc' };
      }
      if (!operation.sellerWallet) {
        return { ok: false, reason: 'INVALID_OPERATION', detail: 'payment needs a sellerWallet' };
      }
    } else {
      return { ok: false, reason: 'INVALID_OPERATION', detail: `unknown operation kind ${operation.kind}` };
    }
    return { ok: true };
  }

  function issueAuthorization({ purchase, decision, operation }) {
    if (decision?.verdict !== 'APPROVE') {
      return { ok: false, reason: 'NOT_APPROVED', detail: `verdict is ${decision?.verdict}, only APPROVE can be signed` };
    }
    const check = validateOperation(operation);
    if (!check.ok) return check;
    // The authorized operation must match the purchase it claims to pay for.
    if (operation.kind === 'payment' && operation.amountUsdc !== purchase.priceUsdc) {
      return { ok: false, reason: 'AMOUNT_MISMATCH', detail: `payment ${operation.amountUsdc} USDC != purchase price ${purchase.priceUsdc} USDC` };
    }
    if (operation.kind === 'swap' && operation.amountOutUsdc !== purchase.priceUsdc) {
      return { ok: false, reason: 'AMOUNT_MISMATCH', detail: `swap output ${operation.amountOutUsdc} USDC != purchase price ${purchase.priceUsdc} USDC` };
    }
    const authId = randomBytes(16).toString('hex');
    const expiresAt = Date.now() + AUTH_TTL_MS;
    const authHmac = hmac(hmacSecret, `${authId}:${canonicalOperation(operation)}`);
    auths.set(authId, {
      purchase,
      decision,
      operation,
      hmac: authHmac,
      expiresAt,
      used: false,
      executed: false,
    });
    return { ok: true, authId, expiresAt, hmac: authHmac };
  }

  async function sign({ authId, operation, hmac: providedHmac }) {
    const auth = auths.get(authId);
    if (!auth) return { ok: false, reason: 'UNKNOWN_AUTH', detail: `no authorization ${authId}` };
    if (auth.used) return { ok: false, reason: 'REPLAY', detail: `authorization ${authId} already used` };
    if (Date.now() > auth.expiresAt) return { ok: false, reason: 'EXPIRED', detail: `authorization ${authId} expired` };
    if (auth.decision?.verdict !== 'APPROVE') {
      return { ok: false, reason: 'NOT_APPROVED', detail: 'authorization was not for an APPROVE verdict' };
    }
    if (canonicalOperation(operation) !== canonicalOperation(auth.operation)) {
      return { ok: false, reason: 'OPERATION_MISMATCH', detail: 'operation differs from the authorized operation' };
    }
    const expected = hmac(hmacSecret, `${authId}:${canonicalOperation(operation)}`);
    if (providedHmac !== expected) {
      return { ok: false, reason: 'BAD_HMAC', detail: 'HMAC verification failed' };
    }
    // Mark used BEFORE sending so a concurrent retry cannot double-send.
    auth.used = true;
    let result;
    try {
      result = await send(operation);
    } catch (err) {
      // The send failed before a transaction was created (or the tx was
      // rejected). Allow a retry with a fresh authorization — the auth
      // stays used so this authId can never be replayed.
      return { ok: false, reason: 'SEND_FAILED', detail: err.message };
    }
    auth.executed = true;
    auth.result = result;
    return { ok: true, authId, ...result };
  }

  function confirm(authId) {
    const auth = auths.get(authId);
    if (!auth) return { ok: false, reason: 'UNKNOWN_AUTH', detail: `no authorization ${authId}` };
    if (!auth.executed) return { ok: false, reason: 'NOT_EXECUTED', detail: `authorization ${authId} has no executed transaction` };
    return { ok: true, authId, result: auth.result };
  }

  return { issueAuthorization, sign, confirm, _auths: auths, _canonicalOperation: canonicalOperation };
}
