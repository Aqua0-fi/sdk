// Opening a market and creating a vault, on an EVM chain and on Solana. Solana answers are recorded from the live API.
import { describe, expect, it } from "vitest";
import { address, generateKeyPairSigner, getAddressEncoder, getBase64Decoder, getBase64Encoder, getU64Encoder, type Address } from "@solana/kit";
import { encodeFunctionData, type Hex } from "viem";
import {
  createAqua0Client, InvalidApiResponseError, InvalidInputError, MarketNotOpenedError, NetworkFeeAboveMaxError, NoSwapRouteError, PartialExecutionError, SOLANA_CHAIN_ID, SolanaCostAboveCapError, UnexpectedInstructionError, VerificationError, verify,
  type Aqua0ClientOptions, type EvmSigner, type PreparedEvm, type PreparedRequest, type SolanaPoolChoice,
} from "../src/index.js";
import { getEvmChainAddresses } from "../src/addresses/index.js";
import { ERC20_APPROVE_ABI, VAULT_FACTORY_CREATE_VAULT_ABI } from "../src/verify/abis.js";
import { evmMarketId } from "../src/verify/market-id.js";
import { assertSolanaCreateVaultTransaction, poolStartPrice, solanaMarketOf } from "../src/verify/solana.js";
import { fakeFetch, fixture, type FakeRoute } from "./helpers.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const EURC = "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42";
const OWNER = "0x1111111111111111111111111111111111111111" as Hex;
const PAYEE = "0x2222222222222222222222222222222222222222" as Hex;
const HASH = `0x${"ab".repeat(32)}` as Hex;
const V4_ID = "27627000038250431941941019583222790167883148766397542947010879197845912111709";
const AQUA_ID = "67224805084803090897884675021267510944733088949117661817113995358792534455702";
const QUOTE = "GET /api/vaults/markets/open-quote";
const OPEN = "POST /api/vaults/markets/open";
const ok = (body: unknown, status = 200): FakeRoute => ({ status, body });
const refused = (status: number, code: string, details?: object): FakeRoute => ({ status, body: { code, message: code, details } });

const v4 = { chainId: 8453, venue: "v4" as const, pair: [USDC, EURC] as [string, string], fee: 3000 };
const free = { chainId: 8453, venue: "v4", strategyId: V4_ID, nativeSymbol: "ETH", open: false, payer: "aqua0", costWei: "9", amountWei: "0", payment: null };
const paid = { ...free, payer: "requester", amountWei: "1000", payment: { to: PAYEE, value: "1000" } };

function client(routes: Parameters<typeof fakeFetch>[0], signer: Partial<EvmSigner> = {}, options: Partial<Aqua0ClientOptions> = {}) {
  const sent: { to: Hex; data: Hex; value: bigint }[] = [];
  const wallet: EvmSigner = {
    kind: "evm", getAddress: async () => OWNER, getChainId: async (c) => c, waitForReceipt: async () => "success",
    sendTransaction: async (_c, tx) => (sent.push(tx), HASH), ...signer,
  };
  const { fetch, requests } = fakeFetch(routes);
  return { aqua0: createAqua0Client({ wallet, fetch, retry: { maxAttempts: 1 }, ...options }), sent, requests };
}

describe("an EVM market's id", () => {
  it("matches the ids the live API answers", () => {
    const at = (chainId: number, pair: [string, string], fee: number) => evmMarketId({ chainId, venue: "v4", pair, fee, range: null });
    expect(at(8453, [USDC, EURC], 100)).toBe("80016979243782248153252441594294883769098474399100067395431196020618519289262");
    expect(at(8453, [EURC, USDC], 500)).toBe("20968713872761111745735483391259480445209387927773960446368251418259389806406");
    expect(at(8453, [USDC, EURC], 10000)).toBe("46068170607860001394740222411736557647516178459446740798073681886630066420637");
    expect(at(5042, ["0x3600000000000000000000000000000000000000", "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1"], 500)).toBe("40617790588731701676672000340032525028217445865318900085945931609135123763298");
    const aqua = (pair: [string, string], fee: number, tickLower: number, tickUpper: number) => evmMarketId({ chainId: 8453, venue: "aqua", pair, fee, range: { tickLower, tickUpper } });
    expect(aqua([USDC, EURC], 700, -2000, 2000)).toBe(AQUA_ID);
    expect(aqua([USDC, "0xb755506531786c8ac63b756bab1ac387bacb0c04"], 100, 304928, 305328)).toBe("14662690839638089259493604835680304759370256132299082929745322455311725607015");
  });
});

