import { describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import {
  address,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
} from "@solana/kit";
import {
  assertSolanaCommitTransaction,
  assertSolanaSetupTransaction,
  assertSolanaVaultTransaction,
  backingPositionAddress,
  costOf,
  decodeWire,
  DEFAULT_MAIN_CAP,
  NATIVE_MINT,
  rentFor,
  solanaVaultAccounts,
  verifySolanaPrepared,
} from "../src/verify/solana.js";
import { MissingSolanaRpcError, SolanaCostAboveCapError, UnexpectedCallCountError, UnexpectedInstructionError, VerificationError } from "../src/errors.js";
import { SOLANA_CHAIN_ID } from "../src/chains.js";
import type { PreparedSolana } from "../src/types.js";
import type { SolanaRpcLike } from "../src/context.js";
import { ataCreate, backingIx, build, computeLimit, computePrice, fakeSolanaRpc, orcaTickArray, randomAddress, strategyOf, tablePlace, vaultIx, type BackingSpec } from "./solana-builders.js";
import { fixture } from "./helpers.js";

const USDC = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const MYRC = address("myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv");
const OWNER = randomAddress();
const CAP = DEFAULT_MAIN_CAP;

/**
 * The backend's own SOL deposit and withdrawal, built by its flows on a mainnet fork. The recording was paid by another
 * account. Only the fee payer was rewritten to the owner, the shape a request from outside the app has.
 */
const wires = fixture<{ action: "deposit" | "withdraw"; owner: string; amount: string; transaction: string }[]>("solana-owner-paid-vault-wires");

describe("the backend's SOL vault transactions, paid by the owner", () => {
  for (const w of wires) {
    const intent = { action: w.action, owner: w.owner, asset: NATIVE_MINT, amount: BigInt(w.amount) };
    it(`${w.action}: accepted for its own amount, mint and owner only`, async () => {
      const cost = await assertSolanaVaultTransaction(w.transaction, intent, CAP);
      expect(cost).toBeGreaterThan(0n);
      await expect(assertSolanaVaultTransaction(w.transaction, { ...intent, amount: intent.amount - 1n }, CAP)).rejects.toBeInstanceOf(UnexpectedInstructionError);
      await expect(assertSolanaVaultTransaction(w.transaction, { ...intent, asset: USDC }, CAP)).rejects.toBeInstanceOf(UnexpectedInstructionError);
      await expect(assertSolanaVaultTransaction(w.transaction, { ...intent, owner: randomAddress() }, CAP)).rejects.toBeInstanceOf(UnexpectedInstructionError);
    });
  }
  it("names the SOL vault the program id derives", async () => {
    const { vault } = await solanaVaultAccounts(NATIVE_MINT);
    expect(decodeWire(wires[0]!.transaction).message.staticAccounts).toContain(vault);
  });
});

describe("vault transactions", () => {
  const deposit = async (amount = 5_000_000n, extra: Parameters<typeof vaultIx>[4] = {}) => build([computeLimit(), computePrice(), await vaultIx("deposit", OWNER, USDC, amount, extra)], OWNER);
  const intent = { action: "deposit" as const, owner: OWNER, asset: USDC, amount: 5_000_000n };

  it("accepts a plain deposit and prices it", async () => {
    const cost = await assertSolanaVaultTransaction(await deposit(), intent, CAP);
    expect(cost).toBe(5_000n + 200n);
  });
  it("refuses another vault, another token account or another owner", async () => {
    await expect(assertSolanaVaultTransaction(await deposit(5_000_000n, { vault: randomAddress() }), intent, CAP)).rejects.toMatchObject({ field: "vault" });
    await expect(assertSolanaVaultTransaction(await deposit(5_000_000n, { userAccount: randomAddress() }), intent, CAP)).rejects.toMatchObject({ field: "userTokenAccount" });
  });
  it("refuses a fee payer other than the owner", async () => {
    const tx = build([await vaultIx("deposit", OWNER, USDC, 5_000_000n)], randomAddress());
    await expect(assertSolanaVaultTransaction(tx, intent, CAP)).rejects.toMatchObject({ field: "feePayer" });
  });
  it("refuses an extra program", async () => {
    const tx = build([await vaultIx("deposit", OWNER, USDC, 5_000_000n), { programAddress: randomAddress(), data: new Uint8Array([1]) }], OWNER);
    await expect(assertSolanaVaultTransaction(tx, intent, CAP)).rejects.toBeInstanceOf(UnexpectedInstructionError);
  });
  it("refuses a create of someone else's token account on a deposit", async () => {
    const tx = build([await ataCreate(OWNER, randomAddress(), USDC), await vaultIx("deposit", OWNER, USDC, 5_000_000n)], OWNER);
    await expect(assertSolanaVaultTransaction(tx, intent, CAP)).rejects.toBeInstanceOf(UnexpectedInstructionError);
  });
  it("accepts a withdrawal that creates the owner's own token account and counts its rent", async () => {
    const tx = build([await ataCreate(OWNER, OWNER, USDC), await vaultIx("withdraw", OWNER, USDC, 7n)], OWNER);
    const cost = await assertSolanaVaultTransaction(tx, { action: "withdraw", owner: OWNER, asset: USDC, amount: 7n }, CAP);
    expect(cost).toBe(5_000n + rentFor(165));
  });
  it("refuses a priority fee above the cap", async () => {
    const tx = build([computeLimit(1_400_000), computePrice(10_000_000_000n), await vaultIx("deposit", OWNER, USDC, 5_000_000n)], OWNER);
    await expect(assertSolanaVaultTransaction(tx, intent, CAP)).rejects.toBeInstanceOf(SolanaCostAboveCapError);
  });
  it("catches any other deposit amount", async () => {
    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }), async (amount) => {
        fc.pre(amount !== intent.amount);
        await expect(assertSolanaVaultTransaction(await deposit(amount), intent, CAP)).rejects.toMatchObject({ field: "amount" });
      }),
      { numRuns: 60 },
    );
  });
});

