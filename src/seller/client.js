// Seller client — how the buyer agent talks to a seller endpoint.
// Used in live mode (the mock mode builds purchases from mock.js directly).

import { SELLER_URL, SELLER_QUICKDATA_URL } from '../config.js';

export function sellerUrlFor(sellerId) {
  if (sellerId === 'quickdata') return SELLER_QUICKDATA_URL;
  return SELLER_URL;
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// Fetch an offer from a seller for an order. variant picks the demo offer
// ('good' | 'mismatch' | 'bad').
export async function fetchOffer(sellerUrl, order, variant = 'good') {
  const { status, data } = await post(`${sellerUrl}/offer`, { order, variant });
  if (status !== 200 || !data.ok || !data.offer) {
    throw new Error(`seller ${sellerUrl} /offer failed (${status}): ${data.detail || JSON.stringify(data).slice(0, 200)}`);
  }
  return data.offer;
}

// Verify delivery: ask the seller to settle (it verifies the payment
// on-chain) and release the goods. Returns { ok, goods } or { ok:false, detail }.
export async function fetchDelivery(purchase, paymentTxHash) {
  const sellerUrl = sellerUrlFor(purchase.sellerId);
  const { status, data } = await post(`${sellerUrl}/settle`, {
    purchaseId: purchase.id,
    paymentTxHash,
    priceUsdc: purchase.priceUsdc,
    goodsType: purchase.goodsType,
  });
  if (status !== 200 || !data.ok) {
    return { ok: false, detail: data.detail || `settle failed (${status})` };
  }
  return { ok: true, goods: data.goods };
}
