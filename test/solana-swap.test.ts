import { describe, expect, it } from "vitest";
import { address, getBase64Decoder, getAddressEncoder, getBase64Encoder, type Instruction } from "@solana/kit";
import { SOLANA_ADDRESSES } from "../src/addresses/index.js";
import { SOLANA_CHAIN_ID } from "../src/chains.js";
import { InvalidInputError, SolanaCostAboveCapError, UnexpectedCallCountError, VerificationError } from "../src/errors.js";
import { createAqua0Client } from "../src/index.js";
import type { PreparedSolana, SwapIntent } from "../src/types.js";
import { associatedTokenAccount, SPL_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, verifySolanaPrepared } from "../src/verify/solana.js";
import { FILLER, ataCreate, build, closeIx, computeLimit, computePrice, fakeSolanaRpc, fillIx, quoteCheckIx, randomAddress, strategyOf, syncNativeIx, transferSolIx, type FillSpec } from "./solana-builders.js";
import { generateKeyPairSigner } from "@solana/kit";
import { fakeFetch, signedBy } from "./helpers.js";

const USDC = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const MYRC = address("myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv");
const SOL = address("So11111111111111111111111111111111111111112");
const key = (a: string) => getAddressEncoder().encode(address(a));
const owner = randomAddress();
const other = randomAddress();
const pool = randomAddress();
const strategy = await strategyOf(pool);
const spec: FillSpec = { owner, mintIn: USDC, mintOut: MYRC, pool, amountIn: 1_000_000n, minAmountOut: 4_000_000n };

const intent = (over: Partial<Record<string, unknown>> = {}): SwapIntent =>
  ({ action: "swap", chainId: SOLANA_CHAIN_ID, owner, tokenIn: USDC, tokenOut: MYRC, recipient: owner, route: { venue: "orca", poolId: pool, strategyId: strategy }, tradeType: "exactIn", amountIn: "1000000", minAmountOut: "4000000", ...over }) as SwapIntent;
const prepared = (transaction: string, i = intent()): PreparedSolana => ({ kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner: i.owner, intent: i, steps: [{ role: "main", requestId: "r", transaction, expiresAt: "2999-01-01T00:00:00.000Z" }] });
const check = (ixs: Instruction[], i = intent(), payer = owner) => verifySolanaPrepared(prepared(build(ixs, payer), i), undefined);
const refuse = (ixs: Instruction[], i = intent(), payer = owner) => expect(check(ixs, i, payer)).rejects.toBeInstanceOf(VerificationError);
const plain = async (over: Partial<FillSpec> = {}) => [computeLimit(), computePrice(), await ataCreate(owner, owner, MYRC), quoteCheckIx(), await fillIx({ ...spec, ...over })];