describe("backing transactions", () => {
  const S1 = randomAddress();
  const S2 = randomAddress();
  const commit = (strategy = S1, index = 0, amounts: [bigint, bigint] = [50_000_000n, 12_000_000n]): BackingSpec => ({ strategy, index, action: "commit", amounts, tickLower: -15200, tickUpper: -13200 });

  it("accepts a commit and an uncommit together and charges the new position's rent", async () => {
    const changes = [commit(), { ...commit(S2, 1, [0n, 0n]), action: "uncommit" as const }];
    const tx = build([computeLimit(), await backingIx(OWNER, changes[0]!), await backingIx(OWNER, changes[1]!)], OWNER);
    const cost = await assertSolanaCommitTransaction(tx, OWNER, changes, CAP, undefined);
    expect(cost).toBe(5_000n + rentFor(144));
  });
  it("refuses a signed approval, another payer, or another position", async () => {
    const c = commit();
    await expect(assertSolanaCommitTransaction(build([await backingIx(OWNER, c, { approval: 1 })], OWNER), OWNER, [c], CAP, undefined)).rejects.toBeInstanceOf(UnexpectedInstructionError);
    await expect(assertSolanaCommitTransaction(build([await backingIx(OWNER, c, { payer: randomAddress() })], OWNER), OWNER, [c], CAP, undefined)).rejects.toBeInstanceOf(UnexpectedInstructionError);
    await expect(assertSolanaCommitTransaction(build([await backingIx(OWNER, c, { backing: randomAddress() })], OWNER), OWNER, [c], CAP, undefined)).rejects.toMatchObject({ field: "position" });
  });
  it("refuses a missing change or one added", async () => {
    const tx = build([await backingIx(OWNER, commit())], OWNER);
    await expect(assertSolanaCommitTransaction(tx, OWNER, [commit(), commit(S2)], CAP, undefined)).rejects.toBeInstanceOf(UnexpectedInstructionError);
    const two = build([await backingIx(OWNER, commit()), await backingIx(OWNER, commit(S2))], OWNER);
    await expect(assertSolanaCommitTransaction(two, OWNER, [commit()], CAP, undefined)).rejects.toBeInstanceOf(UnexpectedInstructionError);
  });
  it("accepts a table place under a read-only co-signer for the position opened here, and nothing else", async () => {
    const c = commit();
    const authority = randomAddress();
    const table = randomAddress();
    const opened = await backingPositionAddress(S1, OWNER, 0);
    const ok = build([await backingIx(OWNER, c), tablePlace(table, authority, OWNER, [opened])], OWNER);
    await expect(assertSolanaCommitTransaction(ok, OWNER, [c], CAP, undefined)).resolves.toBe(10_000n + rentFor(144) + (rentFor(32) - rentFor(0)));
    const other = build([await backingIx(OWNER, c), tablePlace(table, authority, OWNER, [randomAddress()])], OWNER);
    await expect(assertSolanaCommitTransaction(other, OWNER, [c], CAP, undefined)).rejects.toMatchObject({ field: "tablePlace" });
    const paidByOther = build([await backingIx(OWNER, c), tablePlace(table, authority, authority, [opened])], OWNER);
    await expect(assertSolanaCommitTransaction(paidByOther, OWNER, [c], CAP, undefined)).rejects.toBeInstanceOf(UnexpectedInstructionError);
  });
  it("catches any other amount or range, in either side", async () => {
    const c = commit();
    await fc.assert(
      fc.asyncProperty(fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }), fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }), fc.integer({ min: -887272, max: 887272 }), async (a0, a1, tick) => {
        fc.pre(a0 !== c.amounts[0] || a1 !== c.amounts[1] || tick !== c.tickLower);
        const tampered = { ...c, amounts: [a0, a1] as [bigint, bigint], tickLower: tick };
        const tx = build([await backingIx(OWNER, tampered)], OWNER);
        await expect(assertSolanaCommitTransaction(tx, OWNER, [c], CAP, undefined)).rejects.toBeInstanceOf(UnexpectedInstructionError);
      }),
      { numRuns: 60 },
    );
  });
  it("needs your RPC for a message that uses a lookup table", async () => {
    const c = commit();
    const tx = build([await backingIx(OWNER, c)], OWNER);
    const raw = getTransactionDecoder().decode(getBase64Encoder().encode(tx));
    const m = getCompiledTransactionMessageDecoder().decode(raw.messageBytes) as unknown as Record<string, unknown>;
    const withTable = { ...m, addressTableLookups: [{ lookupTableAddress: randomAddress(), writableIndexes: [], readonlyIndexes: [] }] };
    const wire = getBase64Decoder().decode(getTransactionEncoder().encode({ messageBytes: getCompiledTransactionMessageEncoder().encode(withTable as never), signatures: { [OWNER]: null } } as never));
    await expect(assertSolanaCommitTransaction(wire, OWNER, [c], CAP, undefined)).rejects.toBeInstanceOf(MissingSolanaRpcError);
  });
});

