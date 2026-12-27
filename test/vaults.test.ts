// Deposits and withdrawals through the public functions: what is asked for, what is checked, and what is sent.
import { describe, expect, it, vi } from "vitest";
import { address, generateKeyPairSigner, type Instruction } from "@solana/kit";
import { decodeFunctionData, encodeFunctionResult, hashTypedData, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createAqua0Client, SOLANA_CHAIN_ID, type EvmSigner, type PreparedEvm, type PreparedSolana } from "../src/index.js";
import type { EvmReader } from "../src/context.js";
import { ExecutionError, InvalidInputError, PartialExecutionError, SafeSignaturesMissingError, SignerMismatchError, SolanaTransactionFailedError, TransactionRevertedError, VerificationError } from "../src/errors.js";
import { safeWallet, SAFE_MULTISEND_CALL_ONLY } from "../src/evm/index.js";
import { fakeFetch, fixture, recordedReader, type FakeRoute, type Recorded } from "./helpers.js";
import { ataCreate, build, computeLimit, computePrice, vaultIx } from "./solana-builders.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OTHER = "0x1111111111111111111111111111111111111111" as Hex;
const { owner } = fixture<{ owner: Hex }>("meta");
type Calls = { vault: string; calls: { to: string; data: Hex; value: string; description: string }[] };
const withdrawal = fixture<Recorded<Calls>>("evm-prepare-withdraw");
const deposit = fixture<Recorded<Calls>>("evm-prepare-deposit");
const word = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");
const hash = (n: number) => `0x${String(n).padStart(64, "0")}` as Hex;

/** A wallet that records what it sends. */
function wallet(account: Hex, over: Partial<EvmSigner> = {}) {
  const sent: { to: Hex; data: Hex; value: bigint }[] = [];
  const signer: EvmSigner = { kind: "evm", getAddress: async () => account, getChainId: async (id) => id, sendTransaction: async (_id, tx) => hash(sent.push(tx)), waitForReceipt: async () => "success", ...over };
  return { signer, sent };
}

