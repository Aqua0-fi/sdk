import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { address, generateKeyPairSigner, getBase64Decoder, getBase64Encoder, type Address, type Instruction, type KeyPairSigner } from "@solana/kit";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { SOLANA_ADDRESSES } from "../src/addresses/index.js";
import { SOLANA_CHAIN_ID } from "../src/chains.js";
import { MissingSignerError, MissingSolanaRpcError, RefundNotAvailableError, SolanaCostAboveCapError, SolanaTransactionFailedError, VerificationError } from "../src/errors.js";
import { createAqua0Client } from "../src/index.js";
import { createWalletClient, http } from "viem";
import type { PreparedSolana, PreparedTrade } from "../src/types.js";
import { SPL_TOKEN_PROGRAM } from "../src/verify/solana.js";
import { assertSolanaTradeTransaction } from "../src/verify/solana-trade.js";
import { tradeOrderOf, tradeTypedData } from "../src/verify/trade.js";
import { fakeFetch, fixture, signedBy } from "./helpers.js";
import { ataCreate, build, computeLimit, computePrice, configAccount, CONFIG, fakeSolanaRpc, quoteCheckIx, randomAddress, refundAccounts, tradePaymentIx, transferSolIx } from "./solana-builders.js";

type Case = { response: { tradeId: Hex; orderTypedData: { message: Record<string, unknown> }; expiresAt: string } };
const f = fixture<{ now: number; trader: Hex; recipient: Hex; solanaOwner: string; tokens: Record<string, string>; cases: Record<"solanaToEvm" | "solanaToSolana", Case> }>("trades-built");
/** Anvil's well-known default dev account 1. It holds value only on local dev chains. */
const trader = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const USDC = address(f.tokens.usdcSolana!);
const MYRC = address(f.tokens.myrcSolana!);

function preparedOf(name: "solanaToEvm" | "solanaToSolana", solanaOwner = f.solanaOwner): PreparedTrade {
  const { response: r } = f.cases[name];
  const order = tradeOrderOf(r.orderTypedData.message);
  const toSolana = name === "solanaToSolana";
  return {
    kind: "trade", version: 1, tradeId: r.tradeId, amountIn: order.amount, amountOut: order.payout.minAmount, order, orderSignatureRequired: true, expiresAt: new Date(Number(r.expiresAt) * 1000).toISOString(),
    intent: { action: "trade", srcChainId: SOLANA_CHAIN_ID, dstChainId: toSolana ? SOLANA_CHAIN_ID : 8453, tokenIn: USDC, tokenOut: toSolana ? MYRC : f.tokens.usdcBase!, trader: f.trader, recipient: toSolana ? f.solanaOwner : f.recipient, solanaOwner, maxRefundSeconds: 21_600, tradeType: "exactIn", amountIn: "1000000", minAmountOut: "4000000" },
  };
}
const toEvm = preparedOf("solanaToEvm");
const owner = address(f.solanaOwner);
const other = randomAddress();
let signature: Hex;
beforeAll(async () => {
  signature = await trader.signTypedData(tradeTypedData(toEvm).order as never);
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(f.now * 1000);
});
afterEach(() => vi.useRealTimers());

const plain = async (over = {}, p = toEvm) => [computeLimit(), computePrice(), quoteCheckIx(), await tradePaymentIx(p, signature, over)];
const check = (ixs: Instruction[], p = toEvm, rpc = undefined as ReturnType<typeof fakeSolanaRpc> | undefined, payer: Address = owner) => assertSolanaTradeTransaction(build(ixs, payer), p, signature, undefined, rpc);
const refuse = (ixs: Instruction[], p = toEvm, rpc?: ReturnType<typeof fakeSolanaRpc>, payer?: Address) => expect(check(ixs, p, rpc, payer)).rejects.toBeInstanceOf(VerificationError);
const createFor = async (holder: Address, mint: Address) => ataCreate(owner, holder, mint);

