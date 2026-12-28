/**
 * The Aqua0 client: typed reads, prepare calls that return verified `Prepared` values, and `execute`.
 * This module imports neither viem nor @solana/kit. They load on first use of a chain kind that needs them.
 */
import { isEvmChain, isSolanaChain, SOLANA_CHAIN_ID } from "../chains.js";
import { getEvmChainAddresses } from "../addresses/index.js";
import type { EvmReader, SolanaCostCaps, SolanaRpcLike, VerifyContext } from "../context.js";
import { type Aqua0ApiError, ChainNotSupportedError, InvalidApiResponseError, InvalidInputError, isAqua0ApiError, MissingEvmReaderError, MissingPeerDependencyError, NetworkFeeAboveMaxError, NoSwapRouteError, PriceMovedError, RefundNotAvailableError, VerificationError } from "../errors.js";
import type {
  AllLpEarningsResponse,
  ApprovalPreparedResponse,
  ApprovalStatusResponse,
  LinkIntent,
  MultiChainCommitIntent,
  CommitStatus,
  PreparedMultiChainCommit,
  SolanaLinkTransactionResponse,
  CreateVaultIntent,
  DepositEligibilityResponse,
  EvmMarketTradesResponse,
  EvmOpenMarketIntent,
  EvmStrategyResponse,
  LanesResponse,
  LaunchPriceResponse,
  CommitSetupCostResponse,
  LpActivityResponse,
  LpMarketHistoryResponse,
  LpRangeFillsResponse,
  MarketSetupCostResponse,
  MarketWaitingTradesResponse,
  PriceChangesResponse,
  SolanaBalancesResponse,
  SolanaLinksResponse,
  SolanaNetworkCostsResponse,
  VaultCreationCostResponse,
  LpEarningsResponse,
  LpRangesResponse,
  MarketLiquidityResponse,
  OpenMarketQuote,
  PreparedRequest,
  PriceHistoryResponse,
  SetupSolanaPoolResponse,
  SolanaMarketTradesResponse,
  SolanaOpenMarketIntent,
  SolanaPoolChoice,
  MarketOptionsResponse,
  SolanaStrategyResponse,
  VolumeHistoryResponse,
  AllCommitmentsResponse,
  AllEvmFeeYieldResponse,
  AllEvmMarketsResponse,
  AllStrategiesResponse,
  AllPositionsResponse,
  AllVaultsResponse,
  ChainsResponse,
  CommitIntent,
  CommitmentsResponse,
  CrossChainQuote,
  DepositIntent,
  EvmCall,
  EvmFeeYieldResponse,
  EvmMarketsResponse,
  PoolsResponse,
  StrategiesResponse,
  EvmTokensResponse,
  ExecutionResult,
  ExecutionStatus,
  Hex,
  MinTradeSize,
  PairQuote,
  PositionsResponse,
  Prepared,
  PreparedTransactions,
  PreparedEvm,
  PreparedSolana,
  PreparedTrade,
  PrepareDepositResponse,
  PrepareSetCommitmentsResponse,
  PrepareSolanaSetCommitmentsResponse,
  PrepareSolanaVaultResponse,
  PrepareSwapResponse,
  PrepareWithdrawResponse,
  SolanaFeeYieldResponse,
  SolanaPricesResponse,
  SolanaStep,
  SolanaStrategiesResponse,
  SolanaSwapStatus,
  SolanaTransactionStatus,
  SwapAmounts,
  SwapHistory,
  SwapIntent,
  SwapCapacity,
  SwapRoute,
  SwapStatus,
  TickRange,
  Trade,
  TradeIntent,
  TradePaymentResponse,
  RefundIntent,
  TradesResponse,
  VaultsResponse,
  VerificationReport,
  WaitingOption,
  WithdrawIntent,
} from "../types.js";
import { verify } from "../verify/index.js";
import { Transport, type ApiResponse, type TransportOptions } from "./http.js";
import { reporter } from "./progress.js";
import { timeOf } from "../expiry.js";
import { amountString, assertAccount, assertAmount, assertNotZero, checkCommitIntent, checkCreateVaultIntent, checkEvmOpenMarketIntent, checkSolanaOpenMarketIntent, checkSwapIntent, checkTradeIntent, DEFAULT_MAX_REFUND_SECONDS, EVM_ACCOUNT, evmCommitmentGroups, linkPair, solanaCommitBody, solanaKeyHex } from "./mapping.js";
import type { EvmSigner, EvmWallet, SolanaSigner, SolanaWallet } from "../signers.js";

export interface Aqua0ClientOptions extends TransportOptions {
  /**
   * Your viem WalletClient, or one per chain id. It signs and pays, and the SDK reads the chain through it. For a Safe,
   * use `safeWallet` from `@aqua0/sdk/evm`.
   */
  wallet?: EvmWallet;
  /** Your `@solana/kit` signer. For a browser wallet, use `solanaWalletFromStandard` from `@aqua0/sdk/solana`. */
  solanaWallet?: SolanaWallet;
  /** Reads EVM contracts another way than through `wallet`. Needed for EVM writes only when there is no `wallet`. */
  evmReader?: EvmReader;
  /** Your Solana RPC, such as `createSolanaRpc(url)`. Needed when a Solana transaction uses a lookup table, and for a refund. */
  solanaRpc?: SolanaRpcLike;
  /** Lamport caps per Solana transaction. */
  solanaCostCaps?: SolanaCostCaps;
}

/** An amount in the token's smallest unit, as a bigint or a decimal string. */
export type Amount = bigint | string;

/** Sell an exact amount for at least a minimum, or buy an exact amount for at most a maximum. */
export type SwapAmountsInput =
  | { amountIn: Amount; minAmountOut: Amount; amountOut?: undefined; maxAmountIn?: undefined }
  | { amountOut: Amount; maxAmountIn: Amount; amountIn?: undefined; minAmountOut?: undefined };

export type SwapInput = SwapAmountsInput & {
  /** The chain you pay on. */
  srcChainId: number;
  /** The chain you receive on. The same value as `srcChainId` for a same-chain swap. */
  dstChainId: number;
  tokenIn: string;
  tokenOut: string;
  /** Who pays and signs. Default: your wallet on `srcChainId`. */
  owner?: string;
  /** Who receives `tokenOut`. Default: your wallet on `dstChainId`. A same-chain Solana swap always pays `owner`. */
  recipient?: string;
  /**
   * Same-chain swaps only. When liquidity is too short to fill the swap now, prepare one that waits for liquidity from other chains.
   * Your input is held until it is paid or refunded, so the default is false.
   */
  allowWaiting?: boolean;
  /** Same-chain swaps only: a route from `swapQuote`. Default: the best one. */
  route?: SwapRoute;
  /** Same-chain swaps only. The API refuses a bound further than twice this from its fresh quote, in basis points. Default 50, at most 5000 on an EVM chain and 500 on Solana. Not used once a swap waits. */
  slippageBps?: number;
  /**
   * The most price impact you accept, in basis points. A same-chain swap takes 500 by default. A cross-chain or waiting
   * swap has no default, and its bridge fee counts, so set this only when you want such a swap refused above it.
   */
  maxPriceImpactBps?: number;
  /** Cross-chain swaps only: use this venue's markets, such as `v4`. */
  venue?: string;
  /** Cross-chain swaps only: use markets with this fee, in hundredths of a basis point. */
  fee?: number;
  /** Cross-chain and waiting swaps only: the longest you accept to wait for a refund, in seconds. Default 21600, which is six hours. */
  maxRefundSeconds?: number;
  /** Cross-chain and waiting swaps from Solana only: the 0x account that signs the order. Default: your `wallet`. */
  trader?: string;
};

/** What to price. Give `amountIn` or `amountOut`. */
export type SwapQuoteInput = ({ amountIn: Amount; amountOut?: undefined } | { amountOut: Amount; amountIn?: undefined }) &
  Pick<SwapInput, "srcChainId" | "dstChainId" | "tokenIn" | "tokenOut" | "allowWaiting" | "slippageBps" | "maxPriceImpactBps" | "venue" | "fee">;

/** `instant` is a same-chain swap filled in one transaction. `trade` is a cross-chain or waiting one. */
export type SwapQuote = { kind: "instant"; data: PairQuote } | { kind: "trade"; data: CrossChainQuote };

export interface DepositInput {
  chainId: number;
  /** Default: your wallet on `chainId`. */
  owner?: string;
  asset: string;
  amount: Amount;
}

export interface WithdrawInput {
  chainId: number;
  /** Default: your wallet on `chainId`. */
  owner?: string;
  asset: string;
  amount: Amount;
  /** EVM only. Defaults to `owner`. */
  receiver?: string;
}

export interface CommitInput {
  chainId: number;
  /** The LP, which signs and sends. Default: your wallet on `chainId`. */
  owner?: string;
  /** The pair's two tokens. `amounts` follow this order. */
  pair: [string, string];
  /** Each token's amount for every strategy without its own. Both `0` clear. */
  amounts: [Amount, Amount];
  /** Pool order range for every strategy without its own. Null for 1inch Aqua (0, 0). */
  range: TickRange | null;
  strategies: {
    strategyId: string | bigint;
    position?: number;
    /** This strategy's own amounts, in `pair` order. */
    amounts?: [Amount, Amount];
    range?: TickRange | null;
  }[];
  /**
   * EVM only, for a Safe with a linked Solana wallet: names that wallet on each of its asset vaults on this chain, so
   * deposits on both sides count together. Any other wallet uses `commitments`.
   */
  solanaOwner?: string;
  commitments?: undefined;
}

/** What to commit on each chain with one signature. */
export interface MultiChainCommitInput {
  /** The EVM account that provides the liquidity and signs. Default: your `wallet`. */
  owner?: string;
  /** Your linked Solana wallet, so its deposits count together with the EVM ones. Required to commit on Solana. */
  solanaOwner?: string;
  /** One item per pair and chain, each as `prepareCommit` takes it. A single item is prepared as a commit on its chain. */
  commitments: ChainCommitmentInput[];
}

/** One item of `commitments`: a pair on a chain. */
export type ChainCommitmentInput = Omit<CommitInput, "owner" | "solanaOwner" | "commitments">;

/** A list written with two items or more, which one signature covers. */
type SeveralCommitments = Omit<MultiChainCommitInput, "commitments"> & { commitments: [ChainCommitmentInput, ChainCommitmentInput, ...ChainCommitmentInput[]] };

/** Which EVM account a Solana wallet's deposits count together with. */
export interface LinkSolanaInput {
  /** The Solana wallet. It signs and pays. Default: your `solanaWallet`. */
  solanaOwner?: string;
  /**
   * The EVM account that provides the liquidity. It can then commit the Solana wallet's deposits, and never withdraw
   * them. A Safe cannot: the Solana wallet commits its own. Null removes the link. Default: your `wallet`.
   */
  evmOwner?: string | null;
  /** Only when `evmOwner` is a Safe: a chain it is on. */
  safeChainId?: number;
}