describe("prepareWithdraw on an EVM chain", () => {
  const input = { chainId: 8453, asset: USDC, amount: 1_000_000n };
  const clientWith = (body: unknown = withdrawal.body) => {
    const { fetch, requests } = fakeFetch({ [`POST ${withdrawal.path}`]: { status: 200, body } });
    const { signer, sent } = wallet(owner);
    return { aqua0: createAqua0Client({ fetch, wallet: signer, evmReader: recordedReader() }), requests, sent };
  };
  const call = withdrawal.body.calls[0]!;
  const withCall = (over: object): Calls => ({ ...withdrawal.body, calls: [{ ...call, ...over }] });

  it("asks for the amount and the owner, and sends the one call it checked", async () => {
    const { aqua0, requests, sent } = clientWith();
    const prepared = (await aqua0.prepareWithdraw(input)) as PreparedEvm;
    expect(requests[0]!.body).toEqual(withdrawal.request);
    expect(prepared).toMatchObject({ kind: "evm", sender: owner, intent: { action: "withdraw", amount: "1000000", receiver: owner } });
    const onStatus = vi.fn(() => {
      throw new Error("a bug in the caller's own code");
    });
    await expect(aqua0.execute(prepared, { onStatus })).resolves.toMatchObject({ status: "completed", steps: [{ chainId: 8453, index: 0, id: hash(1) }] });
    expect(onStatus).toHaveBeenCalledTimes(3);
    expect(sent).toEqual([{ to: call.to, data: call.data, value: 0n }]);
  });
  it("pays another address only when you name it", async () => {
    // withdraw(assets, receiver, owner): the receiver is the second word.
    const toOther = `${call.data.slice(0, 74)}${word(OTHER)}${call.data.slice(138)}` as Hex;
    const { aqua0, requests } = clientWith(withCall({ data: toOther }));
    await expect(aqua0.prepareWithdraw({ ...input, receiver: OTHER })).resolves.toMatchObject({ intent: { receiver: OTHER } });
    expect(requests[0]!.body).toMatchObject({ receiver: OTHER });
    await expect(aqua0.prepareWithdraw(input)).rejects.toBeInstanceOf(VerificationError);
  });
  it("refuses the zero address as receiver or owner, also in a prepared value changed later", async () => {
    const zero = `0x${"0".repeat(40)}` as Hex;
    const { aqua0, requests, sent } = clientWith();
    await expect(aqua0.prepareWithdraw({ ...input, receiver: zero })).rejects.toMatchObject({ name: "InvalidInputError", field: "receiver" });
    await expect(aqua0.prepareWithdraw({ ...input, owner: zero })).rejects.toMatchObject({ field: "owner" });
    await expect(aqua0.prepareDeposit({ ...input, owner: zero })).rejects.toMatchObject({ field: "owner" });
    expect(requests).toHaveLength(0);
    const prepared = (await aqua0.prepareWithdraw(input)) as PreparedEvm;
    const toZero = { ...prepared, intent: { ...prepared.intent, receiver: zero }, steps: [{ ...prepared.steps[0]!, data: `${call.data.slice(0, 74)}${word(zero)}${call.data.slice(138)}` as Hex }] } as PreparedEvm;
    await expect(aqua0.execute(toZero)).rejects.toMatchObject({ field: "receiver" });
    expect(sent).toHaveLength(0);
  });
  it("refuses another amount, owner, vault, a value and an extra call", async () => {
    const forged: Calls[] = [
      withCall({ data: call.data.replace("f4240", "f4241") }),
      withCall({ data: `${call.data.slice(0, 138)}${word(OTHER)}` }),
      withCall({ to: OTHER }),
      withCall({ value: "1" }),
      { ...withdrawal.body, vault: OTHER, calls: [{ ...call, to: OTHER }] },
      { ...withdrawal.body, calls: [call, call] },
      { ...withdrawal.body, calls: [] },
    ];
    for (const body of forged) await expect(clientWith(body).aqua0.prepareWithdraw(input), JSON.stringify(body)).rejects.toBeInstanceOf(VerificationError);
  });
  it("refuses a bad amount or receiver before any request", async () => {
    const { aqua0, requests } = clientWith();
    for (const bad of [{ amount: -1n }, { amount: "1.5" }, { receiver: "0x12" }]) await expect(aqua0.prepareWithdraw({ ...input, ...bad })).rejects.toBeInstanceOf(InvalidInputError);
    expect(requests).toHaveLength(0);
  });
});