describe("the Solana payment of a trade", () => {
  it("passes as built, with the fee account and the payout account it may create", async () => {
    expect(await check(await plain())).toBeGreaterThan(5_000n);
    const rpc = fakeSolanaRpc({ [CONFIG]: configAccount(other) });
    await check([...(await plain()), await createFor(other, USDC)], toEvm, rpc);
    const toSolana = preparedOf("solanaToSolana");
    await check([...(await plain({}, toSolana)), await createFor(owner, MYRC)], toSolana);
  });
  it("refuses a create for anyone else, twice, early, or with no way to check it", async () => {
    const rpc = fakeSolanaRpc({ [CONFIG]: configAccount(other) });
    await refuse([...(await plain()), await createFor(randomAddress(), USDC)], toEvm, rpc);
    await refuse([...(await plain()), await createFor(other, MYRC)], toEvm, rpc);
    await refuse([...(await plain()), await createFor(other, USDC), await createFor(other, USDC)], toEvm, rpc);
    await refuse([await createFor(other, USDC), ...(await plain())], toEvm, rpc);
    await refuse([...(await plain()), await createFor(other, USDC)], toEvm, fakeSolanaRpc({ [CONFIG]: configAccount() }));
    await expect(check([...(await plain()), await createFor(other, USDC)])).rejects.toBeInstanceOf(MissingSolanaRpcError);
  });
  it("refuses every account replaced one at a time", async () => {
    for (const name of SOLANA_ADDRESSES.instructions.lock_open.accounts) {
      // The program checks the ledger against the asset vault itself.
      if (name === "ledger") continue;
      await refuse(await plain({ accounts: { [name]: other } }));
    }
  });
  it("refuses another payer, extra instructions, no signature check, and a cost above the cap", async () => {
    const ixs = await plain();
    await refuse(ixs, toEvm, undefined, other);
    await refuse([...ixs, transferSolIx(owner, other, 1n)]);
    await refuse([...ixs, computeLimit()]);
    await refuse([ixs[3]!]);
    await refuse([quoteCheckIx(), computeLimit(), ixs[3]!]);
    await refuse([...ixs, quoteCheckIx(), ixs[3]!]);
    await refuse([computeLimit()]);
    await refuse(await plain({ legs: 0 }));
    await refuse(await plain({ legs: 17 }));
    await expect(check([computeLimit(1_400_000), computePrice(1_000_000_000n), ...ixs.slice(2)])).rejects.toBeInstanceOf(SolanaCostAboveCapError);
  });
  it("accepts a changed data byte only in the program's own deadline and the liquidity it names", async () => {
    const ixs = await plain();
    const data = ixs[3]!.data!;
    const accepted: number[] = [];
    for (let i = 0; i < data.length; i++) {
      const bytes = new Uint8Array(data);
      bytes[i]! ^= 1 << i % 8;
      await check([...ixs.slice(0, 3), { ...ixs[3]!, data: bytes }]).then(() => accepted.push(i), (e) => expect(e).toBeInstanceOf(VerificationError));
    }
    const at = 8 + 32 + 32 + 1 + 24;
    const range = (from: number, length: number) => Array.from({ length }, (_, i) => from + i);
    expect(accepted).toEqual([...range(at, 8), ...range(at + 12, 44)]);
  });
});

