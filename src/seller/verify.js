// Seller payment verification — does the on-chain USDC payment really
// settle THIS purchase? Extracted from the seller endpoint so the checks
// are unit-testable with a mock provider (the endpoint itself is an HTTP
// server and cannot be imported without starting it).
//
// A payment settles a purchase only when ALL of these hold:
//   1. A receipt exists for the tx hash and its status is 1.
//   2. The receipt carries a Transfer log from the USDC contract
//      (a Transfer from any other token does not count).
//   3. The Transfer's sender is the authorized buyer wallet
//      (expectedSender, default the agent wallet). A payment made by
//      anyone else — even for the right amount to the right seller —
//      does not settle this purchase.
//   4. The Transfer's recipient is THIS seller's wallet.
//   5. The Transfer's amount is exactly the expected price (smallest
//      units). Overpaying or underpaying does not settle.
// The tx hash -> purchaseId binding and replay protection live in the
// endpoint (src/seller/server.js): a tx hash that already settled a
// purchase is refused before this function is even called.

import { ethers } from 'ethers';
import { AGENT_ADDRESS, USDC_ADDRESS, USDC_DECIMALS } from '../config.js';
import { provider } from '../chain/evm.js';

const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');

export async function verifyPaymentOnChain(
  paymentTxHash,
  { expectedUsdc, sellerWallet, expectedSender = AGENT_ADDRESS, provider: prov } = {},
) {
  const p = prov ?? provider();
  const receipt = await p.getTransactionReceipt(paymentTxHash);
  if (!receipt) return { ok: false, detail: `no receipt for ${paymentTxHash}` };
  if (receipt.status !== 1) return { ok: false, detail: `receipt status ${receipt.status}` };
  const expected = BigInt(Math.round(expectedUsdc * 10 ** USDC_DECIMALS));
  const iface = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== USDC_ADDRESS.toLowerCase()) continue;
    if (log.topics[0] !== TRANSFER_TOPIC) continue;
    const parsed = iface.parseLog(log);
    if (parsed.args.from.toLowerCase() !== String(expectedSender).toLowerCase()) continue;
    if (parsed.args.to.toLowerCase() === String(sellerWallet).toLowerCase() && parsed.args.value === expected) {
      return { ok: true, txHash: paymentTxHash, blockNumber: receipt.blockNumber };
    }
  }
  return {
    ok: false,
    detail: `no USDC Transfer of ${expectedUsdc} from ${expectedSender} to ${sellerWallet} in ${paymentTxHash}`,
  };
}
