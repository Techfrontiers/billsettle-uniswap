// Uniswap module tests — quote parsing and swap-plan validation.
// No API key, no network: the quote function and the balance reads are
// injected. The real /quote call is exercised only in the live test.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuote } from '../src/uniswap/client.js';
import { buildSwapPlan, verifySwap, usdcToSmallest, smallestToUsdc } from '../src/uniswap/swap.js';
import { UNIVERSAL_ROUTER_ADDRESS, USDC_ADDRESS } from '../src/config.js';

const purchase = { id: 'p1', sellerId: 'datahub', priceUsdc: 5 };

function goodQuote(overrides = {}) {
  return {
    quoteId: 'q1',
    routing: 'CLASSIC',
    amountIn: '2000000000000000', // 0.002 ETH
    amountOut: '5000000', // 5 USDC
    tokenIn: '0x0000000000000000000000000000000000000000',
    tokenOut: USDC_ADDRESS,
    chainId: 11155111,
    swapper: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878',
    swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '2000000000000000' },
    ...overrides,
  };
}

const richBalance = async () => 1.0; // 1 ETH — enough for any demo swap

test('parseQuote reads the LIVE shape (verified Dec 4 2026, Sepolia)', () => {
  // The exact shape the live /quote endpoint returned for 5 USDC out:
  // routing + swapTransaction at the top level, amounts in quote.input /
  // quote.output. This is the shape that matters — the docs' flatter shape
  // is only a fallback.
  const live = {
    requestId: 'r1',
    routing: 'CLASSIC',
    isTokenApprovalApplicable: false,
    swapTransaction: {
      to: '0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3',
      value: '0x60e947af2c4f',
      data: '0x1234',
      gasLimit: '384697',
    },
    swapGasFee: '216870439586',
    quote: {
      quoteId: '01a23f9a-bf16-8000-aa23-741549270100',
      chainId: 11155111,
      swapper: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878',
      tradeType: 'EXACT_OUTPUT',
      input: { amount: '106024921700441', token: '0x0000000000000000000000000000000000000000', maximumAmount: '106555046308943' },
      output: { amount: '5000000', token: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', recipient: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878', minimumAmount: '5000000' },
      slippage: 0.5,
      gasFeeUSD: '0.006042035182076899',
      routeString: '[v3] 100.00% = [0.01%] 0xFeEd501c2B21D315F04946F85fC6416B640240b5',
      blockNumber: 12267709,
    },
  };
  const q = parseQuote(live);
  assert.equal(q.quoteId, '01a23f9a-bf16-8000-aa23-741549270100');
  assert.equal(q.routing, 'CLASSIC');
  assert.equal(q.amountIn, '106024921700441');
  assert.equal(q.amountOut, '5000000');
  assert.equal(q.tokenIn, '0x0000000000000000000000000000000000000000');
  assert.equal(q.tokenOut.toLowerCase(), '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238');
  assert.equal(q.chainId, 11155111);
  assert.equal(q.swapper, '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878');
  assert.equal(q.maximumAmountIn, '106555046308943');
  assert.equal(q.minimumAmountOut, '5000000');
  assert.ok(q.swapTransaction);
  assert.equal(q.swapTransaction.to.toLowerCase(), '0x7e4f6c5e954da5c61b3423d81e2277431ac043f3');
  // The live swap value is hex and equals the maximum input exactly
  // (the router receives the max and refunds the excess) — parseQuote
  // normalizes it to a decimal string.
  assert.equal(q.swapTransaction.value, '106555046308943');
});