describe("setup transactions", () => {
  it("accepts tick arrays for the strategy's own pool, paid by the owner", async () => {
    const pool = randomAddress();
    const strategy = await strategyOf(pool);
    const tx = build([computeLimit(), await orcaTickArray(pool, OWNER), await orcaTickArray(pool, OWNER)], OWNER);
    await expect(assertSolanaSetupTransaction(tx, OWNER, "tick-arrays", [strategy], 1_000_000_000n)).resolves.toBe(5_000n + 2n * 1_920_960n);
    await expect(assertSolanaSetupTransaction(tx, OWNER, "tick-arrays", [randomAddress()], 1_000_000_000n)).rejects.toMatchObject({ field: "pool" });
    await expect(assertSolanaSetupTransaction(tx, OWNER, "pool", [strategy], 1_000_000_000n)).rejects.toBeInstanceOf(UnexpectedInstructionError);
  });
  it("refuses a setup another account pays for", async () => {
    const pool = randomAddress();
    const tx = build([await orcaTickArray(pool, randomAddress())], OWNER);
    await expect(assertSolanaSetupTransaction(tx, OWNER, "tick-arrays", [await strategyOf(pool)], 1_000_000_000n)).rejects.toMatchObject({ field: "payer" });
  });
});

describe("verifySolanaPrepared", () => {
  const S1 = randomAddress();
  const base = (steps: PreparedSolana["steps"], amounts: [string, string] = ["12000000", "50000000"]): PreparedSolana => ({
    kind: "solana",
    version: 1,
    chainId: SOLANA_CHAIN_ID,
    owner: OWNER,
    intent: { action: "commit", chainId: SOLANA_CHAIN_ID, owner: OWNER, pair: [USDC, MYRC], amounts, range: { tickLower: -15200, tickUpper: -13200 }, strategies: [{ strategyId: S1, position: 0 }] },
    steps,
  });
  const expiresAt = new Date(Date.now() + 60_000).toISOString();

  it("expects the amounts in side order, lower mint first", async () => {
    // Pair order is [USDC, MYRC]. MYRC's key sorts first, so the commit carries [50000000, 12000000].
    const tx = build([await backingIx(OWNER, { strategy: S1, index: 0, action: "commit", amounts: [50_000_000n, 12_000_000n], tickLower: -15200, tickUpper: -13200 })], OWNER);
    await expect(verifySolanaPrepared(base([{ role: "main", requestId: "r1", transaction: tx, expiresAt, backings: [{ strategy: S1, index: 0, action: "commit" }] }]), undefined)).resolves.toBeTruthy();
    const wrongOrder = build([await backingIx(OWNER, { strategy: S1, index: 0, action: "commit", amounts: [12_000_000n, 50_000_000n], tickLower: -15200, tickUpper: -13200 })], OWNER);
    await expect(verifySolanaPrepared(base([{ role: "main", requestId: "r1", transaction: wrongOrder, expiresAt, backings: [{ strategy: S1, index: 0, action: "commit" }] }]), undefined)).rejects.toMatchObject({ field: "amount" });
  });
  it("refuses a backing the API added or left out", async () => {
    const tx = build([await backingIx(OWNER, { strategy: S1, index: 0, action: "commit", amounts: [50_000_000n, 12_000_000n], tickLower: -15200, tickUpper: -13200 })], OWNER);
    await expect(verifySolanaPrepared(base([{ role: "main", requestId: "r1", transaction: tx, expiresAt, backings: [{ strategy: randomAddress(), index: 0, action: "commit" }] }]), undefined)).rejects.toBeInstanceOf(UnexpectedInstructionError);
    await expect(verifySolanaPrepared(base([]), undefined)).rejects.toBeInstanceOf(UnexpectedCallCountError);
  });
  it("caps every setup step together, not one at a time", async () => {
    const pool = randomAddress();
    const setupTx = build([await orcaTickArray(pool, OWNER)], OWNER);
    const p = base([]);
    const realStrategy = await strategyOf(pool);
    p.intent = { ...(p.intent as Extract<PreparedSolana["intent"], { action: "commit" }>), strategies: [{ strategyId: realStrategy, position: 0 }] };
    const main = build([await backingIx(OWNER, { strategy: realStrategy, index: 0, action: "commit", amounts: [50_000_000n, 12_000_000n], tickLower: -15200, tickUpper: -13200 })], OWNER);
    const setups = Array.from({ length: 4 }, (_, i) => ({ role: "setup" as const, requestId: `s${i}`, transaction: setupTx, expiresAt, setupStep: "tick-arrays" as const }));
    p.steps = [...setups, { role: "main", requestId: "m", transaction: main, expiresAt, backings: [{ strategy: realStrategy, index: 0, action: "commit" }] }];
    // Each step alone costs about 1.93M lamports, under 7M. Four together cost 7.7M, over it.
    await expect(verifySolanaPrepared(p, undefined, { setup: 8_000_000n })).resolves.toBeTruthy();
    await expect(verifySolanaPrepared(p, undefined, { setup: 7_000_000n })).rejects.toBeInstanceOf(SolanaCostAboveCapError);
  });
  it("refuses a prepared value for another owner", async () => {
    await expect(verifySolanaPrepared({ ...base([]), owner: randomAddress() }, undefined)).rejects.toBeInstanceOf(VerificationError);
  });
});

