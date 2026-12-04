// Swap planning + verification — the logic between the Uniswap quote and
// the on-chain transaction. Pure except for the quote call (which needs the
// API key) and the balance reads (which need an RPC).
//
// Rules enforced here, before any signing is authorized:
//   0. The quote must be for the exact swap we asked for: tokenIn is
//      native ETH, tokenOut is the configured USDC, chainId is Sepolia
//      (11155111), swapper is the agent wallet. A quote for a different
//      token, chain or wallet is refused — the agent never signs a deal
//      it did not ask for. A quote that does not CARRY one of these
//      fields is refused too (fail closed — parseQuote throws for a
//      missing field, and this rule re-checks, so a quote injected past
//      the parser cannot slip through either).
//   1. The quote must deliver at least the USDC the seller charges.
//   2. The quote's routing must be CLASSIC (AMM). A DUTCH/UniswapX quote
//      is refused — it needs a Permit2 signature flow this demo does not
//      build, and an unsigned Dutch order is not a transaction.
//   3. The swap must carry a ready swapTransaction (from the quote, or
//      from /swap). No transaction, no signing.
//   4. The swap's destination must be the Universal Router. A quote that
//      points anywhere else is refused.
//   4b. The swap tx's value must match the quote's input: at least the
//      estimated input (amountIn) and at most the slippage-capped
//      maximum (maximumAmountIn); without a maximum, exactly the input.
//      (Live API: value == maximumAmount == amount * (1 + slippage) —
//      the router receives the max input and refunds the excess.)
//   5. The agent's ETH balance must cover the swap's ACTUAL tx value +
//      a gas reserve. For EXACT_OUTPUT the tx value is the
//      slippage-capped maximum (maximumAmountIn), which can exceed the
//      estimated input (amountIn); checking against amountIn would
//      approve a swap the agent cannot fund. The value checked is the
//      validated swapTransaction.value (Rule 4b) - never amountIn.
//      If it cannot, the purchase fails with no transaction (the seller
//      is never promised a payment the agent cannot fund).
//   6. After the swap receipt, the agent's USDC balance must have grown by
//      at least the purchased amount. A receipt with status 1 but no USDC
//      is treated as a failed delivery, not a success.

import { ethers } from 'ethers';
import {
  AGENT_ADDRESS,
  CHAIN_ID,
  NATIVE_ETH,
  UNIVERSAL_ROUTER_ADDRESS,
  USDC_ADDRESS,
  USDC_DECIMALS,
} from '../config.js';
import { getQuote, getSwapTransaction } from './client.js';
import { getEthBalance, getTokenBalance } from '../chain/evm.js';

// Gas reserve: the agent must keep this much ETH unspent for the swap's
// gas (and the payment's gas) or the purchase is refused before signing.
export const GAS_RESERVE_ETH = 0.002;

export function usdcToSmallest(usdc) {
  return BigInt(Math.round(usdc * 10 ** USDC_DECIMALS));
}

export function smallestToUsdc(smallest) {
  return Number(BigInt(smallest)) / 10 ** USDC_DECIMALS;
}

