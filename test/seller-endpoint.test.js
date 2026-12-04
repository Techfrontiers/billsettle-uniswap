// Seller endpoint HTTP tests — the DataHub seller as a real process.
// Tests /health, /offer variants and /pay. /settle with a fake tx hash
// must refuse (it verifies the payment on-chain via the Sepolia RPC).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { USDC_ADDRESS } from '../src/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 28282;
const URL = `http://127.0.0.1:${PORT}`;

async function waitForHealth(url, tries = 30) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return await res.json();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not come up at ${url}`);
}

async function post(path, body) {
  const res = await fetch(`${URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('seller endpoint: health, offer variants, pay 402, settle refuses a fake payment', async (t) => {
  const child = spawn('node', ['src/seller/server.js'], {
    cwd: ROOT,
    env: { ...process.env, SELLER_ID: 'datahub', PORT: String(PORT) },
    stdio: 'ignore',
  });
  t.after(() => child.kill());

  const health = await waitForHealth(URL);
  assert.equal(health.ok, true);
  assert.equal(health.sellerId, 'datahub');
  assert.equal(health.wallet, '0xFd79634AF791054B86D30eB86c6e5DE03cE08048');

  const good = await post('/offer', { order: { goodsType: 'gold-price-report', maxPriceUsdc: 10 }, variant: 'good' });
  assert.equal(good.status, 200);
  assert.equal(good.data.ok, true);
  assert.equal(good.data.offer.priceUsdc, 5);
  assert.equal(good.data.offer.goodsType, 'gold-price-report');

  const mismatch = await post('/offer', { order: { goodsType: 'gold-price-report', maxPriceUsdc: 10 }, variant: 'mismatch' });
  assert.equal(mismatch.status, 200);
  assert.match(mismatch.data.offer.goodsDescription, /Crude oil/);

  const pay = await post('/pay', { priceUsdc: 5 });
  assert.equal(pay.status, 402);
  const accept = pay.data.accepts[0];
  assert.equal(accept.network, 'eip155:11155111');
  assert.equal(accept.asset.toLowerCase(), USDC_ADDRESS.toLowerCase());
  assert.equal(accept.amount, '5000000');
  assert.equal(accept.payTo, '0xFd79634AF791054B86D30eB86c6e5DE03cE08048');

  const settle = await post('/settle', {
    purchaseId: 'p-fake',
    paymentTxHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    priceUsdc: 5,
    goodsType: 'gold-price-report',
  });
  assert.equal(settle.status, 402);
  assert.equal(settle.data.ok, false);
  assert.equal(settle.data.reason, 'PAYMENT_NOT_VERIFIED');
});

// --- Settlement security, against the REAL on-chain transactions --------
// The S1 live run (Dec 4 2026, commit d7a1bd1) left two real Sepolia txs:
//   REAL_PAYMENT_TX — the agent paid 5 USDC to DataHub (block 12267867).
//   REAL_SWAP_TX    — the agent's swap; its USDC went to the agent, not
//                     the seller (block 12267866).
// These are public, immutable, and the strongest fixtures available: a
// fake tx can only prove the negative, these prove the positive too.
const REAL_PAYMENT_TX = '0xa10511e99f39dc906ee9d044b00d7806d2f2f95a419b25a0f9e9400429637fbb';
const REAL_SWAP_TX = '0xe8ecac3b7f93191e7e44a293af43650ab5294fa9620a46c97aaa2eb38103c317';
const PORT2 = 28283;
const URL2 = `http://127.0.0.1:${PORT2}`;

async function post2(path, body) {
  const res = await fetch(`${URL2}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function spawnSeller(port) {
  return spawn('node', ['src/seller/server.js'], {
    cwd: ROOT,
    env: { ...process.env, SELLER_ID: 'datahub', PORT: String(port) },
    stdio: 'ignore',
  });
}

test('seller endpoint: the real S1 payment settles, goods come from the seller, replay is refused', async (t) => {
  const child = spawnSeller(PORT2);
  t.after(() => child.kill());
  await waitForHealth(URL2);

  // The real 5 USDC payment settles — and the goods are the SELLER's own
  // offer even though the buyer asked for a different item in /settle.
  const settle = await post2('/settle', {
    purchaseId: 's1-live',
    paymentTxHash: REAL_PAYMENT_TX,
    priceUsdc: 5,
    goodsType: 'crude-oil-report', // buyer-supplied; must be ignored
  });
  assert.equal(settle.status, 200);
  assert.equal(settle.data.ok, true);
  assert.equal(settle.data.goods.type, 'gold-price-report', 'goods come from the seller, not the buyer');
  assert.match(settle.data.goods.description, /Gold price report/);
  assert.equal(settle.data.payment.blockNumber, 12267867);

  // Replay, same purchase: the same tx hash cannot settle twice.
  const replaySame = await post2('/settle', {
    purchaseId: 's1-live',
    paymentTxHash: REAL_PAYMENT_TX,
    priceUsdc: 5,
  });
  assert.equal(replaySame.status, 409);
  assert.equal(replaySame.data.reason, 'PAYMENT_ALREADY_USED');

  // Replay, different purchase: the tx hash is bound to the purchase it
  // already settled; it cannot be reused for another purchase.
  const replayOther = await post2('/settle', {
    purchaseId: 's1-other',
    paymentTxHash: REAL_PAYMENT_TX,
    priceUsdc: 5,
  });
  assert.equal(replayOther.status, 409);
  assert.equal(replayOther.data.reason, 'PAYMENT_ALREADY_USED');
});

test('seller endpoint: wrong amount and wrong recipient do not settle', async (t) => {
  const child = spawnSeller(PORT2);
  t.after(() => child.kill());
  await waitForHealth(URL2);

  // The real payment was 5 USDC; claiming it settled an 8 USDC purchase
  // must fail (amount is checked exactly).
  const wrongAmount = await post2('/settle', {
    purchaseId: 'p-wrong-amount',
    paymentTxHash: REAL_PAYMENT_TX,
    priceUsdc: 8,
  });
  assert.equal(wrongAmount.status, 402);
  assert.equal(wrongAmount.data.reason, 'PAYMENT_NOT_VERIFIED');

  // The swap tx moved USDC to the agent, not to the seller — it is not a
  // payment to this seller and must not settle anything.
  const wrongRecipient = await post2('/settle', {
    purchaseId: 'p-wrong-recipient',
    paymentTxHash: REAL_SWAP_TX,
    priceUsdc: 5,
  });
  assert.equal(wrongRecipient.status, 402);
  assert.equal(wrongRecipient.data.reason, 'PAYMENT_NOT_VERIFIED');
});
