// Agent Loop tests — mock mode (no key, no network, no real money).
// The loop must: complete a good purchase (swap + pay + goods), and block
// bad purchases with ZERO signing calls.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runPurchase, mockDeps } from '../src/agent/loop.js';
import { buildPurchase, MOCK_SELLERS } from '../src/seller/mock.js';

const ORDER = { goodsType: 'gold-price-report', maxPriceUsdc: 10 };

function context() {
  return { spentTodayUsdc: 0, reservedUsdc: 0, seenPurchaseIds: new Set() };
}

test('S1 good purchase completes with a swap tx and a payment tx', async () => {
  const purchase = buildPurchase({ id: 's1-test', order: ORDER, offer: MOCK_SELLERS.datahub.goodOffer, seller: MOCK_SELLERS.datahub });
  const result = await runPurchase(purchase, { mode: 'mock', context: context() });
  assert.equal(result.outcome, 'completed');
  assert.equal(result.decision.verdict, 'APPROVE');
  assert.ok(result.swapTx, 'swap tx present');
  assert.ok(result.paymentTx, 'payment tx present');
  assert.ok(result.swapExplorerUrl.includes('sepolia.etherscan.io'));
  assert.ok(result.paymentExplorerUrl.includes('sepolia.etherscan.io'));
  assert.ok(result.goods, 'goods delivered');
});

test('S2 bad offer is blocked with zero signing calls', async () => {
  const purchase = buildPurchase({ id: 's2-test', order: ORDER, offer: MOCK_SELLERS.quickdata.badOffer, seller: MOCK_SELLERS.quickdata });
  let authorizeCalls = 0;
  let signCalls = 0;
  const deps = mockDeps();
  const counting = {
    ...deps,
    authorizeFn: async (...a) => { authorizeCalls++; return deps.authorizeFn(...a); },
    signSwapFn: async (...a) => { signCalls++; return deps.signSwapFn(...a); },
    signPaymentFn: async (...a) => { signCalls++; return deps.signPaymentFn(...a); },
  };
  const result = await runPurchase(purchase, { mode: 'mock', context: context(), deps: counting });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.decision.verdict, 'REJECT');
  assert.equal(result.swapTx, null);
  assert.equal(result.paymentTx, null);
  assert.equal(authorizeCalls, 0, 'no authorization for a rejected offer');
  assert.equal(signCalls, 0, 'no signing for a rejected offer');
});

test('S3 wrong goods is blocked with zero signing calls', async () => {
  const purchase = buildPurchase({ id: 's3-test', order: ORDER, offer: MOCK_SELLERS.datahub.mismatchOffer, seller: MOCK_SELLERS.datahub });
  let authorizeCalls = 0;
  const deps = mockDeps();
  const counting = {
    ...deps,
    authorizeFn: async (...a) => { authorizeCalls++; return deps.authorizeFn(...a); },
  };
  const result = await runPurchase(purchase, { mode: 'mock', context: context(), deps: counting });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.decision.verdict, 'REJECT');
  assert.equal(result.swapTx, null);
  assert.equal(result.paymentTx, null);
  assert.equal(authorizeCalls, 0);
});

test('a failed swap plan fails the purchase with no payment tx', async () => {
  const purchase = buildPurchase({ id: 's1-fail', order: ORDER, offer: MOCK_SELLERS.datahub.goodOffer, seller: MOCK_SELLERS.datahub });
  const deps = mockDeps();
  deps.buildSwapPlanFn = async () => ({ ok: false, reason: 'QUOTE_FAILED', detail: 'no liquidity' });
  const result = await runPurchase(purchase, { mode: 'mock', context: context(), deps });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.stage, 'swap_plan');
  assert.equal(result.paymentTx, null);
});

test('a duplicate purchase is blocked', async () => {
  const purchase = buildPurchase({ id: 's1-dup', order: ORDER, offer: MOCK_SELLERS.datahub.goodOffer, seller: MOCK_SELLERS.datahub });
  const ctx = context();
  ctx.seenPurchaseIds.add('s1-dup');
  const result = await runPurchase(purchase, { mode: 'mock', context: ctx });
  assert.equal(result.outcome, 'blocked');
  assert.ok(result.decision.reasons.includes('DUPLICATE'));
});
