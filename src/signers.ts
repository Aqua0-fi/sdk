import type { EvmReader } from "./context.js";
import type { Hex } from "./types.js";

/**
 * Sends EVM transactions for one account. A viem WalletClient becomes one on its own, so write one only for a custody
 * system viem does not cover. It must be the prepared account: `execute` refuses any other.
 */
export interface EvmSigner {
  readonly kind: "evm";
  /** The account that signs. */
  getAddress(): Promise<string>;
  /** The chain the signer sends on when asked for `chainId`. A browser wallet answers with its current chain. */
  getChainId(chainId: number): Promise<number>;
  sendTransaction(chainId: number, tx: { to: Hex; data: Hex; value: bigint }): Promise<Hex>;
  /**
   * Waits until the transaction is mined. When the wallet sped it up, call `onSpedUp` with the hash that landed instead.
   * When a cancel or another call took its place, throw `TransactionReplacedError`.
   */
  waitForReceipt(chainId: number, hash: Hex, onSpedUp?: (hash: Hex) => void): Promise<"success" | "reverted">;
  /** Sends several calls as one transaction that lands in full or not at all. `execute` uses it when it is there. */
  sendBatch?(chainId: number, calls: readonly { to: Hex; data: Hex; value: bigint }[], options?: { expiresAt?: string }): Promise<Hex>;
  /** Signs EIP-712 typed data. Only cross-chain and waiting swaps and Safe owners need it. */
  signTypedData?(typedData: EvmTypedData): Promise<Hex>;
  /** Reads a contract through your own RPC. Without it, pass `evmReader` to the client. */
  readonly read?: EvmReader;
  /** True for a Safe, which cannot start a cross-chain or waiting swap. */
  readonly isSafe?: boolean;
}

/** The parts of a viem WalletClient the SDK is told apart by. Pass the WalletClient itself. */
export interface EvmWalletClient {
  readonly type: string;
  readonly account?: { readonly address: Hex } | undefined;
  getChainId(): Promise<number>;
  request(args: never): Promise<unknown>;
}

/** A viem WalletClient, one per chain id with the same account, a Safe from `safeWallet`, or your own signer. */
export type EvmWallet = EvmWalletClient | Readonly<Record<number, EvmWalletClient>> | EvmSigner;

/** EIP-712 typed data, built by the SDK from the prepared value you checked. */
export interface EvmTypedData {
  domain: { name?: string; version?: string; chainId?: number; verifyingContract?: Hex };
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

/**
 * Signs Solana transactions for one address. An `@solana/kit` signer becomes one on its own. For a browser wallet use
 * `solanaWalletFromStandard` from `@aqua0/sdk/solana`. It must be the prepared address: `execute` refuses any other.
 */
export interface SolanaSigner {
  readonly kind: "solana";
  readonly address: string;
  /**
   * Signs the prepared transaction without changing it and returns the 64-byte signature over `messageBytes`.
   * `execute` checks the signature against the prepared bytes before anything is sent.
   */
  sign(transaction: { messageBytes: Uint8Array; wire: Uint8Array }): Promise<Uint8Array>;
}

/** The parts of an `@solana/kit` signer the SDK uses. Pass the signer itself. */
export interface SolanaKitSigner {
  readonly address: string;
  signTransactions(...args: never): Promise<readonly unknown[]>;
}

/** An `@solana/kit` signer, a browser wallet from `solanaWalletFromStandard`, or your own signer. */
export type SolanaWallet = SolanaKitSigner | SolanaSigner;