/** The market to open. Its shape depends on the chain. */
export type OpenMarketInput = {
  chainId: number;
  /** Who pays, when there is something to pay. Default: your wallet on `chainId`. */
  owner?: string;
  pair: [string, string];
  /**
   * The start price, in US dollars, of a token that has no market price yet. A token that has one opens at that price, and
   * this is not used. `launchPrice` suggests a value.
   */
  launchPriceUsd?: number;
} & (
  | {
      /** EVM chains: `v4` is Uniswap V4 and `aqua` is 1inch Aqua. */
      venue: "v4" | "aqua";
      /** In hundredths of a basis point: 500 is 0.05%. Uniswap V4 takes 100, 500, 3000 and 10000. 1inch Aqua takes multiples of 100. */
      fee: number;
      /** 1inch Aqua only, where the range is part of the market. */
      range?: TickRange;
      /**
       * The most you pay for the network fee of a new market, in the native token's smallest unit. Without it, opening a
       * new market throws `NetworkFeeAboveMaxError`, which names the amount. A market that is already open costs nothing.
       * Default 0, which refuses to pay. You pay an address the API names, so set no more than you would lose.
       */
      maxNetworkFee?: Amount;
      /** Payments already sent for this market, from a `MarketNotOpenedError`. */
      payments?: Hex[];
      pool?: undefined;
    }
  | {
      /** Solana: one of the options `marketOptions` lists. */
      pool: SolanaPoolChoice;
      /** The range to set the pool up for. Use the one you will commit. */
      range: TickRange;
      venue?: undefined;
      fee?: undefined;
      maxNetworkFee?: undefined;
      payments?: undefined;
    }
);

export interface CreateVaultInput {
  chainId: number;
  /** The token the vault is for. */
  asset: string;
  /** Who signs and pays. Default: your `wallet`, or your `solanaWallet` on Solana. */
  owner?: string;
}

/** One market, as `markets` and `strategies` name it. On Solana `strategyId` is the strategy address. */
export interface MarketRef {
  chainId: number;
  strategyId: string;
}

export type MarketResult = { kind: "evm"; chainId: number; data: EvmStrategyResponse } | { kind: "solana"; chainId: number; data: SolanaStrategyResponse };
export type MarketTradesResult = { kind: "evm"; chainId: number; data: EvmMarketTradesResponse } | { kind: "solana"; chainId: number; data: SolanaMarketTradesResponse };

export interface ExecuteOptions {
  signal?: AbortSignal;
  /** How often to read a status, in ms. Default 1000 for a Solana transaction, 2000 for a commit across chains and 5000 for a cross-chain or waiting swap. */
  pollIntervalMs?: number;
  /** Cross-chain and waiting swaps only. False returns once the swap started, not once it is paid or refunded. Default true. */
  waitForPayout?: boolean;
  /** Called with each step of any action: a signature asked for, a transaction sent, landed, and every status read while waiting. */
  onStatus?: (status: ExecutionStatus) => void;
}

/** Markets on one chain, EVM or Solana. */
export type MarketsResult = { kind: "evm"; chainId: number; data: EvmMarketsResponse } | { kind: "solana"; chainId: number; data: SolanaStrategiesResponse };
/** Markets on every chain, Solana's under `solana` only. A `pendingChainIds` entry in `evm` means ask again shortly. */
export type AllMarkets = { evm: AllEvmMarketsResponse; solana: SolanaStrategiesResponse };
/** Fee yield on every chain. */
export type AllFeeYield = { evm: AllEvmFeeYieldResponse; solana: SolanaFeeYieldResponse };
export type FeeYieldResult = { kind: "evm"; chainId: number; data: EvmFeeYieldResponse } | { kind: "solana"; chainId: number; data: SolanaFeeYieldResponse };
/** Solana's tokens, with symbols and decimals, and each token's price. */
export type SolanaTokensResponse = EvmTokensResponse & SolanaPricesResponse;
export type TokensResult = { kind: "evm"; chainId: number; data: EvmTokensResponse } | { kind: "solana"; chainId: number; data: SolanaTokensResponse };

function toAmount(field: string, value: Amount): string {
  if (typeof value === "bigint") return amountString(field, value);
  assertAmount(field, value);
  return value;
}

function sameAccount(chainId: number, a: string, b: string): boolean {
  return isSolanaChain(chainId) ? a === b : a.toLowerCase() === b.toLowerCase();
}

function checkChain(chainId: number): void {
  if (!isEvmChain(chainId) && !isSolanaChain(chainId)) throw new ChainNotSupportedError(chainId);
}

/** A local deadline for signing a Solana step: about 55 s after the API fetched its blockhash, less a margin. */
const SOLANA_SIGN_WINDOW_MS = 50_000;

export class Aqua0Client {
  readonly transport: Transport;
  private readonly context: VerifyContext;

  private readonly wallets: Pick<Aqua0ClientOptions, "wallet" | "solanaWallet">;

  constructor(options: Aqua0ClientOptions = {}) {
    const { wallet, solanaWallet } = options;
    this.transport = new Transport(options);
    this.wallets = { wallet, solanaWallet };
    const canRead = wallet !== undefined && !(isEvmSigner(wallet) && !wallet.read);
    const evmReader = options.evmReader ?? (canRead ? async (chainId, call) => (await evmSigner(wallet))!.read!(chainId, call) : undefined);
    this.context = { evmReader, solanaRpc: options.solanaRpc, solanaCostCaps: options.solanaCostCaps };
  }

  /** Low-level access with staleness headers. Reads retry under the read policy. */
  readonly raw = {
    get: <T>(path: string, query?: Record<string, string | number | boolean | undefined>, signal?: AbortSignal): Promise<ApiResponse<T>> =>
      this.transport.request<T>({ method: "GET", path, query, policy: "read", signal }),
    post: <T>(path: string, body: unknown, policy: "read" | "prepare" | "submit", signal?: AbortSignal): Promise<ApiResponse<T>> =>
      this.transport.request<T>({ method: "POST", path, body, policy, signal }),
  };

  private async get<T>(path: string, query?: Record<string, string | number | boolean | undefined>, signal?: AbortSignal): Promise<T> {
    return (await this.raw.get<T>(path, query, signal)).data;
  }

  // Reads.

  /** The chains Aqua0's asset vaults are on, Solana included. */
  chains(signal?: AbortSignal): Promise<ChainsResponse> {
    return this.get("/api/vaults/chains", undefined, signal);
  }

  /** The tokens on one chain, with symbols, decimals and prices. */
  async tokens(chainId: number, signal?: AbortSignal): Promise<TokensResult> {
    checkChain(chainId);
    const tokens = this.get<EvmTokensResponse>("/api/tokens", { chainId }, signal);
    if (!isSolanaChain(chainId)) return { kind: "evm", chainId, data: await tokens };
    const [listed, priced] = await Promise.all([tokens, this.get<SolanaPricesResponse>("/api/solana/prices", undefined, signal)]);
    return { kind: "solana", chainId, data: { ...listed, ...priced } };
  }

  /** Asset vaults on one chain, or on every chain when `chainId` is omitted. */
  vaults(chainId: number, signal?: AbortSignal): Promise<VaultsResponse>;
  vaults(chainId?: undefined, signal?: AbortSignal): Promise<AllVaultsResponse>;
  vaults(chainId?: number, signal?: AbortSignal): Promise<VaultsResponse | AllVaultsResponse> {
    if (chainId === undefined) return this.get("/api/vaults/all", undefined, signal);
    checkChain(chainId);
    return this.get("/api/vaults", { chainId }, signal);
  }

  /** Live markets on one chain, or on every chain when `chainId` is omitted. A 1inch Aqua range is left out while it has too little liquidity to fill swaps. Solana's are its Orca and Raydium strategies. */
  markets(chainId: number, signal?: AbortSignal): Promise<MarketsResult>;
  markets(chainId?: undefined, signal?: AbortSignal): Promise<AllMarkets>;
  async markets(chainId?: number, signal?: AbortSignal): Promise<MarketsResult | AllMarkets> {
    const onSolana = () => this.get<SolanaStrategiesResponse>("/api/solana/strategies", undefined, signal);
    if (chainId === undefined) {
      const [evm, solana] = await Promise.all([this.get<AllEvmMarketsResponse>("/api/vaults/markets/all", undefined, signal), onSolana()]);
      return { evm: evmChainsOnly(evm), solana };
    }
    checkChain(chainId);
    if (isSolanaChain(chainId)) return { kind: "solana", chainId, data: await onSolana() };
    return { kind: "evm", chainId, data: await this.get<EvmMarketsResponse>("/api/vaults/markets", { chainId }, signal) };
  }

  /** The Uniswap V4 pools on one EVM chain, or the Orca and Raydium pools on Solana, with each pool's current tick and price. */
  pools(chainId: number, signal?: AbortSignal): Promise<PoolsResponse> {
    checkChain(chainId);
    return this.get("/api/vaults/pools", { chainId }, signal);
  }

  /** Every strategy on one chain, or on every chain, Solana included, when `chainId` is omitted. It also lists the 1inch Aqua ranges that `markets` leaves out. */
  strategies(chainId: number, signal?: AbortSignal): Promise<StrategiesResponse>;
  strategies(chainId?: undefined, signal?: AbortSignal): Promise<AllStrategiesResponse>;
  strategies(chainId?: number, signal?: AbortSignal): Promise<StrategiesResponse | AllStrategiesResponse> {
    if (chainId === undefined) return this.get("/api/vaults/strategies/marketplace/all", undefined, signal);
    checkChain(chainId);
    return this.get("/api/vaults/strategies/marketplace", { chainId }, signal);
  }

  /** Fee yield per strategy on one chain, or on every chain when `chainId` is omitted. It covers the same list as `strategies`, so it is longer than `markets`. */
  feeYield(chainId: number, signal?: AbortSignal): Promise<FeeYieldResult>;
  feeYield(chainId?: undefined, signal?: AbortSignal): Promise<AllFeeYield>;
  async feeYield(chainId?: number, signal?: AbortSignal): Promise<FeeYieldResult | AllFeeYield> {
    const onSolana = () => this.get<SolanaFeeYieldResponse>("/api/solana/strategies/fee-yield", undefined, signal);
    if (chainId === undefined) {
      const [evm, solana] = await Promise.all([this.get<AllEvmFeeYieldResponse>("/api/vaults/fee-yield/all", undefined, signal), onSolana()]);
      return { evm: evmChainsOnly(evm), solana };
    }
    checkChain(chainId);
    if (isSolanaChain(chainId)) return { kind: "solana", chainId, data: await onSolana() };
    return { kind: "evm", chainId, data: await this.get<EvmFeeYieldResponse>("/api/vaults/fee-yield", { chainId }, signal) };
  }

  /** An LP's principal in each asset vault on one chain. Without `chainId`, on every EVM chain for a 0x address, or on Solana for a Solana one. */
  positions(owner: string, chainId: number, signal?: AbortSignal): Promise<PositionsResponse>;
  positions(owner: string, chainId?: undefined, signal?: AbortSignal): Promise<AllPositionsResponse>;
  positions(owner: string, chainId?: number, signal?: AbortSignal): Promise<PositionsResponse | AllPositionsResponse> {
    return this.get(`/api/vaults/positions/${ownerPath(owner, chainId)}`, undefined, signal);
  }

  /** Every strategy an LP backs on one chain. Without `chainId`, on every EVM chain for a 0x address, or on Solana for a Solana one. */
  commitments(owner: string, chainId: number, signal?: AbortSignal): Promise<CommitmentsResponse>;
  commitments(owner: string, chainId?: undefined, signal?: AbortSignal): Promise<AllCommitmentsResponse>;
  commitments(owner: string, chainId?: number, signal?: AbortSignal): Promise<CommitmentsResponse | AllCommitmentsResponse> {
    return this.get(`/api/vaults/commitments/${ownerPath(owner, chainId)}`, undefined, signal);
  }

