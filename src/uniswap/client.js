// Uniswap Trading API client — the integration point judges audit first.
//
// Endpoints (docs: https://developers.uniswap.org/docs/trading/swapping-api):
//   GET  /check_approval  — whether the swapper must approve an ERC20 spend
//   POST /quote           — price a swap (returns quote + swapTransaction
//                            when no Permit2 signature is needed, e.g. native
//                            ETH input)
//   POST /swap            — turn a quote into a ready-to-sign swapTransaction
// Base: https://trade-api.gateway.uniswap.org/v1/
// Auth: header `x-api-key`.
//
// The API key is read at runtime from the file the owner placed by hand
// (.secrets/uniswap-api-key). It is never hardcoded, never logged, and
// never passed to any other service. Mock tests never call this module's
// live functions, so they need no key and no network.
//
// Defensive parsing: the API wraps the quote in different shapes across
// versions, and the docs' /swap reference page is currently a 404. Every
// accessor here tolerates the documented shape AND the common variants
// (data.quote vs top-level quote, swapTransaction nested vs top-level),
// and fails loudly with the raw response when nothing matches — a bad
// quote must never become a silent wrong transaction.

import { readFileSync } from 'node:fs';
import {
  AGENT_ADDRESS,
  CHAIN_ID,
  NATIVE_ETH,
  UNISWAP_API_BASE,
  UNISWAP_API_KEY_FILE,
  USDC_ADDRESS,
  USDC_DECIMALS,
} from '../config.js';

export const TRADE_API_BASE = UNISWAP_API_BASE;

let cachedKey = null;
export function readApiKey() {
  if (cachedKey) return cachedKey;
  try {
    cachedKey = readFileSync(UNISWAP_API_KEY_FILE, 'utf8').trim();
  } catch (err) {
    throw new Error(
      `Uniswap API key file not found: ${UNISWAP_API_KEY_FILE} (owner places it by hand; see README)`,
    );
  }
  if (!cachedKey) throw new Error(`Uniswap API key file is empty: ${UNISWAP_API_KEY_FILE}`);
  return cachedKey;
}

function headers() {
  return {
    'x-api-key': readApiKey(),
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

async function post(path, body) {
  const res = await fetch(`${TRADE_API_BASE}${path}`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const detail = data?.error?.message || data?.detail || data?.message || text.slice(0, 300);
    throw new Error(`Uniswap API ${path} failed (${res.status}): ${detail}`);
  }
  return data;
}

async function get(path, params) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${TRADE_API_BASE}${path}?${qs}`, {
    method: 'GET',
    headers: headers(),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const detail = data?.error?.message || data?.detail || data?.message || text.slice(0, 300);
    throw new Error(`Uniswap API ${path} failed (${res.status}): ${detail}`);
  }
  return data;
}

// --- /check_approval --------------------------------------------------------
// Only needed when the input token is an ERC20 (it must approve the
// Universal Router / Permit2). Native ETH input never needs approval, so
// the swap flow skips this for ETH. Returns { approvalNeeded, ... }.
export async function checkApproval({ tokenIn, tokenOut, amount, chainId = CHAIN_ID, swapper = AGENT_ADDRESS }) {
  const data = await get('/check_approval', {
    tokenIn,
    tokenOut,
    amount: String(amount),
    chainId: String(chainId),
    swapper,
  });
  return {
    approvalNeeded: Boolean(data.approvalNeeded ?? data.requiresApproval ?? false),
    raw: data,
  };
}

// --- /quote -----------------------------------------------------------------
// EXACT_OUTPUT: amount = the exact USDC the seller charges (smallest units).
// The agent wants exactly that much USDC out, so the swap delivers the
// payment amount and no more. protocols is restricted to AMM (V2/V3/V4)
// so the route is CLASSIC and the quote carries a ready swapTransaction —
// UniswapX (DUTCH) orders need a separate Permit2 signature flow that this
// demo deliberately does not build (see FEEDBACK.md).
export async function getQuote({
  amountOutUsdc,
  tokenIn = NATIVE_ETH,
  tokenOut = USDC_ADDRESS,
  chainId = CHAIN_ID,
  swapper = AGENT_ADDRESS,
  slippageTolerance = 0.5,
  protocols = ['V2', 'V3', 'V4'],
} = {}) {
  const amount = String(Math.round(amountOutUsdc * 10 ** USDC_DECIMALS));
  const data = await post('/quote', {
    tokenIn,
    tokenOut,
    tokenInChainId: chainId,
    tokenOutChainId: chainId,
    amount,
    type: 'EXACT_OUTPUT',
    swapper,
    slippageTolerance,
    protocols,
  });
  return parseQuote(data, { amountOutUsdc, tokenIn, tokenOut });
}

// Pull the quote out of the response, tolerating the shapes the API has
// returned in practice. The LIVE shape (verified Dec 4 2026, Sepolia) is:
//   top level: { routing: "CLASSIC", swapTransaction, swapGasFee, quote }
//   quote: { quoteId, input: { amount, token, maximumAmount },
//            output: { amount, token, recipient, minimumAmount }, ... }
// The docs show a flatter shape (quote.amountIn / quote.amountOut); both
// are handled. Throws when the response has no usable quote.
export function parseQuote(data, expected = {}) {
  const q = data?.quote ?? data;
  if (!q || typeof q !== 'object') {
    throw new Error(`Uniswap /quote returned no quote object: ${JSON.stringify(data).slice(0, 300)}`);
  }
  // Amounts live in quote.input / quote.output on the live API; the docs
  // show them flat as amountIn / amountOut.
  const amountIn = q.input?.amount ?? q.amountIn ?? q.inputAmount;
  const amountOut = q.output?.amount ?? q.amountOut ?? q.outputAmount;
  if (amountIn == null || amountOut == null) {
    throw new Error(`Uniswap /quote missing amounts: ${JSON.stringify(q).slice(0, 300)}`);
  }
  // routing + swapTransaction live at the TOP level on the live API.
  const swapTransaction = data.swapTransaction ?? q.swapTransaction ?? null;
  return {
    quoteId: q.quoteId ?? q.id ?? null,
    routing: data.routing ?? q.routing ?? q.routeType ?? 'unknown',
    amountIn: String(amountIn),
    amountOut: String(amountOut),
    tokenIn: q.input?.token ?? q.tokenIn ?? expected.tokenIn,
    tokenOut: q.output?.token ?? q.tokenOut ?? expected.tokenOut,
    chainId: q.chainId ?? CHAIN_ID,
    swapper: q.swapper ?? AGENT_ADDRESS,
    gasFee: q.gasFeeUSD ?? q.gasFee ?? data.swapGasFee ?? null,
    swapTransaction,
    raw: data,
  };
}

// --- /swap ------------------------------------------------------------------
// Turn a quote into the transaction the agent's wallet signs and submits.
// Only called when the quote did NOT already include a swapTransaction.
// The request body is the quote object itself (per the docs).
export async function getSwapTransaction(quote) {
  const data = await post('/swap', quote.raw ?? quote);
  const tx = data?.swapTransaction ?? data?.quote?.swapTransaction ?? null;
  if (!tx || !tx.to || !tx.data) {
    throw new Error(`Uniswap /swap returned no usable swapTransaction: ${JSON.stringify(data).slice(0, 300)}`);
  }
  return {
    to: tx.to,
    data: tx.data,
    value: String(tx.value ?? '0'),
    gasLimit: tx.gasLimit ? String(tx.gasLimit) : undefined,
    raw: data,
  };
}
