// Seller offer store tests — the server-side record that makes settlement
// price integrity possible. The buyer never sets the price: /pay and
// /settle read it from here. These tests pin the store's rules with an
// injected clock (no waiting, no network).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfferStore } from '../src/seller/offers.js';

const SELLER = '0xFd79634AF791054B86D30eB86c6e5DE03cE08048';
const TX1 = `0x${'aa'.repeat(32)}`;
const TX2 = `0x${'bb'.repeat(32)}`;

function makeStore(ttlMs = 1000) {
  let now = 1_000_000;
  const store = createOfferStore({ nowFn: () => now, ttlMs });
  return { store, advance: (ms) => { now += ms; } };
}

function goodOffer(overrides = {}) {
  return {
    sellerId: 'datahub',
    sellerWallet: SELLER,
    goodsType: 'gold-price-report',
    goodsDate: '2026-12-04',
    goodsDescription: 'Gold price report for 2026-12-04',
    priceUsdc: 5,
    ...overrides,
  };
}

test('createOffer issues a server-generated purchaseId and stores the price + goods + expiry', () => {
  const { store } = makeStore();
  const a = store.createOffer(goodOffer());
  const b = store.createOffer(goodOffer());
  assert.match(a.purchaseId, /^p-[0-9a-f]{16}$/);
  assert.notEqual(a.purchaseId, b.purchaseId, 'each offer gets its own id');
  assert.equal(a.priceUsdc, 5);
  assert.equal(a.goodsType, 'gold-price-report');
  assert.equal(a.status, 'open');
  assert.equal(a.expiresAt, a.createdAt + 1000);
  assert.equal(store.getOffer(a.purchaseId), a);
});

test('getOffer returns null for an id the seller never issued', () => {
  const { store } = makeStore();
  assert.equal(store.getOffer('p-does-not-exist'), null);
});

test('claimPayment refuses an offer the seller never created', () => {
  const { store } = makeStore();
  const result = store.claimPayment('p-never-created', TX1);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'OFFER_NOT_FOUND');
});

test('claimPayment refuses an expired offer', () => {
  const { store, advance } = makeStore(1000);
  const offer = store.createOffer(goodOffer());
  advance(999);
  assert.equal(store.claimPayment(offer.purchaseId, TX1).ok, true, 'usable just before expiry');
  store.releaseClaim(offer.purchaseId, TX1);
  advance(2); // now past expiresAt
  const result = store.claimPayment(offer.purchaseId, TX1);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'OFFER_EXPIRED');
});

test('claimPayment holds the purchase while a settle is in flight', () => {
  const { store } = makeStore();
  const offer = store.createOffer(goodOffer());
  const first = store.claimPayment(offer.purchaseId, TX1);
  assert.equal(first.ok, true);
  assert.equal(first.offer.status, 'settling');
  // Same purchase, different tx: a second settle cannot start while the
  // first is in flight.
  const second = store.claimPayment(offer.purchaseId, TX2);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'SETTLE_IN_PROGRESS');
});

test('claimPayment refuses a tx hash already claimed by another purchase (concurrent replay)', () => {
  const { store } = makeStore();
  const a = store.createOffer(goodOffer());
  const b = store.createOffer(goodOffer({ priceUsdc: 8 }));
  assert.equal(store.claimPayment(a.purchaseId, TX1).ok, true);
  // Two settle requests racing with the same tx hash: the second must
  // fail — claimPayment is synchronous, so the two calls model the race.
  const racing = store.claimPayment(b.purchaseId, TX1);
  assert.equal(racing.ok, false);
  assert.equal(racing.reason, 'PAYMENT_ALREADY_USED');
});

test('releaseClaim frees the tx hash and reopens the purchase after a failed verification', () => {
  const { store } = makeStore();
  const offer = store.createOffer(goodOffer());
  assert.equal(store.claimPayment(offer.purchaseId, TX1).ok, true);
  store.releaseClaim(offer.purchaseId, TX1);
  assert.equal(store.getOffer(offer.purchaseId).status, 'open');
  // The same tx hash can be claimed again (e.g. retry after an RPC hiccup).
  const retry = store.claimPayment(offer.purchaseId, TX1);
  assert.equal(retry.ok, true);
});

test('markSettled binds the tx hash to the purchase permanently', () => {
  const { store } = makeStore();
  const a = store.createOffer(goodOffer());
  const b = store.createOffer(goodOffer({ priceUsdc: 8 }));
  assert.equal(store.claimPayment(a.purchaseId, TX1).ok, true);
  const settled = store.markSettled(a.purchaseId, TX1, 12267867);
  assert.equal(settled.status, 'settled');
  assert.equal(settled.paymentTxHash, TX1);
  assert.equal(settled.blockNumber, 12267867);
  assert.equal(store.isPaymentUsed(TX1), true);
  assert.equal(store.isPaymentUsed(TX2), false);
  // The same tx hash cannot settle another purchase.
  const reuse = store.claimPayment(b.purchaseId, TX1);
  assert.equal(reuse.ok, false);
  assert.equal(reuse.reason, 'PAYMENT_ALREADY_USED');
  assert.equal(reuse.settledPurchaseId, a.purchaseId);
  // The settled purchase itself cannot be settled again.
  const again = store.claimPayment(a.purchaseId, TX2);
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'ALREADY_SETTLED');
});

test('isPaymentUsed is false for a tx hash that never settled anything', () => {
  const { store } = makeStore();
  assert.equal(store.isPaymentUsed(TX1), false);
  const offer = store.createOffer(goodOffer());
  store.claimPayment(offer.purchaseId, TX1);
  // Claimed but not settled yet: not "used" — a failed verification
  // releases the claim and the hash stays usable.
  assert.equal(store.isPaymentUsed(TX1), false);
});
