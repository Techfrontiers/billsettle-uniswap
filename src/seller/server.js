// Seller endpoint — a simple seller agent (DataHub by default).
// It prices in USDC on Sepolia and releases goods only after verifying the
// payment on-chain. Run with `npm run seller` (DataHub, :28182) or
// `SELLER_ID=quickdata npm run seller` (QuickData, :28183).
//
// Endpoints:
//   GET  /health — { ok, sellerId, wallet }
//   POST /offer  — { order, variant } -> the offer for this order. The
//                  offer is created SERVER-SIDE and carries a seller-issued
//                  purchaseId (the buyer does not invent it). The price,
//                  goods and expiry live in the seller's own store
//                  (src/seller/offers.js) — the buyer never sets them.
//                  variant: 'good' | 'mismatch' | 'bad' (demo only — a real
//                  seller serves its own offer; the variant exists so the
//                  three demo scenarios are deterministic).
//   POST /pay    — { purchaseId } -> x402-style 402: the payment details
//                  for THIS offer (network sepolia, asset USDC, amount,
//                  payTo). The amount comes from the seller's stored offer
//                  price, never from a price the buyer sends.
//   POST /settle — { purchaseId, paymentTxHash } -> verifies the payment
//                  on-chain against the STORED offer price (receipt status
//                  1 + a USDC Transfer log FROM the authorized buyer wallet
//                  TO this seller for exactly the stored amount). A
//                  priceUsdc or goodsType in the request body is IGNORED —
//                  the seller's stored offer is authoritative, so a buyer
//                  cannot lower the price or swap the goods. The tx hash
//                  is claimed atomically before verification, so two
//                  concurrent settles with the same tx hash can succeed at
//                  most once; a failed verification releases the claim.
//                  The goods released are the SELLER's own offer. No
//                  payment, no goods.
//
// Offer TTL: 15 minutes by default (BILLSETTLE_UNISWAP_OFFER_TTL_MS
// overrides it). An expired offer can neither be paid nor settled.

import { createServer } from 'node:http';
import { SELLER_PORT, SELLER_QUICKDATA_PORT, USDC_ADDRESS, USDC_DECIMALS, OFFER_TTL_MS } from '../config.js';
import { findSeller } from './registry.js';
import { MOCK_SELLERS } from './mock.js';
import { verifyPaymentOnChain } from './verify.js';
import { createOfferStore } from './offers.js';

const SELLER_ID = process.env.SELLER_ID || 'datahub';
const PORT = Number(process.env.PORT || (SELLER_ID === 'quickdata' ? SELLER_QUICKDATA_PORT : SELLER_PORT));
const seller = findSeller(SELLER_ID) || MOCK_SELLERS[SELLER_ID];
const mock = MOCK_SELLERS[SELLER_ID];
const wallet = seller.wallet;

