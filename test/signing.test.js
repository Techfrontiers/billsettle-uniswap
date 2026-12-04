// Signing Service tests — the key-holder's tamper cases. No HTTP, no
// real key, no network: the service is created with a mock `send`.
// Every refusal below must hold, or money could move on a tampered order.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSigningService } from '../src/signing/service.js';
import { USDC_ADDRESS, UNIVERSAL_ROUTER_ADDRESS } from '../src/config.js';

const HMAC_SECRET = 'test-hmac-secret-that-is-long-enough-0123456789';

function makeService() {
  const sent = [];
  const service = createSigningService({
    hmacSecret: HMAC_SECRET,
    send: async (operation) => {
      sent.push(operation);
      return { txHash: '0xabc', receipt: { hash: '0xabc', status: 1, blockNumber: 1 } };
    },
  });
  return { service, sent };
}

const purchase = { id: 'p1', sellerId: 'datahub', priceUsdc: 5 };
const approve = { verdict: 'APPROVE', riskScore: 10, reasons: [] };
const reject = { verdict: 'REJECT', riskScore: 90, reasons: ['OVER_LIMIT'] };

function swapOp(overrides = {}) {
  return {
    kind: 'swap',
    purchaseId: 'p1',
    quoteId: 'q1',
    amountOutUsdc: 5,
    amountInEth: 0.002,
    tx: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '2000000000000000' },
    ...overrides,
  };
}

function paymentOp(overrides = {}) {
  return {
    kind: 'payment',
    purchaseId: 'p1',
    sellerWallet: '0xFd79634AF791054B86D30eB86c6e5DE03cE08048',
    amountUsdc: 5,
    tx: { to: USDC_ADDRESS, data: '0x5678', value: '0' },
    ...overrides,
  };
}

test('authorize + sign a swap succeeds with the correct HMAC', async () => {
  const { service, sent } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: approve, operation: swapOp() });
  assert.equal(auth.ok, true);
  const result = await service.sign({ authId: auth.authId, operation: swapOp(), hmac: auth.hmac });
  assert.equal(result.ok, true);
  assert.equal(result.txHash, '0xabc');
  assert.equal(sent.length, 1);
});

test('authorize + sign a payment succeeds', async () => {
  const { service, sent } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: approve, operation: paymentOp() });
  assert.equal(auth.ok, true);
  const result = await service.sign({ authId: auth.authId, operation: paymentOp(), hmac: auth.hmac });
  assert.equal(result.ok, true);
  assert.equal(sent.length, 1);
});

test('a REJECT verdict can never be authorized', () => {
  const { service } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: reject, operation: swapOp() });
  assert.equal(auth.ok, false);
  assert.equal(auth.reason, 'NOT_APPROVED');
});

test('a tampered swap tx (different calldata) is refused', async () => {
  const { service, sent } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: approve, operation: swapOp() });
  const tampered = swapOp({ tx: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x9999', value: '2000000000000000' } });
  const result = await service.sign({ authId: auth.authId, operation: tampered, hmac: auth.hmac });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'OPERATION_MISMATCH');
  assert.equal(sent.length, 0);
});

test('a tampered amount is refused', async () => {
  const { service, sent } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: approve, operation: paymentOp() });
  const tampered = paymentOp({ amountUsdc: 50 });
  const result = await service.sign({ authId: auth.authId, operation: tampered, hmac: auth.hmac });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'OPERATION_MISMATCH');
  assert.equal(sent.length, 0);
});

test('a forged HMAC is refused', async () => {
  const { service, sent } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: approve, operation: swapOp() });
  const result = await service.sign({ authId: auth.authId, operation: swapOp(), hmac: '00'.repeat(32) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'BAD_HMAC');
  assert.equal(sent.length, 0);
});

test('a replayed authId is refused', async () => {
  const { service, sent } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: approve, operation: swapOp() });
  const first = await service.sign({ authId: auth.authId, operation: swapOp(), hmac: auth.hmac });
  assert.equal(first.ok, true);
  const second = await service.sign({ authId: auth.authId, operation: swapOp(), hmac: auth.hmac });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'REPLAY');
  assert.equal(sent.length, 1);
});

test('an expired authorization is refused', async () => {
  const { service, sent } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: approve, operation: swapOp() });
  service._auths.get(auth.authId).expiresAt = Date.now() - 1000;
  const result = await service.sign({ authId: auth.authId, operation: swapOp(), hmac: auth.hmac });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'EXPIRED');
  assert.equal(sent.length, 0);
});

test('a swap to a non-Router destination is refused at authorize time', () => {
  const { service } = makeService();
  const auth = service.issueAuthorization({
    purchase,
    decision: approve,
    operation: swapOp({ tx: { to: '0x0000000000000000000000000000000000000001', data: '0x1234', value: '1' } }),
  });
  assert.equal(auth.ok, false);
  assert.equal(auth.reason, 'BAD_ROUTER');
});

test('a payment in a token other than Sepolia USDC is refused', () => {
  const { service } = makeService();
  const auth = service.issueAuthorization({
    purchase,
    decision: approve,
    operation: paymentOp({ tx: { to: '0x0000000000000000000000000000000000000002', data: '0x5678', value: '0' } }),
  });
  assert.equal(auth.ok, false);
  assert.equal(auth.reason, 'BAD_PAYMENT_TOKEN');
});

test('a payment carrying ETH value is refused', () => {
  const { service } = makeService();
  const auth = service.issueAuthorization({
    purchase,
    decision: approve,
    operation: paymentOp({ tx: { to: USDC_ADDRESS, data: '0x5678', value: '1000000000000000000' } }),
  });
  assert.equal(auth.ok, false);
  assert.equal(auth.reason, 'INVALID_OPERATION');
});

test('a payment amount different from the purchase price is refused', () => {
  const { service } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: approve, operation: paymentOp({ amountUsdc: 6 }) });
  assert.equal(auth.ok, false);
  assert.equal(auth.reason, 'AMOUNT_MISMATCH');
});

test('confirm works after execution, fails before', async () => {
  const { service } = makeService();
  const auth = service.issueAuthorization({ purchase, decision: approve, operation: swapOp() });
  const before = service.confirm(auth.authId);
  assert.equal(before.ok, false);
  assert.equal(before.reason, 'NOT_EXECUTED');
  await service.sign({ authId: auth.authId, operation: swapOp(), hmac: auth.hmac });
  const after = service.confirm(auth.authId);
  assert.equal(after.ok, true);
  assert.equal(after.result.txHash, '0xabc');
});