describe("a trade from Solana, end to end", () => {
  let wallet: KeyPairSigner;
  beforeAll(async () => {
    wallet = await generateKeyPairSigner();
  });
  const base = `/api/swap/trades/${toEvm.tradeId}`;
  const setup = async (submit: Parameters<typeof fakeFetch>[0]) => {
    const mine = preparedOf("solanaToEvm", wallet.address);
    const wire = build([computeLimit(), quoteCheckIx(), await tradePaymentIx(mine, signature)], wallet.address);
    const { fetch, requests } = fakeFetch({
      "POST /api/swap/prepare": { status: 200, body: { ...f.cases.solanaToEvm.response, permitTypedData: null, orderSignatureRequired: true } },
      [`POST ${base}/sign`]: { status: 202, body: { status: "signing" } },
      [`POST ${base}/solana-transaction`]: { status: 200, body: { transaction: wire, feePayer: wallet.address, expiresAt: String(f.now + 60) } },
      ...submit,
    });
    const client = createAqua0Client({ fetch });
    const prepared = await client.prepareSwap({ srcChainId: SOLANA_CHAIN_ID, dstChainId: 8453, tokenIn: USDC, tokenOut: f.tokens.usdcBase!, trader: f.trader, owner: wallet.address, recipient: f.recipient, amountIn: 1_000_000n, minAmountOut: 4_000_000n });
    return { client, prepared, requests };
  };
  const evmWallet = createWalletClient({ account: trader, transport: http("http://127.0.0.1:1") });
  const run = { pollIntervalMs: 1, waitForPayout: false };
  it("signs the order, checks and signs the payment, and submits each once", async () => {
    const { client, prepared, requests } = await setup({ [`POST ${base}/submit`]: { status: 202, body: { status: "signing" } } });
    const seen: string[] = [];
    const result = await signedBy(client, { wallet: evmWallet, solanaWallet: wallet }).execute(prepared, { ...run, onStatus: (s) => void seen.push(s.kind) });
    expect(seen).toEqual(["signing", "signing", "sent"]);
    expect(result).toMatchObject({ kind: "trade", steps: [{ index: 0, id: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/) }] });
    expect(requests.map((r) => r.path)).toEqual(["/api/swap/prepare", `${base}/sign`, `${base}/solana-transaction`, `${base}/submit`]);
    expect(requests[1]!.body).toEqual({ orderSignature: signature });
    expect(requests[2]!.body).toEqual({ selfPay: true });
  });
  it("reads the trade when the submit's answer is lost", async () => {
    const { client, prepared, requests } = await setup({ [`POST ${base}/submit`]: { status: 504, body: { code: "TIMEOUT" } }, [`GET ${base}`]: { status: 200, body: { status: "locked" } } });
    expect((await signedBy(client, { wallet: evmWallet, solanaWallet: wallet }).execute(prepared, run)).trade!.status).toBe("locked");
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(1);
  });
  it("asks for both signers before anything is signed", async () => {
    const { client, prepared, requests } = await setup({});
    await expect(signedBy(client, { wallet: evmWallet }).execute(prepared)).rejects.toBeInstanceOf(MissingSignerError);
    expect(requests).toHaveLength(1);
  });
});