// The seller's own record of its offers — the trust root for settlement
// price integrity (see src/seller/offers.js).
const offerStore = createOfferStore({ ttlMs: OFFER_TTL_MS });

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function respond(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// Map a claim/settle refusal to its HTTP status.
function claimStatus(reason) {
  if (reason === 'OFFER_NOT_FOUND') return 404;
  if (reason === 'OFFER_EXPIRED') return 410;
  return 409; // ALREADY_SETTLED | SETTLE_IN_PROGRESS | PAYMENT_ALREADY_USED
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return respond(res, 200, { ok: true, sellerId: SELLER_ID, wallet, chainId: 11155111 });
    }
    if (req.method === 'POST' && req.url === '/offer') {
      const body = await readJson(req);
      const variant = body.variant || 'good';
      const offer = mock[`${variant}Offer`] || mock.goodOffer;
      if (!offer) return respond(res, 400, { ok: false, reason: 'NO_OFFER', detail: `no ${variant} offer for ${SELLER_ID}` });
      // The offer is created server-side: the purchaseId, price, goods and
      // expiry are the seller's own record. The buyer cannot invent or
      // alter any of them.
      const record = offerStore.createOffer({
        sellerId: SELLER_ID,
        sellerWallet: wallet,
        goodsType: offer.goodsType,
        goodsDate: offer.goodsDate,
        goodsDescription: offer.goodsDescription,
        priceUsdc: offer.priceUsdc,
      });
      return respond(res, 200, {
        ok: true,
        offer: {
          purchaseId: record.purchaseId,
          sellerId: SELLER_ID,
          sellerName: seller.sellerName,
          sellerWallet: wallet,
          goodsType: record.goodsType,
          goodsDate: record.goodsDate,
          goodsDescription: record.goodsDescription,
          priceUsdc: record.priceUsdc,
          expiresAt: new Date(record.expiresAt).toISOString(),
        },
      });
    }
    if (req.method === 'POST' && req.url === '/pay') {
      const body = await readJson(req);
      const { purchaseId } = body;
      if (!purchaseId) return respond(res, 400, { ok: false, reason: 'INVALID_REQUEST', detail: 'need purchaseId' });
      const offer = offerStore.getOffer(purchaseId);
      if (!offer) return respond(res, 404, { ok: false, reason: 'OFFER_NOT_FOUND', detail: `no offer ${purchaseId} from this seller` });
      if (offerStore.isExpired(offer)) return respond(res, 410, { ok: false, reason: 'OFFER_EXPIRED', detail: `offer ${purchaseId} expired` });
      if (offer.status === 'settled') return respond(res, 409, { ok: false, reason: 'ALREADY_SETTLED', detail: `offer ${purchaseId} already settled` });
      // x402-style payment details from the SELLER's stored offer price —
      // never from a price the buyer sends. (The buyer pays via its
      // Signing Service.)
      return respond(res, 402, {
        error: 'Payment Required',
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:11155111',
            asset: USDC_ADDRESS,
            amount: String(Math.round(offer.priceUsdc * 10 ** USDC_DECIMALS)),
            payTo: wallet,
            maxTimeoutSeconds: 300,
          },
        ],
      });
    }
    if (req.method === 'POST' && req.url === '/settle') {
      const body = await readJson(req);
      const { paymentTxHash, purchaseId } = body;
      if (!paymentTxHash || !purchaseId) {
        return respond(res, 400, { ok: false, reason: 'INVALID_REQUEST', detail: 'need purchaseId + paymentTxHash' });
      }
      // A priceUsdc or goodsType in the body is IGNORED: the seller's
      // stored offer is the only source of price and goods. A buyer that
      // lowers the price in the request still has to pay the stored price.
      //
      // Atomic claim first (synchronous, before any await): at most one
      // settle can hold this purchase and this tx hash at a time, so two
      // concurrent settles with the same tx hash can succeed at most once.
      const claim = offerStore.claimPayment(purchaseId, paymentTxHash);
      if (!claim.ok) {
        return respond(res, claimStatus(claim.reason), {
          ok: false,
          reason: claim.reason,
          detail: claim.reason === 'PAYMENT_ALREADY_USED'
            ? `payment ${paymentTxHash} already used${claim.settledPurchaseId ? ` (settled purchase ${claim.settledPurchaseId})` : ''}`
            : `cannot settle purchase ${purchaseId}: ${claim.reason}`,
        });
      }
      const offer = claim.offer;
      // The sender is the authorized buyer wallet (AGENT_ADDRESS, the
      // default in verifyPaymentOnChain): a payment from anyone else does
      // not settle this purchase, even for the right amount. The expected
      // amount is the SELLER's stored offer price.
      const verified = await verifyPaymentOnChain(paymentTxHash, { expectedUsdc: offer.priceUsdc, sellerWallet: wallet });
      if (!verified.ok) {
        // Verification failed — release the claim so a transient failure
        // (e.g. RPC hiccup) does not burn a legitimate payment.
        offerStore.releaseClaim(purchaseId, paymentTxHash);
        return respond(res, 402, { ok: false, reason: 'PAYMENT_NOT_VERIFIED', detail: verified.detail });
      }
      offerStore.markSettled(purchaseId, paymentTxHash, verified.blockNumber);
      // The goods released are the SELLER's own offer — never a goodsType
      // the buyer claims in the request. (The buyer loop verifies the
      // delivery against its order.)
      return respond(res, 200, {
        ok: true,
        goods: {
          type: offer.goodsType,
          date: offer.goodsDate,
          description: offer.goodsDescription,
          deliveredAt: new Date().toISOString(),
        },
        payment: verified,
      });
    }
    return respond(res, 404, { ok: false, reason: 'NOT_FOUND' });
  } catch (err) {
    console.error('[seller] error', err);
    return respond(res, 500, { ok: false, reason: 'INTERNAL', detail: err.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[seller] ${SELLER_ID} (${wallet}) listening on http://127.0.0.1:${PORT}`);
});
