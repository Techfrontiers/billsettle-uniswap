// Agent Loop — the buyer agent's decision loop. One purchase at a time:
//   1. Evaluate the offer against the Policy Engine (pure rules).
//   2. REJECT  -> BLOCKED. Zero signing calls, zero transactions. The offer
//      is logged and the loop stops. (This is the whole point: a bad offer
//      must never move money.)
//   3. NEEDS_APPROVAL -> held for the owner. Zero signing calls.
//   4. APPROVE ->
//      a. Fetch the seller's payment requirements (HTTP 402 `accepts`) and
//         verify them against the offer + allowlist (x402-style). A seller
//         that asks for a different network, asset, amount or wallet is
//         refused with zero transactions — the buyer never swaps for a
//         payment it cannot verify.
//      b. Build the swap plan (Uniswap quote, validated, preflighted).
//      c. Authorize + sign the SWAP via the Signing Service (separate
//         process holds the key). Verify the swap receipt AND the agent's
//         USDC balance gain.
//      d. Authorize + sign the PAYMENT (USDC transfer to the seller) via
//         the Signing Service. Verify the payment receipt AND the seller's
//         USDC balance gain.
//      e. Verify delivery (the seller releases the goods after /settle).
//      f. Confirm both authorizations, log, audit.
//   Any failure after the swap but before the payment leaves the USDC in
//   the agent's wallet (not lost, just unspent) — the result says so.
//
// The loop never holds the private key. It only ever asks the Signing
// Service to execute an operation the Policy Engine approved.

import { evaluate, todayIn } from '../policy/engine.js';
import { findSeller } from '../seller/registry.js';
import { buildSwapPlan, verifySwap } from '../uniswap/swap.js';
import { authorize, signSwap, signPayment, confirm } from '../signing/client.js';
import { buildErc20TransferTx, getTokenBalance, explorerTxUrl } from '../chain/evm.js';
import { USDC_ADDRESS, USDC_DECIMALS, AGENT_ADDRESS } from '../config.js';
import { fetchDelivery, fetchPaymentRequirements, verifyAccepts } from '../seller/client.js';
import { appendDecision } from '../audit/log.js';

// Verify the payment receipt + the seller's USDC balance gain. The receipt
// alone is not enough: status 1 with no USDC arriving is a failed delivery.
//
// The balance read is polled, because it can hit a stale RPC node that
// has not yet seen the payment block — the same class of failure as the
// Dec 4 2026 verifySwap stale read (swap tx 0x6944bdfe... succeeded but
// the balance check read a pre-swap balance and reported SWAP_SHORT
// with gained 0.000000). Poll until the gain is visible or the attempts
// are exhausted; if the gain never appears, fail closed (PAYMENT_SHORT)
// as before. The delay is injectable so tests run at 0ms.
export const PAYMENT_BALANCE_POLL_ATTEMPTS = 8; // total reads (1 + 7 retries)
export const PAYMENT_BALANCE_POLL_DELAY_MS = 2000; // 2s between reads (<=14s total wait)

export async function verifyPayment(receipt, { beforeUsdc, amountUsdc, sellerWallet, getTokenBalanceFn = getTokenBalance, pollAttempts = PAYMENT_BALANCE_POLL_ATTEMPTS, pollDelayMs = PAYMENT_BALANCE_POLL_DELAY_MS }) {
  if (!receipt || receipt.status !== 1) {
    return { ok: false, reason: 'PAYMENT_TX_FAILED', detail: `receipt status ${receipt?.status}` };
  }
  let afterUsdc;
  let gained = 0;
  for (let attempt = 1; attempt <= pollAttempts; attempt++) {
    try {
      afterUsdc = await getTokenBalanceFn(USDC_ADDRESS, sellerWallet);
    } catch (err) {
      return { ok: false, reason: 'BALANCE_CHECK_FAILED', detail: err.message };
    }
    gained = afterUsdc - beforeUsdc;
    if (Math.abs(gained - amountUsdc) <= 1e-6) {
      return { ok: true, txHash: receipt.hash, gainedUsdc: gained, afterUsdc };
    }
    if (attempt < pollAttempts) {
      await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
    }
  }
  return {
    ok: false,
    reason: 'PAYMENT_SHORT',
    detail: `seller USDC gained ${gained.toFixed(6)}, expected exactly ${amountUsdc}`,
  };
}

