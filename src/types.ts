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
export type EvmPoolsResponse = GetResponse<"/api/vaults/pools">;
export type AllEvmMarketsResponse = GetResponse<"/api/vaults/markets/all">;
export type SolanaStrategiesResponse = GetResponse<"/api/solana/strategies">;
export type EvmStrategiesResponse = GetResponse<"/api/vaults/strategies/marketplace">;
export type AllEvmStrategiesResponse = GetResponse<"/api/vaults/strategies/marketplace/all">;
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
export type PairQuote = Extract<AnySwapQuote, { routes: unknown }>;
/** A cross-chain or waiting swap's quote. */
export type CrossChainQuote = Extract<AnySwapQuote, { srcChainId: number }>;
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

export type PrepareDepositResponse = PostResponse<"/api/vaults/{chainId}/{asset}/prepare-deposit">;
export type PrepareWithdrawResponse = PostResponse<"/api/vaults/{chainId}/{asset}/prepare-withdraw">;
export type PrepareSetCommitmentsResponse = PostResponse<"/api/vaults/{chainId}/prepare-set-commitments">;
export type PrepareSolanaVaultResponse = PostResponse<"/api/solana/vaults/transactions">;
export type PrepareSolanaSetCommitmentsResponse = PostResponse<"/api/solana/vaults/prepare-set-commitments">;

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

export type Intent = DepositIntent | WithdrawIntent | CommitIntent | SwapIntent | RefundIntent;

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
  steps: SolanaStep[];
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

/** Transactions ready to sign, on an EVM chain or Solana. */
export type PreparedTransactions = PreparedEvm | PreparedSolana;

export type Prepared = PreparedTransactions | PreparedTrade;

/** What `verify` checked. */
export interface VerificationReport {
  kind: "evm" | "solana" | "trade";
  /** One line per check that passed, in order. */
  checks: string[];
  /** Solana only: what each step costs the owner in lamports, fee and rent, as decimal strings. */
  lamports?: string[];
}

/** What `execute` did. */
export interface ExecutionResult {
  kind: "evm" | "solana" | "trade";
  /**
   * `completed`: it landed, and a cross-chain or waiting swap was paid. The others are for those swaps only. `refunded`:
   * not paid, and your input came back. `expired`: it never took your input. `started`: still running, because
   * `waitForPayout` was false or its refund is late, which `prepareRefund` can claim.
   */
  status: "completed" | "refunded" | "expired" | "started";
  /** Each transaction that landed. For a trade, the approval if one was sent. */
  steps: { index: number; id: string; requestId?: string }[];
  /** Cross-chain and waiting swaps only: the swap as last read. */
  trade?: Trade;
}
