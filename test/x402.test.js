// x402-style payment requirements tests — the buyer verifies the seller's
// 402 `accepts` (network, asset, amount, payTo) against the offer +
// allowlist BEFORE swapping. A seller that asks for different terms is
// refused with zero transactions.
//
// Scope note: this is x402-STYLE, not the full x402 protocol. The seller
// serves HTTP 402 Payment Required with `accepts` and the buyer verifies
// them directly; there is no x402 facilitator, no EIP-3009 signature and
// no x402 SDK in the path. The README says so plainly.

import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAccepts } from '../src/seller/client.js';
import { runPurchase, mockDeps } from '../src/agent/loop.js';
import { buildPurchase, MOCK_SELLERS } from '../src/seller/mock.js';
import { USDC_ADDRESS } from '../src/config.js';

const ORDER = { goodsType: 'gold-price-report', maxPriceUsdc: 10 };
const SELLER_WALLET = '0xFd79634AF791054B86D30eB86c6e5DE03cE08048';

function goodAccepts(overrides = {}) {
  return [
    {
      scheme: 'exact',
      network: 'eip155:11155111',
      asset: USDC_ADDRESS,
      amount: '5000000',
      payTo: SELLER_WALLET,
      maxTimeoutSeconds: 300,
      ...overrides,
    },
  ];
}

const ctx = () => ({ spentTodayUsdc: 0, reservedUsdc: 0, seenPurchaseIds: new Set() });
const goodPurchase = (id = 's1-x402') =>
  buildPurchase({ id, order: ORDER, offer: MOCK_SELLERS.datahub.goodOffer, seller: MOCK_SELLERS.datahub });

// --- verifyAccepts: one test per field --------------------------------------

test('verifyAccepts accepts the exact terms the offer + allowlist expect', () => {
  const result = verifyAccepts(goodAccepts(), { priceUsdc: 5, sellerWallet: SELLER_WALLET });
  assert.equal(result.ok, true);
  assert.equal(result.accept.scheme, 'exact');
});

test('verifyAccepts refuses a non-exact scheme', () => {
  const result = verifyAccepts(goodAccepts({ scheme: 'upto' }), { priceUsdc: 5, sellerWallet: SELLER_WALLET });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ACCEPTS_WRONG_SCHEME');
});

test('verifyAccepts refuses the wrong network (not Sepolia)', () => {
  const result = verifyAccepts(goodAccepts({ network: 'eip155:1' }), { priceUsdc: 5, sellerWallet: SELLER_WALLET });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ACCEPTS_WRONG_NETWORK');
});

test('verifyAccepts refuses the wrong asset (not USDC)', () => {
  const result = verifyAccepts(goodAccepts({ asset: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14' }), { priceUsdc: 5, sellerWallet: SELLER_WALLET });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ACCEPTS_WRONG_ASSET');
});

test('verifyAccepts refuses the wrong amount (not the offer price)', () => {
  const result = verifyAccepts(goodAccepts({ amount: '8000000' }), { priceUsdc: 5, sellerWallet: SELLER_WALLET });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ACCEPTS_WRONG_AMOUNT');
});

test('verifyAccepts refuses a different payTo (payment redirect)', () => {
  // The seller asks to be paid at a wallet that is NOT the allowlisted
  // one. Paying it would send the money to an unverified address.
  const result = verifyAccepts(goodAccepts({ payTo: '0x0000000000000000000000000000000000000001' }), { priceUsdc: 5, sellerWallet: SELLER_WALLET });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ACCEPTS_WRONG_PAYTO');
});

test('verifyAccepts refuses an empty accepts list', () => {
  const result = verifyAccepts([], { priceUsdc: 5, sellerWallet: SELLER_WALLET });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'NO_ACCEPTS');
});

// --- Loop: mismatched accepts fail before any swap or signing ---------------

test('loop refuses a seller whose 402 asks for a different wallet — zero transactions', async () => {
  const purchase = goodPurchase('s1-x402-redirect');
  let authorizeCalls = 0;
  let signCalls = 0;
  const deps = mockDeps();
  deps.fetchPaymentRequirementsFn = async () => ({
    accepts: goodAccepts({ payTo: '0x0000000000000000000000000000000000000001' }),
  });
  const counting = {
    ...deps,
    authorizeFn: async (...a) => { authorizeCalls++; return deps.authorizeFn(...a); },
    signSwapFn: async (...a) => { signCalls++; return deps.signSwapFn(...a); },
    signPaymentFn: async (...a) => { signCalls++; return deps.signPaymentFn(...a); },
  };
  const result = await runPurchase(purchase, { mode: 'mock', context: ctx(), deps: counting });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.stage, 'payment_requirements');
  assert.equal(result.reason, 'ACCEPTS_WRONG_PAYTO');
  assert.equal(result.swapTx, null);
  assert.equal(result.paymentTx, null);
  assert.equal(authorizeCalls, 0, 'no authorization when the payment terms do not match');
  assert.equal(signCalls, 0, 'no signing when the payment terms do not match');
});

test('loop refuses when the seller cannot be reached for payment requirements', async () => {
  const purchase = goodPurchase('s1-x402-down');
  const deps = mockDeps();
  deps.fetchPaymentRequirementsFn = async () => { throw new Error('seller /pay unreachable'); };
  const result = await runPurchase(purchase, { mode: 'mock', context: ctx(), deps });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.stage, 'payment_requirements');
  assert.equal(result.reason, 'PAYMENT_REQUIREMENTS_FAILED');
  assert.equal(result.swapTx, null);
  assert.equal(result.paymentTx, null);
});

test('loop fetches the 402 accepts for a good purchase before swapping', async () => {
  const purchase = goodPurchase('s1-x402-fetch');
  let fetchCalls = 0;
  const deps = mockDeps();
  const counting = {
    ...deps,
    fetchPaymentRequirementsFn: async (...a) => { fetchCalls++; return deps.fetchPaymentRequirementsFn(...a); },
  };
  const result = await runPurchase(purchase, { mode: 'mock', context: ctx(), deps: counting });
  assert.equal(result.outcome, 'completed');
  assert.equal(fetchCalls, 1, 'the 402 accepts are fetched exactly once, before the swap');
});
