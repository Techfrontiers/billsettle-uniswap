// Seller endpoint HTTP tests — the DataHub seller as a real process.
// /offer creates the offer server-side (seller-issued purchaseId); /pay
// and /settle read the price from the seller's own store, never from a
// price the buyer sends. A fake payment must be refused (the seller
// verifies it on-chain via the Sepolia RPC).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { USDC_ADDRESS } from '../src/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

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

function spawnSeller(port, extraEnv = {}) {
  return spawn('node', ['src/seller/server.js'], {
    cwd: ROOT,
    env: { ...process.env, SELLER_ID: 'datahub', PORT: String(port), ...extraEnv },
    stdio: 'ignore',
  });
}

function poster(url) {
  return async (path, body) => {
    const res = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
}

async function offer(post, variant = 'good') {
  const r = await post('/offer', { order: { goodsType: 'gold-price-report', maxPriceUsdc: 10 }, variant });
  assert.equal(r.status, 200, `/offer ${variant} must succeed`);
  assert.ok(r.data.offer.purchaseId, 'the offer carries a seller-issued purchaseId');
  return r.data.offer;
}

test('seller endpoint: health, offer variants, pay 402 from the stored price, settle refuses a fake payment', async (t) => {
  const PORT = 28282;
  const URL = `http://127.0.0.1:${PORT}`;
  const child = spawnSeller(PORT);
  t.after(() => child.kill());
  const post = poster(URL);

  const health = await waitForHealth(URL);
  assert.equal(health.ok, true);
  assert.equal(health.sellerId, 'datahub');
  assert.equal(health.wallet, '0xFd79634AF791054B86D30eB86c6e5DE03cE08048');

  const good = await offer(post, 'good');
  assert.equal(good.priceUsdc, 5);
  assert.equal(good.goodsType, 'gold-price-report');

  const mismatch = await offer(post, 'mismatch');
  assert.match(mismatch.goodsDescription, /Crude oil/);

  // /pay takes the seller-issued purchaseId and prices from the stored
  // offer — there is no price in the request to lie about.
  const pay = await post('/pay', { purchaseId: good.purchaseId });
  assert.equal(pay.status, 402);
  const accept = pay.data.accepts[0];
  assert.equal(accept.network, 'eip155:11155111');
  assert.equal(accept.asset.toLowerCase(), USDC_ADDRESS.toLowerCase());
  assert.equal(accept.amount, '5000000');
  assert.equal(accept.payTo, '0xFd79634AF791054B86D30eB86c6e5DE03cE08048');

  // /pay for an offer the seller never issued is refused.
  const payUnknown = await post('/pay', { purchaseId: 'p-never-created' });
  assert.equal(payUnknown.status, 404);
  assert.equal(payUnknown.data.reason, 'OFFER_NOT_FOUND');

  // A fake payment tx hash is refused after on-chain verification fails.
  const settle = await post('/settle', {
    purchaseId: good.purchaseId,
    paymentTxHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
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

test('seller endpoint: the real S1 payment settles, goods come from the seller, replay is refused', async (t) => {
  const PORT = 28283;
  const URL = `http://127.0.0.1:${PORT}`;
  const child = spawnSeller(PORT);
  t.after(() => child.kill());
  const post = poster(URL);
  await waitForHealth(URL);

  const good = await offer(post, 'good');
  // The real 5 USDC payment settles — and the goods are the SELLER's own
  // offer even though the buyer asked for a different item in /settle.
  const settle = await post('/settle', {
    purchaseId: good.purchaseId,
    paymentTxHash: REAL_PAYMENT_TX,
    goodsType: 'crude-oil-report', // buyer-supplied; must be ignored
  });
  assert.equal(settle.status, 200);
  assert.equal(settle.data.ok, true);
  assert.equal(settle.data.goods.type, 'gold-price-report', 'goods come from the seller, not the buyer');
  assert.match(settle.data.goods.description, /Gold price report/);
  assert.equal(settle.data.payment.blockNumber, 12267867);

  // Replay, same purchase: the same tx hash cannot settle twice. The
  // purchase is already settled, so the precise reason is ALREADY_SETTLED
  // (still a 409 refusal of a replay).
  const replaySame = await post('/settle', {
    purchaseId: good.purchaseId,
    paymentTxHash: REAL_PAYMENT_TX,
  });
  assert.equal(replaySame.status, 409);
  assert.equal(replaySame.data.reason, 'ALREADY_SETTLED');

  // Replay, different purchase: create a second offer and try to settle
  // it with the already-used tx hash — the hash is bound to the purchase
  // it already settled.
  const other = await offer(post, 'good');
  const replayOther = await post('/settle', {
    purchaseId: other.purchaseId,
    paymentTxHash: REAL_PAYMENT_TX,
  });
  assert.equal(replayOther.status, 409);
  assert.equal(replayOther.data.reason, 'PAYMENT_ALREADY_USED');
});

test('seller endpoint: wrong amount and wrong recipient do not settle', async (t) => {
  const PORT = 28284;
  const URL = `http://127.0.0.1:${PORT}`;
  const child = spawnSeller(PORT);
  t.after(() => child.kill());
  const post = poster(URL);
  await waitForHealth(URL);

  // The real payment was 5 USDC; the stored offer price is 8 USDC, so
  // the payment does not match the price the seller trusts.
  const pricey = await offer(post, 'mismatch');
  assert.equal(pricey.priceUsdc, 8);
  const wrongAmount = await post('/settle', {
    purchaseId: pricey.purchaseId,
    paymentTxHash: REAL_PAYMENT_TX,
  });
  assert.equal(wrongAmount.status, 402);
  assert.equal(wrongAmount.data.reason, 'PAYMENT_NOT_VERIFIED');

  // The swap tx moved USDC to the agent, not to the seller — it is not a
  // payment to this seller and must not settle anything.
  const good = await offer(post, 'good');
  const wrongRecipient = await post('/settle', {
    purchaseId: good.purchaseId,
    paymentTxHash: REAL_SWAP_TX,
  });
  assert.equal(wrongRecipient.status, 402);
  assert.equal(wrongRecipient.data.reason, 'PAYMENT_NOT_VERIFIED');
});

// --- P0: the buyer must not be able to set the price the seller trusts --

test('seller endpoint: a buyer that lowers priceUsdc in /settle cannot underpay', async (t) => {
  const PORT = 28285;
  const URL = `http://127.0.0.1:${PORT}`;
  const child = spawnSeller(PORT);
  t.after(() => child.kill());
  const post = poster(URL);
  await waitForHealth(URL);

  // The stored offer price is 8 USDC. The buyer claims priceUsdc 5 in
  // the request and presents the real 5 USDC payment. Under the old code
  // the buyer's price was trusted, so this settled an 8 USDC purchase
  // for 5. Now the seller verifies against its stored 8 — it must fail.
  const pricey = await offer(post, 'mismatch');
  assert.equal(pricey.priceUsdc, 8);
  const underpay = await post('/settle', {
    purchaseId: pricey.purchaseId,
    paymentTxHash: REAL_PAYMENT_TX,
    priceUsdc: 5, // the buyer's lie; the seller must ignore it
  });
  assert.equal(underpay.status, 402);
  assert.equal(underpay.data.reason, 'PAYMENT_NOT_VERIFIED');

  // And the reverse: the buyer claims a LOWER price (1 USDC) on a 5 USDC
  // offer, presenting the real 5 USDC payment. The seller ignores the
  // buyer's price, verifies against its stored 5, and settles — proving
  // the request's priceUsdc is not trusted in either direction.
  const good = await offer(post, 'good');
  const settle = await post('/settle', {
    purchaseId: good.purchaseId,
    paymentTxHash: REAL_PAYMENT_TX,
    priceUsdc: 1, // ignored by the seller
  });
  assert.equal(settle.status, 200);
  assert.equal(settle.data.ok, true);
});

test('seller endpoint: a buyer that changes the purchaseId cannot settle', async (t) => {
  const PORT = 28286;
  const URL = `http://127.0.0.1:${PORT}`;
  const child = spawnSeller(PORT);
  t.after(() => child.kill());
  const post = poster(URL);
  await waitForHealth(URL);

  // A purchaseId the seller never issued settles nothing.
  const unknown = await post('/settle', {
    purchaseId: 'p-changed-by-buyer',
    paymentTxHash: REAL_PAYMENT_TX,
  });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.reason, 'OFFER_NOT_FOUND');

  // Swapping the purchaseId for a different real offer does not help
  // either: the payment is verified against THAT offer's stored price
  // (8 USDC here), not the price the buyer wanted (5 USDC).
  const pricey = await offer(post, 'mismatch');
  const swapped = await post('/settle', {
    purchaseId: pricey.purchaseId,
    paymentTxHash: REAL_PAYMENT_TX,
  });
  assert.equal(swapped.status, 402);
  assert.equal(swapped.data.reason, 'PAYMENT_NOT_VERIFIED');
});

test('seller endpoint: concurrent settles with the same tx hash succeed at most once', async (t) => {
  const PORT = 28287;
  const URL = `http://127.0.0.1:${PORT}`;
  const child = spawnSeller(PORT);
  t.after(() => child.kill());
  const post = poster(URL);
  await waitForHealth(URL);

  // Two DIFFERENT offers racing with the same payment tx hash. The
  // atomic claim lets exactly one through; the loser is refused with
  // PAYMENT_ALREADY_USED whether the winner is still verifying or
  // already settled.
  const firstOffer = await offer(post, 'good');
  const secondOffer = await offer(post, 'good');
  const [first, second] = await Promise.all([
    post('/settle', { purchaseId: firstOffer.purchaseId, paymentTxHash: REAL_PAYMENT_TX }),
    post('/settle', { purchaseId: secondOffer.purchaseId, paymentTxHash: REAL_PAYMENT_TX }),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409], 'exactly one settle succeeds');
  const refused = first.status === 409 ? first : second;
  assert.equal(refused.data.reason, 'PAYMENT_ALREADY_USED');
  const settled = first.status === 200 ? first : second;
  assert.equal(settled.data.ok, true);
});

test('seller endpoint: an expired offer — and an offer never created — cannot be paid or settled', async (t) => {
  // A short TTL (50 ms) so the test can watch an offer expire.
  const PORT = 28288;
  const URL = `http://127.0.0.1:${PORT}`;
  const child = spawnSeller(PORT, { BILLSETTLE_UNISWAP_OFFER_TTL_MS: '50' });
  t.after(() => child.kill());
  const post = poster(URL);
  await waitForHealth(URL);

  // Never created: both /pay and /settle refuse with 404.
  const payUnknown = await post('/pay', { purchaseId: 'p-never-created' });
  assert.equal(payUnknown.status, 404);
  assert.equal(payUnknown.data.reason, 'OFFER_NOT_FOUND');
  const settleUnknown = await post('/settle', { purchaseId: 'p-never-created', paymentTxHash: REAL_PAYMENT_TX });
  assert.equal(settleUnknown.status, 404);
  assert.equal(settleUnknown.data.reason, 'OFFER_NOT_FOUND');

  // Created, then expired: both /pay and /settle refuse with 410.
  const good = await offer(post, 'good');
  await new Promise((r) => setTimeout(r, 120));
  const payExpired = await post('/pay', { purchaseId: good.purchaseId });
  assert.equal(payExpired.status, 410);
  assert.equal(payExpired.data.reason, 'OFFER_EXPIRED');
  const settleExpired = await post('/settle', { purchaseId: good.purchaseId, paymentTxHash: REAL_PAYMENT_TX });
  assert.equal(settleExpired.status, 410);
  assert.equal(settleExpired.data.reason, 'OFFER_EXPIRED');
});
