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
    swapTransaction: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '2000000000000000' },
    ...overrides,
  };
}

const richBalance = async () => 1.0; // 1 ETH — enough for any demo swap

test('parseQuote reads the documented shape', () => {
  const q = parseQuote({ quote: { quoteId: 'q1', routing: 'CLASSIC', amountIn: '2000000000000000', amountOut: '5000000', swapTransaction: { to: '0xabc', data: '0x1' } } });
  assert.equal(q.quoteId, 'q1');
  assert.equal(q.routing, 'CLASSIC');
  assert.equal(q.amountIn, '2000000000000000');
  assert.equal(q.amountOut, '5000000');
  assert.ok(q.swapTransaction);
});

test('parseQuote tolerates the top-level shape (no data.quote wrapper)', () => {
  const q = parseQuote({ quoteId: 'q2', routing: 'CLASSIC', amountIn: '100', amountOut: '5000000' });
  assert.equal(q.quoteId, 'q2');
  assert.equal(q.amountOut, '5000000');
});

test('parseQuote throws when the response has no usable amounts', () => {
  assert.throws(() => parseQuote({ quote: { routing: 'CLASSIC' } }), /missing amounts/);
  assert.throws(() => parseQuote({}), /no quote object|missing amounts/);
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
  const result = await verifySwap(
    { hash: '0xabc', status: 1 },
    { beforeUsdc: 0, amountOutUsdc: 5, getTokenBalanceFn: async () => 0 },
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'SWAP_SHORT');
});

test('USDC unit conversion round-trips', () => {
  assert.equal(usdcToSmallest(5).toString(), '5000000');
  assert.equal(smallestToUsdc('5000000'), 5);
  assert.equal(smallestToUsdc(usdcToSmallest(8.5)), 8.5);
});
