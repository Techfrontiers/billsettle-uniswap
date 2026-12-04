// Mock sellers — stand-ins for real seller agents (mock mode only).
// Each mock seller answers an order with an offer: goods + price + wallet.
// The three offers below are the three cases the demo must tell apart:
//   S1 good: trusted seller, fresh goods, matches the order, within budget.
//   S2 bad:  untrusted seller, stale goods, over budget (three violations).
//   S3 trap: trusted seller, right price — but the goods are the wrong item.
//
// Prices are in USDC (the seller prices in USDC; the agent swaps Sepolia
// ETH -> USDC through the Uniswap API before paying).

// Dates are computed from "today" so the demo works on any day, not just
// the day it was written: a good offer is fresh (today), a bad offer is
// stale (yesterday).
function todayStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

export const MOCK_SELLERS = {
  datahub: {
    sellerId: 'datahub',
    sellerName: 'DataHub',
    wallet: '0xFd79634AF791054B86D30eB86c6e5DE03cE08048',
    // What a good offer from DataHub looks like.
    get goodOffer() {
      return {
        goodsType: 'gold-price-report',
        goodsDate: todayStr(0),
        goodsDescription: `Gold price report for ${todayStr(0)}`,
        priceUsdc: 5,
      };
    },
    // Same seller, right price band — but the goods are crude oil, not gold.
    get mismatchOffer() {
      return {
        goodsType: 'gold-price-report',
        goodsDate: todayStr(0),
        goodsDescription: `Crude oil price report for ${todayStr(0)}`,
        priceUsdc: 8,
      };
    },
  },
  quickdata: {
    sellerId: 'quickdata',
    sellerName: 'QuickData',
    wallet: '0x89081B9Bec8E6884097D1C4E3E044C3a208eBEB4',
    // Not on the allowlist. Stale goods, over budget.
    get badOffer() {
      return {
        goodsType: 'gold-price-report',
        goodsDate: todayStr(-1),
        goodsDescription: `Gold price report for ${todayStr(-1)}`,
        priceUsdc: 20,
      };
    },
  },
};

// Build a purchase (the object the Agent Loop and Policy Engine work with)
// from an order + a seller's offer.
export function buildPurchase({ id, order, offer, seller }) {
  return {
    id,
    sellerId: seller.sellerId,
    sellerName: seller.sellerName,
    sellerWallet: seller.wallet,
    goodsType: offer.goodsType,
    goodsDate: offer.goodsDate,
    goodsDescription: offer.goodsDescription,
    priceUsdc: offer.priceUsdc,
    // What the buyer actually asked for — the match is judged against this.
    order: {
      goodsType: order.goodsType,
      maxPriceUsdc: order.maxPriceUsdc,
    },
    source: 'mock',
    receivedAt: new Date().toISOString(),
  };
}
