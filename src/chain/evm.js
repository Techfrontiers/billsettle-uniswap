// EVM helpers — Sepolia only. Read-only except for broadcasting a signed
// transaction (which only the Signing Service does, after authorization).
// No keys live here; the Wallet is created inside the Signing Service.

import { ethers } from 'ethers';
import { SEPOLIA_RPC_URL, USDC_ADDRESS, USDC_DECIMALS } from '../config.js';

export const ERC20_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

let cachedProvider = null;
export function provider() {
  if (!cachedProvider) cachedProvider = new ethers.JsonRpcProvider(SEPOLIA_RPC_URL);
  return cachedProvider;
}

export async function getEthBalance(address) {
  const bal = await provider().getBalance(address);
  return Number(ethers.formatEther(bal));
}

export async function getTokenBalance(tokenAddress, address) {
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, provider());
  const bal = await token.balanceOf(address);
  return Number(bal) / 10 ** USDC_DECIMALS;
}

// Build the ERC20 transfer calldata for paying a seller in USDC.
// Returns a transaction object { to, data, value: '0' } — the Signing
// Service sends it only after a matching authorization.
export function buildErc20TransferTx({ tokenAddress = USDC_ADDRESS, to, amountUsdc }) {
  const iface = new ethers.Interface(ERC20_ABI);
  const amount = BigInt(Math.round(amountUsdc * 10 ** USDC_DECIMALS));
  return {
    to: tokenAddress,
    data: iface.encodeFunctionData('transfer', [to, amount]),
    value: '0',
  };
}

// Wait for a transaction receipt (throws on timeout).
export async function waitForReceipt(txHash, timeoutMs = 120000) {
  const receipt = await provider().waitForTransaction(txHash, 1, timeoutMs);
  if (!receipt) throw new Error(`no receipt for ${txHash} within ${timeoutMs}ms`);
  return receipt;
}

// Sepolia block explorer link for a tx hash (used in logs and receipts).
export function explorerTxUrl(txHash) {
  return `https://sepolia.etherscan.io/tx/${txHash}`;
}

// Resolve the gas limit for a transaction about to be sent.
//
// A quoted gas limit is an estimate, not ground truth. On Dec 4 2026 the
// Uniswap API quoted 384,697 gas for the S1 swap (ETH -> 5 USDC), but the
// swap actually needs 401,135 gas (measured on-chain with
// eth_estimateGas) — 4.3% more. The transaction was sent with the quoted
// limit, a sub-call ran out of gas, and the whole transaction reverted
// on-chain (status 0; gasUsed 283,316 < limit 384,697, because the EVM
// forwards at most 63/64 of the remaining gas to a sub-call, so a
// sub-call out-of-gas does not consume the full limit). So a quoted
// limit is never trusted: the gas is estimated on-chain right before
// sending, and the limit is the larger of the quote and the estimate
// plus a 20% safety buffer.
//
// WHY 20%: the measured shortfall was 4.3%, and the buffer must cover
// both the API's underestimate and any state drift between the estimate
// and the send (a few blocks of pool activity). 20% is ~5x the observed
// error, so a repeat of the same 4.3% miss still leaves headroom; it
// costs nothing extra on success (unused gas is refunded) and only
// raises the worst-case fee the agent is willing to pay. The live
// re-run after the fix resolved to 481,362 (max(384,697, 401,135) x 1.2)
// and succeeded with gasUsed 298,258 — well inside the limit.
//
// FAIL CLOSED: if estimation fails for ANY reason, this throws and the
// caller must refuse to send. There is NO fallback to the quoted limit
// (the Dec 4 incident proved the quoted limit can be too low — falling
// back to it would re-introduce exactly the revert this fix prevents)
// and no fallback to "let ethers estimate at send time" (an estimation
// that just failed is not going to succeed a millisecond later, and a
// send without a verified limit is a send on hope). A transient RPC
// failure therefore fails the purchase with no transaction; the operator
// retries the purchase instead of risking a revert. If estimation says
// the transaction would revert, the error is re-thrown for the same
// reason — the caller must refuse a doomed transaction.
export const GAS_LIMIT_BUFFER_PERCENT = 20;

export async function resolveGasLimit({ to, data, value, apiGasLimit, from, provider: prov } = {}) {
  const p = prov ?? provider();
  let estimate;
  try {
    estimate = await p.estimateGas({ to, data, value: BigInt(value ?? '0'), from });
  } catch (err) {
    // A revert during estimation means the tx would revert on-chain.
    // Any other failure (transport, RPC down, rate limit) means the
    // estimate is unavailable. Either way the send is refused: there is
    // no safe limit to fall back to. See the FAIL CLOSED note above.
    if (err && err.code === 'CALL_EXCEPTION') {
      throw new Error(`gas estimation failed: transaction would revert: ${err.message}`);
    }
    throw new Error(
      `gas estimation unavailable: ${err?.message || err} — refusing to send without an on-chain estimate`,
    );
  }
  const api = apiGasLimit != null ? BigInt(apiGasLimit) : 0n;
  const base = api > estimate ? api : estimate;
  return (base * BigInt(100 + GAS_LIMIT_BUFFER_PERCENT)) / 100n;
}
