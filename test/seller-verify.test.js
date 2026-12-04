// Seller payment verification tests — the attack cases.
// verifyPaymentOnChain is unit-tested with a mock provider returning
// crafted receipts, so each check (sender, token, recipient, amount,
// receipt status) is pinned by a case that must fail and one that must
// pass. The real on-chain settlement is covered by the HTTP tests in
// seller-endpoint.test.js (real S1 payment tx).

import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { verifyPaymentOnChain } from '../src/seller/verify.js';
import { USDC_ADDRESS, WETH_ADDRESS } from '../src/config.js';

const AGENT = '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878';
const SELLER = '0xFd79634AF791054B86D30eB86c6e5DE03cE08048';
const OTHER = '0x0000000000000000000000000000000000000001';
const TX = `0x${'ab'.repeat(32)}`;

const iface = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);

function transferLog({ token, from, to, value }) {
  const { topics, data } = iface.encodeEventLog('Transfer', [from, to, BigInt(value)]);
  return { address: token, topics, data };
}

function receipt(logs, status = 1) {
  return { status, blockNumber: 12267867, logs };
}

function mockProvider(receiptForHash) {
  return { getTransactionReceipt: async () => receiptForHash };
}

const correctLog = () => transferLog({ token: USDC_ADDRESS, from: AGENT, to: SELLER, value: 5000000 });

test('verifyPaymentOnChain accepts the exact payment from the agent to the seller', async () => {
  const result = await verifyPaymentOnChain(TX, {
    expectedUsdc: 5,
    sellerWallet: SELLER,
    provider: mockProvider(receipt([correctLog()])),
  });
  assert.equal(result.ok, true);
  assert.equal(result.txHash, TX);
  assert.equal(result.blockNumber, 12267867);
});

test('verifyPaymentOnChain refuses a payment from the wrong sender', async () => {
  // Same amount, same seller — but paid by someone else's wallet. The
  // seller must not release goods for a payment the buyer did not make
  // (e.g. a payment the seller received from an unrelated buyer).
  const log = transferLog({ token: USDC_ADDRESS, from: OTHER, to: SELLER, value: 5000000 });
  const result = await verifyPaymentOnChain(TX, {
    expectedUsdc: 5,
    sellerWallet: SELLER,
    provider: mockProvider(receipt([log])),
  });
  assert.equal(result.ok, false);
  assert.match(result.detail, /no USDC Transfer/);
});

test('verifyPaymentOnChain refuses a Transfer from the wrong token contract', async () => {
  // A Transfer log from WETH (not USDC) to the seller for the same
  // amount is not a USDC payment.
  const log = transferLog({ token: WETH_ADDRESS, from: AGENT, to: SELLER, value: 5000000 });
  const result = await verifyPaymentOnChain(TX, {
    expectedUsdc: 5,
    sellerWallet: SELLER,
    provider: mockProvider(receipt([log])),
  });
  assert.equal(result.ok, false);
});

test('verifyPaymentOnChain refuses a payment to the wrong seller wallet', async () => {
  // USDC paid by the agent, exact amount — but to a different address
  // than this seller. (The swap tx is a live example: its USDC went to
  // the agent, not the seller.)
  const log = transferLog({ token: USDC_ADDRESS, from: AGENT, to: OTHER, value: 5000000 });
  const result = await verifyPaymentOnChain(TX, {
    expectedUsdc: 5,
    sellerWallet: SELLER,
    provider: mockProvider(receipt([log])),
  });
  assert.equal(result.ok, false);
});

test('verifyPaymentOnChain refuses the wrong amount', async () => {
  const log = transferLog({ token: USDC_ADDRESS, from: AGENT, to: SELLER, value: 8000000 });
  const result = await verifyPaymentOnChain(TX, {
    expectedUsdc: 5,
    sellerWallet: SELLER,
    provider: mockProvider(receipt([log])),
  });
  assert.equal(result.ok, false);
});

test('verifyPaymentOnChain refuses a failed receipt (status 0)', async () => {
  const result = await verifyPaymentOnChain(TX, {
    expectedUsdc: 5,
    sellerWallet: SELLER,
    provider: mockProvider(receipt([correctLog()], 0)),
  });
  assert.equal(result.ok, false);
  assert.match(result.detail, /receipt status 0/);
});

test('verifyPaymentOnChain refuses when there is no receipt', async () => {
  const result = await verifyPaymentOnChain(TX, {
    expectedUsdc: 5,
    sellerWallet: SELLER,
    provider: mockProvider(null),
  });
  assert.equal(result.ok, false);
  assert.match(result.detail, /no receipt/);
});

test('verifyPaymentOnChain finds the right log among unrelated logs', async () => {
  // A real swap receipt carries many logs (WETH wrap/unwrap, pool
  // transfers). The verifier must skip the wrong-token logs and find
  // the USDC Transfer from the agent to the seller.
  const wethLog = transferLog({ token: WETH_ADDRESS, from: AGENT, to: SELLER, value: 5000000 });
  const result = await verifyPaymentOnChain(TX, {
    expectedUsdc: 5,
    sellerWallet: SELLER,
    provider: mockProvider(receipt([wethLog, correctLog()])),
  });
  assert.equal(result.ok, true);
});
