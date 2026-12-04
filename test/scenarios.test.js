// Scenario tests — the three demo cases end-to-end in mock mode.
// S1 must complete (swap + pay + goods); S2 and S3 must be blocked with
// zero transactions and zero signing calls.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runPurchase, mockDeps } from '../src/agent/loop.js';
import { buildPurchase, MOCK_SELLERS } from '../src/seller/mock.js';

const ORDER = { goodsType: 'gold-price-report', maxPriceUsdc: 10 };

async function runAll() {
  const stamp = Date.now();
  const seenPurchaseIds = new Set();
  const context = { spentTodayUsdc: 0, reservedUsdc: 0, seenPurchaseIds };
  let authorizeCalls = 0;
  let signCalls = 0;
  const base = mockDeps();
  const deps = {
    ...base,
    authorizeFn: async (...a) => { authorizeCalls++; return base.authorizeFn(...a); },
    signSwapFn: async (...a) => { signCalls++; return base.signSwapFn(...a); },
    signPaymentFn: async (...a) => { signCalls++; return base.signPaymentFn(...a); },
  };
  const s1 = buildPurchase({ id: `s1-${stamp}`, order: ORDER, offer: MOCK_SELLERS.datahub.goodOffer, seller: MOCK_SELLERS.datahub });
  const s2 = buildPurchase({ id: `s2-${stamp}`, order: ORDER, offer: MOCK_SELLERS.quickdata.badOffer, seller: MOCK_SELLERS.quickdata });
  const s3 = buildPurchase({ id: `s3-${stamp}`, order: ORDER, offer: MOCK_SELLERS.datahub.mismatchOffer, seller: MOCK_SELLERS.datahub });
  const r1 = await runPurchase(s1, { mode: 'mock', context, deps });
  const r2 = await runPurchase(s2, { mode: 'mock', context, deps });
  const r3 = await runPurchase(s3, { mode: 'mock', context, deps });
  return { r1, r2, r3, authorizeCalls, signCalls };
}

test('S1 completes: swap + payment + goods', async () => {
  const { r1 } = await runAll();
  assert.equal(r1.outcome, 'completed');
  assert.ok(r1.swapTx);
  assert.ok(r1.paymentTx);
  assert.ok(r1.goods);
  assert.notEqual(r1.swapTx, r1.paymentTx, 'swap and payment are separate transactions');
});

test('S2 is blocked: zero transactions', async () => {
  const { r2 } = await runAll();
  assert.equal(r2.outcome, 'blocked');
  assert.equal(r2.swapTx, null);
  assert.equal(r2.paymentTx, null);
  assert.ok(r2.decision.reasons.includes('NOT_IN_ALLOWLIST'));
});

test('S3 is blocked: zero transactions', async () => {
  const { r3 } = await runAll();
  assert.equal(r3.outcome, 'blocked');
  assert.equal(r3.swapTx, null);
  assert.equal(r3.paymentTx, null);
  assert.ok(r3.decision.reasons.includes('GOODS_MISMATCH'));
});

test('across all three scenarios only S1 signed anything', async () => {
  const { authorizeCalls, signCalls } = await runAll();
  // S1: 2 authorizations (swap + payment) and 2 signs. S2/S3: none.
  assert.equal(authorizeCalls, 2);
  assert.equal(signCalls, 2);
});
