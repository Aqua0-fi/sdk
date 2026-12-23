/** Solana's chain id in the Aqua0 API. Every SDK method takes it like any EVM chain id. */
export const SOLANA_CHAIN_ID = 1151111081099710 as const;

/** The EVM chains Aqua0's asset vaults run on, from the pinned address snapshot. */
export const EVM_CHAIN_IDS = [137, 143, 4663, 5042, 8453, 42161, 42220, 43114] as const;

export type EvmChainId = (typeof EVM_CHAIN_IDS)[number];
export type SolanaChainId = typeof SOLANA_CHAIN_ID;
export type ChainId = EvmChainId | SolanaChainId;

/** True for Solana's chain id. */
export function isSolanaChain(chainId: number): chainId is SolanaChainId {
  return chainId === SOLANA_CHAIN_ID;
}

/** True for an EVM chain Aqua0 runs on. */
export function isEvmChain(chainId: number): chainId is EvmChainId {
  return (EVM_CHAIN_IDS as readonly number[]).includes(chainId);
}
