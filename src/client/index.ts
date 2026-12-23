/**
 * The Aqua0 client: typed reads, prepare calls that return verified `Prepared` values, and `execute`.
 * This module imports neither viem nor @solana/kit. They load on first use of a chain kind that needs them.
 */
import { isEvmChain, isSolanaChain, SOLANA_CHAIN_ID } from "../chains.js";
import { getEvmChainAddresses } from "../addresses/index.js";
import type { EvmReader, SolanaCostCaps, SolanaRpcLike, VerifyContext } from "../context.js";
import { type Aqua0ApiError, ChainNotSupportedError, InvalidApiResponseError, InvalidInputError, isAqua0ApiError, MissingEvmReaderError, MissingPeerDependencyError, NoSwapRouteError, PriceMovedError, RefundNotAvailableError, VerificationError } from "../errors.js";
import type {
  AllCommitmentsResponse,
  AllEvmFeeYieldResponse,
  AllEvmMarketsResponse,
  AllEvmStrategiesResponse,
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
  EvmPoolsResponse,
  EvmStrategiesResponse,
  EvmTokensResponse,
  ExecutionResult,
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
  WithdrawIntent,
} from "../types.js";
import { verify } from "../verify/index.js";
import { Transport, type ApiResponse, type TransportOptions } from "./http.js";
import { amountString, assertAccount, assertAmount, checkCommitIntent, checkSwapIntent, checkTradeIntent, DEFAULT_MAX_REFUND_SECONDS, evmCommitmentGroups, solanaCommitBody } from "./mapping.js";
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
  /** Same-chain swaps only. The API refuses a bound further than twice this from its fresh quote, in basis points. Default 50, at most 500. Not used once a swap waits. */
  slippageBps?: number;
  /** Same-chain swaps only: the most price impact you accept, in basis points. The API takes 500 by default. Not used once a swap waits. */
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
}

export interface ExecuteOptions {
  signal?: AbortSignal;
  /** How often to read a status, in ms. Default 1000 for a Solana transaction and 5000 for a cross-chain or waiting swap. */
  pollIntervalMs?: number;
  /** Cross-chain and waiting swaps only. False returns once the swap started, not once it is paid or refunded. Default true. */
  waitForPayout?: boolean;
  /** Cross-chain and waiting swaps only: called with each status read while waiting. */
  onStatus?: (trade: Trade) => void;
}