describe("opening an EVM market", () => {
  it("takes no payment when none is asked, and names the strategy to commit to", async () => {
    const { aqua0, sent, requests } = client({ [QUOTE]: ok(free), [OPEN]: ok({ strategyId: V4_ID, created: true }, 201) });
    const prepared = await aqua0.prepareOpenMarket(v4);
    expect(prepared).toMatchObject({ kind: "request", strategyId: V4_ID, open: false });
    expect(prepared.payment).toBeUndefined();
    expect(await aqua0.execute(prepared)).toEqual({ kind: "request", status: "completed", steps: [], market: { strategyId: V4_ID, created: true } });
    expect(sent).toHaveLength(0);
    expect(requests.at(-1)!.body).toEqual({ chainId: 8453, venue: "v4", tokenA: USDC, tokenB: EURC, fee: 3000, payer: OWNER });
  });
  it("sends nothing for a market that is already open", async () => {
    const { aqua0, requests } = client({ [QUOTE]: ok({ ...free, open: true }) });
    expect((await aqua0.execute(await aqua0.prepareOpenMarket(v4))).market).toEqual({ strategyId: V4_ID, created: false });
    expect(requests).toHaveLength(1);
  });
  it("sends the range on 1inch Aqua, where it is part of the market", async () => {
    const { aqua0, requests } = client({ [QUOTE]: ok({ ...free, venue: "aqua", strategyId: AQUA_ID }) });
    await expect(aqua0.prepareOpenMarket({ ...v4, venue: "aqua", fee: 700, range: { tickLower: -2000, tickUpper: 2000 } })).resolves.toMatchObject({ strategyId: AQUA_ID });
    expect(requests[0]!.path).toContain("tickLower=-2000&tickUpper=2000");
  });
  it("refuses another market than the one you asked for", async () => {
    const other = client({ [QUOTE]: ok({ ...free, strategyId: AQUA_ID }) });
    await expect(other.aqua0.prepareOpenMarket(v4)).rejects.toBeInstanceOf(VerificationError);
    const { aqua0 } = client({ [QUOTE]: ok(free) });
    const prepared = await aqua0.prepareOpenMarket(v4);
    await expect(verify({ ...prepared, strategyId: AQUA_ID })).rejects.toMatchObject({ field: "strategyId" });
  });
  it("refuses input no market could have, before asking the API", async () => {
    const { aqua0, requests } = client({});
    const bad = [
      { ...v4, fee: 700 }, { ...v4, range: { tickLower: -10, tickUpper: 10 } }, { ...v4, pair: [USDC, USDC.toLowerCase()] as [string, string] },
      { ...v4, venue: "aqua" as const, fee: 700 }, { ...v4, venue: "aqua" as const, fee: 750, range: { tickLower: -10, tickUpper: 10 } },
      { ...v4, launchPriceUsd: 0 }, { ...v4, payments: ["0x12" as Hex] },
    ];
    for (const input of bad) await expect(aqua0.prepareOpenMarket(input)).rejects.toBeInstanceOf(InvalidInputError);
    expect(requests).toHaveLength(0);
  });
});

