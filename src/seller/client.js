// Seller client — how the buyer agent talks to a seller endpoint.
// Used in live mode (the mock mode builds purchases from mock.js directly).

import { SELLER_URL, SELLER_QUICKDATA_URL, USDC_ADDRESS, USDC_DECIMALS } from '../config.js';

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

// Fetch the seller's payment requirements — the HTTP 402 Payment Required
// response. This is the x402-style handshake: the buyer asks "how do I
// pay?" and the seller answers with `accepts` (scheme, network, asset,
// amount, payTo). The buyer MUST verify those terms (verifyAccepts) before
// swapping or paying; it never pays on the seller's word alone.
export async function fetchPaymentRequirements(purchase) {
  const sellerUrl = sellerUrlFor(purchase.sellerId);
  // The purchaseId is the seller-issued one from /offer: /pay reads the
  // price from the seller's stored offer, never from a price we send.
  const { status, data } = await post(`${sellerUrl}/pay`, { purchaseId: purchase.id });
  if (status !== 402 || !Array.isArray(data.accepts)) {
    throw new Error(`seller ${sellerUrl} /pay failed (${status}): ${JSON.stringify(data).slice(0, 200)}`);
  }
  return { accepts: data.accepts };
}

// Verify the seller's 402 `accepts` against the offer the buyer already
// has and the allowlisted seller wallet. Every field must match exactly:
//   scheme 'exact' (no other scheme is executed),
//   network 'eip155:11155111' (Sepolia — no other chain),
//   asset the configured USDC (no other token),
//   amount exactly the offer price in smallest units,
//   payTo exactly the allowlisted seller wallet (no redirect).
// A seller that asks for a different network, asset, amount or wallet is
// refused — the buyer will not swap ETH for a payment it cannot verify.
export function verifyAccepts(accepts, { priceUsdc, sellerWallet }) {
  if (!Array.isArray(accepts) || accepts.length === 0) {
    return { ok: false, reason: 'NO_ACCEPTS', detail: 'seller returned no payment options' };
  }
  const accept = accepts[0];
  if (accept.scheme !== 'exact') {
    return { ok: false, reason: 'ACCEPTS_WRONG_SCHEME', detail: `scheme ${accept.scheme} is not exact` };
  }
  if (accept.network !== 'eip155:11155111') {
    return { ok: false, reason: 'ACCEPTS_WRONG_NETWORK', detail: `network ${accept.network} is not eip155:11155111 (Sepolia)` };
  }
  if (String(accept.asset).toLowerCase() !== USDC_ADDRESS.toLowerCase()) {
    return { ok: false, reason: 'ACCEPTS_WRONG_ASSET', detail: `asset ${accept.asset} is not USDC ${USDC_ADDRESS}` };
  }
  const expectedAmount = String(Math.round(priceUsdc * 10 ** USDC_DECIMALS));
  if (String(accept.amount) !== expectedAmount) {
    return { ok: false, reason: 'ACCEPTS_WRONG_AMOUNT', detail: `accepts amount ${accept.amount} != offer price ${expectedAmount} (smallest units)` };
  }
  if (String(accept.payTo).toLowerCase() !== String(sellerWallet).toLowerCase()) {
    return { ok: false, reason: 'ACCEPTS_WRONG_PAYTO', detail: `accepts payTo ${accept.payTo} is not the allowlisted seller wallet ${sellerWallet}` };
  }
  return { ok: true, accept };
}

// Verify delivery: ask the seller to settle (it verifies the payment
// on-chain against its own stored offer price) and release the goods.
// The price and goods come from the seller's offer — this request sends
// no priceUsdc and no goodsType, so there is nothing for a buyer to lie
// about. Returns { ok, goods } or { ok:false, detail }.
export async function fetchDelivery(purchase, paymentTxHash) {
  const sellerUrl = sellerUrlFor(purchase.sellerId);
  const { status, data } = await post(`${sellerUrl}/settle`, {
    purchaseId: purchase.id,
    paymentTxHash,
  });
  if (status !== 200 || !data.ok) {
    return { ok: false, detail: data.detail || `settle failed (${status})` };
  }
  return { ok: true, goods: data.goods };
}
