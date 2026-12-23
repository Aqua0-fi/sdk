/**
 * `verify(prepared, context)`: checks a prepared value against its own intent, the pinned root addresses, and reads of
 * the chain through your own RPC. It never trusts an address the API returned until it matches one of those.
 * A prepared value is plain JSON, so it can be checked again anywhere before it is signed.
 */
import type { VerifyContext } from "../context.js";
import { MissingPeerDependencyError, VerificationError } from "../errors.js";
import type { Prepared, VerificationReport } from "../types.js";
import type * as EvmModule from "./evm.js";
import type * as SolanaModule from "./solana.js";
import type * as TradeModule from "./trade.js";

export type { VerifyContext, EvmReader, SolanaRpcLike, SolanaCostCaps } from "../context.js";

export async function verify(prepared: Prepared, context: VerifyContext = {}): Promise<VerificationReport> {
  if (!prepared || typeof prepared !== "object") throw new VerificationError("prepared", "Not a prepared value.");
  if (prepared.kind === "evm") {
    let mod: typeof EvmModule;
    try {
      mod = await import("./evm.js");
    } catch (error) {
      throw new MissingPeerDependencyError("viem", error);
    }
    return mod.verifyEvmPrepared(prepared, context.evmReader);
  }
  if (prepared.kind === "solana") {
    let mod: typeof SolanaModule;
    try {
      mod = await import("./solana.js");
    } catch (error) {
      throw new MissingPeerDependencyError("@solana/kit", error);
    }
    return mod.verifySolanaPrepared(prepared, context.solanaRpc, context.solanaCostCaps);
  }
  if (prepared.kind === "trade") {
    let mod: typeof TradeModule;
    try {
      mod = await import("./trade.js");
    } catch (error) {
      throw new MissingPeerDependencyError("viem", error);
    }
    return mod.verifyTradePrepared(prepared, context.evmReader);
  }
  throw new VerificationError("kind", "A prepared value is evm, solana or trade.");
}