  /** One market's details: its price, ranges, liquidity and fees. */
  async market({ chainId, strategyId }: MarketRef, signal?: AbortSignal): Promise<MarketResult> {
    checkChain(chainId);
    const id = encodeURIComponent(strategyId);
    if (isSolanaChain(chainId)) return { kind: "solana", chainId, data: await this.get<SolanaStrategyResponse>(`/api/solana/strategies/${id}`, undefined, signal) };
    return { kind: "evm", chainId, data: await this.get<EvmStrategyResponse>(`/api/vaults/strategies/marketplace/${chainId}/${id}`, undefined, signal) };
  }

  /** A market's swaps, newest first, a page at a time. */
  async marketTrades({ chainId, strategyId }: MarketRef, page: { limit?: number; cursor?: string } = {}, signal?: AbortSignal): Promise<MarketTradesResult> {
    checkChain(chainId);
    const id = encodeURIComponent(strategyId);
    if (isSolanaChain(chainId)) return { kind: "solana", chainId, data: await this.get<SolanaMarketTradesResponse>(`/api/solana/strategies/${id}/trades`, { ...page }, signal) };
    return { kind: "evm", chainId, data: await this.get<EvmMarketTradesResponse>(`/api/vaults/strategies/${chainId}/${id}/trades`, { ...page }, signal) };
  }

  /** The waiting and cross-chain swaps a market's LPs paid, newest first, a page at a time. `lp` keeps the ones that LP paid. */
  marketWaitingTrades({ chainId, strategyId }: MarketRef, page: { lp?: string; limit?: number; cursor?: string } = {}, signal?: AbortSignal): Promise<MarketWaitingTradesResponse> {
    checkChain(chainId);
    return this.get(`/api/vaults/strategies/${chainId}/${encodeURIComponent(strategyId)}/waiting-trades`, { ...page }, signal);
  }

  /** Each LP's commitment to a market's ranges, on every chain that market is on. */
  async marketLiquidity({ chainId, strategyId }: MarketRef, signal?: AbortSignal): Promise<MarketLiquidityResponse> {
    checkChain(chainId);
    return this.get("/api/vaults/markets/liquidity", { chainId, strategyId }, signal);
  }

  /** A market's swap volume over time. */
  volumeHistory({ chainId, strategyId }: MarketRef, signal?: AbortSignal): Promise<VolumeHistoryResponse> {
    checkChain(chainId);
    return this.get("/api/vaults/markets/volume-history", { chainId, strategyId }, signal);
  }

  /** A pair's price over time. */
  priceHistory(input: { chainId: number; token0: string; token1: string }, signal?: AbortSignal): Promise<PriceHistoryResponse> {
    checkChain(input.chainId);
    return this.get("/api/vaults/markets/price-history", { ...input }, signal);
  }

  /** Each pair's price change over the last 24 hours, for up to 150 pairs. */
  async priceChanges(pairs: { chainId: number; token0: string; token1: string }[], signal?: AbortSignal): Promise<PriceChangesResponse> {
    if (pairs.length === 0 || pairs.length > 150) throw new InvalidInputError("pairs", "must hold 1 to 150 pairs.");
    for (const pair of pairs) checkChain(pair.chainId);
    return this.get("/api/vaults/markets/price-changes", { pairs: pairs.map((p) => `${p.chainId}:${p.token0}:${p.token1}`).join(",") }, signal);
  }

  /**
   * The options for a pair's market on Solana: each fee on Orca and Raydium, whether it can be used, and the market
   * already open on it. Pass one to `prepareOpenMarket`. On an EVM chain you name the `venue` and `fee` yourself.
   */
  marketOptions(pair: [string, string], signal?: AbortSignal): Promise<MarketOptionsResponse> {
    return this.get("/api/solana/strategies/pools", { tokenA: pair[0], tokenB: pair[1] }, signal);
  }

  /** @deprecated Use `marketOptions`. */
  solanaPools(pair: [string, string], signal?: AbortSignal): Promise<MarketOptionsResponse> {
    return this.marketOptions(pair, signal);
  }

  /** Whether a token has a market price, and a suggested start price when it has none. */
  launchPrice(chainId: number, token: string, signal?: AbortSignal): Promise<LaunchPriceResponse> {
    checkChain(chainId);
    return this.get("/api/tokens/launch-price", { chainId, token }, signal);
  }

  /** The chains each token can move between, and how long that takes. */
  lanes(signal?: AbortSignal): Promise<LanesResponse> {
    return this.get("/api/vaults/lanes", undefined, signal);
  }

  /** An LP's ranges on every chain, with their fees. Give its EVM account, its Solana one, or both. */
  lpRanges(lp: { owner?: string; solanaOwner?: string }, signal?: AbortSignal): Promise<LpRangesResponse> {
    return this.get("/api/vaults/lp/ranges", { wallet: lp.owner, solanaWallet: lp.solanaOwner }, signal);
  }

  /** The swap fees an LP earned on one chain. Without `chainId`, on every EVM chain for a 0x address, or on Solana for a Solana one. */
  lpEarnings(owner: string, chainId: number, signal?: AbortSignal): Promise<LpEarningsResponse>;
  lpEarnings(owner: string, chainId?: undefined, signal?: AbortSignal): Promise<AllLpEarningsResponse>;
  async lpEarnings(owner: string, chainId?: number, signal?: AbortSignal): Promise<LpEarningsResponse | AllLpEarningsResponse> {
    if (chainId !== undefined) checkChain(chainId);
    return this.get(`/api/vaults/lp/earnings/${chainId ?? "all"}`, { wallet: owner }, signal);
  }

  /** An LP's ranges in one market over the last 30 days, and what they were paid and earned. */
  lpMarketHistory(owner: string, { chainId, strategyId }: MarketRef, signal?: AbortSignal): Promise<LpMarketHistoryResponse> {
    checkChain(chainId);
    return this.get("/api/vaults/lp/market-history", { chainId, strategyId, wallet: owner }, signal);
  }

