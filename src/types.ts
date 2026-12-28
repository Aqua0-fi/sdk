/**
 * Public types. Wire types are generated from the API's own spec and aliased here under plain names.
 * `Prepared` values are plain JSON data, so they can be stored, sent to another service, and checked again there.
 */
import type { paths } from "./generated/api.js";

export type { paths, operations } from "./generated/api.js";

export type Hex = `0x${string}`;

type JsonOf<T> = T extends { content: { "application/json": infer R } } ? R : never;
/** The 200 JSON body of `GET path`. */
export type GetResponse<P extends keyof paths> = paths[P] extends { get: { responses: { 200: infer R } } } ? JsonOf<R> : never;
/** The 200 JSON body of `POST path`. */
export type PostResponse<P extends keyof paths> = paths[P] extends { post: { responses: { 200: infer R } } } ? JsonOf<R> : never;
/** The JSON request body of `POST path`. */
export type PostBody<P extends keyof paths> = paths[P] extends { post: { requestBody?: infer B } } ? JsonOf<NonNullable<B>> : never;

export type ChainsResponse = GetResponse<"/api/vaults/chains">;
export type EvmTokensResponse = GetResponse<"/api/tokens">;
export type SolanaPricesResponse = GetResponse<"/api/solana/prices">;
export type VaultsResponse = GetResponse<"/api/vaults">;
export type AllVaultsResponse = GetResponse<"/api/vaults/all">;
export type EvmMarketsResponse = GetResponse<"/api/vaults/markets">;
export type PoolsResponse = GetResponse<"/api/vaults/pools">;
/** @deprecated Use `PoolsResponse`. */
export type EvmPoolsResponse = PoolsResponse;
export type AllEvmMarketsResponse = GetResponse<"/api/vaults/markets/all">;
export type SolanaStrategiesResponse = GetResponse<"/api/solana/strategies">;
export type StrategiesResponse = GetResponse<"/api/vaults/strategies/marketplace">;
/** @deprecated Use `StrategiesResponse`. */
export type EvmStrategiesResponse = StrategiesResponse;
export type AllStrategiesResponse = GetResponse<"/api/vaults/strategies/marketplace/all">;
/** @deprecated Use `AllStrategiesResponse`. */
export type AllEvmStrategiesResponse = AllStrategiesResponse;
export type EvmStrategyResponse = GetResponse<"/api/vaults/strategies/marketplace/{chainId}/{strategyId}">;
export type SolanaStrategyResponse = GetResponse<"/api/solana/strategies/{strategy}">;
export type EvmFeeYieldResponse = GetResponse<"/api/vaults/fee-yield">;
export type AllEvmFeeYieldResponse = GetResponse<"/api/vaults/fee-yield/all">;
export type SolanaFeeYieldResponse = GetResponse<"/api/solana/strategies/fee-yield">;
export type PositionsResponse = GetResponse<"/api/vaults/positions/{chainId}/{lp}">;
export type AllPositionsResponse = GetResponse<"/api/vaults/positions/all/{lp}">;
export type CommitmentsResponse = GetResponse<"/api/vaults/commitments/{chainId}/{lp}">;
export type AllCommitmentsResponse = GetResponse<"/api/vaults/commitments/all/{lp}">;
type AnySwapQuote = PostResponse<"/api/swap/quote">;
/** A same-chain quote: every route of the pair, and the best one, or null when no market can fill it now. */
export type PairQuote = Extract<AnySwapQuote, { routes: unknown }> & {
  /** On Solana, why nothing fills now. There only when `best` is null. */
  refusal?: { code: string; message: string; details?: Record<string, unknown> };
};
/** A cross-chain or waiting swap's quote. */
export type CrossChainQuote = Extract<AnySwapQuote, { srcChainId: number }>;
/**
 * `waiting` on a same-chain quote: the swap that waits for liquidity from other chains when this one is short of it, or
 * why there is none. Nothing starts until you prepare it with `allowWaiting: true` and sign it.
 */
export type WaitingOption = NonNullable<PairQuote["waiting"]>;
export type SolanaTransactionStatus = GetResponse<"/api/solana/vaults/transactions/{requestId}">;

