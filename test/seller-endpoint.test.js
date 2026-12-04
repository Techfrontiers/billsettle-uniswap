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
