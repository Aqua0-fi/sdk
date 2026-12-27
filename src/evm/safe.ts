// Runs prepared steps from a Safe: all calls of one prepared value as one Safe transaction, signed by its owners and
// sent by any account. Works with Safe 1.3.0 and later, whose failed calls revert the whole transaction.
import { isPast } from "../expiry.js";
import { concatHex, decodeFunctionResult, encodeFunctionData, encodePacked, getAddress, hashTypedData, parseAbi, recoverAddress, size, zeroAddress, type Hex } from "viem";
import { getEvmChainAddresses } from "../addresses/index.js";
import type { EvmReader } from "../context.js";
import { BadSignatureError, InvalidInputError, PreparedExpiredError, SafeSignaturesMissingError, TypedDataNotSupportedError, VerificationError } from "../errors.js";
import { beforeSending } from "../send-outcome.js";
import type { EvmSigner, EvmTypedData, EvmWallet } from "../signers.js";
import { toEvmSigner } from "./wallet.js";

/** Safe's own batch contract, at one address on every chain. It makes plain calls only, never a nested delegatecall. */
export const SAFE_MULTISEND_CALL_ONLY = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2";

const SAFE_ABI = parseAbi([
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
]);
const MULTISEND_ABI = parseAbi(["function multiSend(bytes transactions) payable"]);
const SAFE_TX = [
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "data", type: "bytes" },
  { name: "operation", type: "uint8" },
  { name: "safeTxGas", type: "uint256" },
  { name: "baseGas", type: "uint256" },
  { name: "gasPrice", type: "uint256" },
  { name: "gasToken", type: "address" },
  { name: "refundReceiver", type: "address" },
  { name: "nonce", type: "uint256" },
] as const;

export interface SafeCall {
  to: Hex;
  data: Hex;
  value: bigint;
}

/** One Safe transaction, ready for its owners to sign. */
export interface SafeTransaction {
  chainId: number;
  safe: Hex;
  /** The checked calls it makes, in order. */
  calls: readonly SafeCall[];
  to: Hex;
  value: bigint;
  data: Hex;
  /** 0 for one call. 1 for several, through Safe's batch contract. */
  operation: 0 | 1;
  nonce: bigint;
  owners: readonly Hex[];
  threshold: number;
  /** What each owner signs. */
  typedData: EvmTypedData;
  /** The Safe transaction hash, the same one the Safe answers for it. */
  hash: Hex;
}

/** Builds the Safe transaction for calls you already checked, with the Safe's next nonce and no gas refund. */
export async function buildSafeTransaction(chainId: number, safe: string, calls: readonly SafeCall[], reader: EvmReader): Promise<SafeTransaction> {
  getEvmChainAddresses(chainId);
  if (calls.length === 0) throw new InvalidInputError("calls", "must hold at least one call.");
  const account = getAddress(safe);
  const read = (data: Hex) => reader(chainId, { to: account, data });
  const [version, nonce, threshold, owners] = await Promise.all([
    read(encodeFunctionData({ abi: SAFE_ABI, functionName: "VERSION" })),
    read(encodeFunctionData({ abi: SAFE_ABI, functionName: "nonce" })),
    read(encodeFunctionData({ abi: SAFE_ABI, functionName: "getThreshold" })),
    read(encodeFunctionData({ abi: SAFE_ABI, functionName: "getOwners" })),
  ]);
  if ([version, nonce, threshold, owners].includes("0x")) throw new InvalidInputError("safe", `${account} is not a Safe on chain ${chainId}.`);
  const release = decodeFunctionResult({ abi: SAFE_ABI, functionName: "VERSION", data: version });
  if (!/^1\.([3-9]|\d{2,})\./.test(release)) throw new InvalidInputError("safe", `must be Safe 1.3.0 or a later 1.x. This one is ${release}.`);

  const batched = calls.length > 1;
  const packed = concatHex(calls.map((c) => encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, c.to, c.value, BigInt(size(c.data)), c.data])));
  const tx = batched
    ? { to: SAFE_MULTISEND_CALL_ONLY as Hex, value: 0n, data: encodeFunctionData({ abi: MULTISEND_ABI, functionName: "multiSend", args: [packed] }), operation: 1 as const }
    : { to: calls[0]!.to, value: calls[0]!.value, data: calls[0]!.data, operation: 0 as const };
  const at = decodeFunctionResult({ abi: SAFE_ABI, functionName: "nonce", data: nonce });
  const typedData: EvmTypedData = {
    domain: { chainId, verifyingContract: account },
    types: { SafeTx: SAFE_TX },
    primaryType: "SafeTx",
    message: { ...tx, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n, gasToken: zeroAddress, refundReceiver: zeroAddress, nonce: at },
  };
  const hash = hashTypedData(typedData as never);
  const answered = await read(encodeFunctionData({ abi: SAFE_ABI, functionName: "getTransactionHash", args: [tx.to, tx.value, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress, zeroAddress, at] }));
  if (answered !== hash) throw new VerificationError("safeTxHash", "The Safe hashes this transaction another way, so its owners' signatures would not count.");
  return {
    chainId,
    safe: account,
    calls,
    ...tx,
    nonce: at,
    owners: decodeFunctionResult({ abi: SAFE_ABI, functionName: "getOwners", data: owners }),
    threshold: Number(decodeFunctionResult({ abi: SAFE_ABI, functionName: "getThreshold", data: threshold })),
    typedData,
    hash,
  };
}

