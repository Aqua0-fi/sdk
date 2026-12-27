// Turns the viem wallet you already have into what the SDK signs, sends and reads with.
import { createPublicClient, custom, publicActions, type WalletClient } from "viem";
import { InvalidInputError, MissingSignerError, TransactionReplacedError, WrongChainError } from "../errors.js";
import { beforeSending } from "../send-outcome.js";
import type { EvmSigner, EvmWallet } from "../signers.js";
import type { Hex } from "../types.js";

export const isEvmSigner = (wallet: EvmWallet): wallet is EvmSigner => "kind" in wallet && wallet.kind === "evm";
const isClient = (wallet: object): wallet is WalletClient => "request" in wallet && typeof wallet.request === "function";

interface SentCall {
  to: Hex | null;
  value: bigint;
  input: Hex;
}
const sameCall = (a: SentCall, b: SentCall) => a.to?.toLowerCase() === b.to?.toLowerCase() && a.value === b.value && a.input.toLowerCase() === b.input.toLowerCase();

/** A signer for one viem WalletClient, one per chain id, or a signer you already have, returned as it is. */
export function toEvmSigner(wallet: EvmWallet): EvmSigner {
  if (isEvmSigner(wallet)) return wallet;
  const single = isClient(wallet) ? wallet : undefined;
  const clients = (single ? {} : wallet) as Record<number, WalletClient>;
  if (!single && !Object.values(clients).every((c) => c && isClient(c))) throw new InvalidInputError("wallet", "must be a viem WalletClient, or one per chain id.");
  const clientFor = (chainId: number): WalletClient => {
    const client = single ?? clients[chainId];
    if (!client) throw new InvalidInputError("wallet", `has no viem WalletClient for chain ${chainId}.`);
    return client;
  };
  const addressOf = async (client: WalletClient): Promise<Hex> => {
    const address = client.account?.address ?? (await client.getAddresses())[0];
    if (!address) throw new MissingSignerError("evm");
    return address;
  };
  const getAddress = async (): Promise<Hex> => {
    const addresses = await Promise.all((single ? [single] : Object.values(clients)).map(addressOf));
    if (!addresses[0]) throw new MissingSignerError("evm");
    if (addresses.some((a) => a.toLowerCase() !== addresses[0]!.toLowerCase())) throw new InvalidInputError("wallet", "must hold the same account on every chain.");
    return addresses[0];
  };
  // A key's transport stays on its chain, so one look is enough. A browser wallet can switch at any time.
  const confirmed = new Set<number>();
  return {
    kind: "evm",
    getAddress,
    getChainId: (chainId) => clientFor(chainId).getChainId(),
    sendTransaction: async (chainId, tx) => {
      const { client, account } = await beforeSending(async () => {
        const found = clientFor(chainId);
        return { client: found, account: found.account ?? (await addressOf(found)) };
      });
      return client.sendTransaction({ account, chain: null, to: tx.to, data: tx.data, value: tx.value });
    },
    waitForReceipt: async (chainId, hash, onSpedUp) => {
      // viem answers with the receipt of whatever took the transaction's nonce, a cancel included.
      let replacement: { replacedTransaction: SentCall; transaction: SentCall } | undefined;
      const receipt = await clientFor(chainId)
        .extend(publicActions)
        .waitForTransactionReceipt({ hash, onReplaced: (r) => void (replacement = r) });
      const landed = receipt.transactionHash;
      if (!landed || landed.toLowerCase() === hash.toLowerCase()) return receipt.status;
      if (!replacement) throw new Error(`The receipt is for ${landed}, not ${hash}.`);
      if (!sameCall(replacement.replacedTransaction, replacement.transaction)) throw new TransactionReplacedError(hash, landed);
      onSpedUp?.(landed);
      return receipt.status;
    },
    signTypedData: async (typedData) => {
      const client = single ?? Object.values(clients)[0]!;
      return client.signTypedData({ account: client.account ?? (await addressOf(client)), ...typedData } as never);
    },
    read: async (chainId, call) => {
      const client = clientFor(chainId);
      if (!confirmed.has(chainId)) {
        const actual = await client.getChainId();
        if (actual !== chainId) throw new WrongChainError(chainId, actual);
        if (client.account?.type === "local") confirmed.add(chainId);
      }
      const { data } = await createPublicClient({ transport: custom(client, { retryCount: 0 }) }).call({ to: call.to, data: call.data });
      return data ?? "0x";
    },
  };
}