describe("cost", () => {
  it("adds fee and rent and stops at the cap", () => {
    const m = decodeWire(build([computeLimit()], OWNER)).message;
    expect(costOf(m, [165], 10n ** 9n)).toBe(5_000n + rentFor(165));
    expect(() => costOf(m, [165], 1n)).toThrow(SolanaCostAboveCapError);
  });

  const RENT = "SysvarRent111111111111111111111111111111111";
  const sysvar = (lamports: bigint, years = 1, size = 17) => {
    const bytes = Buffer.alloc(17);
    bytes.writeBigUInt64LE(lamports, 0);
    bytes.writeDoubleLE(years, 8);
    return { [RENT]: { owner: "Sysvar1111111111111111111111111111111111111", data: [bytes.subarray(0, size).toString("base64"), "base64"] as [string, string] } };
  };
  const [d] = wires;
  const deposit = (): PreparedSolana => ({ kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner: d!.owner, intent: { action: "deposit", chainId: SOLANA_CHAIN_ID, asset: NATIVE_MINT, owner: d!.owner, amount: d!.amount }, steps: [{ role: "main", requestId: "r", transaction: d!.transaction, expiresAt: new Date(Date.now() + 60_000).toISOString() }], expiresAt: new Date(Date.now() + 60_000).toISOString() }) as PreparedSolana;
  const bound = async () => (await verifySolanaPrepared(deposit(), undefined)).maxLamports![0]!;

  it("shows what the wallet pays at the rate the RPC gives, whatever its two parts", async () => {
    const most = BigInt(await bound());
    for (const [rent, perByte] of [[sysvar(2_575n), 2_575n], [sysvar(1_287n, 2), 2_574n]] as const) {
      const { lamports, maxLamports, checks } = await verifySolanaPrepared(deposit(), fakeSolanaRpc(rent));
      expect(lamports).toEqual(maxLamports);
      expect(checks.at(-1)).toBe(`costs your wallet at most ${lamports![0]} lamports`);
      const m = decodeWire(d!.transaction).message;
      const fee = costOf(m, [], CAP);
      expect((BigInt(lamports![0]!) - fee) * 6_960n).toBe((most - fee) * perByte);
    }
  });
  const unread: [string, SolanaRpcLike | undefined][] = [
    ["there is no RPC", undefined],
    ["the RPC has no such account", fakeSolanaRpc({})],
    ["the RPC fails", { getMultipleAccounts: () => ({ send: () => Promise.reject(new Error("fetch failed")) }) }],
    ["the rate is zero", fakeSolanaRpc(sysvar(0n))],
    ["the rate is not whole", fakeSolanaRpc(sysvar(3n, 0.5))],
    ["the account is cut short", fakeSolanaRpc(sysvar(2_575n, 1, 9))],
    ["another program owns the account", fakeSolanaRpc({ [RENT]: { ...sysvar(1n)[RENT]!, owner: OWNER } })],
  ];
  it.each(unread)("keeps the upper bound for the cap, and never calls it the cost, when %s", async (_name, rpc) => {
    const { lamports, maxLamports, checks } = await verifySolanaPrepared(deposit(), rpc);
    expect(lamports).toBeUndefined();
    expect(maxLamports).toEqual([await bound()]);
    expect(checks.join()).not.toContain(maxLamports![0]!);
    const e = await verifySolanaPrepared(deposit(), rpc, { main: BigInt(maxLamports![0]!) - 1n }).catch((x: unknown) => x);
    expect(e).toMatchObject({ name: "SolanaCostAboveCapError", upperBound: true });
    expect((e as Error).message).toContain("upper bound");
  });
  it("does not wait long for an RPC that never answers", async () => {
    vi.useFakeTimers();
    try {
      const report = verifySolanaPrepared(deposit(), { getMultipleAccounts: () => ({ send: () => new Promise<never>(() => {}) }) });
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await report).lamports).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it("holds the live cost under the cap, and a rate above the bound too", async () => {
    const { lamports } = await verifySolanaPrepared(deposit(), fakeSolanaRpc(sysvar(2_575n)));
    const e = await verifySolanaPrepared(deposit(), fakeSolanaRpc(sysvar(2_575n)), { main: BigInt(lamports![0]!) - 1n }).catch((x: unknown) => x);
    expect(e).toMatchObject({ name: "SolanaCostAboveCapError", upperBound: false, lamports: BigInt(lamports![0]!) });
    const high = await verifySolanaPrepared(deposit(), fakeSolanaRpc(sysvar(10_000n)), { main: CAP * 100n });
    expect(BigInt(high.lamports![0]!)).toBeGreaterThan(BigInt(await bound()));
  });
});
