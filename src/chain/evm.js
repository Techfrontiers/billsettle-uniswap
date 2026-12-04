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