describe.each(["deposit", "withdraw"] as const)("a %s on Solana", (action) => {
  const mint = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  const PREPARE = "POST /api/solana/vaults/transactions";
  const SUBMIT = "POST /api/solana/vaults/transactions/r1/submit";
  type Build = (lp: ReturnType<typeof address>) => Promise<Instruction[]>;
  // A withdrawal may create your token account. A deposit already has one.
  const right: Build = async (lp) => [computeLimit(), computePrice(), ...(action === "withdraw" ? [await ataCreate(lp, lp, mint)] : []), await vaultIx(action, lp, mint, 5_000_000n)];
  const start = async (instructions: Build = right, submitted: FakeRoute = { status: 200, body: { requestId: "r1", status: "confirmed", signature: "sig-1" } }) => {
    const kp = await generateKeyPairSigner();
    const answer = { requestId: "r1", transaction: build(await instructions(kp.address), kp.address), expiresAt: new Date(Date.now() + 120_000).toISOString() };
    const { fetch, requests } = fakeFetch({ [PREPARE]: { status: 200, body: answer }, [SUBMIT]: submitted });
    const aqua0 = createAqua0Client({ fetch, solanaWallet: kp, retry: { baseDelayMs: 1 } });
    const input = { chainId: SOLANA_CHAIN_ID, asset: mint, amount: 5_000_000n };
    const prepare = (over: object = {}) => (action === "deposit" ? aqua0.prepareDeposit({ ...input, ...over }) : aqua0.prepareWithdraw({ ...input, ...over }));
    return { kp, aqua0, requests, prepare, answer };
  };

  it("is asked for with your wallet as the payer, checked, signed and submitted once", async () => {
    const { kp, aqua0, requests, prepare, answer } = await start();
    const prepared = (await prepare()) as PreparedSolana;
    expect(requests[0]!.body).toEqual({ action, owner: kp.address, asset: mint, amount: "5000000", payer: "owner" });
    expect(prepared).toMatchObject({ kind: "solana", owner: kp.address, intent: { action, amount: "5000000" }, steps: [{ role: "main", requestId: "r1", transaction: answer.transaction }] });
    // A Solana transaction lives about a minute, so the window is shorter than the API's.
    expect(Date.parse(prepared.steps[0]!.expiresAt)).toBeLessThan(Date.parse(answer.expiresAt));
    await expect(aqua0.execute(prepared, { pollIntervalMs: 1 })).resolves.toMatchObject({ status: "completed", steps: [{ index: 0, id: "sig-1", requestId: "r1" }] });
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(1);
  });
  it("refuses another amount, token, action, account or an extra instruction", async () => {
    const stranger = (await generateKeyPairSigner()).address;
    const myrc = address("myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv");
    const forged: Build[] = [
      async (lp) => [computeLimit(), await vaultIx(action, lp, mint, 5_000_001n)],
      async (lp) => [computeLimit(), await vaultIx(action, lp, myrc, 5_000_000n)],
      async (lp) => [computeLimit(), await vaultIx(action === "deposit" ? "withdraw" : "deposit", lp, mint, 5_000_000n)],
      async (lp) => [computeLimit(), await vaultIx(action, lp, mint, 5_000_000n, { userAccount: stranger })],
      async (lp) => [computeLimit(), await vaultIx(action, lp, mint, 5_000_000n), await vaultIx("withdraw", lp, mint, 5_000_000n)],
      async () => [computeLimit()],
    ];
    for (const [i, instructions] of forged.entries()) await expect((await start(instructions)).prepare(), `forged ${i}`).rejects.toBeInstanceOf(VerificationError);
  });
  it("refuses a bad amount or token before any request", async () => {
    const { prepare, requests } = await start();
    for (const bad of [{ amount: "-1" }, { asset: USDC }]) await expect(prepare(bad)).rejects.toBeInstanceOf(InvalidInputError);
    expect(requests).toHaveLength(0);
  });
  it("reports a transaction that failed on chain", async () => {
    const { aqua0, prepare } = await start(right, { status: 200, body: { requestId: "r1", status: "failed", signature: null } });
    await expect(aqua0.execute(await prepare(), { pollIntervalMs: 1 })).rejects.toBeInstanceOf(SolanaTransactionFailedError);
  });
  if (action === "withdraw") {
    it("pays the owner only", async () => {
      const { prepare, requests } = await start();
      await expect(prepare({ receiver: (await generateKeyPairSigner()).address })).rejects.toMatchObject({ name: "InvalidInputError" });
      expect(requests).toHaveLength(0);
    });
  }
});

