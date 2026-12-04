// Server-side Offer/Purchase store — the seller's own record of what it
// offered, at what price, and whether it was paid.
//
// This is the trust root for settlement price integrity. The buyer NEVER
// sets the price: /pay and /settle both read the price from THIS store,
// never from a request body. A buyer that lowers `priceUsdc` in a /settle
// request, or that swaps the purchaseId, gets the seller's stored price
// and the seller's stored goods — the request's price is ignored.
//
// Lifecycle of a purchase:
//   open      — offer created by /offer, not yet paid. Expires after TTL.
//   settling  — a /settle claim is in flight (on-chain verification running).
//               At most ONE settle can be in flight per purchase, and at
//               most ONE claim can hold a given paymentTxHash (see below).
//   settled   — verified on-chain, goods released. Terminal. The tx hash
//               is permanently bound to this purchaseId.
//
// Concurrent replay: claimPayment() is fully synchronous — it checks and
// records the claim in one block with no await in between, so two
// concurrent /settle requests for the same paymentTxHash cannot both
// pass (Node runs synchronous code to completion before switching
// requests). The claim is released if on-chain verification fails, so a
// transient failure does not burn the tx hash; only a successful settle
// binds it permanently. The store is in-memory for the life of the
// process; a restart clears it (a production seller would persist it —
// see README).

import { randomBytes } from 'node:crypto';

export const DEFAULT_OFFER_TTL_MS = 15 * 60 * 1000; // 15 minutes

function txKey(txHash) {
  return String(txHash).toLowerCase();
}

export function createOfferStore({ nowFn = () => Date.now(), ttlMs = DEFAULT_OFFER_TTL_MS } = {}) {
  // purchaseId -> offer record.
  const offers = new Map();
  // paymentTxHash (lowercase) -> { purchaseId, blockNumber } for settled payments.
  const settledPayments = new Map();
  // paymentTxHash (lowercase) -> purchaseId for claims in flight.
  const pendingClaims = new Map();

  function createOffer({ sellerId, sellerWallet, goodsType, goodsDate, goodsDescription, priceUsdc }) {
    const purchaseId = `p-${randomBytes(8).toString('hex')}`;
    const now = nowFn();
    const offer = {
      purchaseId,
      sellerId,
      sellerWallet,
      goodsType,
      goodsDate,
      goodsDescription,
      priceUsdc,
      createdAt: now,
      expiresAt: now + ttlMs,
      status: 'open',
      paymentTxHash: null,
      blockNumber: null,
    };
    offers.set(purchaseId, offer);
    return offer;
  }

  function getOffer(purchaseId) {
    return offers.get(purchaseId) || null;
  }

  function isExpired(offer) {
    return nowFn() > offer.expiresAt;
  }

  // Atomically claim a payment for a purchase. Synchronous — no await
  // between the checks and the record, so concurrent callers cannot both
  // succeed. Returns { ok: true, offer } or { ok: false, reason }.
  // Reasons: OFFER_NOT_FOUND | OFFER_EXPIRED | ALREADY_SETTLED |
  // SETTLE_IN_PROGRESS | PAYMENT_ALREADY_USED.
  function claimPayment(purchaseId, paymentTxHash) {
    const key = txKey(paymentTxHash);
    const offer = offers.get(purchaseId);
    if (!offer) return { ok: false, reason: 'OFFER_NOT_FOUND' };
    if (offer.status === 'settled') return { ok: false, reason: 'ALREADY_SETTLED' };
    if (offer.status === 'settling') return { ok: false, reason: 'SETTLE_IN_PROGRESS' };
    if (isExpired(offer)) return { ok: false, reason: 'OFFER_EXPIRED' };
    if (settledPayments.has(key)) {
      return { ok: false, reason: 'PAYMENT_ALREADY_USED', settledPurchaseId: settledPayments.get(key).purchaseId };
    }
    if (pendingClaims.has(key)) return { ok: false, reason: 'PAYMENT_ALREADY_USED' };
    pendingClaims.set(key, purchaseId);
    offer.status = 'settling';
    return { ok: true, offer };
  }

  // Release a claim (verification failed). The tx hash becomes usable
  // again and the purchase goes back to open — a transient failure must
  // not burn a legitimate payment.
  function releaseClaim(purchaseId, paymentTxHash) {
    const key = txKey(paymentTxHash);
    if (pendingClaims.get(key) === purchaseId) pendingClaims.delete(key);
    const offer = offers.get(purchaseId);
    if (offer && offer.status === 'settling') offer.status = 'open';
  }

  // Bind the payment to the purchase permanently. Call only after the
  // on-chain verification passed.
  function markSettled(purchaseId, paymentTxHash, blockNumber) {
    const key = txKey(paymentTxHash);
    pendingClaims.delete(key);
    const offer = offers.get(purchaseId);
    offer.status = 'settled';
    offer.paymentTxHash = paymentTxHash;
    offer.blockNumber = blockNumber;
    settledPayments.set(key, { purchaseId, blockNumber });
    return offer;
  }

  function isPaymentUsed(paymentTxHash) {
    return settledPayments.has(txKey(paymentTxHash));
  }

  return { createOffer, getOffer, isExpired, claimPayment, releaseClaim, markSettled, isPaymentUsed };
}