/** An instant swap built by `POST /api/swap/prepare`, on an EVM chain or Solana. */
export type PrepareSwapResponse = PostResponse<"/api/swap/prepare">;
export type SolanaSwapStatus = PostResponse<"/api/solana/swaps/transactions/{requestId}/submit">;
export type SwapStatus = GetResponse<"/api/swap/status/{chainId}/{txHash}">;
export type SwapHistory = GetResponse<"/api/swap/history/{wallet}">;
export type MinTradeSize = GetResponse<"/api/swap/min-trade-size">;
/** A waiting or cross-chain trade: its status, each step's transaction and where its payout is. */
export type Trade = GetResponse<"/api/swap/trades/{tradeId}">;
export type TradesResponse = GetResponse<"/api/swap/trades">;
export type TradePaymentResponse = PostResponse<"/api/swap/trades/{tradeId}/solana-transaction">;
export type SwapCapacity = GetResponse<"/api/swap/trades/capacity">;

export type SolanaLinkTransactionResponse = PostResponse<"/api/solana/vaults/link-remote/transactions">;
export type ApprovalPreparedResponse = PostResponse<"/api/vaults/approvals/prepare">;
export type ApprovalStatusResponse = GetResponse<"/api/vaults/approvals/{id}">;
/** The answer on an EVM chain. These paths answer for Solana too, with a transaction instead of calls. */
type EvmBuild<T> = Extract<T, { calls: unknown }>;
export type PrepareDepositResponse = EvmBuild<PostResponse<"/api/vaults/{chainId}/{asset}/prepare-deposit">>;
export type PrepareWithdrawResponse = EvmBuild<PostResponse<"/api/vaults/{chainId}/{asset}/prepare-withdraw">>;
export type PrepareSetCommitmentsResponse = EvmBuild<PostResponse<"/api/vaults/{chainId}/prepare-set-commitments">>;
export type PrepareSolanaVaultResponse = PostResponse<"/api/solana/vaults/transactions">;
export type PrepareSolanaSetCommitmentsResponse = PostResponse<"/api/solana/vaults/prepare-set-commitments">;

export type MarketOptionsResponse = GetResponse<"/api/solana/strategies/pools">;
/** @deprecated Use `MarketOptionsResponse`. */
export type SolanaPoolsResponse = MarketOptionsResponse;
export type LaunchPriceResponse = GetResponse<"/api/tokens/launch-price">;
export type OpenMarketQuote = GetResponse<"/api/vaults/markets/open-quote">;
export type SetupSolanaPoolResponse = PostResponse<"/api/solana/strategies/pools/setup">;
export type LpRangesResponse = GetResponse<"/api/vaults/lp/ranges">;
export type LpEarningsResponse = GetResponse<"/api/vaults/lp/earnings/{chainId}">;
export type AllLpEarningsResponse = GetResponse<"/api/vaults/lp/earnings/all">;
export type LpActivityResponse = GetResponse<"/api/vaults/lp/activity">;
export type EvmMarketTradesResponse = GetResponse<"/api/vaults/strategies/{chainId}/{strategyId}/trades">;
export type SolanaMarketTradesResponse = GetResponse<"/api/solana/strategies/{strategy}/trades">;
export type MarketLiquidityResponse = GetResponse<"/api/vaults/markets/liquidity">;
export type PriceHistoryResponse = GetResponse<"/api/vaults/markets/price-history">;
export type VolumeHistoryResponse = GetResponse<"/api/vaults/markets/volume-history">;
export type LanesResponse = GetResponse<"/api/vaults/lanes">;
export type SolanaBalancesResponse = GetResponse<"/api/solana/vaults/wallet-balances">;
export type SolanaNetworkCostsResponse = GetResponse<"/api/solana/network-costs">;
export type SolanaLinksResponse = GetResponse<"/api/solana/links">;
export type CommitSetupCostResponse = GetResponse<"/api/solana/vaults/backings/setup-cost">;
export type MarketSetupCostResponse = GetResponse<"/api/solana/strategies/pools/setup-cost">;
export type VaultCreationCostResponse = GetResponse<"/api/vaults/create/cost">;
export type PriceChangesResponse = GetResponse<"/api/vaults/markets/price-changes">;
export type LpMarketHistoryResponse = GetResponse<"/api/vaults/lp/market-history">;
export type LpRangeFillsResponse = GetResponse<"/api/vaults/lp/earnings/{chainId}/activity">;
export type MarketWaitingTradesResponse = GetResponse<"/api/vaults/strategies/{chainId}/{strategyId}/waiting-trades">;
export type DepositEligibilityResponse = GetResponse<"/api/vaults/{chainId}/{asset}/deposit-eligibility/{lp}">;

