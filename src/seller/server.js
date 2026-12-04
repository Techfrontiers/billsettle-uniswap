// Seller endpoint — a simple seller agent (DataHub by default).
// It prices in USDC on Sepolia and releases goods only after verifying the
// payment on-chain. Run with `npm run seller` (DataHub, :28182) or
// `SELLER_ID=quickdata npm run seller` (QuickData, :28183).
//
// Endpoints:
//   GET  /health — { ok, sellerId, wallet }
//   POST /offer  — { order, variant } -> the offer for this order.
//                  variant: 'good' | 'mismatch' | 'bad' (demo only — a real
//                  seller serves its own offer; the variant exists so the
//                  three demo scenarios are deterministic).
//   POST /pay    — x402-style 402: the payment details for this offer
//                  (network sepolia, asset USDC, amount, payTo).
//   POST /settle — { purchaseId, paymentTxHash, priceUsdc } -> verifies the
//                  payment on-chain (receipt status 1 + a USDC Transfer
//                  log FROM the authorized buyer wallet TO this seller for
//                  exactly the expected amount), refuses a payment tx hash
//                  that already settled a purchase (replay), then releases
//                  the SELLER's own goods — never the goodsType the buyer
//                  claims in the request. No payment, no goods.

import { createServer } from 'node:http';
import { SELLER_PORT, SELLER_QUICKDATA_PORT, USDC_ADDRESS, USDC_DECIMALS } from '../config.js';
import { findSeller } from './registry.js';
import { MOCK_SELLERS } from './mock.js';
import { verifyPaymentOnChain } from './verify.js';

const SELLER_ID = process.env.SELLER_ID || 'datahub';
const PORT = Number(process.env.PORT || (SELLER_ID === 'quickdata' ? SELLER_QUICKDATA_PORT : SELLER_PORT));
const seller = findSeller(SELLER_ID) || MOCK_SELLERS[SELLER_ID];
const mock = MOCK_SELLERS[SELLER_ID];
const wallet = seller.wallet;

// Settled payments: paymentTxHash (lowercase) -> { purchaseId, blockNumber }.
// A payment transaction settles exactly ONE purchase. Presenting the same
// tx hash again — for the same purchase or a different one — is a replay
// and is refused. This map lives in memory for the life of this process;
// a restart clears it (a real seller would persist it — see README).
const settledPayments = new Map();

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
      return respond(res, 200, {
        ok: true,
        offer: {
          sellerId: SELLER_ID,
          sellerName: seller.sellerName,
          sellerWallet: wallet,
          goodsType: offer.goodsType,
          goodsDate: offer.goodsDate,
          goodsDescription: offer.goodsDescription,
          priceUsdc: offer.priceUsdc,
        },
      });
    }
    if (req.method === 'POST' && req.url === '/pay') {
      const body = await readJson(req);
      const priceUsdc = body.priceUsdc;
      if (typeof priceUsdc !== 'number' || !(priceUsdc > 0)) {
        return respond(res, 400, { ok: false, reason: 'INVALID_PRICE' });
      }
      // x402-style payment details (the buyer pays via its Signing Service).
      return respond(res, 402, {
        error: 'Payment Required',
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:11155111',
            asset: USDC_ADDRESS,
            amount: String(Math.round(priceUsdc * 10 ** USDC_DECIMALS)),
            payTo: wallet,
            maxTimeoutSeconds: 300,
          },
        ],
      });
    }
    if (req.method === 'POST' && req.url === '/settle') {
      const body = await readJson(req);
      const { paymentTxHash, priceUsdc, purchaseId } = body;
      if (!paymentTxHash || typeof priceUsdc !== 'number' || !purchaseId) {
        return respond(res, 400, { ok: false, reason: 'INVALID_REQUEST', detail: 'need purchaseId + paymentTxHash + priceUsdc' });
      }
      // Replay: one payment transaction settles exactly one purchase.
      const used = settledPayments.get(String(paymentTxHash).toLowerCase());
      if (used) {
        return respond(res, 409, {
          ok: false,
          reason: 'PAYMENT_ALREADY_USED',
          detail: `payment ${paymentTxHash} already settled purchase ${used.purchaseId} (block ${used.blockNumber})`,
        });
      }
      // The sender is the authorized buyer wallet (AGENT_ADDRESS, the
      // default in verifyPaymentOnChain): a payment from anyone else does
      // not settle this purchase, even for the right amount.
      const verified = await verifyPaymentOnChain(paymentTxHash, { expectedUsdc: priceUsdc, sellerWallet: wallet });
      if (!verified.ok) return respond(res, 402, { ok: false, reason: 'PAYMENT_NOT_VERIFIED', detail: verified.detail });
      settledPayments.set(String(paymentTxHash).toLowerCase(), { purchaseId, blockNumber: verified.blockNumber });
      // The goods released are the SELLER's own offer — never the
      // buyer-supplied goodsType in the request. A buyer that asks for a
      // different item in /settle still gets what the seller actually
      // sells (and the buyer loop verifies the delivery against its order).
      return respond(res, 200, {
        ok: true,
        goods: {
          type: mock.goodOffer.goodsType,
          date: mock.goodOffer.goodsDate,
          description: mock.goodOffer.goodsDescription,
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
