import { describe, expect, it } from "vitest";
import { decodeFunctionData, encodeFunctionResult, hashTypedData, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { EvmReader } from "../src/context.js";
import { BadSignatureError, InvalidInputError, PreparedExpiredError, SafeSignaturesMissingError, SignerMismatchError, TransactionRevertedError, TypedDataNotSupportedError, VerificationError } from "../src/errors.js";
import { buildSafeTransaction, encodeSafeExecution, safeWallet, SAFE_MULTISEND_CALL_ONLY, type SafeTransaction } from "../src/evm/index.js";
import { executeEvm } from "../src/client/execute-evm.js";
import type { EvmSigner, EvmTypedData } from "../src/signers.js";

const SAFE = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" as Hex;
const TOKEN = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Hex;
const ABI = parseAbi([
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
]);
const FIELDS = ["to", "value", "data", "operation", "safeTxGas", "baseGas", "gasPrice", "gasToken", "refundReceiver", "nonce"] as const;
const TYPES = ["address", "uint256", "bytes", "uint8", "uint256", "uint256", "uint256", "address", "address", "uint256"] as const;
const owners = Array.from({ length: 3 }, () => privateKeyToAccount(generatePrivateKey()));
const stranger = privateKeyToAccount(generatePrivateKey());
const calls = [
  { to: TOKEN, data: "0x095ea7b3" as Hex, value: 0n },
  { to: SAFE, data: "0x1234567890" as Hex, value: 7n },
];

/** A Safe that hashes what it is asked for the way the contract does. */
function safeReader(over: { version?: string; threshold?: bigint; chainId?: number } = {}): EvmReader {
  return async (chainId, call) => {
    if (call.to !== SAFE) return "0x";
    const { functionName, args } = decodeFunctionData({ abi: ABI, data: call.data });
    if (functionName === "VERSION") return encodeFunctionResult({ abi: ABI, functionName, result: over.version ?? "1.4.1" });
    if (functionName === "nonce") return encodeFunctionResult({ abi: ABI, functionName, result: 9n });
    if (functionName === "getThreshold") return encodeFunctionResult({ abi: ABI, functionName, result: over.threshold ?? 2n });
    if (functionName === "getOwners") return encodeFunctionResult({ abi: ABI, functionName, result: owners.map((o) => o.address) });
    const message = Object.fromEntries(FIELDS.map((name, i) => [name, (args as readonly unknown[])[i]]));
    const types = { SafeTx: FIELDS.map((name, i) => ({ name, type: TYPES[i]! })) };
    return hashTypedData({ domain: { chainId: over.chainId ?? chainId, verifyingContract: SAFE }, types, primaryType: "SafeTx", message } as never);
  };
}
const signerOf = (account: { address: Hex; signTypedData: (t: never) => Promise<Hex> }) => {
  const sent: { to: Hex; data: Hex; value: bigint }[] = [];
  const signer: EvmSigner = {
    kind: "evm",
    getAddress: async () => account.address,
    getChainId: async (id) => id,
    sendTransaction: async (_id, tx) => (sent.push(tx), `0x${"ab".repeat(32)}`),
    waitForReceipt: async () => "success",
    signTypedData: (t: EvmTypedData) => account.signTypedData(t as never),
  };
  return { signer, sent };
};
const sign = (tx: SafeTransaction, who: (typeof owners)[number]) => who.signTypedData(tx.typedData as never);

describe("a Safe transaction", () => {
  it("holds one call directly, and several through Safe's batch contract", async () => {
    const one = await buildSafeTransaction(8453, SAFE, [calls[0]!], safeReader());
    expect(one).toMatchObject({ to: TOKEN, data: "0x095ea7b3", operation: 0, nonce: 9n, threshold: 2 });
    const many = await buildSafeTransaction(8453, SAFE, calls, safeReader());
    expect(many).toMatchObject({ to: SAFE_MULTISEND_CALL_ONLY, value: 0n, operation: 1 });
    const { args } = decodeFunctionData({ abi: parseAbi(["function multiSend(bytes transactions) payable"]), data: many.data });
    const pad = (n: number) => n.toString(16).padStart(64, "0");
    expect(args[0]).toBe(`0x00${TOKEN.slice(2).toLowerCase()}${pad(0)}${pad(4)}095ea7b300${SAFE.slice(2).toLowerCase()}${pad(7)}${pad(5)}1234567890`);
  });
  it("is refused for anything that is not a Safe it can sign for", async () => {
    await expect(buildSafeTransaction(8453, TOKEN, calls, safeReader())).rejects.toBeInstanceOf(InvalidInputError);
    await expect(buildSafeTransaction(8453, SAFE, [], safeReader())).rejects.toBeInstanceOf(InvalidInputError);
    for (const version of ["1.2.0", "2.0.0", ""]) await expect(buildSafeTransaction(8453, SAFE, calls, safeReader({ version }))).rejects.toBeInstanceOf(InvalidInputError);
    await expect(buildSafeTransaction(8453, SAFE, calls, safeReader({ chainId: 1 }))).rejects.toBeInstanceOf(VerificationError);
  });
  it("takes any owners that reach the threshold, once each, in address order", async () => {
    const tx = await buildSafeTransaction(8453, SAFE, calls, safeReader());
    const all = await Promise.all(owners.map((o) => sign(tx, o)));
    const call = await encodeSafeExecution(tx, [all[2]!, all[0]!, all[1]!]);
    expect(call).toMatchObject({ to: SAFE, value: 0n });
    const { args } = decodeFunctionData({ abi: ABI, data: call.data }) as unknown as { args: readonly unknown[] };
    const order = owners.map((o, i) => ({ a: o.address.toLowerCase(), s: all[i]! })).sort((x, y) => (x.a < y.a ? -1 : 1));
    expect(args[9]).toBe(`0x${order[0]!.s.slice(2)}${order[1]!.s.slice(2)}`);
    expect(args.slice(4, 9)).toEqual([0n, 0n, 0n, "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000"]);
    const low = `${all[0]!.slice(0, 130)}0${parseInt(all[0]!.slice(130), 16) - 27}` as Hex;
    expect((await encodeSafeExecution(tx, [low, all[1]!])).data).toBe((await encodeSafeExecution(tx, [all[0]!, all[1]!])).data);
  });
  it("refuses too few, repeated, foreign or malformed signatures", async () => {
    const tx = await buildSafeTransaction(8453, SAFE, calls, safeReader());
    const mine = await sign(tx, owners[0]!);
    await expect(encodeSafeExecution(tx, [mine])).rejects.toMatchObject({ needed: 2, signed: 1 });
    await expect(encodeSafeExecution(tx, [mine, mine])).rejects.toBeInstanceOf(SafeSignaturesMissingError);
    const other = await sign(await buildSafeTransaction(8453, SAFE, [calls[0]!], safeReader()), owners[1]!);
    for (const bad of [await sign(tx, stranger), other, "0x" as Hex, `${mine.slice(0, 130)}01${"00".repeat(4)}` as Hex, `${mine.slice(0, 130)}20` as Hex]) {
      await expect(encodeSafeExecution(tx, [mine, bad])).rejects.toBeInstanceOf(BadSignatureError);
    }
  });
});

describe("safeWallet", () => {
  const prepared = (over = {}) => ({ chainId: 8453, sender: SAFE, steps: calls.map((c) => ({ ...c, value: String(c.value), description: "" })), ...over });
  it("sends every step as one transaction and reports each as landed", async () => {
    const { signer: sender, sent } = signerOf(stranger);
    const evm = safeWallet({ safe: SAFE, reader: safeReader(), sender, owners: owners.slice(0, 2).map((o) => signerOf(o).signer) });
    const seen: unknown[] = [];
    const result = await executeEvm(prepared(), evm, (s) => void seen.push("index" in s ? [s.kind, s.index] : s.kind));
    expect(seen).toEqual(["signing", ["sent", 0], ["landed", 0]]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(SAFE);
    expect(result.steps.map((s) => s.index)).toEqual([0, 1]);
    expect(new Set(result.steps.map((s) => s.id)).size).toBe(1);
  });
  it("lets another system collect the signatures", async () => {
    const { signer: sender, sent } = signerOf(stranger);
    const evm = safeWallet({ safe: SAFE, reader: safeReader(), sender, collectSignatures: async (tx) => (expect(tx.calls).toEqual(calls), Promise.all(owners.slice(1).map((o) => sign(tx, o)))) });
    await executeEvm(prepared(), evm);
    expect(sent).toHaveLength(1);
  });
  it("sends nothing without enough owners, past the deadline, or for another account", async () => {
    const { signer: sender, sent } = signerOf(owners[0]!);
    const alone = safeWallet({ safe: SAFE, reader: safeReader(), sender });
    await expect(executeEvm(prepared(), alone)).rejects.toBeInstanceOf(SafeSignaturesMissingError);
    const soon = new Date(Date.now() + 50).toISOString();
    const slow = safeWallet({
      safe: SAFE, reader: safeReader({ threshold: 1n }), sender,
      collectSignatures: async (tx) => (await new Promise((r) => setTimeout(r, 80)), [await sign(tx, owners[0]!)]),
    });
    await expect(executeEvm(prepared({ expiresAt: soon }), slow)).rejects.toBeInstanceOf(PreparedExpiredError);
    await expect(executeEvm(prepared({ sender: TOKEN }), alone)).rejects.toBeInstanceOf(SignerMismatchError);
    const mute = safeWallet({ safe: SAFE, reader: safeReader(), sender: { ...sender, signTypedData: undefined } });
    await expect(executeEvm(prepared(), mute)).rejects.toBeInstanceOf(TypedDataNotSupportedError);
    expect(sent).toHaveLength(0);
  });
  it("says when the transaction reverted, with nothing landed", async () => {
    const { signer: sender } = signerOf(owners[0]!);
    const evm = safeWallet({ safe: SAFE, reader: safeReader({ threshold: 1n }), sender: { ...sender, waitForReceipt: async () => "reverted" } });
    await expect(executeEvm(prepared(), evm)).rejects.toBeInstanceOf(TransactionRevertedError);
  });
});