// Mock implementations for the live-only pieces (no key, no network, no
// real money). Used by `npm run start:mock` and by the mock tests.
export function mockDeps() {
  let mockUsdc = 0;
  return {
    // The mock seller's 402 accepts always match the purchase — the loop
    // tests override this to return mismatched accepts when they need to.
    fetchPaymentRequirementsFn: async (purchase) => ({
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:11155111',
          asset: USDC_ADDRESS,
          amount: String(Math.round(purchase.priceUsdc * 10 ** USDC_DECIMALS)),
          payTo: purchase.sellerWallet,
          maxTimeoutSeconds: 300,
        },
      ],
    }),
    verifyAcceptsFn: verifyAccepts,
    buildSwapPlanFn: async (purchase) => ({
      ok: true,
      plan: {
        purchaseId: purchase.id,
        quoteId: 'mock-quote-1',
        routing: 'CLASSIC',
        tokenIn: '0x0000000000000000000000000000000000000000',
        tokenOut: USDC_ADDRESS,
        chainId: 11155111,
        amountInEth: 0.002,
        amountOutUsdc: purchase.priceUsdc,
        amountOutSmallest: String(purchase.priceUsdc * 1e6),
        gasFeeUsd: '0.01',
        tx: { to: '0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3', data: '0xmock', value: '2000000000000000' },
        swapper: AGENT_ADDRESS,
      },
    }),
    authorizeFn: async ({ operation }) => ({
      ok: true,
      authId: `mock-auth-${operation.kind}-${Date.now()}`,
      expiresAt: Date.now() + 5 * 60 * 1000,
      hmac: 'mock-hmac',
    }),
    signSwapFn: async () => ({
      ok: true,
      txHash: '0xmockswaptx0000000000000000000000000000000000000000000000000001',
      receipt: { hash: '0xmockswaptx0000000000000000000000000000000000000000000000000001', status: 1, blockNumber: 1 },
    }),
    signPaymentFn: async () => ({
      ok: true,
      txHash: '0xmockpaytx0000000000000000000000000000000000000000000000000002',
      receipt: { hash: '0xmockpaytx0000000000000000000000000000000000000000000000000002', status: 1, blockNumber: 2 },
    }),
    confirmFn: async () => ({ ok: true }),
    getTokenBalanceFn: async (token, address) => {
      // Mock balances: the agent gains USDC after a swap, the seller gains
      // it after a payment. We track a single mock USDC balance that the
      // loop's verify functions read. Simpler: return a value that grows
      // by the purchase price each time it is read after the swap.
      return mockUsdc;
    },
    verifySwapFn: async (receipt, { amountOutUsdc }) => {
      mockUsdc += amountOutUsdc;
      return { ok: true, txHash: receipt.hash, gainedUsdc: amountOutUsdc, afterUsdc: mockUsdc };
    },
    verifyPaymentFn: async (receipt, { amountUsdc }) => ({
      ok: true, txHash: receipt.hash, gainedUsdc: amountUsdc, afterUsdc: amountUsdc,
    }),
    verifyDeliveryFn: async (purchase) => ({
      ok: true,
      goods: { type: purchase.goodsType, date: purchase.goodsDate, description: purchase.goodsDescription },
    }),
  };
}

const LIVE_DEPS = {
  fetchPaymentRequirementsFn: fetchPaymentRequirements,
  verifyAcceptsFn: verifyAccepts,
  buildSwapPlanFn: buildSwapPlan,
  authorizeFn: authorize,
  signSwapFn: signSwap,
  signPaymentFn: signPayment,
  confirmFn: confirm,
  getTokenBalanceFn: getTokenBalance,
  verifySwapFn: verifySwap,
  verifyPaymentFn: verifyPayment,
  verifyDeliveryFn: fetchDelivery,
};

