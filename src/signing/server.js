// Signing Service server — separate process, holds the agent's EVM key.
// Listens on localhost only (127.0.0.1:28181). Run with `npm run signer`
// (or the systemd unit). The agent key file must exist (mode 600) and the
// HMAC secret must exist (scripts/setup.sh generates it).
//
// Endpoints:
//   GET  /health     — { ok, address, chainId, mode }
//   POST /authorize  — { purchase, decision, operation } -> { authId, expiresAt, hmac }
//   POST /sign       — { authId, operation, hmac } -> { txHash, receipt } (sends the tx)
//   POST /confirm    — { authId } -> { result } (after the loop verified the receipt)

import { createServer } from 'node:http';
import { ethers } from 'ethers';
import { AGENT_KEY_FILE, CHAIN_ID, HMAC_SECRET_FILE, SEPOLIA_RPC_URL, SIGNING_PORT } from '../config.js';
import { loadAgentKey } from './keyfile.js';
import { loadHmacSecret } from './hmac.js';
import { createSigningService } from './service.js';
import { provider, resolveGasLimit } from '../chain/evm.js';

const key = loadAgentKey(AGENT_KEY_FILE);
const hmacSecret = loadHmacSecret(HMAC_SECRET_FILE);
const wallet = new ethers.Wallet(key.privateKey, provider());
console.log(`[signer] agent wallet ${wallet.address} on Sepolia (chain ${CHAIN_ID})`);
console.log(`[signer] RPC ${SEPOLIA_RPC_URL}`);

async function send(operation) {
  const tx = {
    to: operation.tx.to,
    data: operation.tx.data,
    value: BigInt(operation.tx.value ?? '0'),
  };
  // Never trust a quoted gas limit: the Uniswap API quoted 384,697 for
  // the S1 swap but the swap needs 401,135 gas, and the transaction
  // reverted on-chain (Dec 4 2026, tx 0x1a8c5eb8...). resolveGasLimit
  // estimates on-chain right before sending and takes the larger of the
  // quote and the estimate + 20%. It FAILS CLOSED: if estimation is
  // unavailable for any reason (revert, transport, RPC down) it throws
  // and the send is refused before any gas is spent — there is no
  // fallback to the quoted limit, which the Dec 4 incident proved can
  // be too low. (The gas limit is not part of the HMAC canonical
  // operation, so resolving it here does not invalidate the
  // authorization.)
  const gasLimit = await resolveGasLimit({
    ...tx,
    apiGasLimit: operation.tx.gasLimit,
    from: wallet.address,
  });
  if (gasLimit != null) tx.gasLimit = gasLimit;
  const sent = await wallet.sendTransaction(tx);
  console.log(`[signer] sent ${operation.kind} tx ${sent.hash}`);
  const receipt = await sent.wait(1);
  return {
    txHash: sent.hash,
    receipt: {
      hash: receipt.hash,
      status: receipt.status,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed.toString(),
    },
  };
}

const service = createSigningService({ hmacSecret, send });

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function respond(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return respond(res, 200, { ok: true, address: wallet.address, chainId: CHAIN_ID, mode: 'live' });
    }
    if (req.method === 'POST' && req.url === '/authorize') {
      const body = await readJson(req);
      const result = service.issueAuthorization(body);
      return respond(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && req.url === '/sign') {
      const body = await readJson(req);
      const result = await service.sign(body);
      return respond(res, result.ok ? 200 : 400, result);
    }
    if (req.method === 'POST' && req.url === '/confirm') {
      const body = await readJson(req);
      const result = service.confirm(body.authId);
      return respond(res, result.ok ? 200 : 400, result);
    }
    return respond(res, 404, { ok: false, reason: 'NOT_FOUND' });
  } catch (err) {
    console.error('[signer] error', err);
    return respond(res, 500, { ok: false, reason: 'INTERNAL', detail: err.message });
  }
});

server.listen(Number(process.env.PORT || SIGNING_PORT), '127.0.0.1', () => {
  console.log(`[signer] listening on http://127.0.0.1:${process.env.PORT || SIGNING_PORT}`);
});