test('parseQuote reads the documented shape', () => {
  const q = parseQuote({ quote: { quoteId: 'q1', routing: 'CLASSIC', amountIn: '2000000000000000', amountOut: '5000000', tokenIn: '0x0000000000000000000000000000000000000000', tokenOut: USDC_ADDRESS, chainId: 11155111, swapper: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878', swapTransaction: { to: '0xabc', data: '0x1' } } });
  assert.equal(q.quoteId, 'q1');
  assert.equal(q.routing, 'CLASSIC');
  assert.equal(q.amountIn, '2000000000000000');
  assert.equal(q.amountOut, '5000000');
  assert.ok(q.swapTransaction);
});

test('parseQuote tolerates the top-level shape (no data.quote wrapper)', () => {
  const q = parseQuote({ quoteId: 'q2', routing: 'CLASSIC', amountIn: '100', amountOut: '5000000', tokenIn: '0x0000000000000000000000000000000000000000', tokenOut: USDC_ADDRESS, chainId: 11155111, swapper: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878' });
  assert.equal(q.quoteId, 'q2');
  assert.equal(q.amountOut, '5000000');
});

test('parseQuote throws when the response has no usable amounts', () => {
  assert.throws(() => parseQuote({ quote: { routing: 'CLASSIC' } }), /missing amounts/);
  assert.throws(() => parseQuote({}), /no quote object|missing amounts/);
});

// --- P1: parseQuote fails closed when the raw response omits an identity field ---
// A quote that does not identify its token, chain or swapper cannot be
// validated — the parser must throw instead of filling from the request.

test('parseQuote throws when tokenIn is missing from the response', () => {
  const noTokenIn = { quote: { quoteId: 'q', chainId: 11155111, swapper: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878', input: { amount: '100', maximumAmount: '101' }, output: { amount: '5000000', token: USDC_ADDRESS } } };
  assert.throws(() => parseQuote(noTokenIn), /missing tokenIn/);
});

test('parseQuote throws when tokenOut is missing from the response', () => {
  const noTokenOut = { quote: { quoteId: 'q', chainId: 11155111, swapper: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878', input: { amount: '100', token: '0x0000000000000000000000000000000000000000', maximumAmount: '101' }, output: { amount: '5000000' } } };
  assert.throws(() => parseQuote(noTokenOut), /missing tokenOut/);
});

test('parseQuote throws when chainId is missing from the response', () => {
  const noChain = { quote: { quoteId: 'q', swapper: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878', input: { amount: '100', token: '0x0000000000000000000000000000000000000000', maximumAmount: '101' }, output: { amount: '5000000', token: USDC_ADDRESS } } };
  assert.throws(() => parseQuote(noChain), /missing chainId/);
});

test('parseQuote throws when swapper is missing from the response', () => {
  const noSwapper = { quote: { quoteId: 'q', chainId: 11155111, input: { amount: '100', token: '0x0000000000000000000000000000000000000000', maximumAmount: '101' }, output: { amount: '5000000', token: USDC_ADDRESS } } };
  assert.throws(() => parseQuote(noSwapper), /missing swapper/);
});

test('buildSwapPlan accepts a good CLASSIC quote', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote(),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, true);
  assert.equal(result.plan.routing, 'CLASSIC');
  assert.equal(result.plan.amountOutUsdc, 5);
  assert.equal(result.plan.tx.to.toLowerCase(), UNIVERSAL_ROUTER_ADDRESS.toLowerCase());
});

test('buildSwapPlan refuses a quote that delivers less USDC than the price', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ amountOut: '4000000' }), // 4 USDC, need 5
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_SHORT');
});

test('buildSwapPlan refuses non-CLASSIC (UniswapX/Dutch) routing', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ routing: 'DUTCH_V3', swapTransaction: null }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'NON_CLASSIC_ROUTING');
});

test('buildSwapPlan refuses a quote for the wrong input token (not native ETH)', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ tokenIn: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14' }), // WETH, not native ETH
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_WRONG_TOKEN_IN');
});

test('buildSwapPlan refuses a quote for the wrong output token (not USDC)', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ tokenOut: '0x0000000000000000000000000000000000000001' }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_WRONG_TOKEN_OUT');
});

test('buildSwapPlan refuses a quote on the wrong chain (not Sepolia)', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ chainId: 1 }), // mainnet, not Sepolia
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_WRONG_CHAIN');
});