/** The `execTransaction` call for a signed Safe transaction. Every signature must be an owner's, over this transaction. */
export async function encodeSafeExecution(tx: SafeTransaction, signatures: readonly Hex[]): Promise<SafeCall> {
  const byOwner = new Map<string, Hex>();
  for (const signature of signatures) {
    const last = /^0x[0-9a-fA-F]{130}$/.test(signature) ? parseInt(signature.slice(130), 16) : -1;
    const fixed = (last === 0 || last === 1 ? `${signature.slice(0, 130)}${(last + 27).toString(16)}` : signature) as Hex;
    // Other recovery bytes mean another scheme to a Safe, so only a plain typed data signature is taken.
    const signer = [0, 1, 27, 28].includes(last) ? await recoverAddress({ hash: tx.hash, signature: fixed }).catch(() => undefined) : undefined;
    if (!signer || !tx.owners.some((o) => o.toLowerCase() === signer.toLowerCase())) throw new BadSignatureError("signatures", "A signature is not from an owner of the Safe over this transaction.");
    byOwner.set(signer.toLowerCase(), fixed);
  }
  if (tx.threshold < 1 || byOwner.size < tx.threshold) throw new SafeSignaturesMissingError(tx.threshold, byOwner.size);
  // A Safe takes signatures in the order of their owners' addresses.
  const sorted = [...byOwner].sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, tx.threshold).map(([, s]) => s);
  const data = encodeFunctionData({
    abi: SAFE_ABI,
    functionName: "execTransaction",
    args: [tx.to, tx.value, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress, zeroAddress, concatHex(sorted)],
  });
  return { to: tx.safe, data, value: 0n };
}

export interface SafeWalletOptions {
  /** The Safe. It is the account you prepare for. */
  safe: string;
  /** The viem wallet that sends the transaction and pays its network fee. It need not be an owner. */
  sender: EvmWallet;
  /** The owners' viem wallets, when they are at hand. Default: the sender. */
  owners?: readonly EvmWallet[];
  /** Collects the owners' signatures over `tx.typedData` another way. Used instead of `owners`. */
  collectSignatures?: (tx: SafeTransaction) => Promise<readonly Hex[]>;
  /** Reads the Safe through another RPC. Default: the sender's. */
  reader?: EvmReader;
}

/**
 * The `wallet` for a Safe. `execute` sends all steps of a prepared value as one Safe transaction, so they land together
 * or not at all. A Safe cannot start a cross-chain or waiting swap.
 */
export function safeWallet(options: SafeWalletOptions): EvmSigner {
  const sender = toEvmSigner(options.sender);
  const reader = options.reader ?? sender.read;
  if (!reader) throw new InvalidInputError("reader", "is required, because the sender cannot read the chain.");
  const safe = getAddress(options.safe);
  const collect =
    options.collectSignatures ??
    (async (tx: SafeTransaction) => {
      const signatures: Hex[] = [];
      for (const owner of options.owners?.map(toEvmSigner) ?? [sender]) {
        if (!owner.signTypedData) throw new TypedDataNotSupportedError();
        signatures.push(await owner.signTypedData(tx.typedData));
      }
      return signatures;
    });
  const sendBatch: EvmSigner["sendBatch"] = async (chainId, calls, { expiresAt } = {}) => {
    const call = await beforeSending(async () => {
      const tx = await buildSafeTransaction(chainId, safe, calls, reader);
      const signed = await encodeSafeExecution(tx, await collect(tx));
      if (expiresAt !== undefined && isPast(expiresAt)) throw new PreparedExpiredError("swap", expiresAt);
      return signed;
    });
    return sender.sendTransaction(chainId, call);
  };
  return {
    kind: "evm",
    isSafe: true,
    getAddress: async () => safe,
    getChainId: (chainId) => sender.getChainId(chainId),
    sendTransaction: (chainId, tx) => sendBatch(chainId, [tx], {}),
    sendBatch,
    waitForReceipt: (chainId, hash, onSpedUp) => sender.waitForReceipt(chainId, hash, onSpedUp),
    read: reader,
  };
}
