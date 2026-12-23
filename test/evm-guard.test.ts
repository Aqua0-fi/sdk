import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { encodeFunctionData, getAddress, pad, type Hex } from "viem";
import { verifyEvmPrepared } from "../src/verify/evm.js";
import { assertCalldata } from "../src/verify/evm-calldata.js";
import { ASSET_VAULT_DEPOSIT_ABI, ASSET_VAULT_SET_COMMITMENTS_ABI, ERC20_APPROVE_ABI } from "../src/verify/abis.js";
import { CalldataMismatchError, MissingEvmReaderError, UnexpectedCallCountError, UnexpectedTargetError, UnexpectedValueError, UnknownVaultError, VerificationError } from "../src/errors.js";
import type { EvmCall, PreparedEvm } from "../src/types.js";
import { fixture, recordedReader, CHAIN_VAULTS, type Recorded } from "./helpers.js";

type CallsBody = { vault?: string; calls: EvmCall[] };
const meta = fixture<{ owner: Hex; strategyId: string; pair: [string, string]; range: [number, number]; commitAmount: string }>("meta");
const deposit = fixture<Recorded<CallsBody>>("evm-prepare-deposit");
const withdraw = fixture<Recorded<CallsBody>>("evm-prepare-withdraw");
const commit = fixture<Recorded<CallsBody>>("evm-prepare-set-commitments");
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_VAULT = CHAIN_VAULTS["8453"]![USDC.toLowerCase()]!;

const depositPrepared = (steps = deposit.body.calls, over: Partial<PreparedEvm["intent"]> = {}): PreparedEvm => ({
  kind: "evm",
  version: 1,
  chainId: 8453,
  sender: meta.owner,
  intent: { action: "deposit", chainId: 8453, owner: meta.owner, asset: USDC, amount: "1000000", ...over } as PreparedEvm["intent"],
  steps,
});
const withdrawPrepared = (steps = withdraw.body.calls): PreparedEvm => ({
  ...depositPrepared(steps),
  intent: { action: "withdraw", chainId: 8453, owner: meta.owner, asset: USDC, amount: "1000000", receiver: meta.owner },
});
const commitPrepared = (steps = commit.body.calls): PreparedEvm => ({
  ...depositPrepared(steps),
  intent: {
    action: "commit",
    chainId: 8453,
    owner: meta.owner,
    pair: meta.pair,
    amounts: [meta.commitAmount, meta.commitAmount],
    range: { tickLower: meta.range[0], tickUpper: meta.range[1] },
    strategies: [{ strategyId: meta.strategyId, position: 0 }],
  },
});

describe("recorded API answers pass unmodified", () => {
  it("deposit (approve then deposit)", async () => {
    expect(deposit.status).toBe(200);
    expect(deposit.body.vault).toBe(USDC_VAULT);
    const report = await verifyEvmPrepared(depositPrepared(), recordedReader());
    expect(report.checks.join("\n")).toContain(USDC_VAULT);
  });
  it("deposit without its approval", async () => {
    await expect(verifyEvmPrepared(depositPrepared(deposit.body.calls.slice(1)), recordedReader())).resolves.toBeTruthy();
  });
  it("withdraw", async () => {
    await expect(verifyEvmPrepared(withdrawPrepared(), recordedReader())).resolves.toBeTruthy();
  });
  it("set-commitments on both asset vaults of the pair", async () => {
    expect(commit.status).toBe(200);
    await expect(verifyEvmPrepared(commitPrepared(), recordedReader())).resolves.toBeTruthy();
  });
});