/** A tick range in pool order: token0 is the lower EVM address, or the lower Solana mint by its 32 key bytes. */
export interface TickRange {
  tickLower: number;
  tickUpper: number;
}

/** Deposit `amount` of `asset` into its asset vault. Amounts are decimal strings of the token's smallest unit. */
export interface DepositIntent {
  action: "deposit";
  chainId: number;
  /** The LP. It signs, pays and is credited. */
  owner: string;
  asset: string;
  amount: string;
}

/** Withdraw free principal. On EVM `receiver` may differ from `owner`. On Solana it is always `owner`. */
export interface WithdrawIntent {
  action: "withdraw";
  chainId: number;
  owner: string;
  asset: string;
  amount: string;
  receiver: string;
}

/** One strategy of a pair to commit, resize or clear. */
export interface StrategyCommitment {
  /** EVM: the strategy id as a decimal uint256. Solana: the strategy address. */
  strategyId: string;
  /** EVM position index 0 to 255, or Solana backing index 0 to 65535. Default 0. */
  position: number;
  /** This strategy's own amounts, in `pair` order. Defaults to the intent's amounts. */
  amounts?: [string, string];
  /** This strategy's own range. Defaults to the intent's range. */
  range?: TickRange | null;
}

/**
 * Set the LP's commitments on one pair. Each strategy gets both amounts. `0` on both sides clears it.
 * A null range is (0, 0), which 1inch Aqua strategies take.
 */
export interface CommitIntent {
  action: "commit";
  chainId: number;
  owner: string;
  pair: [string, string];
  amounts: [string, string];
  range: TickRange | null;
  strategies: StrategyCommitment[];
  /** EVM only: the linked Solana wallet to name on each of the LP's asset vaults on this chain. */
  solanaOwner?: string;
}

/** Which way a swap is bounded. Amounts are decimal strings of each token's smallest unit. */
export type SwapAmounts =
  | { tradeType: "exactIn"; /** Sold exactly. */ amountIn: string; /** The least you receive. */ minAmountOut: string }
  | { tradeType: "exactOut"; /** Received exactly. */ amountOut: string; /** The most you pay. */ maxAmountIn: string };

/** The market a swap fills on, as a quote's `best` or one of its `routes` names it. */
export type SwapRoute =
  | { venue: "aqua"; strategyId: string }
  | { venue: "v4"; poolId: string }
  | { venue: string; poolId: string; strategyId: string };

/** Swap `tokenIn` for `tokenOut` on one chain, at once. On Solana `recipient` is always `owner`. */
export type SwapIntent = SwapAmounts & {
  action: "swap";
  chainId: number;
  /** The trader. It signs, pays `tokenIn` and pays the network fee. */
  owner: string;
  tokenIn: string;
  tokenOut: string;
  recipient: string;
  route: SwapRoute;
};

/**
 * A trade paid on one chain and received on another, or on the same chain once its liquidity arrives. The input is held
 * on the paying chain, and is refunded to the payer if the trade is not paid.
 */
export type TradeIntent = SwapAmounts & {
  action: "trade";
  /** The chain you pay on. */
  srcChainId: number;
  /** The chain the payout lands on. */
  dstChainId: number;
  tokenIn: string;
  tokenOut: string;
  /** The 0x account that signs the trade. From an EVM chain it also pays. */
  trader: string;
  /** Who receives `tokenOut` on the payout chain. */
  recipient: string;
  /** Only for a trade from Solana: the wallet that pays and signs the Solana transaction. */
  solanaOwner?: string;
  /** The longest you accept to wait for a refund, in seconds from now. */
  maxRefundSeconds: number;
};