describe("paying the network fee of an open", () => {
  it("is refused unless you allow it, up to the most you set", async () => {
    const { aqua0 } = client({ [QUOTE]: ok(paid) });
    await expect(aqua0.prepareOpenMarket(v4)).rejects.toMatchObject({ name: "NetworkFeeAboveMaxError", amount: "1000", maxNetworkFee: "0" });
    await expect(aqua0.prepareOpenMarket({ ...v4, maxNetworkFee: 999n })).rejects.toBeInstanceOf(NetworkFeeAboveMaxError);
    const prepared = await aqua0.prepareOpenMarket({ ...v4, maxNetworkFee: 1000n });
    expect(prepared.payment).toEqual({ to: PAYEE, value: "1000" });
    await expect(verify({ ...prepared, payment: { to: PAYEE, value: "1001" } })).rejects.toMatchObject({ field: "payment.value" });
    await expect(verify({ ...prepared, payment: { to: "0x0000000000000000000000000000000000000000", value: "1" } })).rejects.toMatchObject({ field: "payment.to" });
  });
  it("sends nothing when a prepared value was changed", async () => {
    const { aqua0, sent, requests } = client({ [QUOTE]: ok(paid) });
    const prepared = await aqua0.prepareOpenMarket({ ...v4, maxNetworkFee: 1000n });
    const changed = [{ payment: { to: PAYEE, value: "1001" } }, { payment: { to: "0x0000000000000000000000000000000000000000" as Hex, value: "1" } }, { strategyId: AQUA_ID }, { chainId: 10 }, { expiresAt: undefined }, { expiresAt: "not a date" }];
    for (const change of changed) await expect(aqua0.execute({ ...prepared, ...change })).rejects.toBeInstanceOf(VerificationError);
    expect(sent).toHaveLength(0);
    expect(requests).toHaveLength(1);
  });
  it("sends the exact amount with no data, then opens with its hash", async () => {
    const { aqua0, sent, requests } = client({ [QUOTE]: ok(paid), [OPEN]: ok({ strategyId: V4_ID, created: true }, 201) });
    const seen: string[] = [];
    const result = await aqua0.execute(await aqua0.prepareOpenMarket({ ...v4, maxNetworkFee: 5000n }), { onStatus: (s) => void seen.push("description" in s ? `${s.kind}: ${s.description}` : s.kind) });
    expect(seen).toEqual(["signing: Pay the network fee", "sent", "landed", "waiting: Opening the market"]);
    expect(sent).toEqual([{ to: PAYEE, data: "0x", value: 1000n }]);
    expect(requests.at(-1)!.body).toMatchObject({ payer: OWNER, payments: [HASH] });
    expect(result).toMatchObject({ steps: [{ index: 0, id: HASH }], market: { created: true } });
  });
  it("never loses a payment when the open fails, and does not pay again with it", async () => {
    const { aqua0, sent } = client({ [QUOTE]: ok(paid), [OPEN]: [refused(503, "PRICE_UNAVAILABLE"), ok({ strategyId: V4_ID, created: true }, 201)] }, {}, { timeoutMs: 1_000 });
    const prepared = await aqua0.prepareOpenMarket({ ...v4, maxNetworkFee: 5000n });
    // A 503 may hide an open that went through, so the state is read. Abort that wait here.
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    const error = await aqua0.execute(prepared, { signal: stop.signal, pollIntervalMs: 5 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MarketNotOpenedError);
    expect((error as MarketNotOpenedError).payments).toEqual([HASH]);
    const again = await aqua0.prepareOpenMarket({ ...v4, payments: [HASH] });
    expect(again.payment).toBeUndefined();
    await aqua0.execute(again);
    expect(sent).toHaveLength(1);
  });
  it("keeps the hash of a payment whose receipt could not be read", async () => {
    const { aqua0 } = client({ [QUOTE]: ok(paid) }, { waitForReceipt: async () => Promise.reject(new Error("rpc down")) });
    await expect(aqua0.execute(await aqua0.prepareOpenMarket({ ...v4, maxNetworkFee: 5000n }))).rejects.toMatchObject({ name: "MarketNotOpenedError", payments: [HASH] });
  });
  it("reports a refusal at once, with nothing paid", async () => {
    const { aqua0, requests } = client({ [QUOTE]: ok(free), [OPEN]: refused(402, "PAYMENT_REQUIRED") });
    await expect(aqua0.execute(await aqua0.prepareOpenMarket(v4))).rejects.toMatchObject({ name: "MarketNotOpenedError", payments: [], cause: { code: "PAYMENT_REQUIRED" } });
    expect(requests).toHaveLength(2);
  });
  it("finds an open whose answer was lost, without sending it twice", async () => {
    const { aqua0, requests } = client({ [QUOTE]: [ok(free), ok(free), ok({ ...free, open: true })], [OPEN]: refused(504, "TIMEOUT") });
    expect((await aqua0.execute(await aqua0.prepareOpenMarket(v4), { pollIntervalMs: 1 })).market).toEqual({ strategyId: V4_ID, created: true });
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });
  it("does not send a payment after its time", async () => {
    const { aqua0, sent } = client({ [QUOTE]: ok(paid) });
    const prepared: PreparedRequest = { ...(await aqua0.prepareOpenMarket({ ...v4, maxNetworkFee: 5000n })), expiresAt: new Date(Date.now() - 1).toISOString() };
    await expect(aqua0.execute(prepared)).rejects.toMatchObject({ name: "PreparedExpiredError" });
    expect(sent).toHaveLength(0);
  });
});

describe("creating an EVM asset vault", () => {
  const CREATE = "POST /api/vaults/create";
  const factory = getEvmChainAddresses(8453).vaultFactory as Hex;
  const createVault = (token: string, name = "EURC") => encodeFunctionData({ abi: VAULT_FACTORY_CREATE_VAULT_ABI, functionName: "createVault", args: [token as Hex, name] });
  const asked = (call: object = {}) => ok({ status: "prepared", chainId: 8453, token: EURC, assetId: "EURC", call: { to: factory, data: createVault(EURC), value: "0", description: "Create the vault", ...call } });
  const vault = { chainId: 8453, asset: EURC };
  const created = ok({ status: "created", txHash: HASH }, 201);

  it("sends the call from your wallet, then waits until the API lists the vault", async () => {
    const { aqua0, sent, requests } = client({ [CREATE]: [asked(), refused(409, "VAULT_CREATE_PENDING"), created] });
    const prepared = await aqua0.prepareCreateVault(vault);
    expect(prepared).toMatchObject({ kind: "evm", sender: OWNER, intent: { action: "create-vault", owner: OWNER, asset: EURC } });
    expect(sent).toHaveLength(0);
    const seen: string[] = [];
    const result = await aqua0.execute(prepared, { pollIntervalMs: 1, onStatus: (s) => void seen.push("description" in s ? `${s.kind}: ${s.description}` : s.kind) });
    expect(seen).toEqual(["signing: Create the vault", "sent", "landed", "waiting: Listing the vault"]);
    expect(sent).toEqual([{ to: factory, data: createVault(EURC), value: 0n }]);
    expect(requests.map((r) => r.body)).toEqual([{ chainId: 8453, token: EURC }, ...Array(2).fill({ chainId: 8453, token: EURC, txHash: HASH })]);
    expect(result).toMatchObject({ kind: "evm", steps: [{ id: HASH }], vault: { asset: EURC, transaction: HASH } });
  });
  it("refuses another contract, another token, another call, native value and a second call", async () => {
    const other = "0x000000000000000000000000000000000000bEEF" as Hex;
    const approve = encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: "approve", args: [other, 1n] });
    for (const call of [{ to: other }, { data: createVault(USDC) }, { data: approve }, { data: `${createVault(EURC)}00` }, { value: "1" }]) {
      const { aqua0, sent } = client({ [CREATE]: asked(call) });
      await expect(aqua0.prepareCreateVault(vault)).rejects.toBeInstanceOf(VerificationError);
      expect(sent).toHaveLength(0);
    }
    const { aqua0 } = client({ [CREATE]: asked() });
    const prepared = (await aqua0.prepareCreateVault(vault)) as PreparedEvm;
    await expect(aqua0.execute({ ...prepared, steps: [...prepared.steps, ...prepared.steps] })).rejects.toBeInstanceOf(VerificationError);
  });
  it("refuses an answer with no call to sign", async () => {
    await expect(client({ [CREATE]: created }).aqua0.prepareCreateVault(vault)).rejects.toBeInstanceOf(InvalidApiResponseError);
  });
  it("keeps the transaction when the API does not confirm the vault", async () => {
    const { aqua0, sent } = client({ [CREATE]: [asked(), refused(404, "NOT_FOUND")] });
    await expect(aqua0.execute(await aqua0.prepareCreateVault(vault), { pollIntervalMs: 1 })).rejects.toMatchObject({ name: "PartialExecutionError", completed: [{ id: HASH }] });
    expect(sent).toHaveLength(1);
  });
  it("asks for no confirmation when the transaction reverts", async () => {
    const { aqua0, requests } = client({ [CREATE]: asked() }, { waitForReceipt: async () => "reverted" });
    await expect(aqua0.execute(await aqua0.prepareCreateVault(vault))).rejects.toMatchObject({ name: "TransactionRevertedError" });
    expect(requests).toHaveLength(1);
  });
});