// Build a swap plan for a purchase: quote -> validate -> (maybe /swap) ->
// preflight balances. Returns { ok: true, plan } or { ok: false, reason, detail }.
// The plan's tx is what the Signing Service is authorized to send —
// nothing else.
export async function buildSwapPlan(purchase, { quoteFn = getQuote, swapFn = getSwapTransaction, getEthBalanceFn = getEthBalance } = {}) {
  const amountOutUsdc = purchase.priceUsdc;
  let quote;
  try {
    quote = await quoteFn({ amountOutUsdc });
  } catch (err) {
    return { ok: false, reason: 'QUOTE_FAILED', detail: err.message };
  }

  // Rule 0: the quote must be for the exact swap we asked for. A quote
  // for a different token, chain or wallet is refused outright — the
  // agent never signs a deal it did not ask for. A quote that does not
  // carry a field at all is refused too (fail closed).
  if (quote.tokenIn == null) {
    return { ok: false, reason: 'QUOTE_MISSING_TOKEN_IN', detail: 'quote carries no tokenIn' };
  }
  if (quote.tokenIn.toLowerCase() !== NATIVE_ETH.toLowerCase()) {
    return {
      ok: false,
      reason: 'QUOTE_WRONG_TOKEN_IN',
      detail: `quote tokenIn ${quote.tokenIn} is not native ETH ${NATIVE_ETH}`,
    };
  }
  if (quote.tokenOut == null) {
    return { ok: false, reason: 'QUOTE_MISSING_TOKEN_OUT', detail: 'quote carries no tokenOut' };
  }
  if (quote.tokenOut.toLowerCase() !== USDC_ADDRESS.toLowerCase()) {
    return {
      ok: false,
      reason: 'QUOTE_WRONG_TOKEN_OUT',
      detail: `quote tokenOut ${quote.tokenOut} is not USDC ${USDC_ADDRESS}`,
    };
  }
  if (quote.chainId == null) {
    return { ok: false, reason: 'QUOTE_MISSING_CHAIN', detail: 'quote carries no chainId' };
  }
  if (Number(quote.chainId) !== CHAIN_ID) {
    return {
      ok: false,
      reason: 'QUOTE_WRONG_CHAIN',
      detail: `quote chainId ${quote.chainId} is not Sepolia ${CHAIN_ID}`,
    };
  }
  if (quote.swapper == null) {
    return { ok: false, reason: 'QUOTE_MISSING_SWAPPER', detail: 'quote carries no swapper' };
  }
  if (quote.swapper.toLowerCase() !== AGENT_ADDRESS.toLowerCase()) {
    return {
      ok: false,
      reason: 'QUOTE_WRONG_SWAPPER',
      detail: `quote swapper ${quote.swapper} is not the agent wallet ${AGENT_ADDRESS}`,
    };
  }
  // Rule 1: the quote must deliver at least the price.
  if (BigInt(quote.amountOut) < usdcToSmallest(amountOutUsdc)) {
    return {
      ok: false,
      reason: 'QUOTE_SHORT',
      detail: `quote delivers ${smallestToUsdc(quote.amountOut)} USDC, need ${amountOutUsdc} USDC`,
    };
  }
  // Rule 2: CLASSIC only.
  if (quote.routing && quote.routing !== 'CLASSIC') {
    return {
      ok: false,
      reason: 'NON_CLASSIC_ROUTING',
      detail: `routing is ${quote.routing}; this demo only executes CLASSIC (AMM) swaps`,
    };
  }
  // Rule 3 + 4: a ready swapTransaction to the Universal Router.
  let tx = quote.swapTransaction;
  if (!tx) {
    try {
      tx = await swapFn(quote);
    } catch (err) {
      return { ok: false, reason: 'SWAP_TX_FAILED', detail: err.message };
    }
  }
  if (!tx || !tx.to || !tx.data) {
    return { ok: false, reason: 'NO_SWAP_TX', detail: 'quote carries no swapTransaction' };
  }
  if (tx.to.toLowerCase() !== UNIVERSAL_ROUTER_ADDRESS.toLowerCase()) {
    return {
      ok: false,
      reason: 'BAD_ROUTER',
      detail: `swap destination ${tx.to} is not the Universal Router ${UNIVERSAL_ROUTER_ADDRESS}`,
    };
  }
  // Rule 4b: the swap tx's value must match the quote's input.
  // Semantics, from the LIVE EXACT_OUTPUT response (verified Dec 4 2026):
  //   input.amount        = the estimated ETH input (pre-slippage).
  //   input.maximumAmount = amount * (1 + slippage) — the most ETH the
  //                         router may take; the live swapTransaction.value
  //                         equals exactly this (the router receives the
  //                         max input and refunds the excess).
  // So the value must cover the estimated input but never exceed the
  // slippage-capped maximum. A value below the estimate cannot execute
  // at the quoted price; a value above the maximum overpays ETH the
  // quote never authorized. If the quote carries no maximumAmount
  // (older/docs shape), the value must equal the quoted input exactly.
  // The value must be PRESENT - a missing value is refused (fail
  // closed). The quoted input is never substituted for it: the value
  // is what the router actually receives, and it is what Rule 5
  // prefights against.
  if (tx.value == null) {
    return { ok: false, reason: 'QUOTE_VALUE_MISSING', detail: 'swapTransaction carries no value' };
  }
  let txValue;
  try {
    txValue = BigInt(tx.value);
  } catch {
    return { ok: false, reason: 'QUOTE_VALUE_INVALID', detail: `swap tx value ${tx.value} is not a number` };
  }
  const quotedIn = BigInt(quote.amountIn);
  if (quote.maximumAmountIn != null) {
    const maxIn = BigInt(quote.maximumAmountIn);
    if (txValue < quotedIn) {
      return {
        ok: false,
        reason: 'QUOTE_VALUE_LOW',
        detail: `swap value ${txValue} is below the quoted input ${quotedIn}`,
      };
    }
    if (txValue > maxIn) {
      return {
        ok: false,
        reason: 'QUOTE_VALUE_HIGH',
        detail: `swap value ${txValue} exceeds the quoted maximum input ${maxIn}`,
      };
    }
  } else if (txValue !== quotedIn) {
    return {
      ok: false,
      reason: 'QUOTE_VALUE_MISMATCH',
      detail: `swap value ${txValue} != quoted input ${quotedIn}`,
    };
  }

  // Rule 5: preflight - the agent must be able to fund the ACTUAL swap
  // value + gas. The value is the validated txValue from Rule 4b (for
  // EXACT_OUTPUT, the slippage-capped maximum), not the estimated
  // input (amountIn). A balance that covers amountIn + gas but not the
  // tx value + gas is refused - the router receives txValue, so that
  // is what the agent must hold.
  const inputEth = Number(ethers.formatEther(BigInt(quote.amountIn)));
  const txValueEth = Number(ethers.formatEther(txValue));
  let ethBalance;
  try {
    ethBalance = await getEthBalanceFn(AGENT_ADDRESS);
  } catch (err) {
    return { ok: false, reason: 'BALANCE_CHECK_FAILED', detail: err.message };
  }
  if (ethBalance < txValueEth + GAS_RESERVE_ETH) {
    return {
      ok: false,
      reason: 'INSUFFICIENT_ETH',
      detail: `agent has ${ethBalance.toFixed(4)} ETH, swap sends ${txValueEth.toFixed(4)} ETH + ${GAS_RESERVE_ETH} ETH gas reserve`,
    };
  }

  return {
    ok: true,
    plan: {
      purchaseId: purchase.id,
      quoteId: quote.quoteId,
      routing: quote.routing,
      tokenIn: NATIVE_ETH,
      tokenOut: USDC_ADDRESS,
      chainId: CHAIN_ID,
      amountInEth: inputEth,
      amountOutUsdc,
      amountOutSmallest: String(quote.amountOut),
      gasFeeUsd: quote.gasFee ?? null,
      tx: {
        to: tx.to,
        data: tx.data,
        value: String(txValue),
        gasLimit: tx.gasLimit ? String(tx.gasLimit) : undefined,
      },
      swapper: AGENT_ADDRESS,
    },
  };
}