  /** The swaps that filled through one of an LP's ranges, newest first. Take `position` and the ticks from `lpEarnings`, and `strategyId` from its `strategy`. */
  lpRangeFills(
    owner: string,
    range: MarketRef & { position: number | "none"; tickLower?: number; tickUpper?: number },
    page: { limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ): Promise<LpRangeFillsResponse> {
    checkChain(range.chainId);
    const { chainId, strategyId, position, tickLower, tickUpper } = range;
    return this.get(`/api/vaults/lp/earnings/${chainId}/activity`, { wallet: owner, strategy: strategyId, position, tickLower, tickUpper, ...page }, signal);
  }

  /** A Solana wallet's balance of each asset that has a vault. */
  solanaBalances(owner: string, signal?: AbortSignal): Promise<SolanaBalancesResponse> {
    return this.get("/api/solana/vaults/wallet-balances", { wallet: owner }, signal);
  }

  /** What each action costs a Solana wallet in network fees and rent. `mint` is the token a withdrawal or swap receives. */
  solanaNetworkCosts(owner: string, mint?: string, signal?: AbortSignal): Promise<SolanaNetworkCostsResponse> {
    return this.get("/api/solana/network-costs", { wallet: owner, ...(mint !== undefined ? { mint } : {}) }, signal);
  }

  /** What a wallet pays to set up a new range on a Solana market, before `prepareCommit`. */
  commitSetupCost(input: { owner: string; strategyId: string; position?: number; range: TickRange }, signal?: AbortSignal): Promise<CommitSetupCostResponse> {
    const { owner, strategyId, position, range } = input;
    return this.get("/api/solana/vaults/backings/setup-cost", { owner, strategy: strategyId, index: position ?? 0, tickLower: range.tickLower, tickUpper: range.tickUpper, payer: "owner" }, signal);
  }

  /** What a wallet pays to open an Orca or Raydium market, before `prepareOpenMarket`. */
  marketSetupCost(input: { owner: string; pair: [string, string]; pool: SolanaPoolChoice; range: TickRange; launchPriceUsd?: number }, signal?: AbortSignal): Promise<MarketSetupCostResponse> {
    const { owner, pair, range, launchPriceUsd } = input;
    const pool = pick(input.pool, ["venue", "config", "tickSpacing", "feeTierIndex"]);
    return this.get("/api/solana/strategies/pools/setup-cost", { owner, tokenA: pair[0], tokenB: pair[1], ...pool, tickLower: range.tickLower, tickUpper: range.tickUpper, ...(launchPriceUsd !== undefined ? { launchPriceUsd } : {}) }, signal);
  }

  /** What a wallet pays to create the asset vault of a Solana token, before `prepareCreateVault`. */
  vaultCreationCost(input: { owner: string; asset: string }, signal?: AbortSignal): Promise<VaultCreationCostResponse> {
    return this.get("/api/vaults/create/cost", { token: input.asset, owner: input.owner }, signal);
  }

  /** The Solana accounts that name an EVM account, or the account one Solana wallet names. Anyone can name any account, so check you control the Solana side. */
  solanaLinks(account: { evm: string } | { solana: string }, signal?: AbortSignal): Promise<SolanaLinksResponse> {
    return this.get("/api/solana/links", { ...account }, signal);
  }

  /** How a commit across chains stands on each chain, by the `approvalId` of its prepared value. */
  async commitStatus(approvalId: string, signal?: AbortSignal): Promise<CommitStatus> {
    return commitStatusOf(await this.get<ApprovalStatusResponse>(`/api/vaults/approvals/${encodeURIComponent(approvalId)}`, undefined, signal));
  }

  /** What a wallet did, newest first, a page at a time. */
  lpActivity(owner: string, page: { limit?: number; cursor?: string } = {}, signal?: AbortSignal): Promise<LpActivityResponse> {
    return this.get("/api/vaults/lp/activity", { wallet: owner, ...page }, signal);
  }

  /** Whether an LP can deposit an asset now, and why not when it cannot. */
  async depositEligibility(input: { chainId: number; asset: string; owner: string; amount?: Amount }, signal?: AbortSignal): Promise<DepositEligibilityResponse> {
    checkChain(input.chainId);
    const query = input.amount === undefined ? undefined : { amount: toAmount("amount", input.amount) };
    return this.get(`/api/vaults/${input.chainId}/${encodeURIComponent(input.asset)}/deposit-eligibility/${encodeURIComponent(input.owner)}`, query, signal);
  }

  /**
   * Prices a swap without signing anything or holding liquidity. A same-chain swap no market can fill has a null `best`,
   * on every chain. The reasons are in `routes`, and on Solana in `refusal`. When this chain is short of liquidity,
   * `waiting` holds the swap that waits for more from other chains, or why there is none. With `allowWaiting: true` that
   * swap is the answer itself, of kind `trade`.
   */
  async swapQuote(input: SwapQuoteInput, signal?: AbortSignal): Promise<SwapQuote> {
    checkSwapChains(input);
    const pair = {
      tokenIn: input.tokenIn,
      tokenOut: input.tokenOut,
      ...(input.amountIn !== undefined ? { tradeType: "exactIn", amountIn: toAmount("amountIn", input.amountIn) } : { tradeType: "exactOut", amountOut: toAmount("amountOut", input.amountOut) }),
    };
    const ask = async <T>(body: Record<string, unknown>) => (await this.raw.post<T>("/api/swap/quote", body, "read", signal)).data;
    const trade = async (): Promise<SwapQuote> => ({
      kind: "trade",
      data: await ask<CrossChainQuote>({ ...pair, srcChainId: input.srcChainId, dstChainId: input.dstChainId, ...pick(input, TRADE_LIMITS) }),
    });
    if (input.srcChainId !== input.dstChainId) return trade();
    const limits = pick(input, SAME_CHAIN_LIMITS);
    const data = await ask<PairQuote>({ ...pair, chainId: input.srcChainId, ...limits }).catch((error: unknown) => {
      if (!isSolanaChain(input.srcChainId) || !refusedByEveryRoute(error)) throw error;
      const { code, apiMessage: message, details } = error;
      return { chainId: SOLANA_CHAIN_ID, ...pair, slippageBps: DEFAULT_SLIPPAGE_BPS, maxPriceImpactBps: DEFAULT_MAX_PRICE_IMPACT_BPS, ...limits, best: null, routes: [], refusal: { code, message, ...(details ? { details } : {}) } } as PairQuote;
    });
    if (data.best || !input.allowWaiting || !noRoute(data).shortOfLiquidity) return { kind: "instant", data };
    // The answer already holds the waiting swap, unless only some markets were asked for.
    const waiting = CROSS_CHAIN_FILTERS.every((f) => input[f] === undefined) ? data.waiting : undefined;
    if (waiting?.status === "ok") {
      const quote: CrossChainQuote & { status?: string } = { ...waiting };
      delete quote.status;
      return { kind: "trade", data: quote };
    }
    if (waiting && nothingToWaitFor(waiting.error)) return { kind: "instant", data };
    return trade().catch((refused: unknown) => {
      if (!(isAqua0ApiError(refused) && nothingToWaitFor(refused))) throw refused;
      return { kind: "instant", data };
    });
  }

  /** The smallest swap each chain takes, in USD. */
  minTradeSize(signal?: AbortSignal): Promise<MinTradeSize> {
    return this.get("/api/swap/min-trade-size", undefined, signal);
  }

  /** The most a pair fills at once on one chain, and the most it fills once liquidity from other chains arrives. */
  swapCapacity(input: { chainId: number; tokenIn: string; tokenOut: string }, signal?: AbortSignal): Promise<SwapCapacity> {
    checkChain(input.chainId);
    return this.get("/api/swap/trades/capacity", { ...input }, signal);
  }

  /** What became of a swap: by its transaction for a same-chain one, by its trade id for a cross-chain or waiting one. */
  swapStatus(swap: { tradeId: string }, signal?: AbortSignal): Promise<Trade>;
  swapStatus(swap: { chainId: number; transaction: string }, signal?: AbortSignal): Promise<SwapStatus>;
  swapStatus(swap: { tradeId: string } | { chainId: number; transaction: string }, signal?: AbortSignal): Promise<Trade | SwapStatus> {
    if ("tradeId" in swap) return this.get(tradePath(swap.tradeId), undefined, signal);
    checkChain(swap.chainId);
    return this.get(`/api/swap/status/${swap.chainId}/${encodeURIComponent(swap.transaction)}`, undefined, signal);
  }

  /** A wallet's settled swaps, newest first, a page at a time. */
  swapHistory(wallet: string, page: { chainId?: number; cursor?: string } = {}, signal?: AbortSignal): Promise<SwapHistory> {
    return this.get(`/api/swap/history/${encodeURIComponent(wallet)}`, { ...page }, signal);
  }

  /** A wallet's cross-chain and waiting swaps, newest first, a page at a time. */
  crossChainHistory(wallet: string, page: { limit?: number; cursor?: string } = {}, signal?: AbortSignal): Promise<TradesResponse> {
    return this.get("/api/swap/trades", { wallet, ...page }, signal);
  }

  /** For signing in another system: the steps `execute` runs for you. Every submit is sent once and never retried. */
  readonly advanced = {
    /** Submits one signed Solana step, as base64. On a lost answer, read `solanaTransactionStatus` before sending again. */
    submitSolanaTransaction: async (requestId: string, signedTransaction: string, signal?: AbortSignal): Promise<SolanaTransactionStatus> =>
      (await this.raw.post<SolanaTransactionStatus>(`/api/solana/vaults/transactions/${encodeURIComponent(requestId)}/submit`, { signedTransaction }, "submit", signal)).data,
    /** Submits a signed same-chain Solana swap, as base64. */
    submitSolanaSwap: async (requestId: string, signedTransaction: string, signal?: AbortSignal): Promise<SolanaSwapStatus> =>
      (await this.raw.post<SolanaSwapStatus>(`/api/solana/swaps/transactions/${encodeURIComponent(requestId)}/submit`, { signedTransaction }, "submit", signal)).data,
    /** A prepared Solana transaction's status. */
    solanaTransactionStatus: (requestId: string, signal?: AbortSignal): Promise<SolanaTransactionStatus> =>
      this.get(`/api/solana/vaults/transactions/${encodeURIComponent(requestId)}`, undefined, signal),
    /** Sends the signatures of a cross-chain or waiting swap. On a lost answer, read `swapStatus({ tradeId })`. */
    submitTradeSignatures: async (tradeId: string, signatures: { permitSignature?: Hex; orderSignature?: Hex }, signal?: AbortSignal): Promise<Trade> =>
      (await this.raw.post<Trade>(`${tradePath(tradeId)}/sign`, signatures, "submit", signal)).data,
    /** Sends a signed commit across chains, with the `entries` of its prepared value. On a lost answer, read `commitStatus`. */
    submitCommit: async (entries: PreparedMultiChainCommit["entries"], signature: Hex, signal?: AbortSignal): Promise<CommitStatus> =>
      commitStatusOf((await this.raw.post<ApprovalStatusResponse>("/api/vaults/approvals", { approval: entries, signature }, "submit", signal)).data),
    /** Sends one failed chain again, with a signature made now, at `issuedAt` in unix seconds. `commitRetryTypedData` from `@aqua0/sdk/evm` builds what to sign. */
    submitCommitRetry: async (approvalId: string, chainId: number, issuedAt: number, signature: Hex, signal?: AbortSignal): Promise<CommitStatus> =>
      commitStatusOf((await this.raw.post<ApprovalStatusResponse>(`/api/vaults/approvals/${encodeURIComponent(approvalId)}/retry?chain=${chainId}`, { issuedAt: String(issuedAt), signature }, "submit", signal)).data),
    /** The checked Solana transaction that pays a cross-chain or waiting swap from Solana, once its order signature was sent. */
    prepareTradePayment: (prepared: PreparedTrade, orderSignature: Hex, signal?: AbortSignal): Promise<SolanaStep> => this.prepareTradePayment(prepared, orderSignature, signal),
    /** Sends that signed payment, as base64. On a lost answer, read `swapStatus({ tradeId })`. */
    submitTradePayment: async (tradeId: string, transaction: string, signal?: AbortSignal): Promise<Trade> =>
      (await this.raw.post<Trade>(`${tradePath(tradeId)}/submit`, { transaction }, "submit", signal)).data,
  };

  // Writes: prepare, verify, execute.

  /** Checks a prepared value against its intent. See `verify` for what is checked. */
  verify(prepared: Prepared): Promise<VerificationReport> {
    return verify(prepared, this.context);
  }

  /** Prepares a deposit into the asset vault of `asset`, checked before it returns. */
  async prepareDeposit(input: DepositInput, signal?: AbortSignal): Promise<PreparedTransactions> {
    checkChain(input.chainId);
    const owner = await this.ownerOn(input.chainId, "owner", input.owner);
    assertAccount("asset", input.chainId, input.asset);
    const intent: DepositIntent = { action: "deposit", chainId: input.chainId, owner, asset: input.asset, amount: toAmount("amount", input.amount) };
    if (isSolanaChain(input.chainId)) return this.prepareSolanaVault(intent, signal);
    const path = `/api/vaults/${input.chainId}/${input.asset}/prepare-deposit`;
    const res = await this.raw.post<PrepareDepositResponse>(path, { amount: intent.amount, owner: intent.owner }, "prepare", signal);
    if (res.data.sender && !sameAccount(input.chainId, res.data.sender, intent.owner)) {
      throw new VerificationError("sender", `The API prepared the deposit for ${res.data.sender}, not ${intent.owner}.`);
    }
    return this.finishEvm(intent, path, res.data.calls, res.data.vault, intent.asset);
  }

  /** Prepares a withdrawal of free principal, checked before it returns. */
  async prepareWithdraw(input: WithdrawInput, signal?: AbortSignal): Promise<PreparedTransactions> {
    checkChain(input.chainId);
    const owner = await this.ownerOn(input.chainId, "owner", input.owner);
    assertAccount("asset", input.chainId, input.asset);
    const receiver = input.receiver ?? owner;
    assertAccount("receiver", input.chainId, receiver);
    assertNotZero("receiver", receiver);
    const intent: WithdrawIntent = { action: "withdraw", chainId: input.chainId, owner, asset: input.asset, amount: toAmount("amount", input.amount), receiver };
    if (isSolanaChain(input.chainId)) {
      if (receiver !== owner) throw new InvalidInputError("receiver", "A Solana withdrawal pays the owner only.");
      return this.prepareSolanaVault(intent, signal);
    }
    const path = `/api/vaults/${input.chainId}/${input.asset}/prepare-withdraw`;
    const body = { amount: intent.amount, owner: intent.owner, ...(sameAccount(input.chainId, receiver, owner) ? {} : { receiver }) };
    const res = await this.raw.post<PrepareWithdrawResponse>(path, body, "prepare", signal);
    return this.finishEvm(intent, path, res.data.calls, res.data.vault, intent.asset);
  }

  /**
   * Prepares what an LP commits, at the range you choose, checked before it returns. Both amounts `0` clear it.
   *
   * With one pair on one chain, your wallet sends the transaction and pays its fee, and the liquidity fills swaps on that chain.
   *
   * With `commitments`, a list of them on any chains, Solana included, your wallet signs once and sends nothing: Aqua0
   * sends it on every chain and pays the network fees. That liquidity also fills swaps that pay out on another chain. Each
   * market needs $10 of each token across the chains it is committed on, and chains count together only for the same pair
   * and fee. A Safe cannot sign this one, so it commits on each chain.
   *
   * A list of one item is the same as passing that item itself: your wallet sends it and pays its fee. Several items on
   * one chain are refused, so pass each by itself.
   */
  async prepareCommit(input: CommitInput, signal?: AbortSignal): Promise<PreparedTransactions>;
  async prepareCommit(input: SeveralCommitments, signal?: AbortSignal): Promise<PreparedMultiChainCommit>;
  async prepareCommit(input: CommitInput | MultiChainCommitInput, signal?: AbortSignal): Promise<PreparedTransactions | PreparedMultiChainCommit>;
  async prepareCommit(input: CommitInput | MultiChainCommitInput, signal?: AbortSignal): Promise<PreparedTransactions | PreparedMultiChainCommit> {
    if (input.commitments !== undefined) {
      refuseFields(input as unknown as Partial<CommitInput>, ["chainId", "pair", "amounts", "range", "strategies"], "goes inside each item of commitments.");
      const [only, ...more] = Array.isArray(input.commitments) ? input.commitments : [];
      if (!only || more.length > 0) return this.prepareMultiChainCommit(input, signal);
      // On Solana the Solana wallet is the LP. On an EVM chain it is named beside the LP.
      return this.prepareCommit(isSolanaChain(only.chainId) ? { ...only, ...(input.solanaOwner === undefined ? {} : { owner: input.solanaOwner }) } : { ...only, ...pick(input, ["owner", "solanaOwner"]) }, signal);
    }
    checkChain(input.chainId);
    const intent: CommitIntent = {
      action: "commit",
      owner: await this.ownerOn(input.chainId, "owner", input.owner),
      ...commitmentOf(input),
      ...pick(input, ["solanaOwner"]),
    };
    checkCommitIntent(intent);
    if (isSolanaChain(input.chainId)) {
      const res = await this.raw.post<PrepareSolanaSetCommitmentsResponse>("/api/solana/vaults/prepare-set-commitments", solanaCommitBody(intent), "prepare", signal);
      if (res.data.owner !== intent.owner) throw new VerificationError("owner", `The API prepared the change for ${res.data.owner}, not ${intent.owner}.`);
      const sendBy = new Date(Date.now() + SOLANA_SIGN_WINDOW_MS).toISOString();
      const steps: SolanaStep[] = [];
      for (const tx of res.data.transactions ?? []) {
        for (const s of tx.setup ?? []) steps.push({ role: "setup", requestId: s.requestId, transaction: s.transaction, expiresAt: earlier(s.expiresAt, sendBy), setupStep: s.step });
        const backings = (tx.backings && tx.backings.length > 0 ? tx.backings : [tx]).map((b) => ({ strategy: b.strategy, index: b.index, action: b.action }));
        steps.push({ role: "main", requestId: tx.requestId, transaction: tx.transaction, expiresAt: earlier(tx.expiresAt, sendBy), backings });
      }
      const prepared: PreparedSolana = { kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner: intent.owner, intent, steps };
      await this.verify(prepared);
      return prepared;
    }
    const { readEvmVault } = await import("../verify/evm.js");
    const groups = await Promise.all(
      evmCommitmentGroups(intent).map(async (g) => ({ ...g, expectedVault: await readEvmVault(intent.chainId, g.asset, this.context.evmReader) })),
    );
    const path = `/api/vaults/${input.chainId}/prepare-set-commitments`;
    const res = await this.raw.post<PrepareSetCommitmentsResponse>(path, { lp: intent.owner, groups, ...pick(intent, ["solanaOwner"]) }, "prepare", signal);
    return this.finishEvm(intent, path, res.data.calls, undefined, undefined, new Map(groups.map((g) => [g.asset.toLowerCase(), g.expectedVault])));
  }

  /** One signature for every chain. */
  private async prepareMultiChainCommit(input: MultiChainCommitInput, signal?: AbortSignal): Promise<PreparedMultiChainCommit> {
    if (!Array.isArray(input.commitments)) throw new InvalidInputError("commitments", "must be a list.");
    if (input.commitments.length > 1 && new Set(input.commitments.map((c) => c.chainId)).size === 1) {
      throw new InvalidInputError("commitments", "are all on one chain. Pass each one to prepareCommit by itself, so your wallet sends it.");
    }
    const intent: MultiChainCommitIntent = {
      action: "multi-chain-commit",
      owner: await this.ownerOn(EVM_ACCOUNT, "owner", input.owner),
      ...pick(input, ["solanaOwner"]),
      commitments: input.commitments.map((c) => {
        checkChain(c.chainId);
        return commitmentOf(c);
      }),
    };
    const { commitEntries, commitIdOf } = await loadViem(() => import("../verify/commit.js"));
    const asked = await commitEntries(intent, { deadline: "0" }, this.context.evmReader);
    const path = "/api/vaults/approvals/prepare";
    const body = {
      lp: intent.owner,
      ...(intent.solanaOwner === undefined ? {} : { solanaOwner: solanaKeyHex(intent.solanaOwner) }),
      evm: asked.evm.map(({ chainId, vault, updates }) => ({ chainId, vault, updates })),
      solana: asked.solana.map(({ strategy, index, amount0, amount1, tickLower, tickUpper }) => ({ strategy, index, amount0, amount1, tickLower, tickUpper })),
    };
    const { data } = await this.raw.post<ApprovalPreparedResponse>(path, body, "prepare", signal);
    // Only the times come from the answer. Everything you sign is the request above.
    const [evm, solana] = [data.approval?.evm?.[0], data.approval?.solana?.[0]];
    const deadline = (evm ?? solana)?.deadline;
    if (![evm?.seq ?? "0", solana?.seq ?? "0", deadline].every((n) => typeof n === "string" && /^\d{1,19}$/.test(n)) || Number(deadline) > 8.64e12) throw new InvalidApiResponseError(path, "its times cannot be read");
    const entries = {
      evm: asked.evm.map((e) => ({ ...e, seq: evm?.seq ?? "0", deadline: deadline! })),
      solana: asked.solana.map((e) => ({ ...e, seq: solana?.seq ?? "0", deadline: deadline! })),
    };
    const approvalId = commitIdOf(entries);
    if (data.approvalId !== approvalId) throw new VerificationError("approvalId", "The API prepared another commit than you asked for.");
    const prepared: PreparedMultiChainCommit = { kind: "multi-chain-commit", version: 1, approvalId, intent, entries, expiresAt: new Date(Number(deadline) * 1000).toISOString() };
    await this.verify(prepared);
    return prepared;
  }

  /**
   * Sends one failed chain of a commit across chains again, with a new signature from the wallet that signed it, and
   * waits until it lands there. If it does not, it throws `CommitIncompleteError`. Possible until the commit's `expiresAt`.
   * After that, prepare a new one.
   */
  async retryCommit(approvalId: string, chainId: number, options: Pick<ExecuteOptions, "signal" | "pollIntervalMs" | "onStatus"> = {}): Promise<CommitStatus> {
    checkChain(chainId);
    if (!/^0x[0-9a-fA-F]{64}$/.test(approvalId)) throw new InvalidInputError("approvalId", "must be the approvalId of a prepared commit.");
    const { retryCommit } = await loadViem(() => import("./execute-commit.js"));
    return retryCommit(approvalId as Hex, chainId, this, { signal: options.signal, report: reporter(options.onStatus), evm: await evmSigner(this.wallets.wallet), pollIntervalMs: options.pollIntervalMs ?? COMMIT_POLL_MS });
  }

  /**
   * Prepares linking a Solana wallet to an EVM account, checked before it returns, so deposits on both sides count
   * together. The Solana wallet signs and pays. `prepareCommit` with `commitments` and `solanaOwner` then names it on
   * the EVM side. `solanaLinks` shows the links there are.
   */
  async prepareLinkSolana(input: LinkSolanaInput = {}, signal?: AbortSignal): Promise<PreparedSolana> {
    const owner = await this.ownerOn(SOLANA_CHAIN_ID, "solanaOwner", input.solanaOwner);
    const evmOwner = input.evmOwner === null ? null : await this.ownerOn(EVM_ACCOUNT, "evmOwner", input.evmOwner);
    if (input.safeChainId !== undefined) checkEvmChain(input.safeChainId);
    const intent: LinkIntent = { action: "link", chainId: SOLANA_CHAIN_ID, owner, evmOwner, ...pick(input, ["safeChainId"]) };
    const pair = linkPair(intent);
    const body = { owner, ...pair, payer: "owner", ...(intent.safeChainId === undefined ? {} : { chainId: intent.safeChainId }) };
    const { data } = await this.raw.post<SolanaLinkTransactionResponse>("/api/solana/vaults/link-remote/transactions", body, "prepare", signal);
    const sendBy = new Date(Date.now() + SOLANA_SIGN_WINDOW_MS).toISOString();
    const step: SolanaStep = { role: "main", requestId: data.requestId, transaction: data.transaction, expiresAt: earlier(data.expiresAt, sendBy) };
    const prepared: PreparedSolana = { kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner, intent, steps: [step] };
    await this.verify(prepared);
    return prepared;
  }

  /**
   * Prepares opening a market, checked before it returns. The result names the market's `strategyId`, which
   * `prepareCommit` takes once it is open. Both tokens need an asset vault first. See `prepareCreateVault`.
   *
   * On an EVM chain your wallet pays the network fee, up to `maxNetworkFee`, and Aqua0 opens the market. On Solana your
   * wallet pays for the accounts, over one or more rounds that `execute` runs, and `market.startSqrtPrice` says where a new pool starts.
   */
  async prepareOpenMarket(input: Extract<OpenMarketInput, { venue: string }>, signal?: AbortSignal): Promise<PreparedRequest>;
  async prepareOpenMarket(input: Extract<OpenMarketInput, { pool: SolanaPoolChoice }>, signal?: AbortSignal): Promise<PreparedSolana>;
  async prepareOpenMarket(input: OpenMarketInput, signal?: AbortSignal): Promise<PreparedRequest | PreparedSolana>;
  async prepareOpenMarket(input: OpenMarketInput, signal?: AbortSignal): Promise<PreparedRequest | PreparedSolana> {
    checkChain(input.chainId);
    const owner = await this.ownerOn(input.chainId, "owner", input.owner);
    const base = { action: "open-market" as const, chainId: input.chainId, owner, pair: input.pair, ...pick(input, ["launchPriceUsd"]) };
    if (isSolanaChain(input.chainId)) {
      refuseFields(input, ["venue", "fee", "maxNetworkFee", "payments"], "is for an EVM chain only. On Solana, pass an option from marketOptions.");
      const { venue, config, tickSpacing, feeTierIndex } = input.pool ?? ({} as SolanaPoolChoice);
      const intent: SolanaOpenMarketIntent = { ...base, pool: { venue, config, tickSpacing, ...(feeTierIndex === undefined ? {} : { feeTierIndex }) }, range: input.range! };
      checkSolanaOpenMarketIntent(intent);
      const prepared = await this.solanaOpenRound(intent, signal);
      await this.verify(prepared);
      return prepared;
    }
    refuseFields(input, ["pool"], "is for Solana only.");
    const maxNetworkFee = toAmount("maxNetworkFee", input.maxNetworkFee ?? 0n);
    const payments = input.payments ?? [];
    payments.forEach((hash, i) => {
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new InvalidInputError(`payments[${i}]`, "must be a transaction hash.");
    });
    const intent: EvmOpenMarketIntent = { ...base, venue: input.venue!, fee: input.fee!, range: input.range ?? null, maxNetworkFee };
    checkEvmOpenMarketIntent(intent);
    const { evmMarketId } = await loadViem(() => import("../verify/market-id.js"));
    const strategyId = evmMarketId(intent);
    const { marketQuery } = await import("./open-market.js");
    const quote = await this.get<OpenMarketQuote>("/api/vaults/markets/open-quote", { ...marketQuery(intent), payer: owner }, signal);
    if (quote.strategyId !== strategyId) throw new VerificationError("strategyId", `The API quotes market ${quote.strategyId}, not ${strategyId}, which you asked for.`);
    // A payment you name is tried first. Only without one is a new payment made.
    const payment = quote.open || payments.length > 0 ? null : quote.payment;
    if (payment && BigInt(payment.value) > BigInt(maxNetworkFee)) throw new NetworkFeeAboveMaxError(payment.value, maxNetworkFee, quote.nativeSymbol);
    const prepared: PreparedRequest = {
      kind: "request",
      version: 1,
      chainId: input.chainId,
      intent,
      strategyId,
      open: quote.open,
      ...(payment ? { payment: { to: payment.to as Hex, value: payment.value }, expiresAt: new Date(Date.now() + OPEN_PAYMENT_WINDOW_MS).toISOString() } : {}),
      ...(payments.length > 0 ? { payments } : {}),
    };
    await this.verify(prepared);
    return prepared;
  }

  /** What a Solana market still needs, as transactions to sign. */
  private async solanaOpenRound(intent: SolanaOpenMarketIntent, signal?: AbortSignal): Promise<PreparedSolana> {
    const { solanaMarketOf, poolStartPrice } = await loadKit(() => import("../verify/solana.js"));
    const { pool, strategy } = await solanaMarketOf(intent);
    const path = "/api/solana/strategies/pools/setup";
    const body = { owner: intent.owner, tokenA: intent.pair[0], tokenB: intent.pair[1], ...intent.pool, ...intent.range, ...pick(intent, ["launchPriceUsd"]), payer: "owner" };
    const { data } = await this.raw.post<SetupSolanaPoolResponse>(path, body, "prepare", signal);
    if (data.pool !== pool || data.strategy !== strategy) throw new VerificationError("market", `The API set up strategy ${data.strategy} on pool ${data.pool}, not ${strategy} on ${pool}, which you asked for.`);
    if (!Array.isArray(data.transactions) || (!data.ready && data.transactions.length === 0)) throw new InvalidApiResponseError(path, "the market is not ready and nothing is left to sign");
    const sendBy = new Date(Date.now() + SOLANA_SIGN_WINDOW_MS).toISOString();
    const steps = data.transactions.map((t): SolanaStep => ({ role: "setup", requestId: t.requestId, transaction: t.transaction, expiresAt: earlier(t.expiresAt, sendBy), setupStep: t.step }));
    const create = steps.find((s) => s.setupStep === "pool");
    const market = { strategyId: strategy as string, pool: pool as string, ...(create ? { startSqrtPrice: poolStartPrice(create.transaction) } : {}), more: !data.ready };
    return { kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner: intent.owner, intent, steps, market };
  }

  /**
   * Prepares creating the asset vault of a token that has none, which a market needs for both of its tokens. Your wallet
   * signs and pays, on every chain.
   */
  async prepareCreateVault(input: CreateVaultInput, signal?: AbortSignal): Promise<PreparedEvm | PreparedSolana> {
    checkChain(input.chainId);
    const { chainId, asset } = input;
    const owner = await this.ownerOn(chainId, "owner", input.owner);
    const intent: CreateVaultIntent = { action: "create-vault", chainId, owner, asset };
    checkCreateVaultIntent(intent);
    const path = "/api/vaults/create";
    let prepared: PreparedEvm | PreparedSolana;
    if (isSolanaChain(chainId)) {
      const { data } = await this.raw.post<{ requestId?: string; transaction?: string; expiresAt?: string }>(path, { chainId, token: asset, owner, payer: "owner" }, "prepare", signal);
      if (typeof data.requestId !== "string" || typeof data.transaction !== "string" || typeof data.expiresAt !== "string") throw new InvalidApiResponseError(path, "it holds no transaction to sign");
      const sendBy = new Date(Date.now() + SOLANA_SIGN_WINDOW_MS).toISOString();
      const step: SolanaStep = { role: "main", requestId: data.requestId, transaction: data.transaction, expiresAt: earlier(data.expiresAt, sendBy) };
      prepared = { kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner, intent, steps: [step] };
    } else {
      const { data } = await this.raw.post<{ call?: EvmCall }>(path, { chainId, token: asset }, "prepare", signal);
      if (typeof data.call?.to !== "string" || typeof data.call.data !== "string") throw new InvalidApiResponseError(path, "it holds no transaction to sign");
      prepared = { kind: "evm", version: 1, chainId, sender: owner as Hex, intent, steps: [data.call] };
    }
    await this.verify(prepared);
    return prepared;
  }

  /**
   * Prepares a swap, on one chain or across two, checked before it returns. Give the exact side and your own bound on the
   * other one. A same-chain swap is filled at once or not at all, unless you set `allowWaiting`. A cross-chain or waiting
   * swap has kind `trade`: it must be signed within about two minutes, its input is held until it is paid or refunded, and
   * a Safe cannot start one.
   */
  async prepareSwap(input: SwapInput, signal?: AbortSignal): Promise<Prepared> {
    checkSwapChains(input);
    if (!isSolanaChain(input.srcChainId)) refuseFields(input, ["trader"], "is for a swap from Solana only. From an EVM chain the owner signs.");
    if (input.srcChainId !== input.dstChainId) {
      refuseFields(input, ["slippageBps", "route"], "is for a same-chain swap only.");
      return this.prepareTrade(input, signal);
    }
    refuseFields(input, CROSS_CHAIN_FILTERS, "is for a cross-chain swap only.");
    if (!input.allowWaiting) {
      refuseFields(input, ["maxRefundSeconds", "trader"], "is for a cross-chain swap, or a same-chain one with allowWaiting.");
      return this.prepareInstantSwap(input, signal);
    }
    refuseFields(input, ["route"], "cannot be used with allowWaiting.");
    try {
      return await this.prepareInstantSwap(input, signal);
    } catch (error) {
      if (!(error instanceof NoSwapRouteError && error.shortOfLiquidity)) throw error;
      return this.prepareTrade(input, signal).catch((refused: unknown) => {
        throw isAqua0ApiError(refused) && nothingToWaitFor(refused) ? error : refused;
      });
    }
  }

  /** A same-chain swap filled in one transaction. With no `route`, the API's best one is used. */
  private async prepareInstantSwap(input: SwapInput, signal?: AbortSignal): Promise<PreparedTransactions> {
    const chainId = input.srcChainId;
    const owner = await this.ownerOn(chainId, "owner", input.owner);
    const recipient = input.recipient ?? owner;
    const amounts = swapAmounts(input);
    const base = { action: "swap" as const, chainId, owner, tokenIn: input.tokenIn, tokenOut: input.tokenOut, recipient, ...amounts };
    // Checked with a stand-in route first, so a bad input never reaches the API.
    checkSwapIntent({ ...base, route: input.route ?? anyRoute(input) });
    const pair = {
      chainId,
      tokenIn: input.tokenIn,
      tokenOut: input.tokenOut,
      tradeType: amounts.tradeType,
      ...(amounts.tradeType === "exactIn" ? { amountIn: amounts.amountIn } : { amountOut: amounts.amountOut }),
      ...pick(input, SAME_CHAIN_LIMITS),
    };
    const intent: SwapIntent = { ...base, route: input.route ?? (await this.bestRoute(pair, signal)) };
    const bound = amounts.tradeType === "exactIn" ? { minAmountOut: amounts.minAmountOut } : { maxAmountIn: amounts.maxAmountIn };
    const path = "/api/swap/prepare";
    if (isSolanaChain(chainId)) {
      const { data } = await this.raw.post<PrepareSwapResponse>(path, { ...pair, ...bound, route: intent.route, recipient, payer: "owner" }, "prepare", signal);
      if (!("requestId" in data)) throw new InvalidApiResponseError(path, "it holds no Solana swap");
      const sendBy = new Date(Date.now() + SOLANA_SIGN_WINDOW_MS).toISOString();
      const step: SolanaStep = { role: "main", requestId: data.requestId, transaction: data.transaction.data, expiresAt: earlier(data.transaction.expiresAt, sendBy) };
      const prepared: PreparedSolana = { kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner: intent.owner, intent, steps: [step] };
      await this.verify(prepared);
      return prepared;
    }
    // One id per call, so a retried prepare returns the same build and holds liquidity once.
    const requestId = globalThis.crypto.randomUUID();
    const { neededSwapApprovals, v4SwapDeadline, isoOf } = await loadViem(() => import("../verify/evm-swap.js"));
    // The approvals are built here, not taken from the API, and only for what the allowance does not cover.
    const approvals = await neededSwapApprovals(intent, this.context.evmReader);
    const { data } = await this.raw.post<PrepareSwapResponse>(path, { ...pair, ...bound, route: intent.route, recipient, requestId }, "prepare", signal);
    if (!("transaction" in data) || "requestId" in data) throw new InvalidApiResponseError(path, "it holds no EVM swap");
    const call = toCall(data.transaction as unknown as Record<string, unknown>);
    const prepared: PreparedEvm = {
      kind: "evm",
      version: 1,
      chainId: intent.chainId,
      sender: intent.owner as Hex,
      intent,
      steps: [...approvals, call],
      ...(intent.route.venue === "v4" ? { expiresAt: isoOf(v4SwapDeadline(intent.chainId, call.data)) } : {}),
    };
    await this.verify(prepared);
    return prepared;
  }

  /** A swap whose input is held on the paying chain until it is paid on the other one, or on the same one once liquidity arrives. */
  private async prepareTrade(input: SwapInput, signal?: AbortSignal): Promise<PreparedTrade> {
    const amounts = swapAmounts(input);
    const fromSolana = isSolanaChain(input.srcChainId);
    const toSolana = isSolanaChain(input.dstChainId);
    const owner = await this.ownerOn(input.srcChainId, "owner", input.owner);
    const trader = fromSolana ? await this.ownerOn(EVM_ACCOUNT, "trader", input.trader) : owner;
    const recipient = input.recipient ?? (toSolana ? (fromSolana ? owner : await this.ownerOn(input.dstChainId, "recipient")) : trader);
    const intent: TradeIntent = {
      action: "trade",
      srcChainId: input.srcChainId,
      dstChainId: input.dstChainId,
      tokenIn: input.tokenIn,
      tokenOut: input.tokenOut,
      trader,
      recipient,
      ...(fromSolana ? { solanaOwner: owner } : {}),
      maxRefundSeconds: input.maxRefundSeconds ?? DEFAULT_MAX_REFUND_SECONDS,
      ...amounts,
    };
    checkTradeIntent(intent);
    const reader = this.context.evmReader;
    const { neededTradeApproval, tradeOrderOf } = await loadViem(() => import("../verify/trade.js"));
    if (!fromSolana) {
      if (!reader) throw new MissingEvmReaderError(intent.srcChainId);
      const { refuseSafe } = await import("./execute-trade.js");
      await refuseSafe(intent.srcChainId, intent.trader, reader);
    }
    const path = "/api/swap/prepare";
    const { data } = await this.raw.post<PrepareSwapResponse>(
      path,
      {
        srcChainId: intent.srcChainId,
        dstChainId: intent.dstChainId,
        tokenIn: intent.tokenIn,
        tokenOut: intent.tokenOut,
        tradeType: amounts.tradeType,
        ...(amounts.tradeType === "exactIn" ? { amountIn: amounts.amountIn } : { amountOut: amounts.amountOut, maxAmountIn: amounts.maxAmountIn }),
        trader: intent.trader,
        recipient,
        ...(intent.solanaOwner !== undefined ? { solanaOwner: intent.solanaOwner } : {}),
        ...pick(input, TRADE_LIMITS),
      },
      "prepare",
      signal,
    );
    if (!("tradeId" in data)) throw new InvalidApiResponseError(path, "it holds no trade");
    const order = tradeOrderOf(data.orderTypedData?.message);
    if (amounts.tradeType === "exactIn" && BigInt(order.payout.minAmount) < BigInt(amounts.minAmountOut)) throw new PriceMovedError(order.payout.minAmount, "exactIn");
    if (amounts.tradeType === "exactOut" && BigInt(order.amount) > BigInt(amounts.maxAmountIn)) throw new PriceMovedError(order.amount, "exactOut");
    const message = data.permitTypedData?.message as { nonce?: unknown; deadline?: unknown } | undefined;
    const permit = message ? { nonce: String(message.nonce), deadline: String(message.deadline) } : undefined;
    const approval = fromSolana ? undefined : await neededTradeApproval(intent.srcChainId, intent.tokenIn, intent.trader, order.amount, reader);
    const seconds = Math.min(Number(data.expiresAt), permit ? Number(permit.deadline) : Infinity);
    if (!Number.isSafeInteger(seconds) || seconds > 8.64e12) throw new InvalidApiResponseError(path, "its expiry is not a time");
    const prepared: PreparedTrade = {
      kind: "trade",
      version: 1,
      tradeId: data.tradeId as Hex,
      intent,
      amountIn: order.amount,
      amountOut: order.payout.minAmount,
      order,
      ...(permit ? { permit } : {}),
      orderSignatureRequired: data.orderSignatureRequired,
      ...(approval ? { approval } : {}),
      expiresAt: new Date(seconds * 1000).toISOString(),
    };
    await this.verify(prepared);
    return prepared;
  }

  /** Checked field by field against the order and the signature over it. */
  private async prepareTradePayment(prepared: PreparedTrade, orderSignature: Hex, signal?: AbortSignal): Promise<SolanaStep> {
    if (!isSolanaChain(prepared.intent.srcChainId)) throw new InvalidInputError("prepared", "Only a swap from Solana has a Solana payment.");
    const path = `${tradePath(prepared.tradeId)}/solana-transaction`;
    const { data } = await this.raw.post<TradePaymentResponse>(path, { selfPay: true }, "prepare", signal);
    const seconds = Number(data.expiresAt);
    if (typeof data.transaction !== "string" || !Number.isSafeInteger(seconds) || seconds > 8.64e12) throw new InvalidApiResponseError(path, "it holds no transaction with an expiry");
    const { assertSolanaTradeTransaction } = await import("../verify/solana-trade.js").catch((error: unknown) => {
      throw new MissingPeerDependencyError("@solana/kit", error);
    });
    await assertSolanaTradeTransaction(data.transaction, prepared, orderSignature, this.context.solanaCostCaps?.main, this.context.solanaRpc);
    const sendBy = new Date(Date.now() + SOLANA_SIGN_WINDOW_MS).toISOString();
    return { role: "main", requestId: prepared.tradeId, transaction: data.transaction, expiresAt: earlier(new Date(seconds * 1000).toISOString(), sendBy) };
  }

  /**
   * A backup. A cross-chain or waiting swap that is not paid in time is refunded on its own. This claims the refund
   * yourself once its time passed. With the `prepared` value you kept, it needs no API at all, and a refusal says only
   * what the chain shows.
   */
  async prepareRefund(input: { prepared: Prepared } | { tradeId: string; owner?: string }, signal?: AbortSignal): Promise<PreparedTransactions> {
    const { tradeOrderOf, tradeRefundOpen, encodeTradeRefund } = await loadViem(() => import("../verify/trade.js"));
    let intent: RefundIntent;
    let status: Trade["status"] | undefined;
    if ("prepared" in input) {
      if (input.prepared.kind !== "trade") throw new InvalidInputError("prepared", "Only a cross-chain or waiting swap can be refunded.");
      const { tradeId, intent: t, order } = input.prepared;
      const solana = isSolanaChain(t.srcChainId);
      intent = { action: "refund", chainId: t.srcChainId, owner: solana ? t.solanaOwner! : t.trader, tradeId, tokenIn: t.tokenIn, ...(solana ? {} : { order }) };
    } else {
      const trade = await this.swapStatus({ tradeId: input.tradeId }, signal);
      status = trade.status;
      checkChain(trade.srcChainId);
      const owner = await this.ownerOn(trade.srcChainId, "owner", input.owner);
      const solana = isSolanaChain(trade.srcChainId);
      if (!solana && !trade.inputOrder) throw new RefundNotAvailableError(input.tradeId, refusedBy(status) ?? "not-found");
      intent = { action: "refund", chainId: trade.srcChainId, owner, tradeId: input.tradeId as Hex, tokenIn: trade.tokenIn, ...(solana ? {} : { order: tradeOrderOf(trade.inputOrder) }) };
    }
    assertAccount("owner", intent.chainId, intent.owner);
    assertAccount("tokenIn", intent.chainId, intent.tokenIn);
    let prepared: PreparedTransactions;
    if (isSolanaChain(intent.chainId)) {
      const { buildSolanaRefund } = await import("../verify/solana-trade.js").catch((error: unknown) => {
        throw new MissingPeerDependencyError("@solana/kit", error);
      });
      const transaction = await buildSolanaRefund(intent.owner, intent.tokenIn, intent.tradeId, this.context.solanaRpc).catch((error: unknown) => {
        const reason = error instanceof RefundNotAvailableError ? refusedBy(status) : undefined;
        throw reason ? new RefundNotAvailableError(intent.tradeId, reason) : error;
      });
      const expiresAt = new Date(Date.now() + SOLANA_SIGN_WINDOW_MS).toISOString();
      prepared = { kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner: intent.owner, intent, steps: [{ role: "main", requestId: intent.tradeId, transaction, expiresAt }] };
    } else {
      const order = intent.order!;
      const { composer } = getEvmChainAddresses(intent.chainId);
      const step: EvmCall = { to: composer as Hex, data: encodeTradeRefund(order), value: "0", description: "Refund the swap" };
      prepared = { kind: "evm", version: 1, chainId: intent.chainId, sender: intent.owner as Hex, intent, steps: [step] };
      await this.verify(prepared);
      const early = Date.now() / 1000 < Number(order.refundAfter);
      // The chain refuses a swap that never started and one that ended the same way, so only the API's status tells them apart.
      if (early || !(await tradeRefundOpen(intent.chainId, order, this.context.evmReader))) {
        const reason = refusedBy(status) ?? (early ? "too-early" : status === undefined ? "not-found" : "settled");
        throw new RefundNotAvailableError(intent.tradeId, reason, reason === "too-early" ? Number(order.refundAfter) : undefined);
      }
      return prepared;
    }
    await this.verify(prepared);
    return prepared;
  }

  /** Your account on a chain: the one you named, or the wallet's. */
  private async ownerOn(chainId: number, field: string, given?: string): Promise<string> {
    const solana = isSolanaChain(chainId);
    const account = given ?? (solana ? this.wallets.solanaWallet?.address : await (await evmSigner(this.wallets.wallet))?.getAddress());
    if (account === undefined) throw new InvalidInputError(field, `is required, because the client has no ${solana ? "solanaWallet" : "wallet"}.`);
    assertAccount(field, chainId, account);
    assertNotZero(field, account);
    return account;
  }

  private async bestRoute(pair: Record<string, unknown>, signal?: AbortSignal): Promise<SwapRoute> {
    const { data } = await this.raw.post<{ best?: SwapRoute | null } & RefusedQuote>("/api/swap/quote", pair, "read", signal).catch((error: unknown) => {
      if (!refusedForLiquidity(error)) throw error;
      throw new NoSwapRouteError([{ code: error.code, message: error.message }], true, { cause: error });
    });
    if (data.best) return data.best;
    throw noRoute(data);
  }

  private async finishEvm(
    intent: DepositIntent | WithdrawIntent | CommitIntent,
    path: string,
    calls: unknown,
    echoedVault: string | undefined,
    asset: string | undefined,
    vaults: Map<string, Hex> = new Map(),
  ): Promise<PreparedEvm> {
    if (!Array.isArray(calls)) throw new InvalidApiResponseError(path, "calls is not a list");
    const steps: EvmCall[] = calls.map(toCall);
    const prepared: PreparedEvm = { kind: "evm", version: 1, chainId: intent.chainId, sender: intent.owner as Hex, intent, steps };
    const { verifyEvmPrepared } = await import("../verify/evm.js");
    await verifyEvmPrepared(prepared, this.context.evmReader, vaults);
    if (asset && echoedVault) {
      const vault = vaults.get(asset.toLowerCase());
      if (!vault || vault.toLowerCase() !== echoedVault.toLowerCase()) {
        throw new VerificationError("vault", `The API names vault ${echoedVault}, but the vault registry holds ${vault ?? "none"} for ${asset}.`);
      }
    }
    return prepared;
  }

  private async prepareSolanaVault(intent: DepositIntent | WithdrawIntent, signal?: AbortSignal): Promise<PreparedSolana> {
    const body = { action: intent.action, owner: intent.owner, asset: intent.asset, amount: intent.amount, payer: "owner" };
    const res = await this.raw.post<PrepareSolanaVaultResponse>("/api/solana/vaults/transactions", body, "prepare", signal);
    const sendBy = new Date(Date.now() + SOLANA_SIGN_WINDOW_MS).toISOString();
    const steps: SolanaStep[] = [
      ...(res.data.setup ?? []).map((s) => ({ role: "setup" as const, requestId: s.requestId, transaction: s.transaction, expiresAt: earlier(s.expiresAt, sendBy), setupStep: s.step })),
      { role: "main", requestId: res.data.requestId, transaction: res.data.transaction, expiresAt: earlier(res.data.expiresAt, sendBy) },
    ];
    const prepared: PreparedSolana = { kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner: intent.owner, intent, steps };
    await this.verify(prepared);
    return prepared;
  }

  /**
   * Verifies `prepared` again, then signs and sends each step in order and waits for the result. Your wallet must be the
   * prepared account. A cross-chain or waiting swap returns once it is paid or refunded, so read `status`. Nothing here
   * retries a send blindly.
   */
  async execute(prepared: Prepared, options: ExecuteOptions = {}): Promise<ExecutionResult> {
    await this.verify(prepared);
    const evm = () => evmSigner(this.wallets.wallet);
    const solana = () => solanaSigner(this.wallets.solanaWallet);
    const { signal } = options;
    const pollIntervalMs = options.pollIntervalMs ?? 1_000;
    const report = reporter(options.onStatus);
    const run = { signal, pollIntervalMs, report };
    if (prepared.kind === "evm") {
      const { executeEvm } = await import("./execute-evm.js");
      const sent = await executeEvm(prepared, await evm(), report, signal);
      if (prepared.intent.action !== "create-vault") return sent;
      const { waitForVault } = await import("./open-market.js");
      return waitForVault(prepared.intent, sent, { txHash: sent.steps[0]!.id }, this, run);
    }
    if (prepared.kind === "request") {
      const { executeOpenMarket } = await import("./open-market.js");
      return executeOpenMarket(prepared, prepared.intent, this, evm, run);
    }
    if (prepared.kind === "multi-chain-commit") {
      const { executeMultiChainCommit } = await import("./execute-commit.js");
      return executeMultiChainCommit(prepared, this, { evm: await evm(), signal, pollIntervalMs: options.pollIntervalMs ?? COMMIT_POLL_MS, report });
    }
    if (prepared.kind === "trade") {
      const { executeTrade, waitForPayout } = await import("./execute-trade.js");
      const started = await executeTrade(prepared, this, this.context.evmReader, { evm: await evm(), solana: isSolanaChain(prepared.intent.srcChainId) ? await solana() : undefined, ...run });
      if (options.waitForPayout === false) return started;
      return waitForPayout(started, Number(prepared.order.refundAfter), this, { signal, pollIntervalMs: options.pollIntervalMs ?? 5_000, report });
    }
    const { executeSolana, executeSolanaRefund } = await import("./execute-solana.js");
    if (prepared.intent.action === "refund") return executeSolanaRefund(prepared, await solana(), this.context.solanaRpc, run);
    if (prepared.intent.action === "create-vault") {
      const { waitForVault } = await import("./open-market.js");
      const sent = await executeSolana(prepared, await solana(), this, run);
      return waitForVault(prepared.intent, sent, { owner: prepared.intent.owner, requestId: prepared.steps[0]!.requestId }, this, run);
    }
    if (prepared.intent.action === "open-market") {
      const { intent } = prepared;
      const [{ executeSolanaOpen }, { DEFAULT_SETUP_CAP, verifySolanaPrepared }] = await Promise.all([import("./open-market.js"), import("../verify/solana.js")]);
      const caps = this.context.solanaCostCaps;
      const check = async (round: PreparedSolana, spent: bigint) => {
        const { maxLamports = [] } = await verifySolanaPrepared(round, this.context.solanaRpc, { ...caps, setup: (caps?.setup ?? DEFAULT_SETUP_CAP) - spent });
        return maxLamports.reduce((sum, l) => sum + BigInt(l), 0n);
      };
      return executeSolanaOpen(prepared, await solana(), this, { next: () => this.solanaOpenRound(intent, signal), check }, run);
    }
    return executeSolana(prepared, await solana(), this, run);
  }
}

const COMMIT_POLL_MS = 2_000;

/** One commitment of an input, with every amount as a decimal string and every position filled in. */
function commitmentOf(c: ChainCommitmentInput): Omit<CommitIntent, "action" | "owner"> {
  if (!Array.isArray(c.strategies)) throw new InvalidInputError("strategies", "must be a list.");
  return {
    chainId: c.chainId,
    pair: [c.pair[0], c.pair[1]],
    amounts: [toAmount("amounts[0]", c.amounts[0]), toAmount("amounts[1]", c.amounts[1])],
    range: c.range,
    strategies: c.strategies.map((s, i) => ({
      strategyId: typeof s.strategyId === "bigint" ? s.strategyId.toString() : s.strategyId,
      position: s.position ?? 0,
      ...(s.amounts ? { amounts: [toAmount(`strategies[${i}].amounts[0]`, s.amounts[0]), toAmount(`strategies[${i}].amounts[1]`, s.amounts[1])] as [string, string] } : {}),
      ...(s.range !== undefined ? { range: s.range } : {}),
    })),
  };
}

function commitStatusOf(a: ApprovalStatusResponse): CommitStatus {
  return {
    approvalId: a.approvalId as Hex,
    owner: a.lp,
    expiresAt: new Date(Number(a.deadline) * 1000).toISOString(),
    chains: a.chains.map((c) => ({ chainId: Number(c.chainId), state: c.state, ...(c.txHash ? { transaction: c.txHash } : {}), ...(c.error ? { error: c.error } : {}) })),
  };
}

/** The API holds a payment's amount for an hour. This leaves time for it to land. */
const OPEN_PAYMENT_WINDOW_MS = 50 * 60_000;

/** Why a swap with this status has no refund: it ended, or it never took the tokens. Undefined while it runs. */
function refusedBy(status: Trade["status"] | undefined): "settled" | "not-found" | undefined {
  if (status === "paid" || status === "refunded") return "settled";
  return status === "signing" || status === "expired" ? "not-found" : undefined;
}

const tradePath = (tradeId: string) => `/api/swap/trades/${encodeURIComponent(tradeId)}`;

function checkEvmChain(chainId: number): void {
  checkChain(chainId);
  if (isSolanaChain(chainId)) throw new InvalidInputError("chainId", "must be an EVM chain. This read has no Solana answer.");
}

interface Refusal {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}
interface RefusedQuote {
  routes?: readonly ({ error: Refusal } | object)[];
  refusal?: Refusal;
  waiting?: WaitingOption;
}

/** Why a quote found no route: Solana's one reason for the pair, then the refusal of each market. */
function noRoute({ routes = [], refusal, waiting }: RefusedQuote): NoSwapRouteError {
  const reasons = [...(refusal ? [refusal] : []), ...routes.flatMap((r) => ("error" in r && r.error ? [r.error] : []))].map(({ code, message }) => ({ code, message }));
  // The API names a waiting swap only when more liquidity would lift the refusal.
  return new NoSwapRouteError(reasons, waiting !== undefined || refusal?.details?.backingShort === true || undefined, { waiting });
}

/** What the API refuses a same-chain Solana quote with when it read every market and none can fill. */
const NO_SOLANA_ROUTE = new Set([
  "NO_ROUTE",
  "NO_BACKING",
  "MIN_TRADE_SIZE",
  "POOL_NOT_READY",
  "POOL_PRICE_DRIFTED",
  "POOL_SETUP_NEEDED",
  "PRICE_IMPACT_ABOVE_MAX",
  "SWAP_PRICE_REFUSED",
  "SWAP_TOO_LARGE",
  "SWAP_TOO_MANY_ACCOUNTS",
]);
const refusedByEveryRoute = (error: unknown): error is Aqua0ApiError => isAqua0ApiError(error) && (NO_SOLANA_ROUTE.has(error.code) || refusedForLiquidity(error));
/** What the API uses when a quote sets no limits. */
const DEFAULT_SLIPPAGE_BPS = 50;
const DEFAULT_MAX_PRICE_IMPACT_BPS = 500;

/** A Solana quote with no route is an API error, and this mark on it says more liquidity would lift it. */
function refusedForLiquidity(error: unknown): error is Aqua0ApiError {
  return isAqua0ApiError(error) && error.details?.backingShort === true;
}

/** Waiting only helps when liquidity comes from another chain. The API says when there is none to bring. */
function nothingToWaitFor({ code, details }: Pick<Refusal, "code" | "details">): boolean {
  return code === "CROSSCHAIN_NOT_ENOUGH_LIQUIDITY" && details?.reason === "fills-here";
}

const SAME_CHAIN_LIMITS = ["slippageBps", "maxPriceImpactBps"] as const;
const CROSS_CHAIN_FILTERS = ["venue", "fee"] as const;
/** What a cross-chain or waiting swap is held to, sent only when you set it. */
const TRADE_LIMITS = [...CROSS_CHAIN_FILTERS, "maxPriceImpactBps"] as const;

function pick<T extends object, K extends keyof T>(input: T, keys: readonly K[]): Partial<Pick<T, K>> {
  return Object.fromEntries(keys.flatMap((k) => (input[k] === undefined ? [] : [[k, input[k]]]))) as Partial<Pick<T, K>>;
}

/** A field that would do nothing is refused, so a limit you set is never dropped without a word. */
function refuseFields<T extends object>(input: T, keys: readonly (keyof T & string)[], why: string): void {
  for (const key of keys) if (input[key] !== undefined) throw new InvalidInputError(key, why);
}

function checkSwapChains(input: { srcChainId: number; dstChainId: number }): void {
  for (const field of ["srcChainId", "dstChainId"] as const) {
    if (input[field] === undefined) throw new InvalidInputError(field, "is required. For a same-chain swap, give srcChainId and dstChainId the same value.");
    checkChain(input[field]);
  }
}

/** An every-chain answer without Solana, which its own read answers beside it. */
function evmChainsOnly<T extends { chains?: { chainId: number }[]; failedChainIds?: number[]; pendingChainIds?: number[] }>(all: T): T {
  const kept: T = { ...all };
  if (all.chains) kept.chains = all.chains.filter((c) => !isSolanaChain(c.chainId));
  if (all.failedChainIds) kept.failedChainIds = all.failedChainIds.filter((id) => !isSolanaChain(id));
  if (all.pendingChainIds) kept.pendingChainIds = all.pendingChainIds.filter((id) => !isSolanaChain(id));
  if (kept.pendingChainIds?.length === 0) delete kept.pendingChainIds;
  return kept;
}

function ownerPath(owner: string, chainId?: number): string {
  if (chainId !== undefined) checkChain(chainId);
  assertAccount("owner", chainId ?? (/^0x/i.test(owner) ? EVM_ACCOUNT : SOLANA_CHAIN_ID), owner);
  return `${chainId ?? "all"}/${encodeURIComponent(owner)}`;
}

async function loadViem<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((error: unknown) => {
    throw new MissingPeerDependencyError("viem", error);
  });
}