/** Refund the input of a trade that was not paid, from its refund time on. It always goes to the one who paid. */
export interface RefundIntent {
  action: "refund";
  /** The chain the trade was paid on. */
  chainId: number;
  /** The account that paid the trade, and sends this refund. */
  owner: string;
  tradeId: Hex;
  /** The token that is refunded. */
  tokenIn: string;
  /** From an EVM chain: the order you signed. Its hash is the trade id. */
  order?: TradeOrder;
}

/** The order a trader signs. Its hash is the trade id. Numbers are decimal strings, times are unix seconds. */
export interface TradeOrder {
  side: number;
  vault: Hex;
  strategyId: string;
  trader: Hex;
  amount: string;
  hashlock: Hex;
  claimBy: string;
  refundAfter: string;
  srcChain: string;
  dstChain: string;
  legs: Hex;
  payout: { recipient: Hex; token: Hex; minAmount: string; claimBy: string; refundAfter: string };
}

/** Open a Uniswap V4 or 1inch Aqua market on an EVM chain. */
export interface EvmOpenMarketIntent {
  action: "open-market";
  chainId: number;
  /** The account that pays the network fee, when it has to be paid. */
  owner: string;
  venue: "v4" | "aqua";
  pair: [string, string];
  /** In hundredths of a basis point: 500 is 0.05%. */
  fee: number;
  /** 1inch Aqua only, where the range is part of the market. Null on Uniswap V4. */
  range: TickRange | null;
  launchPriceUsd?: number;
  /** The most native token you pay for the open, in its smallest unit. */
  maxNetworkFee: string;
}

/** A pool configuration on Orca or Raydium, as `marketOptions` lists it. */
export interface SolanaPoolChoice {
  venue: "orca" | "raydium";
  config: string;
  tickSpacing: number;
  feeTierIndex?: number;
}

/** Open an Orca or Raydium market on Solana. */
export interface SolanaOpenMarketIntent {
  action: "open-market";
  chainId: number;
  /** The wallet that signs and pays. */
  owner: string;
  pair: [string, string];
  pool: SolanaPoolChoice;
  /** The range to set the pool up for. */
  range: TickRange;
  launchPriceUsd?: number;
}

/** Create the asset vault of a token. */
export interface CreateVaultIntent {
  action: "create-vault";
  chainId: number;
  /** The wallet that signs and pays. */
  owner: string;
  asset: string;
}

/** Link a Solana wallet to the EVM account that provides the liquidity, so both sides' deposits count together. */
export interface LinkIntent {
  action: "link";
  chainId: number;
  /** The Solana wallet. It signs and pays. */
  owner: string;
  /** The EVM account the link names. Null removes the link. */
  evmOwner: string | null;
  /** Only when `evmOwner` is a Safe: a chain it is on. */
  safeChainId?: number;
}

/** What one market on one chain gets from a commit across chains. */
export type ChainCommitment = Omit<CommitIntent, "action" | "owner" | "solanaOwner">;

/** Commit on several chains with one signature. */
export interface MultiChainCommitIntent {
  action: "multi-chain-commit";
  /** The EVM account that provides the liquidity and signs. */
  owner: string;
  /** The Solana wallet linked to `owner`. Its deposits count together with the EVM ones. */
  solanaOwner?: string;
  commitments: ChainCommitment[];
}

export type Intent = LinkIntent | DepositIntent | WithdrawIntent | CommitIntent | SwapIntent | RefundIntent | SolanaOpenMarketIntent | CreateVaultIntent;

/** One EVM call, as the API returned it. `value` is a decimal string and is always "0". */
export interface EvmCall {
  to: Hex;
  data: Hex;
  value: string;
  description: string;
}

/** EVM calls to send in order from `sender`. */
export interface PreparedEvm {
  kind: "evm";
  version: 1;
  chainId: number;
  /** The only account that may send these calls: the LP, or a swap's trader. */
  sender: Hex;
  intent: Intent;
  steps: EvmCall[];
  /** Uniswap V4 swaps only: the last call must land before this ISO time. */
  expiresAt?: string;
}