interface Setup {
  body: { venue: "orca" | "raydium"; tokenA: string; tokenB: string; config: string; tickSpacing: number; feeTierIndex?: number; tickLower: number; tickUpper: number };
  data: { pool: string; strategy: string; ready: boolean; transactions: { requestId: string; transaction: string; expiresAt: string; step: string }[] };
}
const f = fixture<{ owner: Address; orca: Setup; raydium: Setup; existing: Setup; vault: { body: { token: string }; data: { requestId: string; transaction: string; expiresAt: string } } }>("solana-open-market");
const SETUP = "POST /api/solana/strategies/pools/setup";
const later = () => new Date(Date.now() + 60_000).toISOString();
const input = ({ body: b }: Setup, owner: string = f.owner) => ({
  chainId: SOLANA_CHAIN_ID, owner, pair: [b.tokenA, b.tokenB] as [string, string], range: { tickLower: b.tickLower, tickUpper: b.tickUpper },
  pool: { venue: b.venue, config: b.config, tickSpacing: b.tickSpacing, ...(b.feeTierIndex === undefined ? {} : { feeTierIndex: b.feeTierIndex }) } as SolanaPoolChoice,
});
const live = (s: Setup, data: Partial<Setup["data"]> = {}) => ok({ ...s.data, transactions: s.data.transactions.map((t) => ({ ...t, expiresAt: later() })), ...data });

/** The same transaction with one address, or any other bytes, in place of another. */
function rewire(transaction: string, from: Uint8Array | string, to: Uint8Array | string): string {
  const hex = (v: Uint8Array | string) => Buffer.from(typeof v === "string" ? new Uint8Array(getAddressEncoder().encode(address(v))) : v).toString("hex");
  const wire = Buffer.from(new Uint8Array(getBase64Encoder().encode(transaction))).toString("hex");
  expect(wire).toContain(hex(from));
  return getBase64Decoder().decode(Buffer.from(wire.replaceAll(hex(from), hex(to)), "hex"));
}