/** Markets on one chain, EVM or Solana. */
export type MarketsResult = { kind: "evm"; chainId: number; data: EvmMarketsResponse } | { kind: "solana"; chainId: number; data: SolanaStrategiesResponse };
/** Markets on every chain. A `pendingChainIds` entry in `evm` means ask again shortly. */
export type AllMarkets = { evm: AllEvmMarketsResponse; solana: SolanaStrategiesResponse };
/** Fee yield on every chain. */
export type AllFeeYield = { evm: AllEvmFeeYieldResponse; solana: SolanaFeeYieldResponse };
export type FeeYieldResult = { kind: "evm"; chainId: number; data: EvmFeeYieldResponse } | { kind: "solana"; chainId: number; data: SolanaFeeYieldResponse };
export type TokensResult = { kind: "evm"; chainId: number; data: EvmTokensResponse } | { kind: "solana"; chainId: number; data: SolanaPricesResponse };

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

  /** Tokens on an EVM chain, or Solana token prices. */
  async tokens(chainId: number, signal?: AbortSignal): Promise<TokensResult> {
    checkChain(chainId);
    if (isSolanaChain(chainId)) return { kind: "solana", chainId, data: await this.get<SolanaPricesResponse>("/api/solana/prices", undefined, signal) };
    return { kind: "evm", chainId, data: await this.get<EvmTokensResponse>("/api/tokens", { chainId }, signal) };
  }

  /** Asset vaults on one chain, or on every chain when `chainId` is omitted. */
  vaults(chainId: number, signal?: AbortSignal): Promise<VaultsResponse>;
  vaults(chainId?: undefined, signal?: AbortSignal): Promise<AllVaultsResponse>;
  vaults(chainId?: number, signal?: AbortSignal): Promise<VaultsResponse | AllVaultsResponse> {
    if (chainId === undefined) return this.get("/api/vaults/all", undefined, signal);
    checkChain(chainId);
    return this.get("/api/vaults", { chainId }, signal);
  }

  /** Markets on one chain, or on every chain when `chainId` is omitted. Solana's are its Orca and Raydium strategies. */
  markets(chainId: number, signal?: AbortSignal): Promise<MarketsResult>;
  markets(chainId?: undefined, signal?: AbortSignal): Promise<AllMarkets>;
  async markets(chainId?: number, signal?: AbortSignal): Promise<MarketsResult | AllMarkets> {
    const onSolana = () => this.get<SolanaStrategiesResponse>("/api/solana/strategies", undefined, signal);
    if (chainId === undefined) {
      const [evm, solana] = await Promise.all([this.get<AllEvmMarketsResponse>("/api/vaults/markets/all", undefined, signal), onSolana()]);
      return { evm, solana };
    }
    checkChain(chainId);
    if (isSolanaChain(chainId)) return { kind: "solana", chainId, data: await onSolana() };
    return { kind: "evm", chainId, data: await this.get<EvmMarketsResponse>("/api/vaults/markets", { chainId }, signal) };
  }

  /** Uniswap V4 pools on one EVM chain, with each pool's current tick and price. */
  pools(chainId: number, signal?: AbortSignal): Promise<EvmPoolsResponse> {
    if (!isEvmChain(chainId)) throw new InvalidInputError("chainId", "Pools are read per EVM chain. Solana pools come with markets(SOLANA_CHAIN_ID).");
    return this.get("/api/vaults/pools", { chainId }, signal);
  }

  /** EVM strategies on one chain, or on every chain when `chainId` is omitted. */
  strategies(chainId: number, signal?: AbortSignal): Promise<EvmStrategiesResponse>;
  strategies(chainId?: undefined, signal?: AbortSignal): Promise<AllEvmStrategiesResponse>;
  strategies(chainId?: number, signal?: AbortSignal): Promise<EvmStrategiesResponse | AllEvmStrategiesResponse> {
    if (chainId === undefined) return this.get("/api/vaults/strategies/marketplace/all", undefined, signal);
    if (isSolanaChain(chainId)) throw new InvalidInputError("chainId", "Solana strategies come from markets(SOLANA_CHAIN_ID).");
    checkChain(chainId);
    return this.get("/api/vaults/strategies/marketplace", { chainId }, signal);
  }

  /** Fee yield per strategy on one chain, or on every chain when `chainId` is omitted. */
  feeYield(chainId: number, signal?: AbortSignal): Promise<FeeYieldResult>;
  feeYield(chainId?: undefined, signal?: AbortSignal): Promise<AllFeeYield>;
  async feeYield(chainId?: number, signal?: AbortSignal): Promise<FeeYieldResult | AllFeeYield> {
    const onSolana = () => this.get<SolanaFeeYieldResponse>("/api/solana/strategies/fee-yield", undefined, signal);
    if (chainId === undefined) {
      const [evm, solana] = await Promise.all([this.get<AllEvmFeeYieldResponse>("/api/vaults/fee-yield/all", undefined, signal), onSolana()]);
      return { evm, solana };
    }
    checkChain(chainId);
    if (isSolanaChain(chainId)) return { kind: "solana", chainId, data: await onSolana() };
    return { kind: "evm", chainId, data: await this.get<EvmFeeYieldResponse>("/api/vaults/fee-yield", { chainId }, signal) };
  }

  /** An LP's principal in each asset vault on one chain, or on every EVM chain when `chainId` is omitted. */
  positions(owner: string, chainId: number, signal?: AbortSignal): Promise<PositionsResponse>;
  positions(owner: string, chainId?: undefined, signal?: AbortSignal): Promise<AllPositionsResponse>;
  positions(owner: string, chainId?: number, signal?: AbortSignal): Promise<PositionsResponse | AllPositionsResponse> {
    return this.get(`/api/vaults/positions/${ownerPath(owner, chainId)}`, undefined, signal);
  }

  /** Every strategy an LP backs on one chain, or on every EVM chain when `chainId` is omitted. */
  commitments(owner: string, chainId: number, signal?: AbortSignal): Promise<CommitmentsResponse>;
  commitments(owner: string, chainId?: undefined, signal?: AbortSignal): Promise<AllCommitmentsResponse>;
  commitments(owner: string, chainId?: number, signal?: AbortSignal): Promise<CommitmentsResponse | AllCommitmentsResponse> {
    return this.get(`/api/vaults/commitments/${ownerPath(owner, chainId)}`, undefined, signal);
  }

  /** Prices a swap without signing anything or holding liquidity. A same-chain swap no market can fill has a null `best`. */
  async swapQuote(input: SwapQuoteInput, signal?: AbortSignal): Promise<SwapQuote> {
    checkSwapChains(input);
    const pair = {
      tokenIn: input.tokenIn,
      tokenOut: input.tokenOut,
      ...(input.amountIn !== undefined ? { tradeType: "exactIn", amountIn: toAmount("amountIn", input.amountIn) } : { tradeType: "exactOut", amountOut: toAmount("amountOut", input.amountOut) }),
    };
    const ask = async <T>(body: Record<string, unknown>) => (await this.raw.post<T>("/api/swap/quote", body, "read", signal)).data;
    if (input.srcChainId === input.dstChainId) {
      try {
        const data = await ask<PairQuote>({ ...pair, chainId: input.srcChainId, ...pick(input, SAME_CHAIN_LIMITS) });
        if (data.best || !input.allowWaiting || !noRoute(data.routes).shortOfLiquidity) return { kind: "instant", data };
      } catch (error) {
        if (!input.allowWaiting || !refusedForLiquidity(error)) throw error;
      }
    }
    return { kind: "trade", data: await ask<CrossChainQuote>({ ...pair, srcChainId: input.srcChainId, dstChainId: input.dstChainId, ...pick(input, CROSS_CHAIN_FILTERS) }) };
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

  /** Prepares what an LP commits to one pair, at the range you choose, checked before it returns. Both amounts `0` clear it. */
  async prepareCommit(input: CommitInput, signal?: AbortSignal): Promise<PreparedTransactions> {
    checkChain(input.chainId);
    if (!Array.isArray(input.strategies)) throw new InvalidInputError("strategies", "must be a list.");
    const owner = await this.ownerOn(input.chainId, "owner", input.owner);
    const intent: CommitIntent = {
      action: "commit",
      chainId: input.chainId,
      owner,
      pair: [input.pair[0], input.pair[1]],
      amounts: [toAmount("amounts[0]", input.amounts[0]), toAmount("amounts[1]", input.amounts[1])],
      range: input.range,
      strategies: input.strategies.map((s, i) => ({
        strategyId: typeof s.strategyId === "bigint" ? s.strategyId.toString() : s.strategyId,
        position: s.position ?? 0,
        ...(s.amounts ? { amounts: [toAmount(`strategies[${i}].amounts[0]`, s.amounts[0]), toAmount(`strategies[${i}].amounts[1]`, s.amounts[1])] as [string, string] } : {}),
        ...(s.range !== undefined ? { range: s.range } : {}),
      })),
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
    const res = await this.raw.post<PrepareSetCommitmentsResponse>(path, { lp: intent.owner, groups }, "prepare", signal);
    return this.finishEvm(intent, path, res.data.calls, undefined, undefined, new Map(groups.map((g) => [g.asset.toLowerCase(), g.expectedVault])));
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
      refuseFields(input, [...SAME_CHAIN_LIMITS, "route"], "is for a same-chain swap only.");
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
      return this.prepareTrade(input, signal);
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
        ...pick(input, CROSS_CHAIN_FILTERS),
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
   * yourself once its time passed. With the `prepared` value you kept, it needs no API at all.
   */
  async prepareRefund(input: { prepared: Prepared } | { tradeId: string; owner?: string }, signal?: AbortSignal): Promise<PreparedTransactions> {
    const { tradeOrderOf, tradeRefundOpen, encodeTradeRefund } = await loadViem(() => import("../verify/trade.js"));
    let intent: RefundIntent;
    if ("prepared" in input) {
      if (input.prepared.kind !== "trade") throw new InvalidInputError("prepared", "Only a cross-chain or waiting swap can be refunded.");
      const { tradeId, intent: t, order } = input.prepared;
      const solana = isSolanaChain(t.srcChainId);
      intent = { action: "refund", chainId: t.srcChainId, owner: solana ? t.solanaOwner! : t.trader, tradeId, tokenIn: t.tokenIn, ...(solana ? {} : { order }) };
    } else {
      const trade = await this.swapStatus({ tradeId: input.tradeId }, signal);
      checkChain(trade.srcChainId);
      const owner = await this.ownerOn(trade.srcChainId, "owner", input.owner);
      const solana = isSolanaChain(trade.srcChainId);
      if (!solana && !trade.inputOrder) throw new RefundNotAvailableError(input.tradeId, trade.status === "paid" || trade.status === "refunded" ? "settled" : "not-found");
      intent = { action: "refund", chainId: trade.srcChainId, owner, tradeId: input.tradeId as Hex, tokenIn: trade.tokenIn, ...(solana ? {} : { order: tradeOrderOf(trade.inputOrder) }) };
    }
    assertAccount("owner", intent.chainId, intent.owner);
    assertAccount("tokenIn", intent.chainId, intent.tokenIn);
    let prepared: PreparedTransactions;
    if (isSolanaChain(intent.chainId)) {
      const { buildSolanaRefund } = await import("../verify/solana-trade.js").catch((error: unknown) => {
        throw new MissingPeerDependencyError("@solana/kit", error);
      });
      const transaction = await buildSolanaRefund(intent.owner, intent.tokenIn, intent.tradeId, this.context.solanaRpc);
      const expiresAt = new Date(Date.now() + SOLANA_SIGN_WINDOW_MS).toISOString();
      prepared = { kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner: intent.owner, intent, steps: [{ role: "main", requestId: intent.tradeId, transaction, expiresAt }] };
    } else {
      const order = intent.order!;
      const { composer } = getEvmChainAddresses(intent.chainId);
      const step: EvmCall = { to: composer as Hex, data: encodeTradeRefund(order), value: "0", description: "Refund the swap" };
      prepared = { kind: "evm", version: 1, chainId: intent.chainId, sender: intent.owner as Hex, intent, steps: [step] };
      await this.verify(prepared);
      if (Date.now() / 1000 < Number(order.refundAfter)) throw new RefundNotAvailableError(intent.tradeId, "too-early", Number(order.refundAfter));
      if (!(await tradeRefundOpen(intent.chainId, order, this.context.evmReader))) throw new RefundNotAvailableError(intent.tradeId, "settled");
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
    return account;
  }

  private async bestRoute(pair: Record<string, unknown>, signal?: AbortSignal): Promise<SwapRoute> {
    const { data } = await this.raw.post<{ best?: SwapRoute | null; routes?: { error?: { code: string; message: string } }[] }>("/api/swap/quote", pair, "read", signal).catch((error: unknown) => {
      if (!refusedForLiquidity(error)) throw error;
      throw new NoSwapRouteError([{ code: error.code, message: error.message }], true, { cause: error });
    });
    if (data.best) return data.best;
    throw noRoute(data.routes);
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
    if (prepared.kind === "evm") {
      const { executeEvm } = await import("./execute-evm.js");
      return executeEvm(prepared, await evm(), signal);
    }
    const pollIntervalMs = options.pollIntervalMs ?? 1_000;
    if (prepared.kind === "trade") {
      const { executeTrade, waitForPayout } = await import("./execute-trade.js");
      const started = await executeTrade(prepared, this, this.context.evmReader, { evm: await evm(), solana: isSolanaChain(prepared.intent.srcChainId) ? await solana() : undefined, signal, pollIntervalMs });
      if (options.waitForPayout === false) return started;
      return waitForPayout(started, Number(prepared.order.refundAfter), this, { signal, pollIntervalMs: options.pollIntervalMs ?? 5_000, onStatus: options.onStatus });
    }
    const { executeSolana, executeSolanaRefund } = await import("./execute-solana.js");
    if (prepared.intent.action === "refund") return executeSolanaRefund(prepared, await solana(), this.context.solanaRpc, { signal, pollIntervalMs });
    return executeSolana(prepared, await solana(), this, { signal, pollIntervalMs });
  }
}

const tradePath = (tradeId: string) => `/api/swap/trades/${encodeURIComponent(tradeId)}`;

/** The refusal of each market in a quote that found no route. */
function noRoute(routes: readonly ({ error: { code: string; message: string } } | object)[] | undefined): NoSwapRouteError {
  return new NoSwapRouteError((routes ?? []).flatMap((r) => ("error" in r && r.error ? [{ code: r.error.code, message: r.error.message }] : [])));
}

/** A Solana quote with no route is an API error, and this mark on it says more liquidity would lift it. */
function refusedForLiquidity(error: unknown): error is Aqua0ApiError {
  return isAqua0ApiError(error) && error.details?.backingShort === true;
}

const SAME_CHAIN_LIMITS = ["slippageBps", "maxPriceImpactBps"] as const;
const CROSS_CHAIN_FILTERS = ["venue", "fee"] as const;
/** Any EVM chain: the account that signs a swap from Solana is the same on all of them. */
const EVM_ACCOUNT = 1;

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

function ownerPath(owner: string, chainId?: number): string {
  if (chainId !== undefined) checkChain(chainId);
  else if (!/^0x/i.test(owner)) throw new InvalidInputError("chainId", "is required for a Solana account. Pass SOLANA_CHAIN_ID.");
  assertAccount("owner", chainId ?? EVM_ACCOUNT, owner);
  return `${chainId ?? "all"}/${encodeURIComponent(owner)}`;
}

async function loadViem<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((error: unknown) => {
    throw new MissingPeerDependencyError("viem", error);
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

/** The earlier of two ISO times. */
function earlier(a: string, b: string): string {
  const ta = Date.parse(a);
  return Number.isFinite(ta) && ta < Date.parse(b) ? a : b;
}

/** Creates a client. No API key is needed: every endpoint it calls is public. */
export function createAqua0Client(options: Aqua0ClientOptions = {}): Aqua0Client {
  return new Aqua0Client(options);
}
