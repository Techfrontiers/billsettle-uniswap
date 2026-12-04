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
// and no fallback to "let ethers estimate at send time" (a send without
// a verified limit is a send on hope). Before giving up, the estimate
// is retried a bounded number of times with a delay (see the retry note
// on resolveGasLimit below) because a failure can be a transient stale
// RPC read, not a doomed transaction. If every attempt fails, the
// purchase fails with no transaction; the operator retries the purchase
// instead of risking a revert. If estimation says the transaction would
// revert, the error is re-thrown for the same reason — the caller must
// refuse a doomed transaction.
export const GAS_LIMIT_BUFFER_PERCENT = 20;

// Retry the on-chain gas estimate when it fails, because a failure can be
// a transient stale RPC read rather than a doomed transaction.
//
// On Dec 4 2026 the S1 payment's estimateGas reverted with
// "ERC20: transfer amount exceeds balance" even though the swap had
// already delivered 5 USDC to the agent (swap tx 0x7b02b814...,
// block 12268113, mined 14:18:48; the estimation ran 14:18:54). The
// public RPC endpoint is load-balanced, so the estimation hit a node
// that had not yet seen the swap block and still showed the agent's
// USDC balance as 0. verifySwap (a separate RPC call) saw the 5 USDC
// and passed, so the loop proceeded to a payment whose estimation was
// doomed by a stale view — not by a real insufficiency. The payment
// was never sent (fail-closed worked), but the purchase failed for a
// transient reason.
//
// The fix: retry the estimation a bounded number of times with a delay
// between attempts. If the failure is a stale read, the node catches
// up within a few seconds and a retry succeeds. If the failure is
// genuine (the tx would really revert, or the RPC is down), every
// attempt fails and we throw — fail closed, no tx is sent. The only
// cost of retrying a genuine failure is a few seconds of delay before
// the (already doomed) purchase fails. The delay is injectable
// (retryDelayMs) so tests can run it at 0ms.
export const ESTIMATE_RETRY_ATTEMPTS = 5; // total attempts (1 + 4 retries)
export const ESTIMATE_RETRY_DELAY_MS = 3000; // 3s between attempts (<=12s total wait)

export async function resolveGasLimit({ to, data, value, apiGasLimit, from, provider: prov, retryAttempts = ESTIMATE_RETRY_ATTEMPTS, retryDelayMs = ESTIMATE_RETRY_DELAY_MS } = {}) {
  const p = prov ?? provider();
  let lastErr;
  for (let attempt = 1; attempt <= retryAttempts; attempt++) {
    try {
      const estimate = await p.estimateGas({ to, data, value: BigInt(value ?? '0'), from });
      const api = apiGasLimit != null ? BigInt(apiGasLimit) : 0n;
      const base = api > estimate ? api : estimate;
      return (base * BigInt(100 + GAS_LIMIT_BUFFER_PERCENT)) / 100n;
    } catch (err) {
      lastErr = err;
      if (attempt < retryAttempts) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
  // Every attempt failed — fail closed. A revert during estimation means
  // the tx would revert on-chain. Any other failure (transport, RPC down,
  // rate limit) means the estimate is unavailable. Either way the send is
  // refused: there is no safe limit to fall back to. See the FAIL CLOSED
  // note above.
  if (lastErr && lastErr.code === 'CALL_EXCEPTION') {
    throw new Error(`gas estimation failed: transaction would revert: ${lastErr.message}`);
  }
  throw new Error(
    `gas estimation unavailable: ${lastErr?.message || lastErr} — refusing to send without an on-chain estimate`,
  );
}
