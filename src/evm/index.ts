/**
 * EVM helpers. A viem WalletClient goes straight into `createAqua0Client({ wallet })`, so you need these only for a
 * Safe, or to check and sign in another system.
 */
import { createPublicClient, type PublicClient, type Transport } from "viem";
import type { EvmReader } from "../context.js";
import { ChainNotSupportedError } from "../errors.js";

export type { EvmReader } from "../context.js";
export type { EvmSigner, EvmTypedData, EvmWallet, EvmWalletClient } from "../signers.js";
export { commitRetryTypedData, commitTypedData } from "../verify/commit.js";
export { tradeTypedData } from "../verify/trade.js";
export { buildSafeTransaction, encodeSafeExecution, safeWallet, SAFE_MULTISEND_CALL_ONLY, type SafeCall, type SafeWalletOptions, type SafeTransaction } from "./safe.js";

/** Reads through one viem transport per chain, for example `evmReader({ 8453: http(myBaseRpc) })`. For checking without a wallet. */
export function evmReader(transports: Record<number, Transport>): EvmReader {
  const clients = new Map<number, PublicClient>();
  return async (chainId, call) => {
    let client = clients.get(chainId);
    if (!client) {
      const transport = transports[chainId];
      if (!transport) throw new ChainNotSupportedError(chainId);
      client = createPublicClient({ transport });
      clients.set(chainId, client);
    }
    const { data } = await client.call({ to: call.to, data: call.data });
    return data ?? "0x";
  };
}