/** One backing a Solana transaction changes. */
export interface SolanaBackingRef {
  strategy: string;
  index: number;
  action: "commit" | "uncommit";
}

/** One unsigned Solana transaction. Setup steps come before the transaction they set up. */
export interface SolanaStep {
  role: "setup" | "main";
  requestId: string;
  /** The unsigned transaction, base64. */
  transaction: string;
  /** When the API stops accepting it, on the API's clock. */
  expiresAt: string;
  /** Setup only: what it sets up. */
  setupStep?: "pool" | "tick-arrays" | "token-accounts" | "lookup-table" | "strategy";
  /** Main set-commitments steps only: the backings it changes. */
  backings?: SolanaBackingRef[];
}

/** Solana transactions for `owner` to sign and submit in order. The owner pays every fee and rent. */
export interface PreparedSolana {
  kind: "solana";
  version: 1;
  chainId: number;
  owner: string;
  intent: Intent;
  /** For a market that is already open, none. */
  steps: SolanaStep[];
  /** Opening a market only. */
  market?: SolanaMarketRef;
}

/** The market a Solana open is for, worked out from the pool you chose. */
export interface SolanaMarketRef {
  /** What `prepareCommit` takes. */
  strategyId: string;
  pool: string;
  /**
   * For a new pool: the square root of the price it starts at, in Q64.64, read from the transaction. It is token1 per
   * token0 in smallest units, with the lower mint as token0. Aqua0 opens a pool at the market price. Check it before you sign.
   */
  startSqrtPrice?: string;
  /** True when more transactions follow once these land. `execute` asks for them, checks them and signs them too. */
  more: boolean;
}

/**
 * Opening a market on an EVM chain. Your wallet signs one plain payment of the network fee, and Aqua0 then opens the
 * market. A market that is already open takes no payment.
 */
export interface PreparedRequest {
  kind: "request";
  version: 1;
  chainId: number;
  intent: EvmOpenMarketIntent;
  /** The market's id, worked out on your side. `prepareCommit` takes it. */
  strategyId: string;
  /** True when the market is already open, so `execute` has nothing to do. */
  open?: boolean;
  /** The network fee to pay first. The API names the address, and no chain read can confirm it. */
  payment?: { to: Hex; value: string };
  /** Payments already made for this market. */
  payments?: Hex[];
  /** With a payment: the last time to send it. */
  expiresAt?: string;
}

/** A trade ready to sign. The typed data is built from these fields on your side, never taken from the API. */
export interface PreparedTrade {
  kind: "trade";
  version: 1;
  tradeId: Hex;
  intent: TradeIntent;
  /** What you pay, in the token's smallest unit. */
  amountIn: string;
  /** What the recipient gets, in full or not at all. */
  amountOut: string;
  order: TradeOrder;
  /** From an EVM chain: the Permit2 transfer's nonce and deadline. */
  permit?: { nonce: string; deadline: string };
  /** From an EVM chain: true when the order is signed too, next to the Permit2 transfer. */
  orderSignatureRequired: boolean;
  /** An exact approval of Permit2, when the trader has not approved enough. Sent before anything is signed. */
  approval?: EvmCall;
  /** ISO time after which the trade can no longer be signed. */
  expiresAt: string;
}

/** One asset vault's part of a commit across chains, as it is signed. Numbers are decimal strings, times are unix seconds. */
export interface EvmCommitEntry {
  chainId: string;
  vault: Hex;
  lp: Hex;
  /** The linked Solana wallet as 32 bytes. Zero leaves it as it is. */
  solanaOwner: Hex;
  seq: string;
  deadline: string;
  updates: { strategyId: string; position: number; amount: string; tickLower: number; tickUpper: number }[];
}

/** One Solana position's part of a commit across chains, as it is signed. */
export interface SolanaCommitEntry {
  program: Hex;
  owner: Hex;
  strategy: Hex;
  index: number;
  amount0: string;
  amount1: string;
  tickLower: number;
  tickUpper: number;
  seq: string;
  deadline: string;
}

