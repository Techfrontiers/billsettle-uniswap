// BillSettle Uniswap — buyer agent that swaps via the Uniswap Trading API
// before paying. Direction A, separate repo (From Scratch).
//
// Chain: Ethereum Sepolia ONLY (testnet). Never mainnet, never real money.
// The agent holds Sepolia ETH, swaps ETH -> USDC through the Uniswap API,
// then pays the seller in USDC. Both transactions are real on-chain txs
// with receipts the agent verifies.

export const POLICY_VERSION = 'u-1.0.0';

export const CHAIN_ID = 11155111; // Ethereum Sepolia
export const CHAIN_NAME = 'sepolia';
export const SEPOLIA_RPC_URL =
  process.env.BILLSETTLE_UNISWAP_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com';
export const UNISWAP_API_BASE =
  process.env.BILLSETTLE_UNISWAP_API_BASE || 'https://trade-api.gateway.uniswap.org/v1';

// Native ETH as the Uniswap API expects it.
export const NATIVE_ETH = '0x0000000000000000000000000000000000000000';

// USDC on Sepolia (Circle testnet USDC, 6 decimals). Verified Dec 4 2026
// against Circle's canonical list (developers.circle.com/stablecoins/
// usdc-contract-addresses) via Eco docs + OrcaRail + ArcHandshake — all agree.
// Liquidity is confirmed at live-test time via the /quote endpoint; if this
// pool has none, the swap module reports it and the demo uses the most
// liquid available route instead.
export const USDC_ADDRESS = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
export const USDC_DECIMALS = 6;
// WETH on Sepolia (from the official Uniswap default token list).
export const WETH_ADDRESS = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
// Universal Router 2.1.2 on Sepolia (Uniswap supported-chains docs).
export const UNIVERSAL_ROUTER_ADDRESS = '0x7E4f6c5e954Da5c61B3423D81E2277431Ac043f3';

// The agent's own wallet (testnet only). The private key is NEVER in this
// repo — it lives in .secrets/agent-key (mode 600) and only the Signing
// Service reads it. This address is public (it is the swapper + payer).
// Overridable by env so tests can run the Signing Service with a throwaway
// keypair.
export const AGENT_ADDRESS =
  process.env.BILLSETTLE_UNISWAP_AGENT_ADDRESS || '0x84e3dE15B3355A01Cd49B031747cE3e589A0F878';

export const LIMITS = {
  // Hard per-purchase limit, in USDC. Over it -> REJECT, no transaction, no appeal.
  maxPurchaseUsdc: 10,
  // Automatic daily spending limit, in USDC. Over it -> NEEDS_APPROVAL (owner
  // may approve one purchase at a time; approval never overrides the
  // per-purchase limit, the allowlist, or a wallet change).
  dailyAutoUsdc: 100,
  // A purchase at least this many times the seller's normal price is anomalous
  // even when under the per-purchase limit -> NEEDS_APPROVAL.
  anomalyMultiplier: 5,
};

export const RISK_BANDS = {
  autoApproveMax: 29, // 0-29: eligible for auto-approve (all hard rules pass)
  needsApprovalMax: 69, // 30-69: NEEDS_APPROVAL
  // 70-100: REJECT (unless a hard rule already decided it)
};

export const TIMEZONE = 'Asia/Bangkok';

// Separate processes (all localhost-only; never exposed publicly).
// Ports differ from BillSettle (28081-28083) so both agents can run on the
// same box without clashing.
export const SIGNING_PORT = 28181;
export const SIGNING_URL = process.env.BILLSETTLE_UNISWAP_SIGNING_URL || 'http://127.0.0.1:28181';
export const SELLER_PORT = 28182;
export const SELLER_URL = process.env.BILLSETTLE_UNISWAP_SELLER_URL || 'http://127.0.0.1:28182';
// Second seller agent (QuickData — NOT on the allowlist; the agent must
// refuse its offer). Runs on its own port for the demo.
export const SELLER_QUICKDATA_PORT = 28183;
export const SELLER_QUICKDATA_URL =
  process.env.BILLSETTLE_UNISWAP_SELLER_QUICKDATA_URL || 'http://127.0.0.1:28183';

// Seller offer TTL: how long a seller-issued offer stays payable and
// settleable (15 minutes by default). Overridable by env — the tests use
// a short TTL to prove an expired offer is refused.
export const OFFER_TTL_MS = Number(process.env.BILLSETTLE_UNISWAP_OFFER_TTL_MS || 15 * 60 * 1000);

// Secrets live outside git, under the repo. The agent key file was generated
// on the box (fresh testnet-only keypair); the Uniswap API key file is placed
// by the owner by hand (never in chat, never in git). The HMAC secret is
// generated once by scripts/setup.sh.
export const AGENT_KEY_FILE =
  process.env.BILLSETTLE_UNISWAP_KEY_FILE || '/opt/billsettle-uniswap/.secrets/agent-key';
export const UNISWAP_API_KEY_FILE =
  process.env.BILLSETTLE_UNISWAP_API_KEY_FILE || '/opt/billsettle-uniswap/.secrets/uniswap-api-key';
export const HMAC_SECRET_FILE =
  process.env.BILLSETTLE_UNISWAP_HMAC_SECRET_FILE || '/opt/billsettle-uniswap/.secrets/hmac-secret';
