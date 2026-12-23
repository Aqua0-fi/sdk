/**
 * Solana helpers. An `@solana/kit` signer goes straight into `createAqua0Client({ solanaWallet })`, so you need these
 * only for a browser wallet (Phantom, Solflare, Backpack, a Privy Solana wallet), or to sign in another system.
 */
import { getTransactionDecoder, type ReadonlyUint8Array } from "@solana/kit";
import { SolanaTransactionModifiedError } from "../errors.js";
import type { SolanaSigner } from "../signers.js";

export type { SolanaSigner, SolanaKitSigner, SolanaWallet } from "../signers.js";
export type { SolanaRpcLike } from "../context.js";
export { signSolanaStep } from "../client/execute-solana.js";
export { solanaVaultAccounts, backingPositionAddress } from "../verify/solana.js";

/** The parts of a Wallet Standard wallet this helper uses. */
export interface WalletStandardLike {
  features: Record<string, unknown>;
}

export interface WalletStandardAccountLike {
  address: string;
  publicKey?: ReadonlyUint8Array;
}

type SignTransactionFeature = {
  signTransaction(...inputs: { account: WalletStandardAccountLike; transaction: Uint8Array; chain?: string }[]): Promise<readonly { signedTransaction: Uint8Array }[]>;
};

const equalBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * The `solanaWallet` for a Wallet Standard wallet's `solana:signTransaction` feature. The wallet must return the same message
 * bytes it was given. A wallet that changes anything, even only the fee settings, is refused.
 */
export function solanaWalletFromStandard(wallet: WalletStandardLike, account: WalletStandardAccountLike): SolanaSigner {
  const feature = wallet.features["solana:signTransaction"] as SignTransactionFeature | undefined;
  if (!feature || typeof feature.signTransaction !== "function") {
    throw new TypeError("This wallet has no solana:signTransaction feature.");
  }
  return {
    kind: "solana",
    address: account.address,
    async sign({ messageBytes, wire }) {
      const [output] = await feature.signTransaction({ account, transaction: wire, chain: "solana:mainnet" });
      if (!output) throw new SolanaTransactionModifiedError("signature", "The wallet returned no signed transaction.");
      const signed = getTransactionDecoder().decode(output.signedTransaction);
      if (!equalBytes(signed.messageBytes, messageBytes)) {
        throw new SolanaTransactionModifiedError("transaction", "The wallet changed the transaction before signing it.");
      }
      const signature = (signed.signatures as Record<string, ReadonlyUint8Array | null>)[account.address];
      if (!signature) throw new SolanaTransactionModifiedError("signature", "The wallet did not sign with the connected account.");
      return new Uint8Array(signature);
    },
  };
}
