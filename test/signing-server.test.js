// Signing Service HTTP tests — the server as a real process, with a
// throwaway keypair (never the real agent key). Tests the HTTP layer +
// authorization flow; the actual send is covered by signing.test.js with a
// mock send, and by the live test on Sepolia.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { UNIVERSAL_ROUTER_ADDRESS, USDC_ADDRESS } from '../src/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 28281;
const URL = `http://127.0.0.1:${PORT}`;

async function waitForHealth(url, tries = 30) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return await res.json();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not come up at ${url}`);
}

async function post(path, body) {
  const res = await fetch(`${URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('signing server: health, authorize, tamper refusal, confirm-before-execute', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'billsettle-uniswap-signer-'));
  const wallet = ethers.Wallet.createRandom();
  const keyFile = join(dir, 'agent-key');
  const hmacFile = join(dir, 'hmac-secret');
  writeFileSync(keyFile, wallet.privateKey + '\n', { mode: 0o600 });
  writeFileSync(hmacFile, 'test-hmac-secret-that-is-long-enough-0123456789\n', { mode: 0o600 });
  const child = spawn('node', ['src/signing/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      BILLSETTLE_UNISWAP_KEY_FILE: keyFile,
      BILLSETTLE_UNISWAP_HMAC_SECRET_FILE: hmacFile,
      BILLSETTLE_UNISWAP_AGENT_ADDRESS: wallet.address,
    },
    stdio: 'ignore',
  });
  t.after(() => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  const health = await waitForHealth(URL);
  assert.equal(health.ok, true);
  assert.equal(health.address.toLowerCase(), wallet.address.toLowerCase());
  assert.equal(health.chainId, 11155111);

  const purchase = { id: 'p1', sellerId: 'datahub', priceUsdc: 5 };
  const approve = { verdict: 'APPROVE', riskScore: 10, reasons: [] };
  const swapOp = {
    kind: 'swap',
    purchaseId: 'p1',
    quoteId: 'q1',
    amountOutUsdc: 5,
    amountInEth: 0.002,
    tx: { to: UNIVERSAL_ROUTER_ADDRESS, data: '0x1234', value: '2000000000000000' },
  };
  const auth = await post('/authorize', { purchase, decision: approve, operation: swapOp });
  assert.equal(auth.status, 200);
  assert.equal(auth.data.ok, true);
  assert.ok(auth.data.authId);
  assert.ok(auth.data.hmac);

  // A tampered operation is refused before any send.
  const tampered = { ...swapOp, tx: { ...swapOp.tx, data: '0x9999' } };
  const badSign = await post('/sign', { authId: auth.data.authId, operation: tampered, hmac: auth.data.hmac });
  assert.equal(badSign.data.ok, false);
  assert.equal(badSign.data.reason, 'OPERATION_MISMATCH');

  // The untampered operation is also refused — and NO transaction is
  // sent — because its gas cannot be estimated. The swap calldata
  // ('0x1234' to the Universal Router) reverts on estimation, and the
  // throwaway wallet holds no ETH either; either way resolveGasLimit
  // FAILS CLOSED (no fallback to the quoted limit) and the Signing
  // Service returns SEND_FAILED before wallet.sendTransaction is ever
  // reached. A server that cannot estimate must not send.
  const noEstimate = await post('/sign', { authId: auth.data.authId, operation: swapOp, hmac: auth.data.hmac });
  assert.equal(noEstimate.data.ok, false);
  assert.equal(noEstimate.data.reason, 'SEND_FAILED');
  assert.equal(noEstimate.data.txHash, undefined, 'no transaction was created');

  // Confirm before execution fails.
  const confirm = await post('/confirm', { authId: auth.data.authId });
  assert.equal(confirm.data.ok, false);
  assert.equal(confirm.data.reason, 'NOT_EXECUTED');

  // A REJECT verdict cannot be authorized over HTTP either.
  const badAuth = await post('/authorize', {
    purchase,
    decision: { verdict: 'REJECT', riskScore: 90, reasons: ['OVER_LIMIT'] },
    operation: swapOp,
  });
  assert.equal(badAuth.data.ok, false);
  assert.equal(badAuth.data.reason, 'NOT_APPROVED');
});