describe("opening a Solana market", () => {
  it.each(["orca", "raydium"] as const)("checks a new %s pool from the live API and says where it starts", async (venue) => {
    const s = f[venue];
    const { fetch, requests } = fakeFetch({ [SETUP]: live(s) });
    const prepared = await createAqua0Client({ fetch }).prepareOpenMarket(input(s));
    expect(prepared.market).toMatchObject({ pool: s.data.pool, strategyId: s.data.strategy, more: true });
    // MYRC trades near 0.24 USDC with six decimals on both, so the square root is near 0.49.
    expect(Number(prepared.market!.startSqrtPrice) / 2 ** 64).toBeCloseTo(0.488, 2);
    expect(requests[0]!.body).toMatchObject({ payer: "owner", venue });
    expect((await verify(prepared)).checks.join("\n")).toContain("the new pool starts at");
  });
  it("accepts a pool that exists, with no start price", async () => {
    const { fetch } = fakeFetch({ [SETUP]: live(f.existing) });
    const { market } = await createAqua0Client({ fetch }).prepareOpenMarket(input(f.existing));
    expect(market!.startSqrtPrice).toBeUndefined();
  });
  it("refuses another pool, another payer, a hidden start price and a cost above the cap", async () => {
    const s = f.orca;
    const aqua0 = (route: FakeRoute, solanaCostCaps?: Aqua0ClientOptions["solanaCostCaps"]) => createAqua0Client({ fetch: fakeFetch({ [SETUP]: route }).fetch, solanaCostCaps });
    await expect(aqua0(live(s, { pool: f.raydium.data.pool })).prepareOpenMarket(input(s))).rejects.toMatchObject({ field: "market" });
    await expect(aqua0(live(s, { transactions: live(f.existing).body as never })).prepareOpenMarket(input(s))).rejects.toBeTruthy();
    const swapped = live(s, { transactions: f.existing.data.transactions.map((t) => ({ ...t, expiresAt: later() })) });
    await expect(aqua0(swapped).prepareOpenMarket(input(s))).rejects.toMatchObject({ field: "pool" });
    const stranger = (await generateKeyPairSigner()).address;
    await expect(aqua0(live(s)).prepareOpenMarket(input(s, stranger))).rejects.toBeInstanceOf(VerificationError);
    await expect(aqua0(live(s), { setup: 1_000_000n }).prepareOpenMarket(input(s))).rejects.toBeInstanceOf(SolanaCostAboveCapError);
    const prepared = await aqua0(live(s)).prepareOpenMarket(input(s));
    await expect(verify({ ...prepared, market: { ...prepared.market!, startSqrtPrice: "1" } })).rejects.toMatchObject({ field: "startSqrtPrice" });
    await expect(aqua0(live(s, { ready: false, transactions: [] })).prepareOpenMarket(input(s))).rejects.toMatchObject({ name: "InvalidApiResponseError" });
  });
  it("refuses the creation of another pool under the right pool's name", async () => {
    const other = async (mine: Setup, theirs: Setup) => {
      const { fetch } = fakeFetch({ [SETUP]: live(mine, { transactions: theirs.data.transactions.map((t) => ({ ...t, expiresAt: later() })) }) });
      await expect(createAqua0Client({ fetch }).prepareOpenMarket(input(mine))).rejects.toBeInstanceOf(VerificationError);
    };
    await other(f.orca, f.raydium);
    await other(f.raydium, f.orca);
    // The same venue, another pool: every address of the pool is replaced in an otherwise correct transaction.
    const s = f.orca;
    const elsewhere = (await generateKeyPairSigner()).address;
    await other(s, { ...s, data: { ...s.data, transactions: s.data.transactions.map((t) => ({ ...t, transaction: rewire(t.transaction, s.data.pool, elsewhere) })) } });
  });
  it("reads the start price from the transaction itself", () => {
    const { transaction } = f.orca.data.transactions[0]!;
    const start = BigInt(poolStartPrice(transaction));
    const bytes = (n: bigint) => new Uint8Array([...getU64Encoder().encode(n & 0xffffffffffffffffn), ...getU64Encoder().encode(n >> 64n)]);
    expect(poolStartPrice(rewire(transaction, bytes(start), bytes(start * 2n)))).toBe((start * 2n).toString());
  });
  it("derives a pool by its fee tier, not its tick spacing", async () => {
    const s = f.existing;
    expect(s.body.feeTierIndex).not.toBe(s.body.tickSpacing);
    expect((await solanaMarketOf(input(s))).pool).toBe(s.data.pool);
  });
});