describe("the refund of a trade from Solana", () => {
  let wallet: KeyPairSigner;
  let mine: PreparedTrade;
  beforeAll(async () => {
    wallet = await generateKeyPairSigner();
    mine = preparedOf("solanaToEvm", wallet.address);
  });
  const clientOf = (rpc: ReturnType<typeof fakeSolanaRpc>) => createAqua0Client({ fetch: fakeFetch({}).fetch, solanaRpc: rpc });
  it("is built from the chain, checked, sent once through your RPC and confirmed", async () => {
    const rpc = fakeSolanaRpc(await refundAccounts(mine));
    const client = clientOf(rpc);
    const p = await client.prepareRefund({ prepared: mine });
    const seen: string[] = [];
    const result = await signedBy(client, { solanaWallet: wallet }).execute(p, { pollIntervalMs: 1, onStatus: (s) => void seen.push(s.kind) });
    expect(seen).toEqual(["signing", "sent", "landed"]);
    expect(rpc.sent).toHaveLength(1);
    expect(result.steps[0]!.id).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
  });
  it("takes a lost send answer from the signature's status", async () => {
    const landed = fakeSolanaRpc(await refundAccounts(mine), { sendFails: true });
    const client = clientOf(landed);
    await expect(signedBy(client, { solanaWallet: wallet }).execute(await client.prepareRefund({ prepared: mine }), { pollIntervalMs: 1 })).resolves.toMatchObject({ kind: "solana" });
    const failed = clientOf(fakeSolanaRpc(await refundAccounts(mine), { status: { confirmationStatus: "confirmed", err: { Custom: 1n } } }));
    await expect(signedBy(failed, { solanaWallet: wallet }).execute(await failed.prepareRefund({ prepared: mine }), { pollIntervalMs: 1 })).rejects.toBeInstanceOf(SolanaTransactionFailedError);
  });
  it("says when it is too early, settled or not there", async () => {
    const at = async (state: Parameters<typeof refundAccounts>[1]) => clientOf(fakeSolanaRpc(await refundAccounts(mine, state))).prepareRefund({ prepared: mine });
    await expect(at({ time: BigInt(mine.order.refundAfter) - 1n })).rejects.toMatchObject({ reason: "too-early", refundAfter: Number(mine.order.refundAfter) });
    await expect(at({ state: 2 })).rejects.toMatchObject({ reason: "settled" });
    await expect(clientOf(fakeSolanaRpc({})).prepareRefund({ prepared: mine })).rejects.toBeInstanceOf(RefundNotAvailableError);
    await expect(at({ party: other })).rejects.toBeInstanceOf(VerificationError);
    await expect(at({ side: 2 })).rejects.toBeInstanceOf(VerificationError);
    await expect(at({ id: `0x${"55".repeat(32)}` })).rejects.toBeInstanceOf(VerificationError);
  });
  it("by id, tells a swap that never started from one that ended", async () => {
    const refund = async (status: string, accounts: Parameters<typeof fakeSolanaRpc>[0] = {}) => {
      const { fetch } = fakeFetch({ [`GET /api/swap/trades/${mine.tradeId}`]: { status: 200, body: { status, srcChainId: SOLANA_CHAIN_ID, tokenIn: USDC } } });
      return createAqua0Client({ fetch, solanaRpc: fakeSolanaRpc(accounts) }).prepareRefund({ tradeId: mine.tradeId, owner: wallet.address });
    };
    for (const status of ["signing", "expired", "moving"]) await expect(refund(status), status).rejects.toMatchObject({ reason: "not-found" });
    for (const status of ["paid", "refunded"]) await expect(refund(status), status).rejects.toMatchObject({ reason: "settled" });
    await expect(refund("moving", await refundAccounts(mine))).resolves.toMatchObject({ kind: "solana" });
  });
  it("is expired only when the chain answers that it has no such transaction", async () => {
    const outcome = async (answer: () => Promise<{ value: unknown[] }>) => {
      const rpc = { ...fakeSolanaRpc(await refundAccounts(mine)), getSignatureStatuses: () => ({ send: () => (vi.setSystemTime(Date.now() + 130_000), answer()) }) } as never;
      const client = clientOf(rpc);
      return signedBy(client, { solanaWallet: wallet }).execute(await client.prepareRefund({ prepared: mine }), { pollIntervalMs: 1 }).catch((e: unknown) => e);
    };
    expect(await outcome(async () => ({ value: [null] }))).toMatchObject({ name: "SolanaTransactionFailedError", status: "expired" });
    const unknown = { name: "ExecutionError", outcomeUnknown: true, sent: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/) };
    expect(await outcome(() => Promise.reject(new Error("rpc down")))).toMatchObject(unknown);
    expect(await outcome(async () => ({ value: [{ confirmationStatus: "processed", err: null }] }))).toMatchObject(unknown);
  });
  it("refuses a changed byte anywhere but the blockhash and the account flags", async () => {
    const client = clientOf(fakeSolanaRpc(await refundAccounts(mine)));
    const p = (await client.prepareRefund({ prepared: mine })) as PreparedSolana;
    const wire = new Uint8Array(getBase64Encoder().encode(p.steps[0]!.transaction));
    const blockhashAt = 70 + 32 * wire[69]!;
    const accepted: number[] = [];
    for (let i = 65; i < wire.length; i++) {
      const bytes = wire.slice();
      bytes[i]! ^= 1 << i % 8;
      const transaction = getBase64Decoder().decode(bytes);
      await client.verify({ ...p, steps: [{ ...p.steps[0]!, transaction }] }).then(() => accepted.push(i), (e) => expect(e).toBeInstanceOf(VerificationError));
    }
    expect(accepted.filter((i) => i < blockhashAt || i >= blockhashAt + 32)).toEqual([67, 68]);
    expect(p.steps).toHaveLength(1);
    expect(SPL_TOKEN_PROGRAM).toBeTruthy();
  });
});
