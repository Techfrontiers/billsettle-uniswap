// BillSettle Uniswap — demo entrypoint. Runs the three scenarios that
// prove the agent swaps before paying and refuses bad offers:
//
//   S1 good buy    — DataHub, fresh gold report, 5 USDC. APPROVE ->
//                     swap ETH->USDC (Uniswap API) -> pay USDC -> goods.
//   S2 bad offer   — QuickData (not allowlisted), stale goods, 20 USDC
//                     (over the 10 USDC limit). REJECT -> zero transactions.
//   S3 wrong goods — DataHub, right price, but the goods are a crude-oil
//                     report, not gold. REJECT -> zero transactions.
//
// Usage:
//   npm run start:mock   — no key, no network, no real money (mock swap +
//                          mock signing + mock balances).
//   npm run start        — LIVE on Sepolia. Needs: the Signing Service
//                          running (npm run signer), both seller servers
//                          running (npm run seller + SELLER_ID=quickdata),
//                          the Uniswap API key file in place, and a funded
//                          agent wallet. Real Sepolia ETH + real USDC move.
//
// The demo never touches mainnet and never spends real money.

import { runPurchase } from './agent/loop.js';
import { buildPurchase, MOCK_SELLERS } from './seller/mock.js';
import { fetchOffer } from './seller/client.js';
import { SELLER_URL, SELLER_QUICKDATA_URL, SIGNING_URL } from './config.js';
import { todayIn } from './policy/engine.js';

const ORDER = { goodsType: 'gold-price-report', maxPriceUsdc: 10 };

async function checkHealth(url, name) {
  try {
    const res = await fetch(`${url}/health`);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(`health not ok: ${JSON.stringify(data)}`);
    console.log(`[demo] ${name} up at ${url}`);
    return true;
  } catch (err) {
    console.log(`[demo] ${name} NOT reachable at ${url}: ${err.message}`);
    return false;
  }
}

async function buildScenarioPurchases(mode) {
  const stamp = Date.now();
  if (mode === 'mock') {
    return [
      {
        id: `s1-${stamp}`,
        name: 'S1 good buy (DataHub, 5 USDC)',
        purchase: buildPurchase({
          id: `s1-${stamp}`,
          order: ORDER,
          offer: MOCK_SELLERS.datahub.goodOffer,
          seller: MOCK_SELLERS.datahub,
        }),
      },
      {
        id: `s2-${stamp}`,
        name: 'S2 bad offer (QuickData, 20 USDC, stale)',
        purchase: buildPurchase({
          id: `s2-${stamp}`,
          order: ORDER,
          offer: MOCK_SELLERS.quickdata.badOffer,
          seller: MOCK_SELLERS.quickdata,
        }),
      },
      {
        id: `s3-${stamp}`,
        name: 'S3 wrong goods (DataHub, crude oil, 8 USDC)',
        purchase: buildPurchase({
          id: `s3-${stamp}`,
          order: ORDER,
          offer: MOCK_SELLERS.datahub.mismatchOffer,
          seller: MOCK_SELLERS.datahub,
        }),
      },
    ];
  }
  // Live: fetch the offers from the real seller endpoints. The purchaseId
  // is the SELLER-issued one from /offer — /pay and /settle look the
  // purchase up in the seller's own store, so the buyer must use the id
  // the seller gave it, not one it invents.
  const s1Offer = await fetchOffer(SELLER_URL, ORDER, 'good');
  const s2Offer = await fetchOffer(SELLER_QUICKDATA_URL, ORDER, 'bad');
  const s3Offer = await fetchOffer(SELLER_URL, ORDER, 'mismatch');
  return [
    { id: `s1-${stamp}`, name: 'S1 good buy (DataHub, 5 USDC)', purchase: buildPurchase({ id: s1Offer.purchaseId, order: ORDER, offer: s1Offer, seller: MOCK_SELLERS.datahub }) },
    { id: `s2-${stamp}`, name: 'S2 bad offer (QuickData, 20 USDC, stale)', purchase: buildPurchase({ id: s2Offer.purchaseId, order: ORDER, offer: s2Offer, seller: MOCK_SELLERS.quickdata }) },
    { id: `s3-${stamp}`, name: 'S3 wrong goods (DataHub, crude oil, 8 USDC)', purchase: buildPurchase({ id: s3Offer.purchaseId, order: ORDER, offer: s3Offer, seller: MOCK_SELLERS.datahub }) },
  ];
}

async function main() {
  const mode = process.argv.includes('--mock') ? 'mock' : 'live';
  console.log(`[demo] BillSettle Uniswap — mode: ${mode}, today: ${todayIn()}`);
  if (mode === 'live') {
    const ok = [
      await checkHealth(SIGNING_URL, 'Signing Service'),
      await checkHealth(SELLER_URL, 'DataHub seller'),
      await checkHealth(SELLER_QUICKDATA_URL, 'QuickData seller'),
    ].every(Boolean);
    if (!ok) {
      console.log('[demo] Start the services first: `npm run signer` + `npm run seller` + `SELLER_ID=quickdata npm run seller`.');
      process.exit(1);
    }
  }
  const scenarios = await buildScenarioPurchases(mode);
  const seenPurchaseIds = new Set();
  const context = { spentTodayUsdc: 0, reservedUsdc: 0, seenPurchaseIds };
  const results = [];
  for (const s of scenarios) {
    console.log(`\n=== ${s.name} ===`);
    const result = await runPurchase(s.purchase, { mode, context });
    console.log(`outcome: ${result.outcome}`);
    console.log(`verdict: ${result.decision.verdict} (risk ${result.decision.riskScore}) — ${result.decision.explanation}`);
    if (result.swapTx) console.log(`swap tx:    ${result.swapTx} (${result.swapExplorerUrl})`);
    if (result.paymentTx) console.log(`payment tx: ${result.paymentTx} (${result.paymentExplorerUrl})`);
    if (result.reason) console.log(`reason: ${result.reason}${result.detail ? ` — ${result.detail}` : ''}`);
    if (result.goods) console.log(`goods: ${result.goods.description}`);
    results.push({ scenario: s.id, ...result });
    // Track spending so S2/S3 see the real daily total.
    if (result.outcome === 'completed') context.spentTodayUsdc += s.purchase.priceUsdc;
  }
  console.log('\n=== Summary ===');
  for (const r of results) {
    console.log(`${r.scenario}: ${r.outcome}${r.swapTx ? ` swap=${r.swapTx.slice(0, 18)}...` : ''}${r.paymentTx ? ` pay=${r.paymentTx.slice(0, 18)}...` : ''}`);
  }
  const ok = results[0].outcome === 'completed' && results[1].outcome === 'blocked' && results[2].outcome === 'blocked';
  console.log(ok ? '[demo] PASS — S1 completed, S2 + S3 blocked with zero transactions.' : '[demo] CHECK — expected S1 completed, S2 + S3 blocked.');
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('[demo] fatal', err);
  process.exit(1);
});