// Rule 6: after the swap receipt, the agent's USDC balance must have grown
// by at least the purchased amount. beforeUsdc is the balance read before
// the swap was sent (in USDC, not smallest units).
//
// The balance read is polled, because it can hit a stale RPC node that
// has not yet seen the swap block (Dec 4 2026: the S1 swap tx
// 0x6944bdfe... succeeded, status 1, block 12268384, 5 USDC to the
// agent — but verifySwap read the balance from a node that still showed
// the pre-swap balance, so it reported SWAP_SHORT with gained 0.000000
// and the purchase failed even though the swap had delivered the USDC).
// Poll until the gain is visible or the attempts are exhausted; if the
// gain never appears, fail closed (SWAP_SHORT) as before. The delay is
// injectable so tests run at 0ms.
export const SWAP_BALANCE_POLL_ATTEMPTS = 8; // total reads (1 + 7 retries)
export const SWAP_BALANCE_POLL_DELAY_MS = 2000; // 2s between reads (<=14s total wait)

export async function verifySwap(receipt, { beforeUsdc, amountOutUsdc, getTokenBalanceFn = getTokenBalance, pollAttempts = SWAP_BALANCE_POLL_ATTEMPTS, pollDelayMs = SWAP_BALANCE_POLL_DELAY_MS }) {
  if (!receipt || receipt.status !== 1) {
    return { ok: false, reason: 'SWAP_TX_FAILED', detail: `receipt status ${receipt?.status}` };
  }
  let afterUsdc;
  let gained = 0;
  for (let attempt = 1; attempt <= pollAttempts; attempt++) {
    try {
      afterUsdc = await getTokenBalanceFn(USDC_ADDRESS, AGENT_ADDRESS);
    } catch (err) {
      return { ok: false, reason: 'BALANCE_CHECK_FAILED', detail: err.message };
    }
    gained = afterUsdc - beforeUsdc;
    if (gained + 1e-9 >= amountOutUsdc) {
      return { ok: true, txHash: receipt.hash, gainedUsdc: gained, afterUsdc };
    }
    if (attempt < pollAttempts) {
      await new Promise((resolve) => setTimeout(resolve, pollDelayMs));
    }
  }
  return {
    ok: false,
    reason: 'SWAP_SHORT',
    detail: `USDC gained ${gained.toFixed(6)}, expected at least ${amountOutUsdc}`,
  };
}