describe("signing every round of a Solana open", () => {
  const STATUS = { status: "confirmed", signature: "5".repeat(88) };
  async function rounds(answers: (owner: string) => FakeRoute[], options: Partial<Aqua0ClientOptions> = {}) {
    const wallet = await generateKeyPairSigner();
    const s = f.orca;
    const routes: Parameters<typeof fakeFetch>[0] = { [SETUP]: answers(wallet.address) };
    for (const t of s.data.transactions) routes[`POST /api/solana/vaults/transactions/${t.requestId}/submit`] = ok(STATUS);
    const { fetch, requests } = fakeFetch(routes);
    return { aqua0: createAqua0Client({ solanaWallet: wallet, fetch, retry: { maxAttempts: 1 }, ...options }), requests, prepare: input(s, wallet.address), wallet };
  }
  const own = (owner: string) => live(f.orca, { transactions: f.orca.data.transactions.map((t) => ({ ...t, transaction: rewire(t.transaction, f.owner, owner), expiresAt: later() })) });

  const poll = { pollIntervalMs: 1 };
  const second = (owner: string) => live(f.orca, { transactions: [{ ...f.orca.data.transactions[0]!, step: "tick-arrays", transaction: rewire(f.orca.data.transactions[0]!.transaction, f.owner, owner), expiresAt: later() }] });

  it("signs the pool once, and asks again until the market is ready", async () => {
    const { aqua0, requests, prepare } = await rounds((o) => [own(o), own(o), own(o), live(f.orca, { ready: true, transactions: [] })]);
    const seen: string[] = [];
    const result = await aqua0.execute(await aqua0.prepareOpenMarket(prepare), { ...poll, onStatus: (s) => void seen.push(s.kind) });
    expect(seen).toEqual(["signing", "sent", "landed", "waiting"]);
    expect(result).toMatchObject({ kind: "solana", market: { strategyId: f.orca.data.strategy } });
    expect(result.steps).toHaveLength(1);
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(1);
  });
  it("never creates a pool whose start price you did not see", async () => {
    const { aqua0, requests, prepare } = await rounds((o) => [live(f.orca, { transactions: [], ready: true }), own(o)]);
    const prepared = await aqua0.prepareOpenMarket(prepare);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    await expect(aqua0.execute({ ...prepared, market: { ...prepared.market!, more: true } }, { ...poll, signal: stop.signal })).rejects.toBeTruthy();
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(0);
  });
  it("refuses a later round that does something else than its step says", async () => {
    const { aqua0, requests, prepare } = await rounds((o) => [own(o), second(o)]);
    const error = await aqua0.execute(await aqua0.prepareOpenMarket(prepare), poll).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialExecutionError);
    expect((error as PartialExecutionError).completed).toHaveLength(1);
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(1);
  });
  it("holds one cost cap over all rounds", async () => {
    const wallet = await generateKeyPairSigner();
    const s = f.existing;
    const mine = live(s, { ready: false, transactions: s.data.transactions.map((t) => ({ ...t, transaction: rewire(t.transaction, f.owner, wallet.address), expiresAt: later() })) });
    const routes: Parameters<typeof fakeFetch>[0] = { [SETUP]: mine };
    for (const t of s.data.transactions) routes[`POST /api/solana/vaults/transactions/${t.requestId}/submit`] = ok(STATUS);
    const { fetch, requests } = fakeFetch(routes);
    const free = createAqua0Client({ solanaWallet: wallet, fetch });
    const { lamports, maxLamports } = await verify(await free.prepareOpenMarket(input(s, wallet.address)));
    expect(lamports).toBeUndefined();
    const once = maxLamports!.reduce((sum, l) => sum + BigInt(l), 0n);
    const capped = createAqua0Client({ solanaWallet: wallet, fetch, solanaCostCaps: { setup: (once * 3n) / 2n } });
    const error = await capped.execute(await capped.prepareOpenMarket(input(s, wallet.address)), poll).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialExecutionError);
    expect((error as PartialExecutionError).cause).toBeInstanceOf(SolanaCostAboveCapError);
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(s.data.transactions.length);
  });
  it("has nothing to sign for a market that is ready", async () => {
    const { aqua0, prepare } = await rounds(() => [live(f.orca, { ready: true, transactions: [] })]);
    expect((await aqua0.execute(await aqua0.prepareOpenMarket(prepare))).market).toEqual({ strategyId: f.orca.data.strategy, created: false });
  });
});

describe("creating a Solana asset vault", () => {
  const CREATE = "POST /api/vaults/create";
  const mint = f.vault.body.token;
  const asked = () => ok({ ...f.vault.data, expiresAt: later() });
  it("accepts the live API's transaction for that mint alone", async () => {
    const { fetch, requests } = fakeFetch({ [CREATE]: asked() });
    const prepared = await createAqua0Client({ fetch }).prepareCreateVault({ chainId: SOLANA_CHAIN_ID, owner: f.owner, asset: mint });
    expect(prepared).toMatchObject({ kind: "solana", intent: { action: "create-vault" } });
    expect(requests[0]!.body).toMatchObject({ payer: "owner", owner: f.owner });
    const tx = f.vault.data.transaction;
    await expect(assertSolanaCreateVaultTransaction(tx, f.owner, f.orca.body.tokenA, 10n ** 9n)).rejects.toBeInstanceOf(UnexpectedInstructionError);
    await expect(assertSolanaCreateVaultTransaction(tx, f.owner, mint, 1_000n)).rejects.toBeInstanceOf(SolanaCostAboveCapError);
    const stranger = (await generateKeyPairSigner()).address;
    await expect(assertSolanaCreateVaultTransaction(rewire(tx, f.owner, stranger), stranger, mint, 10n ** 9n)).rejects.toMatchObject({ field: "ledger" });
    const text = (v: string) => new TextEncoder().encode(v);
    const [seed] = /[0-9a-f]{32}/.exec(Buffer.from(new Uint8Array(getBase64Encoder().encode(tx))).toString("latin1"))!;
    await expect(assertSolanaCreateVaultTransaction(rewire(tx, text(seed), text("0".repeat(32))), f.owner, mint, 10n ** 9n)).rejects.toMatchObject({ field: "ledger" });
    const size = (n: bigint) => new Uint8Array(getU64Encoder().encode(n));
    await expect(assertSolanaCreateVaultTransaction(rewire(tx, size(488n), size(1_000_000n)), f.owner, mint, 10n ** 9n)).rejects.toMatchObject({ field: "ledger" });
    const { SOLANA_ADDRESSES } = await import("../src/addresses/index.js");
    await expect(assertSolanaCreateVaultTransaction(rewire(tx, SOLANA_ADDRESSES.programId, stranger), f.owner, mint, 10n ** 9n)).rejects.toBeInstanceOf(UnexpectedInstructionError);
  });
  it("signs once, then waits until the API lists the vault", async () => {
    const wallet = await generateKeyPairSigner();
    const { requestId, transaction } = f.vault.data;
    const { SOLANA_ADDRESSES } = await import("../src/addresses/index.js");
    const { createAddressWithSeed } = await import("@solana/kit");
    const { createHash } = await import("node:crypto");
    const seed = createHash("sha256").update(new Uint8Array(getAddressEncoder().encode(address(mint)))).digest("hex").slice(0, 32);
    const ledger = (base: Address) => createAddressWithSeed({ baseAddress: base, programAddress: address(SOLANA_ADDRESSES.programId), seed });
    const mine = rewire(rewire(transaction, await ledger(f.owner), await ledger(wallet.address)), f.owner, wallet.address);
    const seen: string[] = [];
    const run = async (...after: FakeRoute[]) => {
      const { fetch, requests } = fakeFetch({
        [CREATE]: [ok({ ...f.vault.data, transaction: mine, expiresAt: later() }), ...after],
        [`POST /api/solana/vaults/transactions/${requestId}/submit`]: ok({ status: "confirmed", signature: "5".repeat(88) }),
      });
      const aqua0 = createAqua0Client({ solanaWallet: wallet, fetch });
      const result = await aqua0.execute(await aqua0.prepareCreateVault({ chainId: SOLANA_CHAIN_ID, asset: mint }), { pollIntervalMs: 1, onStatus: (s) => void seen.push(s.kind) }).catch((e: unknown) => e);
      expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(1);
      return { result, requests };
    };
    const done = await run(refused(409, "VAULT_CREATE_PENDING"), ok({ status: "created" }, 201));
    expect(seen).toEqual(["signing", "sent", "landed", "waiting"]);
    expect(done.result).toMatchObject({ status: "completed", vault: { asset: mint, transaction: "5".repeat(88) } });
    expect(done.requests.at(-1)!.body).toMatchObject({ requestId, owner: wallet.address });
    expect((await run(refused(409, "VAULT_EXISTS"))).result).toMatchObject({ status: "completed" });
    const failed = await run(refused(409, "VAULT_CREATE_FAILED"));
    expect(failed.result).toMatchObject({ name: "PartialExecutionError", cause: { code: "VAULT_CREATE_FAILED" } });
  });
  it("is not allowed to move SOL", async () => {
    const { build } = await import("./solana-builders.js");
    const { AccountRole } = await import("@solana/kit");
    const transfer = { programAddress: address("11111111111111111111111111111111"), accounts: [{ address: f.owner, role: AccountRole.WRITABLE_SIGNER }, { address: address(mint), role: AccountRole.WRITABLE }], data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) };
    await expect(assertSolanaCreateVaultTransaction(build([transfer], f.owner), f.owner, mint, 10n ** 9n)).rejects.toMatchObject({ field: "program" });
  });
});

