// EVM helper tests — pure/offline. The ERC20 transfer calldata is
// decoded and checked, so a wrong payment can never be built silently.

import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { buildErc20TransferTx, explorerTxUrl, resolveGasLimit } from '../src/chain/evm.js';
import { UNIVERSAL_ROUTER_ADDRESS, USDC_ADDRESS } from '../src/config.js';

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

// --- resolveGasLimit: the Dec 4 2026 S1 swap revert -------------------------
// The live S1 swap (ETH -> 5 USDC, Sepolia) reverted on-chain
// (tx 0x1a8c5eb843ba5d354586aba47c7d94d94bcef921ab30a19c7e4e12805ac270c5,
// block 12267821, status 0). Root cause, proven by measurement: the
// Uniswap API quoted gasLimit 384,697, but the swap actually needs
// 401,135 gas (eth_estimateGas on the exact tx) — 4.3% more. The tx was
// sent with the quoted limit, a sub-call ran out of gas, and the whole
// tx reverted (gasUsed 283,316 < limit 384,697, the EVM 63/64 rule).
// resolveGasLimit must never return a limit below the on-chain estimate.
//
// The fixture below IS the failed transaction: same router, same value
// (0.000106555046308943 ETH), same calldata (Universal Router execute,
// WRAP_ETH + V3_SWAP_EXACT_OUT + UNWRAP_WETH + SWEEP), same quoted
// gasLimit 384,697. The mock provider's estimateGas returns the real
// measured requirement (401,135), so the test pins the exact failure:
// the old code sent 384,697; the fix must resolve to >= 401,135.
const FAILED_SWAP_TX = {
  to: UNIVERSAL_ROUTER_ADDRESS,
  value: '106555046308943',
  apiGasLimit: '384697',
  data: '0x3593564c000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000006b12615f00000000000000000000000000000000000000000000000000000000000000040b010c04000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000024000000000000000000000000000000000000000000000000000000000000002a000000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000060e947af2c4f000000000000000000000000000000000000000000000000000000000000014000000000000000000000000084e3de15b3355a01cd49b031747ce3e589a0f87800000000000000000000000000000000000000000000000000000000004c4b40000000000000000000000000000000000000000000000000000060e947af2c4f00000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000120000000000000000000000000000000000000000000000000000000000000002b1c7d4b196cb0c7b01d743fbc6116a902379c7238000064fff9976782d46cc05630d1f6ebab18b2324d6b140000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004000000000000000000000000084e3de15b3355a01cd49b031747ce3e589a0f87800000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000060000000000000000000000000000000000000000000000000000000000000000000000000000000000000000084e3de15b3355a01cd49b031747ce3e589a0f8780000000000000000000000000000000000000000000000000000000000000000756e6978000001a23fb0e65580009d02741549270100',
};
const REAL_MEASURED_GAS = 401135n; // eth_estimateGas on the exact failed tx, Dec 4 2026

test('resolveGasLimit: the real failed S1 swap resolves above the true requirement', async () => {
  const mockProvider = { estimateGas: async () => REAL_MEASURED_GAS };
  const limit = await resolveGasLimit({
    ...FAILED_SWAP_TX,
    from: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878',
    provider: mockProvider,
  });
  // Old code sent the quoted 384,697 and the tx reverted. The fix must
  // resolve to at least the true requirement (401,135); with the 20%
  // buffer it is max(384697, 401135) * 1.2 = 481,362.
  assert.ok(limit >= REAL_MEASURED_GAS, `resolved ${limit} < true requirement ${REAL_MEASURED_GAS}`);
  assert.equal(limit, (REAL_MEASURED_GAS * 120n) / 100n);
  assert.ok(limit > 384697n, 'resolved limit must exceed the too-low quoted limit');
});

test('resolveGasLimit: a higher quoted limit is kept (with buffer)', async () => {
  const mockProvider = { estimateGas: async () => 300000n };
  const limit = await resolveGasLimit({
    to: UNIVERSAL_ROUTER_ADDRESS,
    data: '0x1234',
    value: '0',
    apiGasLimit: '500000',
    from: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878',
    provider: mockProvider,
  });
  assert.equal(limit, (500000n * 120n) / 100n);
});

test('resolveGasLimit: a reverting transaction is refused (estimation throws CALL_EXCEPTION)', async () => {
  const revert = new Error('execution reverted');
  revert.code = 'CALL_EXCEPTION';
  const mockProvider = { estimateGas: async () => { throw revert; } };
  await assert.rejects(
    () => resolveGasLimit({
      to: UNIVERSAL_ROUTER_ADDRESS,
      data: '0x1234',
      value: '0',
      apiGasLimit: '384697',
      from: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878',
      provider: mockProvider,
    }),
    /would revert/,
  );
});

test('resolveGasLimit: a transport failure FAILS CLOSED (no fallback to the quoted limit)', async () => {
  // The Dec 4 incident proved the quoted limit can be too low (384,697
  // quoted vs 401,135 needed). Falling back to it would re-introduce the
  // revert, so an unavailable estimate refuses the send outright — the
  // caller gets no limit and must not send.
  const netErr = new Error('fetch failed');
  netErr.code = 'NETWORK_ERROR';
  const mockProvider = { estimateGas: async () => { throw netErr; } };
  await assert.rejects(
    () => resolveGasLimit({
      to: UNIVERSAL_ROUTER_ADDRESS,
      data: '0x1234',
      value: '0',
      apiGasLimit: '384697',
      from: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878',
      provider: mockProvider,
    }),
    /gas estimation unavailable/,
  );
});

test('resolveGasLimit: a transport failure with no quote also fails closed', async () => {
  const netErr = new Error('fetch failed');
  netErr.code = 'NETWORK_ERROR';
  const mockProvider = { estimateGas: async () => { throw netErr; } };
  await assert.rejects(
    () => resolveGasLimit({
      to: UNIVERSAL_ROUTER_ADDRESS,
      data: '0x1234',
      value: '0',
      from: '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878',
      provider: mockProvider,
    }),
    /gas estimation unavailable/,
  );
});