describe("a Solana swap passes as the API builds it", () => {
  it("on Orca and Raydium, exact input with and without the mode byte, and exact output", async () => {
    const report = await check(await plain());
    expect(report.checks.join("\n")).toContain("pays exactly 1000000");
    await check(await plain({ venue: "swap_raydium" }));
    await check(await plain({ exactOut: null }));
    // A tighter floor than the one asked for is fine.
    await check(await plain({ minAmountOut: 4_000_001n }));
    const out = intent({ tradeType: "exactOut", amountIn: undefined, minAmountOut: undefined, amountOut: "4000000", maxAmountIn: "1000000" });
    await check(await plain({ exactOut: true }), out);
    await check(await plain({ exactOut: true, amountIn: 999_999n }), out);
    await refuse(await plain({ exactOut: true, amountIn: 1_000_001n }), out);
    await refuse(await plain({ exactOut: true, minAmountOut: 4_000_001n }), out);
    await refuse(await plain({ exactOut: false }), out);
    await refuse(await plain({ exactOut: true }));
  });
  it("selling and buying SOL, with the wrap and the close", async () => {
    const wsol = await associatedTokenAccount(owner, SPL_TOKEN_PROGRAM, SOL);
    const wrap = async (lamports: bigint, to = wsol) => [await ataCreate(owner, owner, SOL), transferSolIx(owner, to, lamports), syncNativeIx(wsol)];
    const sell = intent({ tokenIn: SOL, tokenOut: USDC });
    const fill = [quoteCheckIx(), await fillIx({ ...spec, mintIn: SOL, mintOut: USDC })];
    await check([...(await wrap(1_000_000n)), ...fill, closeIx(wsol, owner, owner)], sell);
    // Rent sent ahead of the create, as well as the amount.
    await check([transferSolIx(owner, wsol, 1_000_000n + 2_039_280n), await ataCreate(owner, owner, SOL), ...fill, closeIx(wsol, owner, owner)], sell);
    await refuse([...(await wrap(1_000_001n)), ...fill], sell);
    await refuse([...(await wrap(1_000_000n, other)), ...fill], sell);
    await refuse([await ataCreate(owner, owner, SOL), transferSolIx(owner, wsol, 1_000_000n), ...fill], sell);
    await refuse([...(await wrap(1_000_000n)), transferSolIx(owner, wsol, 1n), syncNativeIx(wsol), ...fill], sell);
    await refuse([transferSolIx(owner, wsol, 1_000_000n + 2_039_281n), await ataCreate(owner, owner, SOL), ...fill], sell);
    await refuse([...(await wrap(1_000_000n)), ...fill, closeIx(wsol, other, owner)], sell);
    const buy = intent({ tokenOut: SOL });
    const fillBuy = [quoteCheckIx(), await fillIx({ ...spec, mintOut: SOL })];
    await check([await ataCreate(owner, owner, SOL), ...fillBuy, closeIx(wsol, owner, owner)], buy);
    await refuse([await ataCreate(owner, owner, SOL), transferSolIx(owner, wsol, 5n), syncNativeIx(wsol), ...fillBuy], buy);
    // A token swap closes nothing.
    await refuse([...(await plain()), closeIx(await associatedTokenAccount(owner, SPL_TOKEN_PROGRAM, MYRC), owner, owner)]);
  });
  it("counts rent sent ahead of a wrapped SOL account once, and any part above the live rent as cost", async () => {
    const wsol = await associatedTokenAccount(owner, SPL_TOKEN_PROGRAM, SOL);
    const bytes = Buffer.alloc(17);
    bytes.writeBigUInt64LE(2_575n, 0);
    bytes.writeDoubleLE(1, 8);
    const rpc = fakeSolanaRpc({ SysvarRent111111111111111111111111111111111: { owner: "Sysvar1111111111111111111111111111111111111", data: [bytes.toString("base64"), "base64"] } });
    const cost = async (ahead: bigint) => {
      const ixs = [transferSolIx(owner, wsol, 1_000_000n + ahead), await ataCreate(owner, owner, SOL), quoteCheckIx(), await fillIx({ ...spec, mintIn: SOL, mintOut: USDC }), closeIx(wsol, owner, owner)];
      return BigInt((await verifySolanaPrepared(prepared(build(ixs, owner), intent({ tokenIn: SOL, tokenOut: USDC })), rpc)).lamports![0]!);
    };
    const rent = 293n * 2_575n;
    const least = await cost(rent);
    expect(least).toBe(await cost(0n));
    expect((await cost(2_039_280n)) - least).toBe(2_039_280n - rent);
    await expect(cost(2_039_281n)).rejects.toBeInstanceOf(VerificationError);
  });
  it("paying out a Token-2022 token", async () => {
    await check([await ataCreate(owner, owner, MYRC, TOKEN_2022_PROGRAM), quoteCheckIx(), await fillIx({ ...spec, tokenProgramOut: TOKEN_2022_PROGRAM })]);
  });
});