describe("client.execute with a Safe", () => {
  // The recorded deposit is for `owner`, so the Safe stands at that address.
  const SAFE = owner;
  const ABI = parseAbi([
    "function VERSION() view returns (string)",
    "function nonce() view returns (uint256)",
    "function getThreshold() view returns (uint256)",
    "function getOwners() view returns (address[])",
    "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)",
    "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  ]);
  const owners = Array.from({ length: 2 }, () => privateKeyToAccount(generatePrivateKey()));
  const FIELDS = [["to", "address"], ["value", "uint256"], ["data", "bytes"], ["operation", "uint8"], ["safeTxGas", "uint256"], ["baseGas", "uint256"], ["gasPrice", "uint256"], ["gasToken", "address"], ["refundReceiver", "address"], ["nonce", "uint256"]] as const;
  /** Reads of the Safe, answered the way the contract does, and of the vault registry. */
  const reader: EvmReader = async (chainId, call) => {
    if (call.to.toLowerCase() !== SAFE.toLowerCase()) return recordedReader()(chainId, call);
    const { functionName, args } = decodeFunctionData({ abi: ABI, data: call.data });
    if (functionName === "VERSION") return encodeFunctionResult({ abi: ABI, functionName, result: "1.4.1" });
    if (functionName === "nonce") return encodeFunctionResult({ abi: ABI, functionName, result: 3n });
    if (functionName === "getThreshold") return encodeFunctionResult({ abi: ABI, functionName, result: 2n });
    if (functionName === "getOwners") return encodeFunctionResult({ abi: ABI, functionName, result: owners.map((o) => o.address) });
    const message = Object.fromEntries(FIELDS.map(([name], i) => [name, (args as readonly unknown[])[i]]));
    return hashTypedData({ domain: { chainId, verifyingContract: SAFE }, types: { SafeTx: FIELDS.map(([name, type]) => ({ name, type })) }, primaryType: "SafeTx", message } as never);
  };
  const start = async (over: Partial<EvmSigner> = {}, signers = owners) => {
    const payer = wallet(OTHER, over);
    const { fetch } = fakeFetch({ [`POST ${deposit.path}`]: { status: 200, body: deposit.body } });
    const safe = safeWallet({ safe: SAFE, sender: payer.signer, reader, collectSignatures: async (tx) => Promise.all(signers.map((o) => o.signTypedData(tx.typedData as never))) });
    const aqua0 = createAqua0Client({ fetch, wallet: safe, evmReader: reader });
    return { aqua0, sent: payer.sent, prepared: (await aqua0.prepareDeposit({ chainId: 8453, asset: USDC, amount: 1_000_000n })) as PreparedEvm };
  };

  it("prepares for the Safe and sends every step in one transaction", async () => {
    const { aqua0, sent, prepared } = await start();
    expect(prepared).toMatchObject({ sender: SAFE, steps: [{}, {}] });
    await expect(aqua0.execute(prepared)).resolves.toMatchObject({ kind: "evm", status: "completed", steps: [{ index: 0, id: hash(1) }, { index: 1, id: hash(1) }] });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(SAFE);
    const { args } = decodeFunctionData({ abi: ABI, data: sent[0]!.data }) as unknown as { args: [Hex, bigint, Hex, number] };
    expect([args[0], args[3]]).toEqual([SAFE_MULTISEND_CALL_ONLY, 1]);
    for (const step of prepared.steps) expect(args[2].toLowerCase()).toContain(step.data.slice(2).toLowerCase());
  });
  it("sends nothing for another account's transactions, a changed step or too few signatures", async () => {
    const { aqua0, sent, prepared } = await start();
    await expect(aqua0.execute({ ...prepared, steps: prepared.steps.map((s) => ({ ...s, to: OTHER })) })).rejects.toBeInstanceOf(VerificationError);
    const elsewhere = safeWallet({ safe: OTHER, sender: wallet(OTHER).signer, reader });
    await expect(createAqua0Client({ wallet: elsewhere, evmReader: reader }).execute(prepared)).rejects.toBeInstanceOf(SignerMismatchError);
    const few = await start({}, owners.slice(1));
    await expect(few.aqua0.execute(few.prepared)).rejects.toBeInstanceOf(SafeSignaturesMissingError);
    expect([...sent, ...few.sent]).toHaveLength(0);
  });
  it("lands every step or none", async () => {
    const reverted = await start({ waitForReceipt: async () => "reverted" });
    const e = await reverted.aqua0.execute(reverted.prepared).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TransactionRevertedError);
    expect(e).toMatchObject({ hash: hash(1) });
  });
  it("says the outcome is unknown when the answer to its one transaction was lost", async () => {
    const lost = await start({ sendTransaction: () => Promise.reject(new Error("The request timed out.")) });
    const e = await lost.aqua0.execute(lost.prepared).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ExecutionError);
    expect(e).not.toBeInstanceOf(PartialExecutionError);
    expect(e).toMatchObject({ outcomeUnknown: true, completed: [] });
  });
});
