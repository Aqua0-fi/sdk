/**
 * @aqua0/sdk: typed reads of the Aqua0 API, prepared transactions checked before signing, and execution with any
 * wallet. This entry point imports neither viem nor @solana/kit. Wallet helpers live in `@aqua0/sdk/evm` and
 * `@aqua0/sdk/solana`.
 */
export { Aqua0Client, createAqua0Client } from "./client/index.js";
export type {
  Aqua0ClientOptions,
  Amount,
  DepositInput,
  WithdrawInput,
  ChainCommitmentInput,
  CommitInput,
  LinkSolanaInput,
  MultiChainCommitInput,
  OpenMarketInput,
  CreateVaultInput,
  MarketRef,
  MarketResult,
  MarketTradesResult,
  SwapAmountsInput,
  SwapInput,
  SwapQuoteInput,
  SwapQuote,
  ExecuteOptions,
  MarketsResult,
  AllMarkets,
  AllFeeYield,
  FeeYieldResult,
  TokensResult,
} from "./client/index.js";
export type { ApiResponse, RetryOptions, RetryPolicy, TransportOptions } from "./client/http.js";
export { verify } from "./verify/index.js";
export type { EvmReader, SolanaRpcLike, SolanaCostCaps, VerifyContext } from "./context.js";
export type { EvmSigner, EvmTypedData, EvmWallet, EvmWalletClient, SolanaKitSigner, SolanaSigner, SolanaWallet } from "./signers.js";
export { SOLANA_CHAIN_ID, EVM_CHAIN_IDS, isEvmChain, isSolanaChain } from "./chains.js";
export { SDK_VERSION } from "./version.js";
export * from "./errors.js";
export type * from "./types.js";