export async function runPurchase(purchase, { mode = 'live', context = {}, deps = null } = {}) {
  const d = deps || (mode === 'mock' ? mockDeps() : LIVE_DEPS);
  const seller = findSeller(purchase.sellerId);
  const policyContext = {
    today: context.today || todayIn(),
    spentTodayUsdc: context.spentTodayUsdc ?? 0,
    reservedUsdc: context.reservedUsdc ?? 0,
    seenPurchaseIds: context.seenPurchaseIds ?? new Set(),
    feedback: context.feedback,
    sellerBaseline: seller
      ? { medianUsdc: seller.baselineMedianUsdc, observations: seller.baselineObservations, confidence: seller.baselineConfidence }
      : null,
    ownerApproved: context.ownerApproved ?? false,
    now: context.now,
  };
  const decision = evaluate(purchase, policyContext);
  const log = (event, extra = {}) => {
    appendDecision({ purchaseId: purchase.id, sellerId: purchase.sellerId, priceUsdc: purchase.priceUsdc, decision, event, ...extra });
  };

  // --- Policy gate ----------------------------------------------------------
  if (decision.verdict === 'REJECT') {
    log('BLOCKED', { reason: decision.reasons.join(',') });
    return {
      outcome: 'blocked',
      purchase,
      decision,
      swapTx: null,
      paymentTx: null,
      reason: decision.reasons.join(','),
    };
  }
  if (decision.verdict === 'NEEDS_APPROVAL') {
    log('NEEDS_APPROVAL', { reason: decision.reasons.join(',') });
    return {
      outcome: 'needs_approval',
      purchase,
      decision,
      swapTx: null,
      paymentTx: null,
      reason: decision.reasons.join(','),
    };
  }

  // --- APPROVE: swap, then pay ----------------------------------------------
  policyContext.seenPurchaseIds.add(purchase.id);

  // (a0) Payment requirements — the seller's 402 `accepts`. The buyer
  // asks how the seller wants to be paid and verifies the terms against
  // the offer + allowlist BEFORE swapping any ETH. A seller that asks
  // for a different network, asset, amount or wallet — or that cannot be
  // reached — is refused with zero transactions.
  let accepts;
  try {
    const reqResult = await d.fetchPaymentRequirementsFn(purchase);
    accepts = reqResult.accepts;
  } catch (err) {
    log('PAYMENT_REQUIREMENTS_FAILED', { reason: 'PAYMENT_REQUIREMENTS_FAILED', detail: err.message });
    return { outcome: 'failed', purchase, decision, stage: 'payment_requirements', reason: 'PAYMENT_REQUIREMENTS_FAILED', detail: err.message, swapTx: null, paymentTx: null };
  }
  const acceptsCheck = d.verifyAcceptsFn(accepts, { priceUsdc: purchase.priceUsdc, sellerWallet: purchase.sellerWallet });
  if (!acceptsCheck.ok) {
    log('PAYMENT_REQUIREMENTS_MISMATCH', { reason: acceptsCheck.reason, detail: acceptsCheck.detail });
    return { outcome: 'failed', purchase, decision, stage: 'payment_requirements', reason: acceptsCheck.reason, detail: acceptsCheck.detail, swapTx: null, paymentTx: null };
  }

  // (a) Swap plan.
  const planResult = await d.buildSwapPlanFn(purchase);
  if (!planResult.ok) {
    log('SWAP_PLAN_FAILED', { reason: planResult.reason, detail: planResult.detail });
    return { outcome: 'failed', purchase, decision, stage: 'swap_plan', reason: planResult.reason, detail: planResult.detail, swapTx: null, paymentTx: null };
  }
  const plan = planResult.plan;
  const swapOp = {
    kind: 'swap',
    purchaseId: purchase.id,
    quoteId: plan.quoteId,
    amountOutUsdc: plan.amountOutUsdc,
    amountInEth: plan.amountInEth,
    tx: plan.tx,
  };

  // (b) Authorize + sign the swap.
  let agentUsdcBefore = 0;
  try {
    agentUsdcBefore = await d.getTokenBalanceFn(USDC_ADDRESS, AGENT_ADDRESS);
  } catch {
    agentUsdcBefore = 0;
  }
  const swapAuth = await d.authorizeFn({ purchase, decision, operation: swapOp });
  if (!swapAuth.ok) {
    log('SWAP_AUTH_FAILED', { reason: swapAuth.reason, detail: swapAuth.detail });
    return { outcome: 'failed', purchase, decision, stage: 'swap_auth', reason: swapAuth.reason, detail: swapAuth.detail, swapTx: null, paymentTx: null };
  }
  const swapResult = await d.signSwapFn({ authId: swapAuth.authId, operation: swapOp, hmac: swapAuth.hmac });
  if (!swapResult.ok) {
    log('SWAP_FAILED', { reason: swapResult.reason, detail: swapResult.detail });
    return { outcome: 'failed', purchase, decision, stage: 'swap_sign', reason: swapResult.reason, detail: swapResult.detail, swapTx: null, paymentTx: null };
  }
  const swapCheck = await d.verifySwapFn(swapResult.receipt, { beforeUsdc: agentUsdcBefore, amountOutUsdc: plan.amountOutUsdc });
  if (!swapCheck.ok) {
    log('SWAP_VERIFY_FAILED', { reason: swapCheck.reason, detail: swapCheck.detail });
    return { outcome: 'failed', purchase, decision, stage: 'swap_verify', reason: swapCheck.reason, detail: swapCheck.detail, swapTx: swapResult.txHash, paymentTx: null, usdcHeld: swapCheck.gainedUsdc ?? 0 };
  }
  await d.confirmFn(swapAuth.authId);

  // (c) Authorize + sign the payment (USDC transfer to the seller).
  const paymentTx = buildErc20TransferTx({ to: purchase.sellerWallet, amountUsdc: purchase.priceUsdc });
  const paymentOp = {
    kind: 'payment',
    purchaseId: purchase.id,
    sellerWallet: purchase.sellerWallet,
    amountUsdc: purchase.priceUsdc,
    tx: paymentTx,
  };
  let sellerUsdcBefore = 0;
  try {
    sellerUsdcBefore = await d.getTokenBalanceFn(USDC_ADDRESS, purchase.sellerWallet);
  } catch {
    sellerUsdcBefore = 0;
  }
  const payAuth = await d.authorizeFn({ purchase, decision, operation: paymentOp });
  if (!payAuth.ok) {
    log('PAYMENT_AUTH_FAILED', { reason: payAuth.reason, detail: payAuth.detail });
    return { outcome: 'failed', purchase, decision, stage: 'payment_auth', reason: payAuth.reason, detail: payAuth.detail, swapTx: swapResult.txHash, paymentTx: null, usdcHeld: plan.amountOutUsdc };
  }
  const payResult = await d.signPaymentFn({ authId: payAuth.authId, operation: paymentOp, hmac: payAuth.hmac });
  if (!payResult.ok) {
    log('PAYMENT_FAILED', { reason: payResult.reason, detail: payResult.detail });
    return { outcome: 'failed', purchase, decision, stage: 'payment_sign', reason: payResult.reason, detail: payResult.detail, swapTx: swapResult.txHash, paymentTx: null, usdcHeld: plan.amountOutUsdc };
  }
  const payCheck = await d.verifyPaymentFn(payResult.receipt, { beforeUsdc: sellerUsdcBefore, amountUsdc: purchase.priceUsdc, sellerWallet: purchase.sellerWallet, getTokenBalanceFn: d.getTokenBalanceFn });
  if (!payCheck.ok) {
    log('PAYMENT_VERIFY_FAILED', { reason: payCheck.reason, detail: payCheck.detail });
    return { outcome: 'failed', purchase, decision, stage: 'payment_verify', reason: payCheck.reason, detail: payCheck.detail, swapTx: swapResult.txHash, paymentTx: payResult.txHash, usdcHeld: plan.amountOutUsdc };
  }
  await d.confirmFn(payAuth.authId);

  // (d) Delivery — the seller releases the goods after /settle.
  const delivery = await d.verifyDeliveryFn(purchase, payResult.txHash);
  if (!delivery.ok) {
    log('DELIVERY_FAILED', { detail: delivery.detail || 'seller did not release goods' });
    return {
      outcome: 'paid_but_no_delivery',
      purchase,
      decision,
      stage: 'delivery',
      reason: 'DELIVERY_FAILED',
      detail: delivery.detail || 'seller did not release goods',
      swapTx: swapResult.txHash,
      paymentTx: payResult.txHash,
      swapExplorerUrl: explorerTxUrl(swapResult.txHash),
      paymentExplorerUrl: explorerTxUrl(payResult.txHash),
    };
  }

  // (e) Done.
  log('COMPLETED', {
    swapTx: swapResult.txHash,
    paymentTx: payResult.txHash,
    swapExplorerUrl: explorerTxUrl(swapResult.txHash),
    paymentExplorerUrl: explorerTxUrl(payResult.txHash),
  });
  return {
    outcome: 'completed',
    purchase,
    decision,
    swapTx: swapResult.txHash,
    paymentTx: payResult.txHash,
    swapExplorerUrl: explorerTxUrl(swapResult.txHash),
    paymentExplorerUrl: explorerTxUrl(payResult.txHash),
    goods: delivery.goods,
  };
}
