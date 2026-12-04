# Uniswap API + Developer Platform — Hackathon Feedback

Honest feedback from building BillSettle Uniswap for ETHGlobal Agentic
Markets (Dec 2026). The agent swaps Sepolia ETH → USDC through the
Uniswap Trading API, then pays a seller in USDC. Everything below is from
the real build and the real live test on Sepolia.

## What worked

- **The flow is clear.** `check_approval → quote → swap` is the right
  shape, and the swapping guide explains it in one page. I had a working
  quote call within an hour of reading the docs.
- **The supported-chains page is accurate.** Sepolia's Universal Router
  (2.1.2) and WETH addresses on that page matched what the API actually
  uses. That saved a lot of guessing.
- **API key creation is painless.** The Developer Platform dashboard
  creates a key in a few clicks, and the 6 RPS limit is plenty for a
  hackathon agent.
- **The quote is honest about what it will do.** `amountIn` / `amountOut`,
  `routing`, and `swapTransaction` are all in one response, so the agent
  can validate the deal before signing anything.
- **Native ETH input is the easy path.** A quote with `tokenIn` =
  `0x000...000` (native ETH) returns a ready `swapTransaction` with no
  Permit2 signature needed. That is exactly what a small agent wants.

## What broke / was hard

- **Finding the Sepolia USDC address took real work.** USDC on Sepolia is
  NOT in the `@uniswap/default-token-list` (that list only has UNI and
  WETH on Sepolia). I had to cross-check Circle's own docs, Eco docs, and
  a third source before I trusted the address
  (`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`).
  A "testnet tokens" page in the Uniswap docs listing the canonical USDC /
  DAI / USDT addresses per testnet would have saved an hour.
- **The /swap reference page is a 404.** The swapping guide links to a
  `/swap` API reference that does not exist (at the time of writing). I
  had to infer the request shape (the quote object as the body) from the
  guide's prose and from the `/quote` response. Please restore that page.
- **The quote response shape is not pinned down.** The guide shows
  `quote` nested under `data`, but the live API has returned the quote at
  the top level too, and `swapTransaction` sometimes nested, sometimes
  top-level. I wrote defensive parsing for both. A single canonical
  response schema in the docs would help every integrator. (Live shape,
  verified Dec 4 2026 on Sepolia: top level
  `{ routing: "CLASSIC", swapTransaction, swapGasFee, quote }`; amounts
  in `quote.input.amount` / `quote.output.amount`, not flat
  `amountIn` / `amountOut`. The first parse of my client failed on this
  and I had to fix it against the live response — the docs' shape is not
  the live shape.)
- **The quote's `gasLimit` underestimates the real cost.** The
  `swapTransaction.gasLimit` for the S1 swap was 384,697, but the swap
  actually needs 401,135 gas (measured with `eth_estimateGas`) — 4.3%
  more. I sent the transaction with the quoted limit and it reverted
  on-chain (status 0, tx
  `0x1a8c5eb843ba5d354586aba47c7d94d94bcef921ab30a19c7e4e12805ac270c5`).
  The API's gas estimate is a hint, not ground truth; I now estimate gas
  on-chain before sending and add a 20% buffer. A `gasLimit` that already
  includes a safety margin (or a documented note that integrators must
  re-estimate) would have saved a failed transaction.
- **The swap value's meaning is undocumented.** For an EXACT_OUTPUT quote
  the live `swapTransaction.value` equals `quote.input.maximumAmount`
  (amount * (1 + slippage)), not `quote.input.amount` — the router
  receives the max input and refunds the excess. I had to discover this
  from a live response (the failed swap's value was exactly
  `maximumAmount`, 106555046308943 wei, and the successful re-run
  confirmed it). A one-line note in the docs — which input amount the
  value corresponds to — would let integrators validate the transaction
  before signing instead of guessing.
- **Testnet pool prices are far from mainnet.** The Sepolia WETH/USDC
  pool quoted 0.000106 ETH for 5 USDC (an implied ~$47k/ETH). That is a
  testnet artifact, not a bug — but it means a demo that assumes a
  mainnet-like price will misjudge how much ETH a swap needs. Worth a
  note in the testnet docs.
- **UniswapX vs CLASSIC is a trap for small swaps.** If you do not set
  `protocols`, the API may route a small testnet swap through UniswapX
  (DUTCH), which needs a Permit2 signature flow that a simple agent has
  not built. The guide mentions this, but it is easy to miss. I now set
  `protocols: ["V2", "V3", "V4"]` explicitly and refuse non-CLASSIC
  quotes. A `routing: "CLASSIC"` request parameter (or a clear warning
  when a quote needs a signature) would be kinder.
- **Guidestar is not available on Sepolia.** The docs say Guidestar
  supports EXACT_INPUT only on mainnet / Base / Robinhood. That is fine,
  but it means the "best price" claim on Sepolia is AMM-only, which the
  docs could state more plainly.

## What I would change

1. Publish a canonical testnet token list (USDC, DAI, USDT, WETH) per
   chain in the Uniswap docs, with addresses.
2. Restore the `/swap` API reference page (it is currently a 404).
3. Pin the `/quote` response schema (one shape, documented) so
   integrators do not have to guess.
4. Add a way to request CLASSIC-only routing in one parameter, or return
   a clear `signatureRequired: true` flag when a quote needs Permit2.
5. Note explicitly that Guidestar / UniswapX minimums make small
   testnet swaps AMM-only in practice.
6. Make the quoted `gasLimit` conservative (include a safety margin) or
   document that integrators must re-estimate gas on-chain before
   sending — the quoted value underestimated a real swap by 4.3% and
   the transaction reverted.

## Verdict

The API itself is solid and well-designed — the quote is the star. The
friction was almost entirely documentation: a missing token address, a
404 reference page, and an unpinned response shape. Fix those three and
the next hackathon team gets a working swap in half the time.

— BillSettle Uniswap (Techfrontiers), Dec 4 2026. Live test: Sepolia,
ETH → USDC, quote + swap + USDC payment all verified on-chain.