describe("what the checks refuse", () => {
  it("a vault the registry does not hold, even if the API names it everywhere", async () => {
    const reader = recordedReader({ [USDC.toLowerCase()]: "0x1111111111111111111111111111111111111111" });
    await expect(verifyEvmPrepared(depositPrepared(), reader)).rejects.toBeInstanceOf(VerificationError);
  });
  it("an asset with no vault in the registry", async () => {
    const reader = recordedReader({ [USDC.toLowerCase()]: "0x0000000000000000000000000000000000000000" });
    await expect(verifyEvmPrepared(depositPrepared(), reader)).rejects.toBeInstanceOf(UnknownVaultError);
  });
  it("any check without a reader", async () => {
    await expect(verifyEvmPrepared(depositPrepared(), undefined)).rejects.toBeInstanceOf(MissingEvmReaderError);
  });
  it("a sender other than the LP", async () => {
    await expect(verifyEvmPrepared({ ...depositPrepared(), sender: "0x000000000000000000000000000000000000dEaD" }, recordedReader())).rejects.toBeInstanceOf(VerificationError);
  });
  it("native value on any call", async () => {
    const steps = deposit.body.calls.map((c, i) => (i === 1 ? { ...c, value: "1" } : c));
    await expect(verifyEvmPrepared(depositPrepared(steps), recordedReader())).rejects.toBeInstanceOf(UnexpectedValueError);
  });
  it("an extra call", async () => {
    await expect(verifyEvmPrepared(depositPrepared([...deposit.body.calls, deposit.body.calls[1]!]), recordedReader())).rejects.toBeInstanceOf(UnexpectedCallCountError);
    await expect(verifyEvmPrepared(withdrawPrepared([...withdraw.body.calls, ...withdraw.body.calls]), recordedReader())).rejects.toBeInstanceOf(UnexpectedCallCountError);
  });
  it("set-commitments calls in swapped order", async () => {
    await expect(verifyEvmPrepared(commitPrepared([...commit.body.calls].reverse()), recordedReader())).rejects.toBeInstanceOf(UnexpectedTargetError);
  });
  it("an approval of more than the deposit", async () => {
    const data = encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: "approve", args: [USDC_VAULT as Hex, 2n ** 256n - 1n] });
    const steps = deposit.body.calls.map((c, i) => (i === 0 ? { ...c, data } : c));
    await expect(verifyEvmPrepared(depositPrepared(steps), recordedReader())).rejects.toBeInstanceOf(CalldataMismatchError);
  });
  it("set-commitments that carries a Solana owner or a signed approval", async () => {
    const intent = commitPrepared().intent;
    const make = (solanaOwner: Hex, auth: Hex) =>
      encodeFunctionData({
        abi: ASSET_VAULT_SET_COMMITMENTS_ABI,
        functionName: "setCommitments",
        args: [meta.owner, [{ strategyId: BigInt(meta.strategyId), position: 0, amount: BigInt(meta.commitAmount), tickLower: meta.range[0], tickUpper: meta.range[1] }], solanaOwner, auth],
      });
    void intent;
    for (const data of [make(pad("0x01", { size: 32 }), "0x"), make(pad("0x", { size: 32 }), "0x1234")]) {
      const steps = commit.body.calls.map((c, i) => (i === 0 ? { ...c, data } : c));
      await expect(verifyEvmPrepared(commitPrepared(steps), recordedReader())).rejects.toBeInstanceOf(CalldataMismatchError);
    }
  });
  it("bytes appended after valid calldata", () => {
    const data = (deposit.body.calls[1]!.data + "00") as Hex;
    expect(() => assertCalldata({ data, abi: ASSET_VAULT_DEPOSIT_ABI, functionName: "deposit", args: [1000000n, meta.owner], label: "t" })).toThrow(CalldataMismatchError);
  });
});

/** Property: tampering with a target, amount or receiver is always caught. */
describe("tamper properties", () => {
  const address = fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => getAddress(("0x" + Buffer.from(b).toString("hex")) as Hex));
  const reader = recordedReader();

  it("any other target on any call", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 1 }), address, async (i, to) => {
        fc.pre(to.toLowerCase() !== deposit.body.calls[i]!.to.toLowerCase());
        const steps = deposit.body.calls.map((c, k) => (k === i ? { ...c, to } : c));
        await expect(verifyEvmPrepared(depositPrepared(steps), reader)).rejects.toBeInstanceOf(UnexpectedTargetError);
      }),
      { numRuns: 100 },
    );
  });

  it("any other deposit amount or receiver", async () => {
    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 0n, max: 2n ** 256n - 1n }), address, fc.boolean(), async (amount, receiver, changeAmount) => {
        const args: [bigint, Hex] = changeAmount ? [amount, meta.owner] : [1000000n, receiver];
        fc.pre(changeAmount ? amount !== 1000000n : receiver.toLowerCase() !== meta.owner.toLowerCase());
        const data = encodeFunctionData({ abi: ASSET_VAULT_DEPOSIT_ABI, functionName: "deposit", args });
        const steps = deposit.body.calls.map((c, k) => (k === 1 ? { ...c, data } : c));
        await expect(verifyEvmPrepared(depositPrepared(steps), reader)).rejects.toBeInstanceOf(CalldataMismatchError);
      }),
      { numRuns: 150 },
    );
  });

  it("any other withdraw amount, receiver or owner", async () => {
    const { ASSET_VAULT_WITHDRAW_ABI } = await import("../src/verify/abis.js");
    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 0n, max: 2n ** 128n }), address, address, async (amount, receiver, owner) => {
        fc.pre(amount !== 1000000n || receiver.toLowerCase() !== meta.owner.toLowerCase() || owner.toLowerCase() !== meta.owner.toLowerCase());
        const data = encodeFunctionData({ abi: ASSET_VAULT_WITHDRAW_ABI, functionName: "withdraw", args: [amount, receiver, owner] });
        await expect(verifyEvmPrepared(withdrawPrepared([{ ...withdraw.body.calls[0]!, data }]), reader)).rejects.toBeInstanceOf(CalldataMismatchError);
      }),
      { numRuns: 150 },
    );
  });

  it("any flipped byte in recorded calldata", async () => {
    const all = [...deposit.body.calls.map((c, i) => ({ p: depositPrepared, steps: deposit.body.calls, i, c })), ...commit.body.calls.map((c, i) => ({ p: commitPrepared, steps: commit.body.calls, i, c }))];
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: all.length - 1 }), fc.nat(), fc.integer({ min: 1, max: 255 }), async (which, pos, xor) => {
        const { p, steps, i, c } = all[which]!;
        const bytes = Buffer.from(c.data.slice(2), "hex");
        const at = pos % bytes.length;
        bytes[at] = bytes[at]! ^ xor;
        const data = ("0x" + bytes.toString("hex")) as Hex;
        const tampered = steps.map((s, k) => (k === i ? { ...s, data } : s));
        await expect(verifyEvmPrepared(p(tampered), reader)).rejects.toBeInstanceOf(VerificationError);
      }),
      { numRuns: 300 },
    );
  });
});