test('buildSwapPlan refuses a quote for a different swapper (not the agent wallet)', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ swapper: '0x0000000000000000000000000000000000000001' }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_WRONG_SWAPPER');
});

test('buildSwapPlan refuses a swap to a non-Router destination', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ swapTransaction: { to: '0x0000000000000000000000000000000000000001', data: '0x1', value: '1' } }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'BAD_ROUTER');
});

test('buildSwapPlan refuses when the agent cannot fund the swap + gas', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote(),
    getEthBalanceFn: async () => 0.001, // less than 0.002 input + 0.002 reserve
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'INSUFFICIENT_ETH');
});

// --- P1: the swap tx value must match the quote's input ---
// Live semantics (EXACT_OUTPUT): swapTransaction.value ==
// input.maximumAmount (the router receives the max and refunds the
// excess); input.amount is the pre-slippage estimate. The value must
// cover the estimate but never exceed the slippage-capped maximum.

test('buildSwapPlan accepts the live value (value == maximumAmount, hex)', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => ({
      quoteId: 'q-live',
      routing: 'CLASSIC',
      amountIn: '106024921700441',
      amountOut: '5000000',
      maximumAmountIn: '106555046308943',
      tokenIn: '0x0000000000000000000000000000000000000000',
      tokenOut: USDC_ADDRESS,
      chainId: 11155111,
      swapper: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878',
      swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '0x60e947af2c4f' },
    }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, true);
});

test('buildSwapPlan refuses a swap value below the quoted input', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({
      maximumAmountIn: '2100000000000000',
      swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '1000000000000000' },
    }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_VALUE_LOW');
});

test('buildSwapPlan refuses a swap value above the quoted maximum input', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({
      maximumAmountIn: '1900000000000000',
      swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '2000000000000000' },
    }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_VALUE_HIGH');
});

test('buildSwapPlan refuses a swap value that differs from the quoted input when no maximum is given', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({
      swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '1000000000000000' },
    }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_VALUE_MISMATCH');
});

// --- P1: balance preflight uses the ACTUAL tx value, not amountIn ---
// For EXACT_OUTPUT the tx value is the slippage-capped maximum
// (maximumAmountIn), which exceeds the estimated input (amountIn). A
// balance that covers amountIn + gas but not the tx value + gas must
// be refused - the router receives txValue, so that is what the agent
// must hold. A missing tx value is refused (fail closed); amountIn is
// never substituted for it.

test('buildSwapPlan refuses a balance that covers amountIn + gas but not the tx value + gas', async () => {
  // amountIn 0.001 ETH, tx value (== maximum) 0.002 ETH, reserve 0.002.
  // Balance 0.0035 covers amountIn + gas (0.003) but not the tx value
  // + gas (0.004) - the old amountIn-based check would have approved it.
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({
      amountIn: '1000000000000000',
      maximumAmountIn: '2000000000000000',
      swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '2000000000000000' },
    }),
    getEthBalanceFn: async () => 0.0035,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'INSUFFICIENT_ETH');
});

test('buildSwapPlan passes a balance that covers the tx value + gas', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({
      amountIn: '1000000000000000',
      maximumAmountIn: '2000000000000000',
      swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '2000000000000000' },
    }),
    getEthBalanceFn: async () => 0.005,
  });
  assert.equal(result.ok, true);
  // The plan carries the validated tx value, not the estimated input.
  assert.equal(result.plan.tx.value, '2000000000000000');
  assert.equal(result.plan.amountInEth, 0.001);
});

test('buildSwapPlan refuses a swapTransaction with no value (fail closed)', async () => {
  // parseQuote produces value: null when the API omits it - amountIn
  // must never be substituted for the missing value.
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({
      swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: null },
    }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_VALUE_MISSING');
});

test('buildSwapPlan refuses a swapTransaction with a non-numeric value', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({
      swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: 'not-a-number' },
    }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_VALUE_INVALID');
});

