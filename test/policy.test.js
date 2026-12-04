// Policy Engine tests — BillSettle Uniswap (USDC, Sepolia).
// The policy is pure: no chain, no keys, no network. Every test runs
// offline. Money is USDC; the swap is gated by the same verdict.

import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, todayIn } from '../src/policy/engine.js';
import { buildPurchase, MOCK_SELLERS } from '../src/seller/mock.js';

const ORDER = { goodsType: 'gold-price-report', maxPriceUsdc: 10 };
const TODAY = todayIn();

function baseContext(overrides = {}) {
  return {
    today: TODAY,
    spentTodayUsdc: 0,
    reservedUsdc: 0,
    seenPurchaseIds: new Set(),
    sellerBaseline: { medianUsdc: 5, observations: 12, confidence: 0.8 },
    ...overrides,
  };
}

function goodPurchase(overrides = {}) {
  return buildPurchase({
    id: 'p-good',
    order: ORDER,
    offer: MOCK_SELLERS.datahub.goodOffer,
    seller: MOCK_SELLERS.datahub,
    ...overrides,
  });
}

test('good offer approves', () => {
  const d = evaluate(goodPurchase(), baseContext());
  assert.equal(d.verdict, 'APPROVE');
  assert.equal(d.policyVersion, 'u-1.0.0');
});

test('price over the 10 USDC per-purchase limit rejects', () => {
  const p = goodPurchase();
  p.priceUsdc = 20;
  const d = evaluate(p, baseContext());
  assert.equal(d.verdict, 'REJECT');
  assert.ok(d.reasons.includes('OVER_LIMIT'));
});

test('seller not on the allowlist rejects', () => {
  const p = buildPurchase({ id: 'p-bad', order: ORDER, offer: MOCK_SELLERS.quickdata.badOffer, seller: MOCK_SELLERS.quickdata });
  const d = evaluate(p, baseContext());
  assert.equal(d.verdict, 'REJECT');
  assert.ok(d.reasons.includes('NOT_IN_ALLOWLIST'));
});

test('seller wallet change rejects (fraud signal)', () => {
  const p = goodPurchase();
  p.sellerWallet = '0x0000000000000000000000000000000000000001';
  const d = evaluate(p, baseContext());
  assert.equal(d.verdict, 'REJECT');
  assert.ok(d.reasons.includes('WALLET_CHANGED'));
});

test('stale goods reject', () => {
  const p = goodPurchase();
  p.goodsDate = '2020-01-01';
  const d = evaluate(p, baseContext());
  assert.equal(d.verdict, 'REJECT');
  assert.ok(d.reasons.includes('STALE_GOODS'));
});

test('goods mismatch rejects (crude oil offered for a gold order)', () => {
  const p = buildPurchase({ id: 'p-mismatch', order: ORDER, offer: MOCK_SELLERS.datahub.mismatchOffer, seller: MOCK_SELLERS.datahub });
  const d = evaluate(p, baseContext());
  assert.equal(d.verdict, 'REJECT');
  assert.ok(d.reasons.includes('GOODS_MISMATCH'));
});

test('duplicate purchase rejects', () => {
  const p = goodPurchase();
  const d = evaluate(p, baseContext({ seenPurchaseIds: new Set(['p-good']) }));
  assert.equal(d.verdict, 'REJECT');
  assert.ok(d.reasons.includes('DUPLICATE'));
});

test('invalid purchase (no price) rejects', () => {
  const p = goodPurchase();
  delete p.priceUsdc;
  const d = evaluate(p, baseContext());
  assert.equal(d.verdict, 'REJECT');
  assert.ok(d.reasons.includes('INVALID_PURCHASE'));
});

test('daily budget exceeded holds for owner approval (not a reject)', () => {
  const d = evaluate(goodPurchase(), baseContext({ spentTodayUsdc: 98 }));
  assert.equal(d.verdict, 'NEEDS_APPROVAL');
  assert.ok(d.reasons.includes('DAILY_LIMIT'));
});

test('price >= 5x seller median holds for owner approval', () => {
  const p = goodPurchase();
  p.priceUsdc = 10; // 2x median is fine; use 25 to hit 5x — but 25 is over the limit.
  // Use a seller whose median is low: override baseline.
  const d = evaluate(p, baseContext({ sellerBaseline: { medianUsdc: 1, observations: 12, confidence: 0.8 } }));
  assert.equal(d.verdict, 'NEEDS_APPROVAL');
  assert.ok(d.reasons.includes('PRICE_ANOMALY'));
});

test('owner approval overrides adaptive rules but never hard rules', () => {
  // Adaptive: daily limit would be exceeded, but the owner approved THIS purchase.
  const d = evaluate(goodPurchase(), baseContext({ spentTodayUsdc: 98, ownerApproved: true }));
  assert.equal(d.verdict, 'APPROVE');
  // Hard: over the per-purchase limit, owner approval does NOT help.
  const p = goodPurchase();
  p.priceUsdc = 20;
  const d2 = evaluate(p, baseContext({ ownerApproved: true }));
  assert.equal(d2.verdict, 'REJECT');
  assert.ok(d2.reasons.includes('OVER_LIMIT'));
});

test('thin seller history raises risk (advisory, never overrides hard rules)', () => {
  const d = evaluate(goodPurchase(), baseContext({ sellerBaseline: { medianUsdc: 5, observations: 1, confidence: 0.3 } }));
  // Thin history adds 25 risk points -> score 25, still under 30 -> APPROVE.
  assert.equal(d.verdict, 'APPROVE');
  assert.ok(d.riskScore >= 25);
});

test('bad offer collects every violation, not just the first', () => {
  const p = buildPurchase({ id: 'p-bad', order: ORDER, offer: MOCK_SELLERS.quickdata.badOffer, seller: MOCK_SELLERS.quickdata });
  const d = evaluate(p, baseContext());
  assert.equal(d.verdict, 'REJECT');
  assert.ok(d.reasons.includes('NOT_IN_ALLOWLIST'));
  assert.ok(d.reasons.includes('OVER_LIMIT'));
  assert.ok(d.reasons.includes('STALE_GOODS'));
});
