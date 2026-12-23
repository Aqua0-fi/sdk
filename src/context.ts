import type { Hex } from "./types.js";

/**
 * Reads one EVM contract: an eth_call through your own RPC. The SDK uses it to read a token's asset vault from the
 * pinned vault registry, allowances, and whether a swap's order or signature is one the Aqua0 contracts accept. Build one with `evmReader` from `@aqua0/sdk/evm`.
 */
export type EvmReader = (chainId: number, call: { to: Hex; data: Hex }) => Promise<Hex>;

/**
 * The Solana RPC methods the SDK calls. Any `@solana/kit` RPC (`createSolanaRpc(url)`) fits. Only a trade refund needs
 * more than `getMultipleAccounts`.
 */
export interface SolanaRpcLike {
  getMultipleAccounts(
    addresses: never,
    config: { encoding: "base64" },
  ): { send(): Promise<{ value: readonly ({ owner: string; data: readonly [string, string] } | null)[] }> };
  getLatestBlockhash?(): { send(): Promise<{ value: { blockhash: string; lastValidBlockHeight: bigint } }> };
  sendTransaction?(transaction: never, config: { encoding: "base64" }): { send(): Promise<string> };
  getSignatureStatuses?(signatures: never): { send(): Promise<{ value: readonly ({ confirmationStatus: string | null; err: unknown } | null)[] }> };
}

/** Lamport caps per Solana transaction, fee and rent included. */
export interface SolanaCostCaps {
  /** A deposit, withdrawal or backing transaction. Default 50_000_000 (0.05 SOL). */
  main?: bigint;
  /** Every setup transaction of one prepared value together, such as a new pool and its tick arrays. Default 1_000_000_000 (1 SOL). */
  setup?: bigint;
}

/** What verification reads beyond the prepared value. */
export interface VerifyContext {
  evmReader?: EvmReader;
  solanaRpc?: SolanaRpcLike;
  solanaCostCaps?: SolanaCostCaps;
}
