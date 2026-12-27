/**
 * Pinned root addresses: contracts that do not change per asset. Verification compares prepared transactions against
 * these, never against values copied from an API answer. Per-asset vaults are not listed. An EVM vault is read on
 * chain from the pinned vault registry, and a Solana vault is derived from the program id and the mint, so a new vault
 * needs no SDK release.
 */
import { ChainNotSupportedError } from "../errors.js";
import { EVM_CHAIN_IDS, SOLANA_CHAIN_ID, isEvmChain } from "../chains.js";
import { ADDRESS_SNAPSHOT } from "./snapshot.generated.js";

export { ADDRESS_SNAPSHOT };
export { EVM_CHAIN_IDS, SOLANA_CHAIN_ID };

export type Hex = `0x${string}`;

/** One EVM chain's public contracts. A null adapter means that venue is not on the chain. */
export interface EvmChainAddresses {
  readonly name: string;
  readonly vaultRegistry: string;
  readonly vaultFactory: string;
  readonly composer: string;
  readonly aquaAdapter: string | null;
  readonly v4Adapter: string | null;
  readonly permit2: string;
  /** The 1inch router same-chain 1inch Aqua swaps go through. */
  readonly aquaRouter: string | null;
  /** The Uniswap Universal Router same-chain Uniswap V4 swaps go through. */
  readonly universalRouter: string | null;
  /** How that router's build lays out a single V4 swap. */
  readonly v4SwapLayout: "withMinHopPrice" | "withoutMinHopPrice";
}

/** One Aqua0 program instruction as the guards need it. */
export interface SolanaInstructionLayout {
  readonly discriminator: readonly number[];
  /** Data length with an absent optional approval (one byte). 0 when the length varies. */
  readonly dataLength: number;
  readonly accounts: readonly string[];
  /** The accounts it writes, only for an instruction the SDK builds itself. */
  readonly writable?: readonly string[];
}

export type SolanaInstructionName =
  | "deposit"
  | "withdraw"
  | "commit"
  | "uncommit"
  | "link_remote"
  | "extend_ledger"
  | "create_strategy"
  | "create_vault"
  | "swap_orca"
  | "swap_raydium"
  | "lock_open"
  | "lock_settle";

export interface SolanaAddresses {
  readonly chainId: number;
  readonly programId: string;
  /** The program config, at ["config"] under the program id. */
  readonly config: string;
  readonly instructions: Readonly<Record<SolanaInstructionName, SolanaInstructionLayout>>;
}

const evm = ADDRESS_SNAPSHOT.evm as unknown as Readonly<Record<string, EvmChainAddresses>>;

/** Solana addresses and instruction layouts. */
export const SOLANA_ADDRESSES: SolanaAddresses = ADDRESS_SNAPSHOT.solana as unknown as SolanaAddresses;

/** One EVM chain's public contracts. Throws `ChainNotSupportedError` for any other chain. */
export function getEvmChainAddresses(chainId: number): EvmChainAddresses {
  const chain = isEvmChain(chainId) ? evm[String(chainId)] : undefined;
  if (!chain) throw new ChainNotSupportedError(chainId);
  return chain;
}

/** The seeds of the Aqua0 program accounts the guards derive, as the program source defines them. */
export const SOLANA_SEEDS = {
  config: "config",
  vault: "vault",
  vaultTokenAccount: "vault_ta",
  strategy: "strategy",
  backing: "backing",
  link: "link",
  record: "op",
  eventAuthority: "__event_authority",
} as const;