describe("what the swap check refuses", () => {
  it("every request field that differs", async () => {
    const ixs = await plain();
    for (const over of [{ amountIn: "999999" }, { amountIn: "1000001" }, { minAmountOut: "4000001" }, { tokenIn: MYRC, tokenOut: USDC }, { tokenOut: SOL }, { route: { venue: "orca", poolId: other, strategyId: strategy } }, { route: { venue: "orca", poolId: pool, strategyId: other } }]) {
      await refuse(ixs, intent(over));
    }
    await refuse(ixs, intent({ owner: other, recipient: other }));
    await expect(check(ixs, intent({ recipient: other }))).rejects.toBeInstanceOf(InvalidInputError);
  });
  it("every account it relies on, replaced one at a time", async () => {
    const names = ["trader_ta_in", "trader_ta_out", "vault_in", "vault_out", "vault_ta_in", "vault_ta_out", "mint_in", "mint_out", "token_program_in", "token_program_out", "strategy", "pool", "config", "instructions", "event_authority", "program"];
    for (const name of names) await refuse(await plain({ accounts: { [name]: other } }));
    // Another trader or funder also becomes a second signer.
    for (const name of ["trader", "funder"]) await refuse(await plain({ accounts: { [name]: other } }));
  });
  it("another fee payer, the wrong direction, no liquidity, and a missing or displaced quote check", async () => {
    await refuse(await plain(), intent(), other);
    await refuse(await plain({ direction: (await fillIx(spec)).data![8]! ^ 1 }));
    await refuse(await plain({ backers: 0 }));
    const fill = await fillIx(spec);
    await refuse([fill]);
    await refuse([quoteCheckIx(), computeLimit(), fill]);
    await refuse([quoteCheckIx(), { ...fill, data: new Uint8Array([...fill.data!, 0]) }]);
  });
  it("any extra instruction", async () => {
    const fill = await fillIx(spec);
    await refuse([transferSolIx(owner, other, 1n), quoteCheckIx(), fill]);
    await refuse([fill, quoteCheckIx(), fill]);
    await refuse([await ataCreate(owner, other, MYRC), quoteCheckIx(), fill]);
    await refuse([quoteCheckIx(), fill, transferSolIx(owner, other, 1n)]);
    await refuse([syncNativeIx(other), quoteCheckIx(), fill]);
    await refuse([await ataCreate(owner, owner, MYRC), computeLimit(), quoteCheckIx(), fill]);
  });
  it("a priority fee above the cap, and more than one transaction", async () => {
    const ixs = [computeLimit(1_400_000), computePrice(1_000_000_000n), quoteCheckIx(), await fillIx(spec)];
    await expect(check(ixs)).rejects.toBeInstanceOf(SolanaCostAboveCapError);
    const p = prepared(build(await plain(), owner));
    await expect(verifySolanaPrepared({ ...p, steps: [p.steps[0]!, p.steps[0]!] }, undefined)).rejects.toBeInstanceOf(UnexpectedCallCountError);
  });
  it("accepts a changed byte only in the parts the program checks itself", async () => {
    const ixs = await plain();
    const wire = new Uint8Array(getBase64Encoder().encode(build(ixs, owner)));
    const find = (needle: ArrayLike<number>) => {
      const at = Buffer.from(wire).indexOf(Buffer.from(needle as Uint8Array));
      expect(at).toBeGreaterThan(0);
      return at;
    };
    const fillAt = find(ixs[4]!.data!);
    const quoteAt = find(ixs[3]!.data!);
    const limitAt = find(ixs[0]!.data!);
    const priceAt = find(ixs[1]!.data!);
    const fillerAt = find(key(FILLER));
    const within = (i: number, at: number, length: number) => i >= at && i < at + length;
    const allowed = (i: number): string | undefined => {
      if (within(i, 1, 64)) return "the empty signature slot";
      if (within(i, fillerAt, 32)) return "accounts the program derives or checks itself";
      if (within(i, quoteAt, ixs[3]!.data!.length)) return "the signed quote message";
      if (within(i, fillAt + 8 + 9, 8)) return "a higher floor";
      if (within(i, fillAt + 8 + 17, 75)) return "price limit, ticks, liquidity, nonce, deadline and backer count, all inside the signed quote";
      if (within(i, limitAt + 1, 4) || within(i, priceAt + 1, 8)) return "a compute budget under the cost cap";
      return undefined;
    };
    const open: number[] = [];
    for (let i = 0; i < wire.length; i++) {
      const bytes = wire.slice();
      bytes[i]! ^= 1 << i % 8;
      const ok = await verifySolanaPrepared(prepared(getBase64Decoder().decode(bytes)), undefined).then(() => true, () => false);
      if (ok && !allowed(i)) open.push(i);
    }
    // What is left is the blockhash, two header counts, and which account fills a role only the program checks.
    const blockhashAt = 70 + 32 * wire[69]!;
    const names = SOLANA_ADDRESSES.instructions.swap_orca.accounts;
    const rolesAt = fillAt - 1 - names.length;
    const rest = open.filter((i) => !within(i, blockhashAt, 32) && i !== 67 && i !== 68).map((i) => names[i - rolesAt] ?? `byte ${i}`);
    const read = ["trader", "funder", "pool", "strategy", "mint_in", "mint_out", "vault_in", "vault_out", "vault_ta_in", "vault_ta_out", "trader_ta_in", "trader_ta_out", "token_program_in", "token_program_out", "config", "instructions", "event_authority", "program"];
    expect(rest.filter((name) => read.includes(name) || name.startsWith("byte"))).toEqual([]);
  });
});

describe("prepareSwap on Solana", () => {
  it("prepares, signs, submits to the swap path and reads the status", async () => {
    const signer = await generateKeyPairSigner();
    const me = signer.address;
    const wire = build([await ataCreate(me, me, MYRC), quoteCheckIx(), await fillIx({ ...spec, owner: me })], me);
    const { fetch, requests } = fakeFetch({
      "POST /api/swap/prepare": { status: 200, body: { requestId: "req-1", transaction: { data: wire, expiresAt: "2999-01-01T00:00:00.000Z" } } },
      "POST /api/solana/swaps/transactions/req-1/submit": { status: 200, body: { status: "submitted" } },
      "GET /api/solana/vaults/transactions/req-1": { status: 200, body: { status: "confirmed", signature: "sig" } },
    });
    const client = createAqua0Client({ fetch });
    const seen: string[] = [];
    const p = await client.prepareSwap({ srcChainId: SOLANA_CHAIN_ID, dstChainId: SOLANA_CHAIN_ID, owner: me, tokenIn: USDC, tokenOut: MYRC, amountIn: 1_000_000n, minAmountOut: 4_000_000n, route: { venue: "orca", poolId: pool, strategyId: strategy } });
    expect(requests[0]!.body).toMatchObject({ payer: "owner", recipient: me, amountIn: "1000000", minAmountOut: "4000000" });
    const result = await signedBy(client, { solanaWallet: signer }).execute(p, { pollIntervalMs: 1, onStatus: (s) => void seen.push(s.kind === "signing" ? s.description : s.kind) });
    expect(seen).toEqual(["Swap", "sent", "landed"]);
    expect(result.steps).toEqual([{ chainId: SOLANA_CHAIN_ID, index: 0, id: "sig", requestId: "req-1" }]);
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(1);
  });
});
