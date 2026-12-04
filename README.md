# BillSettle Uniswap

A buyer agent that **swaps via the Uniswap Trading API before paying** —
on Ethereum Sepolia testnet, for ETHGlobal Agentic Markets 2026
(Best Uniswap API Integration, From Scratch $3,000).

The agent buys a service (today's gold price report) from a seller. The
seller prices in **USDC**. The agent holds Sepolia ETH, so before paying
it swaps ETH → USDC through the Uniswap API, then pays the seller in
USDC. Both transactions are real on-chain txs with receipts the agent
verifies. A deterministic Policy Engine gates the swap *and* the payment
with the same hard rules as BillSettle (per-purchase cap, allowlist,
fresh goods only, goods must match the order). A bad offer is refused
with **zero transactions**.

**Testnet only. Never mainnet, never real money.**

## The Uniswap integration (what judges audit)

| Piece | File | Function |
|---|---|---|
| Trading API client (`check_approval`, `quote`, `swap`) | `src/uniswap/client.js` | `getQuote()`, `getSwapTransaction()`, `checkApproval()`, `parseQuote()` |
| Swap planning + validation + verification | `src/uniswap/swap.js` | `buildSwapPlan()`, `verifySwap()` |
| EVM helpers (balances, ERC20 transfer, receipts) | `src/chain/evm.js` | `buildErc20TransferTx()`, `getTokenBalance()`, `waitForReceipt()` |
| Agent loop (policy → swap → pay → delivery) | `src/agent/loop.js` | `runPurchase()` |
| Signing Service (holds the key, separate process) | `src/signing/service.js` | `issueAuthorization()`, `sign()` |

Flow: `getQuote()` (EXACT_OUTPUT, AMM-only `protocols: ["V2","V3","V4"]`)
→ `buildSwapPlan()` validates the quote (delivers ≥ price, routing
CLASSIC, destination is the Universal Router, agent can fund it) →
Signing Service authorizes + sends the swap tx → `verifySwap()` checks
the receipt *and* the agent's USDC balance gain → Signing Service
authorizes + sends the USDC payment → payment receipt + seller balance
verified → seller releases the goods after verifying the payment
on-chain (`/settle`).

Key facts: Sepolia chainId `11155111`; USDC
`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` (6 decimals, Circle
testnet USDC); Universal Router 2.1.2
`0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3`; agent wallet
`0x84e3dE15B3355A01Cd49B031747cE3e589A0F878` (fresh testnet-only keypair,
private key in `.secrets/agent-key`, mode 600, never in git).

## Demo scenarios

| # | Offer | Policy verdict | On-chain result |
|---|---|---|---|
| S1 | DataHub, fresh gold report, **5 USDC** | APPROVE | Swap ETH→USDC + USDC payment, both verified, goods delivered |
| S2 | QuickData (not allowlisted), stale goods, **20 USDC** (over the 10 USDC cap) | REJECT (OVER_LIMIT, NOT_IN_ALLOWLIST, STALE_GOODS) | **Zero transactions** |
| S3 | DataHub, right price, but the goods are a **crude-oil** report | REJECT (GOODS_MISMATCH) | **Zero transactions** |

Policy limits: per-purchase cap **10 USDC**, daily auto **100 USDC**,
anomaly ≥ 5× seller median → owner approval. Risk bands 0–29 approve /
30–69 needs approval / 70–100 reject. See `src/policy/engine.js`.

## How to run

```bash
npm install
npm test            # 54 mock tests, no key, no network
npm run start:mock  # the three scenarios, mocked (no key, no money)
```

Live on Sepolia (needs the services + a funded agent wallet):

```bash
bash scripts/setup.sh            # generates the HMAC secret (mode 600)
# owner places .secrets/uniswap-api-key (mode 600) by hand — never in chat
npm run signer                   # Signing Service on 127.0.0.1:28181
npm run seller                   # DataHub seller on 127.0.0.1:28182
SELLER_ID=quickdata npm run seller  # QuickData seller on 127.0.0.1:28183
npm run start                    # the three scenarios, LIVE on Sepolia
```

Fund the agent wallet (`0x84e3dE15B3355A01Cd49B031747cE3e589A0F878`)
with Sepolia ETH (ETHGlobal Sepolia faucet, 0.1 ETH/day) and test USDC
is obtained by swapping — the agent never needs USDC in advance. Every
decision is logged to `data/decisions.jsonl`.

## Repo layout

```
src/
  config.js            chain, tokens, limits, ports, secret paths
  policy/engine.js     deterministic Policy Engine (pure rules)
  agent/loop.js        buy loop: policy -> swap -> pay -> delivery
  uniswap/client.js    Uniswap Trading API (quote/swap/check_approval)
  uniswap/swap.js      swap plan validation + verification
  chain/evm.js         Sepolia RPC, ERC20, receipts
  signing/             separate-process key holder (HMAC auth, one-time)
  seller/              allowlist, mock sellers, seller endpoint + client
  audit/log.js         decision log (JSONL)
test/                  54 tests (policy, loop, signing, scenarios, uniswap, chain, servers)
FEEDBACK.md            honest feedback on the Uniswap API + Developer Platform
```

## Security notes

- The agent never holds the private key. Only the Signing Service
  (separate process, localhost-only) reads `.secrets/agent-key`.
- Every signing needs a one-time HMAC authorization binding the exact
  operation (kind + tx + amounts). Tampered tx, tampered amount, forged
  HMAC, replay, expiry — all refused (see `test/signing.test.js`).
- The Policy Engine is pure rules; an LLM may explain a decision, never
  change one. Hard rules (limit, allowlist, wallet change, stale goods,
  mismatch, duplicate) cannot be overridden by anyone.
- The swap is refused unless the quote delivers ≥ the price, routes
  CLASSIC (AMM), points at the Universal Router, and the agent can fund
  it + a gas reserve. A receipt with no USDC gain is a failed swap.