describe("allowWaiting", () => {
  it("answers that no market can fill when no other chain can bring liquidity", async () => {
    const short = ok({ best: null, routes: [{ error: { code: "NOT_ENOUGH_BACKING", message: "Not enough liquidity." } }] });
    const none = refused(422, "CROSSCHAIN_NOT_ENOUGH_LIQUIDITY", { reason: "fills-here" });
    const swap = { srcChainId: 8453, dstChainId: 8453, tokenIn: USDC, tokenOut: EURC, amountIn: 1_000_000n, minAmountOut: 1n, allowWaiting: true };
    const { aqua0 } = client({ "POST /api/swap/quote": short, "POST /api/swap/prepare": none }, {}, { evmReader: async () => "0x" });
    await expect(aqua0.prepareSwap(swap)).rejects.toBeInstanceOf(NoSwapRouteError);
    const quoted = client({ "POST /api/swap/quote": [short, none] });
    const quote = { ...swap, minAmountOut: undefined };
    await expect(quoted.aqua0.swapQuote(quote)).resolves.toMatchObject({ kind: "instant", data: { best: null } });
  });
});


describe("the reads of 0.2.0", () => {
  const SOL = "4ioAREGb1zFijufwJd8iB5ekNk59RZtqcHytKN4rHpyH";
  const evm = { chainId: 8453, strategyId: "7" };
  const sol = { chainId: SOLANA_CHAIN_ID, strategyId: SOL };
  type Client = ReturnType<typeof createAqua0Client>;
  it.each<[string, (c: Client) => Promise<unknown>]>([
    ["/api/vaults/strategies/marketplace/8453/7", (c) => c.market(evm)],
    [`/api/solana/strategies/${SOL}`, (c) => c.market(sol)],
    ["/api/vaults/strategies/8453/7/trades?limit=5&cursor=x", (c) => c.marketTrades(evm, { limit: 5, cursor: "x" })],
    [`/api/solana/strategies/${SOL}/trades`, (c) => c.marketTrades(sol)],
    ["/api/vaults/markets/liquidity?chainId=8453&strategyId=7", (c) => c.marketLiquidity(evm)],
    [`/api/vaults/markets/volume-history?chainId=${SOLANA_CHAIN_ID}&strategyId=${SOL}`, (c) => c.volumeHistory(sol)],
    ["/api/vaults/markets/price-history?chainId=8453&token0=a&token1=b", (c) => c.priceHistory({ chainId: 8453, token0: "a", token1: "b" })],
    ["/api/solana/strategies/pools?tokenA=a&tokenB=b", (c) => c.marketOptions(["a", "b"])],
    ["/api/solana/strategies/pools?tokenA=a&tokenB=b", (c) => c.solanaPools(["a", "b"])],
    ["/api/tokens/launch-price?chainId=8453&token=a", (c) => c.launchPrice(8453, "a")],
    ["/api/vaults/lanes", (c) => c.lanes()],
    [`/api/vaults/lp/ranges?solanaWallet=${SOL}`, (c) => c.lpRanges({ solanaOwner: SOL })],
    [`/api/vaults/lp/earnings/all?wallet=${OWNER}`, (c) => c.lpEarnings(OWNER)],
    [`/api/vaults/lp/earnings/${SOLANA_CHAIN_ID}?wallet=${SOL}`, (c) => c.lpEarnings(SOL, SOLANA_CHAIN_ID)],
    [`/api/vaults/lp/activity?wallet=${SOL}&limit=2`, (c) => c.lpActivity(SOL, { limit: 2 })],
    [`/api/vaults/8453/${USDC}/deposit-eligibility/${OWNER}?amount=5`, (c) => c.depositEligibility({ chainId: 8453, asset: USDC, owner: OWNER, amount: 5n })],
    [`/api/vaults/strategies/8453/7/waiting-trades?lp=${OWNER}&limit=5`, (c) => c.marketWaitingTrades(evm, { lp: OWNER, limit: 5 })],
    ["/api/vaults/markets/price-changes?pairs=8453%3Aa%3Ab%2C137%3Ac%3Ad", (c) => c.priceChanges([{ chainId: 8453, token0: "a", token1: "b" }, { chainId: 137, token0: "c", token1: "d" }])],
    [`/api/vaults/lp/market-history?chainId=8453&strategyId=7&wallet=${OWNER}`, (c) => c.lpMarketHistory(OWNER, evm)],
    [`/api/vaults/lp/earnings/8453/activity?wallet=${OWNER}&strategy=7&position=0&tickLower=-60&tickUpper=60&limit=3`, (c) => c.lpRangeFills(OWNER, { chainId: 8453, strategyId: "7", position: 0, tickLower: -60, tickUpper: 60 }, { limit: 3 })],
    [`/api/solana/vaults/wallet-balances?wallet=${SOL}`, (c) => c.solanaBalances(SOL)],
    [`/api/solana/network-costs?wallet=${SOL}&mint=m`, (c) => c.solanaNetworkCosts(SOL, "m")],
    [`/api/solana/vaults/backings/setup-cost?owner=${SOL}&strategy=s&index=0&tickLower=-64&tickUpper=64&payer=owner`, (c) => c.commitSetupCost({ owner: SOL, strategyId: "s", range: { tickLower: -64, tickUpper: 64 } })],
    [`/api/solana/strategies/pools/setup-cost?owner=${SOL}&tokenA=a&tokenB=b&venue=orca&config=c&tickSpacing=64&feeTierIndex=64&tickLower=-64&tickUpper=64`, (c) => c.marketSetupCost({ owner: SOL, pair: ["a", "b"], pool: { venue: "orca", config: "c", tickSpacing: 64, feeTierIndex: 64 }, range: { tickLower: -64, tickUpper: 64 } })],
    [`/api/vaults/create/cost?token=a&owner=${SOL}`, (c) => c.vaultCreationCost({ owner: SOL, asset: "a" })],
    [`/api/solana/links?evm=${OWNER}`, (c) => c.solanaLinks({ evm: OWNER })],
  ])("asks %s", async (path, read) => {
    const { fetch, requests } = fakeFetch({ [`GET ${path.split("?")[0]}`]: ok({}) });
    await read(createAqua0Client({ fetch }));
    expect(requests[0]!.path).toBe(path);
  });
  it("asks for Solana where it asks for an EVM chain", async () => {
    const { fetch, requests } = fakeFetch({
      "GET /api/vaults/markets/liquidity": ok({}),
      [`GET /api/vaults/${SOLANA_CHAIN_ID}/${SOL}/deposit-eligibility/${SOL}`]: ok({}),
      "GET /api/vaults/lp/earnings/all": ok({}),
    });
    const aqua0 = createAqua0Client({ fetch });
    await aqua0.marketLiquidity(sol);
    await aqua0.depositEligibility({ chainId: SOLANA_CHAIN_ID, asset: SOL, owner: SOL });
    await aqua0.lpEarnings(SOL);
    expect(requests.map((r) => r.path)).toEqual([
      `/api/vaults/markets/liquidity?chainId=${SOLANA_CHAIN_ID}&strategyId=${sol.strategyId}`,
      `/api/vaults/${SOLANA_CHAIN_ID}/${SOL}/deposit-eligibility/${SOL}`,
      `/api/vaults/lp/earnings/all?wallet=${SOL}`,
    ]);
  });
  it("refuses a price read of no pair or too many before it asks", async () => {
    const { fetch, requests } = fakeFetch({});
    const aqua0 = createAqua0Client({ fetch });
    await expect(aqua0.priceChanges([])).rejects.toBeInstanceOf(InvalidInputError);
    await expect(aqua0.priceChanges(Array.from({ length: 151 }, () => ({ chainId: 8453, token0: "a", token1: "b" })))).rejects.toBeInstanceOf(InvalidInputError);
    expect(requests).toHaveLength(0);
  });
});
