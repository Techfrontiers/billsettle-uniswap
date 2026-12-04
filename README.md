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
| EVM helpers (balances, ERC20 transfer, receipts, gas) | `src/chain/evm.js` | `buildErc20TransferTx()`, `getTokenBalance()`, `waitForReceipt()`, `resolveGasLimit()` |
| Agent loop (policy → 402 → swap → pay → delivery) | `src/agent/loop.js` | `runPurchase()` |
| Signing Service (holds the key, separate process) | `src/signing/service.js` | `issueAuthorization()`, `sign()` |
| Seller payment requirements (x402-style 402) | `src/seller/client.js` | `fetchPaymentRequirements()`, `verifyAccepts()` |
| Seller settlement verification | `src/seller/verify.js` | `verifyPaymentOnChain()` |

Flow: `fetchOffer()` (the seller creates the offer server-side and issues
a purchaseId) → Policy Engine (APPROVE) → `fetchPaymentRequirements()`
(the seller's HTTP 402 `accepts`, priced from its stored offer) →
`verifyAccepts()` (network, asset, amount, payTo must match the offer +
allowlist) → `getQuote()` (EXACT_OUTPUT, AMM-only `protocols: ["V2","V3","V4"]`)
→ `buildSwapPlan()` validates the quote (identity fields present and exact:
native ETH in, USDC out, Sepolia, agent as swapper; delivers ≥ price; swap
value within [input, maximum]; routing CLASSIC, destination is the Universal
Router, agent can fund it) → Signing Service authorizes + sends the swap tx
(gas estimated on-chain, fail-closed) → `verifySwap()` checks the receipt
*and* the agent's USDC balance gain → Signing Service authorizes + sends the
USDC payment → payment receipt + seller balance verified → seller releases
the goods after verifying the payment on-chain against its STORED offer
price (`/settle`: sender, token, recipient, stored amount, purchaseId bound
to the offer, tx hash claimed atomically, no replay) → the goods are the
seller's own offer.

Key facts: Sepolia chainId `11155111`; USDC
`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` (6 decimals, Circle
testnet USDC); Universal Router 2.1.2
`0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3`; agent wallet
`0x84e3dE15B3355A01Cd49B031747cE3e589A0F878` (fresh testnet-only keypair,
private key in `.secrets/agent-key`, mode 600, never in git).

## x402-style payment (not full x402)

The seller serves HTTP 402 Payment Required with `accepts` (scheme `exact`,
network `eip155:11155111`, asset USDC, amount, payTo) and the buyer verifies
those terms against the offer + allowlist before swapping. `/pay` takes the
seller-issued purchaseId and prices the accepts from the seller's stored
offer — the buyer sends no price to it. This is
**x402-style, not the full x402 protocol**: there is no x402 facilitator,
no EIP-3009 signature and no x402 SDK in the path — the buyer verifies the
seller's terms directly. A seller that asks for a different network, asset,
amount or wallet is refused with zero transactions.

## Demo scenarios

| # | Offer | Policy verdict | On-chain result |
|---|---|---|---|
| S1 | DataHub, fresh gold report, **5 USDC** | APPROVE | Swap ETH→USDC + USDC payment, both verified, goods delivered |
| S2 | QuickData (not allowlisted), stale goods, **20 USDC** (over the 10 USDC cap) | REJECT (OVER_LIMIT, NOT_IN_ALLOWLIST, STALE_GOODS) | **Zero transactions** |
| S3 | DataHub, right price, but the goods are a **crude-oil** report | REJECT (GOODS_MISMATCH) | **Zero transactions** |

Policy limits: per-purchase cap **10 USDC**, daily auto **100 USDC**,
anomaly ≥ 5× seller median → owner approval. Risk bands 0–29 approve /
30–69 needs approval / 70–100 reject. See `src/policy/engine.js`.

## Live demo evidence (Sepolia, Dec 4 2026)

### First successful run (commit d7a1bd1)

The demo ran live twice. The first run's swap reverted (see Gas Estimation
Fix below); the re-run after the fix completed S1 with real transactions,
verified on-chain:

- Swap: [0xe8ecac3b7f93191e7e44a293af43650ab5294fa9620a46c97aaa2eb38103c317](https://sepolia.etherscan.io/tx/0xe8ecac3b7f93191e7e44a293af43650ab5294fa9620a46c97aaa2eb38103c317) — status 1, block 12267866, gasLimit 481,362, gasUsed 298,258, 5 USDC received by the agent.
- Payment: [0xa10511e99f39dc906ee9d044b00d7806d2f2f95a419b25a0f9e9400429637fbb](https://sepolia.etherscan.io/tx/0xa10511e99f39dc906ee9d044b00d7806d2f2f95a419b25a0f9e9400429637fbb) — status 1, block 12267867, 5 USDC to DataHub, goods delivered (Gold price report for 2026-12-04).
- S2/S3 blocked with zero transactions. Agent nonce 3 (failed swap + swap + payment — no extra transactions). Balances after: agent ETH ~0.0499, agent USDC 0 (5 in, 5 out), DataHub USDC 5.

### Re-run after the stale-RPC fixes (commit 9b4ae22)

The review fixes after d7a1bd1 exposed a stale-RPC failure: at d80d5b7
S1's payment estimation hit a node that had not yet seen the swap block
and reverted ("transfer amount exceeds balance"), and the next attempt
failed in verifySwap (SWAP_SHORT, gained 0) for the same reason. The
fixes — a bounded estimation retry (5x, 3s) in resolveGasLimit and a
balance poll (8x, 2s) in verifySwap/verifyPayment — were live-verified
in a full re-run at 9b4ae22 (120/120 tests):

- Swap: [0x3a466292fdeefdc3d9f5f2ae960f5a66feb1be9d8bbaaf9f94f0a15e4b8d09fb](https://sepolia.etherscan.io/tx/0x3a466292fdeefdc3d9f5f2ae960f5a66feb1be9d8bbaaf9f94f0a15e4b8d09fb) — status 1, block 12268403, gasUsed 200,382, 5 USDC received by the agent.
- Payment: [0x746311f309b99b0f3b38014d676679e8075e23f68c7348eb8140f4ce0dca8536](https://sepolia.etherscan.io/tx/0x746311f309b99b0f3b38014d676679e8075e23f68c7348eb8140f4ce0dca8536) — status 1, block 12268405, gasUsed 53,859, 5 USDC to DataHub, goods delivered (Gold price report for 2026-12-04).
- S2/S3 blocked with zero transactions. Agent nonce 7 (was 5 before the
run; +2 = S1 swap + payment only). Balances after: agent USDC 10 (the
agent held 5 USDC left over from the two failed S1 attempts, swapped 5
more, paid 5), DataHub USDC 10.

## Gas estimation fix (commit d7a1bd1)

The first live S1 swap reverted on-chain (tx
0x1a8c5eb843ba5d354586aba47c7d94d94bcef921ab30a19c7e4e12805ac270c5,
block 12267821, status 0). Root cause, proven by measurement: the Uniswap
API quoted gasLimit 384,697, but the swap actually needs 401,135 gas
(eth_estimateGas on the exact tx) — 4.3% more. The tx was sent with the
quoted limit, a sub-call ran out of gas, and the whole tx reverted
(gasUsed 283,316 < limit 384,697, the EVM 63/64 forwarding rule).
`resolveGasLimit()` (src/chain/evm.js) now estimates gas on-chain right
before sending and uses max(API quote, estimate) + a 20% buffer. The 20%
buffer is ~5x the observed 4.3% shortfall, so a repeat of the same miss
still leaves headroom; unused gas is refunded on success, so the buffer
costs nothing extra. The re-run resolved to 481,362 and succeeded.
If estimation fails for any reason (revert, transport, RPC down), the
send is refused outright (fail-closed) — there is no fallback to the
quoted limit, which the incident proved can be too low. Before giving
up, the estimate is retried a bounded number of times (5 attempts, 3s
apart) because a failure can be a transient stale RPC read: on Dec 4
14:18 the S1 payment's estimation hit a node that had not yet seen the
swap block and reverted with "transfer amount exceeds balance" even
though the 5 USDC was already there. If every attempt fails, the send
is still refused — fail-closed is preserved.

The same stale read can hit the balance checks after a receipt: on the
same day the S1 swap tx 0x6944bdfe... succeeded (status 1, block
12268384, 5 USDC to the agent) but verifySwap read the balance from a
stale node and reported SWAP_SHORT with gained 0.000000. So verifySwap
and verifyPayment poll the balance (8 reads, 2s apart, up to ~14s)
until the gain is visible; a genuine shortfall still fails closed
after the attempts are exhausted.

## How to run

```bash
npm install
npm test            # 120 tests (policy, loop, signing, scenarios, uniswap, chain, signing-server, seller-endpoint, seller-offers, seller-verify, x402)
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

Note: after pulling a new commit, restart the signer + seller processes
so they run the new code (they load it at startup). The live demo was
re-run successfully at 9b4ae22 (see Live demo evidence above).

## Repo layout

```
src/
  config.js            chain, tokens, limits, ports, secret paths
  policy/engine.js     deterministic Policy Engine (pure rules)
  agent/loop.js        buy loop: policy -> 402 accepts -> swap -> pay -> delivery
  uniswap/client.js    Uniswap Trading API (quote/swap/check_approval)
  uniswap/swap.js      swap plan validation + verification
  chain/evm.js         Sepolia RPC, ERC20, receipts, gas-limit resolution
  signing/             separate-process key holder (HMAC auth, one-time)
  seller/              allowlist, mock sellers, seller endpoint + client,
                       server-side offer store (offers.js), payment
                       verification (verify.js), x402 accepts
  audit/log.js         decision log (JSONL)
test/                  120 tests (policy, loop, signing, scenarios, uniswap,
                       chain, signing-server, seller-endpoint, seller-offers,
                       seller-verify, x402)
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
- The buyer verifies the seller's 402 `accepts` (network, asset, amount,
  payTo) against the offer + allowlist before swapping. A seller that
  asks for different payment terms is refused with zero transactions.
- The swap is refused unless the quote is for the exact swap asked for
  (native ETH in, USDC out, Sepolia, agent as swapper — all four must be
  present in the raw API response, nothing is filled from the request),
  delivers ≥ the price, its tx value is within [input, maximum] (the live
  API sets value == maximumAmount), routes CLASSIC (AMM), points at the
  Universal Router, and the agent can fund the tx value + a gas reserve
  (the preflight is against the actual tx value, not the estimated
  input). A receipt with no USDC gain is a failed swap.
- The swap's gas is estimated on-chain before sending (max of quote and
  estimate + 20% buffer). If estimation is unavailable the send is
  refused — there is no fallback to the quoted limit.
- The seller settles a payment only when the on-chain USDC Transfer is
  from the authorized buyer wallet, to this seller, for exactly the price
  in the seller's OWN stored offer — the buyer never sets the price: the
  offer is created server-side with a seller-issued purchaseId, /pay
  prices from the stored offer, and /settle ignores any priceUsdc or
  goodsType in the request. The purchaseId is bound to that offer (price,
  goods, payment state) and the offer expires after 15 minutes. The tx
  hash is claimed atomically before verification, so concurrent settles
  with the same hash can succeed at most once, and a hash that already
  settled a purchase is refused (replay refused). The goods released are
  the seller's own offer, never the goodsType the buyer claims.