async function loadKit<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((error: unknown) => {
    throw new MissingPeerDependencyError("@solana/kit", error);
  });
}

const isEvmSigner = (wallet: EvmWallet): wallet is EvmSigner => "kind" in wallet && wallet.kind === "evm";

async function evmSigner(wallet: EvmWallet | undefined): Promise<EvmSigner | undefined> {
  if (wallet === undefined || isEvmSigner(wallet)) return wallet;
  return (await loadViem(() => import("../evm/wallet.js"))).toEvmSigner(wallet);
}

async function solanaSigner(wallet: SolanaWallet | undefined): Promise<SolanaSigner | undefined> {
  if (wallet === undefined) return undefined;
  const { toSolanaSigner } = await import("../solana/wallet.js").catch((error: unknown) => {
    throw new MissingPeerDependencyError("@solana/kit", error);
  });
  return toSolanaSigner(wallet);
}

const toCall = (c: Record<string, unknown>): EvmCall => ({
  to: String(c.to) as Hex,
  data: String(c.data) as Hex,
  value: String(c.value ?? "0"),
  description: String(c.description ?? ""),
});

/** The exact side and its bound, from whichever pair of amounts was given. */
export function swapAmounts(input: SwapAmountsInput): SwapAmounts {
  const given = input as { amountIn?: Amount; minAmountOut?: Amount; amountOut?: Amount; maxAmountIn?: Amount };
  if (given.amountIn !== undefined && given.minAmountOut !== undefined && given.amountOut === undefined && given.maxAmountIn === undefined) {
    return { tradeType: "exactIn", amountIn: toAmount("amountIn", given.amountIn), minAmountOut: toAmount("minAmountOut", given.minAmountOut) };
  }
  if (given.amountOut !== undefined && given.maxAmountIn !== undefined && given.amountIn === undefined && given.minAmountOut === undefined) {
    return { tradeType: "exactOut", amountOut: toAmount("amountOut", given.amountOut), maxAmountIn: toAmount("maxAmountIn", given.maxAmountIn) };
  }
  throw new InvalidInputError("amounts", "must be amountIn with minAmountOut, or amountOut with maxAmountIn.");
}

const anyRoute = (input: SwapInput): SwapRoute =>
  isSolanaChain(input.srcChainId) ? { venue: "orca", poolId: input.tokenIn, strategyId: input.tokenIn } : { venue: "v4", poolId: `0x${"0".repeat(64)}` };

/** The earlier of the API's expiry and our own, which also stands in for one that cannot be read. */
function earlier(a: string, b: string): string {
  return timeOf(a) < timeOf(b) ? a : b;
}

/** Creates a client. No API key is needed: every endpoint it calls is public. */
export function createAqua0Client(options: Aqua0ClientOptions = {}): Aqua0Client {
  return new Aqua0Client(options);
}