test('buildSwapPlan refuses a tx value above the maximum before the balance check', async () => {
  // Existing behavior, preserved: the value check fires first, so a
  // value above the maximum is refused even with a rich balance.
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({
      amountIn: '1000000000000000',
      maximumAmountIn: '2000000000000000',
      swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '3000000000000000' },
    }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_VALUE_HIGH');
});

// --- P1: Rule 0 fails closed when an identity field is absent ---

test('buildSwapPlan refuses a quote with no tokenIn', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ tokenIn: undefined }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_MISSING_TOKEN_IN');
});

test('buildSwapPlan refuses a quote with no tokenOut', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ tokenOut: undefined }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_MISSING_TOKEN_OUT');
});

test('buildSwapPlan refuses a quote with no chainId', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ chainId: undefined }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_MISSING_CHAIN');
});

test('buildSwapPlan refuses a quote with no swapper', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ swapper: undefined }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_MISSING_SWAPPER');
});

test('buildSwapPlan reports a failed quote instead of crashing', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => { throw new Error('no liquidity for this pair'); },
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'QUOTE_FAILED');
  assert.match(result.detail, /no liquidity/);
});

test('buildSwapPlan falls back to /swap when the quote has no swapTransaction', async () => {
  const result = await buildSwapPlan(purchase, {
    quoteFn: async () => goodQuote({ swapTransaction: null }),
    swapFn: async () => ({ to: UNIVERSAL_ROUTER_ADDRESS, data: '0x9', value: '2000000000000000' }),
    getEthBalanceFn: richBalance,
  });
  assert.equal(result.ok, true);
  assert.equal(result.plan.tx.data, '0x9');
});

test('verifySwap accepts a successful receipt with the USDC gain', async () => {
  const result = await verifySwap(
    { hash: '0xabc', status: 1 },
    { beforeUsdc: 0, amountOutUsdc: 5, getTokenBalanceFn: async () => 5 },
  );
  assert.equal(result.ok, true);
  assert.equal(result.gainedUsdc, 5);
});

test('verifySwap refuses a failed receipt', async () => {
  const result = await verifySwap(
    { hash: '0xabc', status: 0 },
    { beforeUsdc: 0, amountOutUsdc: 5, getTokenBalanceFn: async () => 0 },
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'SWAP_TX_FAILED');
});

test('verifySwap refuses a receipt with no USDC gain', async () => {
  let reads = 0;
  const result = await verifySwap(
    { hash: '0xabc', status: 1 },
    { beforeUsdc: 0, amountOutUsdc: 5, getTokenBalanceFn: async () => { reads++; return 0; }, pollAttempts: 3, pollDelayMs: 0 },
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'SWAP_SHORT');
  assert.equal(reads, 3, 'must poll a bounded number of times, then give up');
});

// --- verifySwap balance poll: the Dec 4 2026 15:2x S1 stale read ----------
// The S1 swap tx 0x6944bdfe... succeeded (status 1, block 12268384, 5 USDC
// to the agent) but verifySwap read the balance from a stale RPC node and
// reported SWAP_SHORT with gained 0.000000. The balance read must be
// polled until the gain is visible; a genuine shortfall still fails
// closed after the attempts are exhausted.
test('verifySwap accepts when the balance is stale on first reads then appears', async () => {
  let reads = 0;
  const result = await verifySwap(
    { hash: '0xabc', status: 1 },
    {
      beforeUsdc: 5, amountOutUsdc: 5,
      getTokenBalanceFn: async () => { reads++; return reads <= 2 ? 5 : 10; }, // stale node: first 2 reads see the pre-swap balance
      pollDelayMs: 0,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.gainedUsdc, 5);
  assert.equal(reads, 3, 'must retry until the gain is visible');
});

test('USDC unit conversion round-trips', () => {
  assert.equal(usdcToSmallest(5).toString(), '5000000');
  assert.equal(smallestToUsdc('5000000'), 5);
  assert.equal(smallestToUsdc(usdcToSmallest(8.5)), 8.5);
});
