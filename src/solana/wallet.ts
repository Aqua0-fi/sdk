// Turns the Solana wallet you already have into what the SDK signs with.
import { getTransactionDecoder, type TransactionPartialSigner } from "@solana/kit";
import { InvalidInputError, SolanaTransactionModifiedError } from "../errors.js";
import type { SolanaSigner, SolanaWallet } from "../signers.js";

/** A signer for any `@solana/kit` signer, such as `await createKeyPairSignerFromBytes(secretKey)`, or a signer you already have. */
export function toSolanaSigner(wallet: SolanaWallet): SolanaSigner {
  if ("kind" in wallet && wallet.kind === "solana") return wallet;
  const signer = wallet as unknown as TransactionPartialSigner;
  if (typeof signer.signTransactions !== "function") throw new InvalidInputError("solanaWallet", "must be a @solana/kit signer, or a wallet from solanaWalletFromStandard.");
  return {
    kind: "solana",
    address: signer.address,
    async sign({ messageBytes, wire }) {
      // Kit signers sign only a transaction that holds a signature slot for their own address, so pass the prepared one.
      const { signatures } = getTransactionDecoder().decode(wire);
      const [dictionary] = await signer.signTransactions([{ messageBytes, signatures } as never]);
      const signature = dictionary?.[signer.address];
      if (!signature) throw new SolanaTransactionModifiedError("signature", "The signer returned no signature for its own address.");
      return new Uint8Array(signature);
    },
  };
}
