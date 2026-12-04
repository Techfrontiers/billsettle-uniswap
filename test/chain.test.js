// EVM helper tests — pure/offline. The ERC20 transfer calldata is
// decoded and checked, so a wrong payment can never be built silently.

import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { buildErc20TransferTx, explorerTxUrl } from '../src/chain/evm.js';
import { USDC_ADDRESS } from '../src/config.js';

test('buildErc20TransferTx builds a USDC transfer to the seller', () => {
  const seller = '0xFd79634AF791054B86D30eB86c6e5DE03cE08048';
  const tx = buildErc20TransferTx({ to: seller, amountUsdc: 5 });
  assert.equal(tx.to.toLowerCase(), USDC_ADDRESS.toLowerCase());
  assert.equal(tx.value, '0', 'a USDC payment must not send ETH value');
  // Decode the calldata and check it is transfer(seller, 5 USDC).
  const iface = new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)']);
  const decoded = iface.parseTransaction({ data: tx.data, value: 0 });
  assert.equal(decoded.name, 'transfer');
  assert.equal(decoded.args.to.toLowerCase(), seller.toLowerCase());
  assert.equal(decoded.args.amount.toString(), '5000000');
});

test('buildErc20TransferTx converts USDC to 6-decimal smallest units', () => {
  const tx = buildErc20TransferTx({ to: '0xFd79634AF791054B86D30eB86c6e5DE03cE08048', amountUsdc: 8 });
  const iface = new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)']);
  const decoded = iface.parseTransaction({ data: tx.data, value: 0 });
  assert.equal(decoded.args.amount.toString(), '8000000');
});

test('explorerTxUrl points at Sepolia Etherscan', () => {
  const url = explorerTxUrl('0xabc123');
  assert.equal(url, 'https://sepolia.etherscan.io/tx/0xabc123');
});