/**
 * A commit across chains, ready to sign once. The typed data is built from these fields on your side. Nothing is sent
 * from your wallet: Aqua0 sends it on every chain and pays the network fees.
 */
export interface PreparedMultiChainCommit {
  kind: "multi-chain-commit";
  version: 1;
  /** The hash you sign. `commitStatus` takes it. */
  approvalId: Hex;
  intent: MultiChainCommitIntent;
  entries: { evm: EvmCommitEntry[]; solana: SolanaCommitEntry[] };
  /** ISO time after which no chain takes it. */
  expiresAt: string;
}

/** How a commit across chains stands on each chain. */
export interface CommitStatus {
  approvalId: Hex;
  owner: string;
  /** ISO time after which no chain takes it. */
  expiresAt: string;
  chains: {
    chainId: number;
    /** `applied` is done. A `failed` chain can be sent again with `retryCommit` until `expiresAt`. */
    state: "pending" | "submitting" | "applied" | "failed" | "expired";
    transaction?: string;
    /** Why it failed. */
    error?: string;
  }[];
}

/** Transactions ready to sign, on an EVM chain or Solana. */
export type PreparedTransactions = PreparedEvm | PreparedSolana;

export type Prepared = PreparedTransactions | PreparedTrade | PreparedRequest | PreparedMultiChainCommit;

/** What `verify` checked. */
export interface VerificationReport {
  kind: Prepared["kind"];
  /** One line per check that passed, in order. */
  checks: string[];
  /**
   * Solana only: what each step costs the owner in lamports, fee and rent, as decimal strings. It is there only when your
   * `solanaRpc` gave the rent rate. A Token-2022 account is counted at the largest size, so it can cost a little less.
   */
  lamports?: string[];
  /** Solana only: the figure held against your cost cap for each step. Without the live rent rate it is an upper bound, not the cost. */
  maxLamports?: string[];
}

/** One transaction. */
export interface ExecutedStep {
  chainId: number;
  /** Its place among the steps. A Safe sends all its steps as one transaction, reported once under the first. */
  index: number;
  /** The EVM transaction hash or the Solana signature. */
  id: string;
  /** Solana only: the API's id for it. */
  requestId?: string;
}

/**
 * What `execute` is doing, as `onStatus` receives it.
 *
 * - `signing`: your wallet is asked to sign or send. With no `chainId`, one signature covers every chain.
 * - `sent`: a transaction is on its way. Keep its `id`, so you can look it up if your app closes. A sped up one comes again with its new id.
 * - `landed`: that transaction is on chain and succeeded.
 * - `waiting`: your wallet is done, and Aqua0 is finishing the action.
 * - `trade`: a cross-chain or waiting swap as last read.
 * - `commit`: a commit across chains as last read.
 */
export type ExecutionStatus =
  | { kind: "signing"; description: string; chainId?: number }
  | ({ kind: "sent" } & ExecutedStep)
  | ({ kind: "landed" } & ExecutedStep)
  | { kind: "waiting"; description: string; chainId: number }
  | { kind: "trade"; trade: Trade }
  | { kind: "commit"; commit: CommitStatus };

/** What `execute` did. */
export interface ExecutionResult {
  kind: Prepared["kind"];
  /**
   * `completed`: it landed, and a cross-chain or waiting swap was paid. The others are for those swaps only. `refunded`:
   * not paid, and your input came back. `expired`: it never took your input. `started`: still running, because
   * `waitForPayout` was false or its refund is late, which `prepareRefund` can claim.
   */
  status: "completed" | "refunded" | "expired" | "started";
  /** Each transaction that landed. For a trade: the approval if one was sent, or on Solana the payment, which `trade.status` follows from there. */
  steps: ExecutedStep[];
  /** Cross-chain and waiting swaps only: the swap as last read. */
  trade?: Trade;
  /** A commit across chains only: how it stands on each chain. */
  commit?: CommitStatus;
  /** Opening a market only. `created` is false when it was open already. */
  market?: { strategyId: string; created: boolean };
  /** Creating an asset vault only. */
  vault?: { asset: string; transaction: string };
}
