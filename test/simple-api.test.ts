// What a developer meets first: a plain wallet, one prepareSwap for every swap, and execute that waits for the result.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { createWalletClient, custom, encodeFunctionResult, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  createAqua0Client, InvalidInputError, MissingEvmReaderError, MissingSignerError, NoSwapRouteError, SafeTradeNotAllowedError, SOLANA_CHAIN_ID, TradeOutcomeUnknownError, WrongChainError,
  type EvmSigner, type ExecutionStatus, type PreparedTrade, type SwapInput,
} from "../src/index.js";
import { getEvmChainAddresses } from "../src/addresses/index.js";
import { ERC20_ALLOWANCE_ABI } from "../src/verify/evm-swap.js";
import { tradeRefundOpen } from "../src/verify/trade.js";
import { toEvmSigner } from "../src/evm/wallet.js";
import { fakeFetch, fixture, recordedReader, type FakeRoute, type Recorded } from "./helpers.js";

const f = fixture<{ now: number; trader: Hex; recipient: Hex; tokens: Record<"usdcBase" | "usdcArbitrum" | "usdcSolana" | "myrcSolana", string>; cases: { evmToEvm: { response: { tradeId: Hex; orderTypedData: { message: { refundAfter: string } } } } } }>("trades-built");
/** Anvil's well-known default dev account 1. It holds value only on local dev chains. */
const trader = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const ok = (body: unknown, status = 200): FakeRoute => ({ status, body });
const id = f.cases.evmToEvm.response.tradeId;
const QUOTE = "POST /api/swap/quote";
const PREPARE = "POST /api/swap/prepare";
const READ = `GET /api/swap/trades/${id}`;

/** A viem wallet over a fake chain: a full allowance, no contract code, and the recorded vault registry. */
function chainWallet(chainId: number, account: Hex | typeof trader = trader) {
  const registry = recordedReader();
  const calls: { method: string; params?: unknown }[] = [];
  const transport = custom({
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      calls.push({ method, params });
      if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (method === "eth_accounts") return [account];
      if (method === "eth_sendTransaction") return `0x${"ab".repeat(32)}`;
      if (method === "eth_blockNumber") return "0x1";
      if (method === "eth_getTransactionReceipt") return { status: "0x1", transactionHash: `0x${"ab".repeat(32)}`, blockNumber: "0x1", logs: [] };
      if (method !== "eth_call") throw new Error(`unexpected ${method}`);
      const { to, data } = params![0] as { to: Hex; data: Hex };
      if (to.toLowerCase() === f.tokens.usdcBase.toLowerCase()) return encodeFunctionResult({ abi: ERC20_ALLOWANCE_ABI, functionName: "allowance", result: 2n ** 200n });
      if (to.toLowerCase() === getEvmChainAddresses(chainId).permit2.toLowerCase()) return `0x${"0".repeat(192)}`;
      if (to.toLowerCase() === trader.address.toLowerCase()) return "0x";
      return registry(chainId, { to, data });
    },
  });
  return { wallet: createWalletClient({ account, transport }), calls };
}

const deposit = fixture<Recorded>("evm-prepare-deposit");
const meta = fixture<{ owner: Hex }>("meta");
const depositRoute = { [`POST ${deposit.path}`]: ok(deposit.body) };
const USDC = f.tokens.usdcBase;

describe("a plain viem wallet", () => {
  it("is the owner, the signer and the reader", async () => {
    const { wallet, calls } = chainWallet(8453, meta.owner);
    const { fetch, requests } = fakeFetch(depositRoute);
    const aqua0 = createAqua0Client({ wallet, fetch });
    const prepared = await aqua0.prepareDeposit({ chainId: 8453, asset: USDC, amount: 1_000_000n });
    expect(requests[0]!.body).toEqual({ amount: "1000000", owner: meta.owner });
    const result = await aqua0.execute(prepared);
    expect(result).toMatchObject({ kind: "evm", status: "completed" });
    expect(calls.filter((c) => c.method === "eth_sendTransaction")).toHaveLength(2);
  });
  it("asks a browser wallet for its account when the client was made without one", async () => {
    const { calls, wallet } = chainWallet(8453, meta.owner);
    const { fetch, requests } = fakeFetch(depositRoute);
    const bare = createWalletClient({ transport: custom({ request: (args) => wallet.request(args as never) }) });
    await createAqua0Client({ wallet: bare, fetch }).prepareDeposit({ chainId: 8453, asset: USDC, amount: 1_000_000n });
    expect(requests[0]!.body).toMatchObject({ owner: meta.owner });
    expect(calls.some((c) => c.method === "eth_accounts")).toBe(true);
  });
  it("is never read on the wrong chain, and is asked again each time it may have switched", async () => {
    const { fetch } = fakeFetch(depositRoute);
    const input = { chainId: 8453, asset: USDC, amount: 1_000_000n };
    const wrong = chainWallet(42161, meta.owner);
    await expect(createAqua0Client({ wallet: wrong.wallet, fetch }).prepareDeposit(input)).rejects.toBeInstanceOf(WrongChainError);
    expect(wrong.calls.some((c) => c.method === "eth_call")).toBe(false);
    const { wallet, calls } = chainWallet(8453, meta.owner);
    await createAqua0Client({ wallet, fetch }).prepareDeposit(input);
    expect(calls.filter((c) => c.method === "eth_chainId").length).toBeGreaterThanOrEqual(calls.filter((c) => c.method === "eth_call").length);
  });
  it("can be one per chain, for the same account only", async () => {
    const { fetch, requests } = fakeFetch(depositRoute);
    const base = chainWallet(8453, meta.owner).wallet;
    const input = { chainId: 8453, asset: USDC, amount: 1_000_000n };
    await expect(createAqua0Client({ wallet: { 8453: base }, fetch }).prepareDeposit(input)).resolves.toMatchObject({ sender: meta.owner });
    await expect(createAqua0Client({ wallet: { 42161: chainWallet(42161, meta.owner).wallet }, fetch }).prepareDeposit(input)).rejects.toThrow("no viem WalletClient for chain 8453");
    const before = requests.length;
    await expect(createAqua0Client({ wallet: { 8453: base, 42161: chainWallet(42161, f.recipient).wallet }, fetch }).prepareDeposit(input)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(createAqua0Client({ wallet: {}, fetch }).prepareDeposit(input)).rejects.toBeInstanceOf(MissingSignerError);
    await expect(createAqua0Client({ wallet: { 8453: {} } as never, fetch }).prepareDeposit(input)).rejects.toBeInstanceOf(InvalidInputError);
    expect(requests).toHaveLength(before);
  });
  it("leaves reading to evmReader when both are given", async () => {
    const { wallet, calls } = chainWallet(8453, meta.owner);
    await createAqua0Client({ wallet, evmReader: recordedReader(), fetch: fakeFetch(depositRoute).fetch }).prepareDeposit({ chainId: 8453, asset: USDC, amount: 1_000_000n });
    expect(calls.some((c) => c.method === "eth_call")).toBe(false);
  });
  it("is asked for by name when it is missing", async () => {
    const { fetch, requests } = fakeFetch(depositRoute);
    const input = { asset: USDC, amount: 1_000_000n };
    await expect(createAqua0Client({ fetch }).prepareDeposit({ ...input, chainId: 8453 })).rejects.toThrow("has no wallet");
    await expect(createAqua0Client({ fetch }).prepareDeposit({ ...input, asset: f.tokens.usdcSolana, chainId: SOLANA_CHAIN_ID })).rejects.toThrow("has no solanaWallet");
    expect(requests).toHaveLength(0);
    const custody: EvmSigner = { kind: "evm", getAddress: async () => meta.owner, getChainId: async (c) => c, sendTransaction: async () => "0x", waitForReceipt: async () => "success" };
    await expect(createAqua0Client({ fetch, wallet: custody }).prepareDeposit({ ...input, chainId: 8453 })).rejects.toBeInstanceOf(MissingEvmReaderError);
  });
});

const cross = { srcChainId: 8453, dstChainId: 42161, tokenIn: USDC, tokenOut: f.tokens.usdcArbitrum, recipient: f.recipient, amountIn: 1_000_000n, minAmountOut: 4_000_000n } satisfies SwapInput;
const same = { ...cross, dstChainId: 8453, tokenOut: "0x1111111111111111111111111111111111111111" } satisfies SwapInput;
const SHORT = ok({ best: null, routes: [{ error: { code: "NOT_ENOUGH_BACKING", message: "Not enough liquidity." } }] });

describe("one prepareSwap", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: f.now * 1000 }));
  afterEach(() => void vi.useRealTimers());
  const clientWith = (routes: Parameters<typeof fakeFetch>[0]) => {
    const made = fakeFetch(routes);
    return { aqua0: createAqua0Client({ wallet: chainWallet(8453).wallet, fetch: made.fetch }), requests: made.requests };
  };
  it("prepares a cross-chain swap for your wallet", async () => {
    const { aqua0, requests } = clientWith({ [PREPARE]: ok(f.cases.evmToEvm.response) });
    expect((await aqua0.prepareSwap(cross)).kind).toBe("trade");
    expect(requests[0]!.body).toMatchObject({ srcChainId: 8453, dstChainId: 42161, trader: trader.address, recipient: f.recipient });
  });
  it("says that waiting is an option when liquidity is short, and never waits on its own", async () => {
    const { aqua0, requests } = clientWith({ [QUOTE]: SHORT });
    const error = await aqua0.prepareSwap(same).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoSwapRouteError);
    expect((error as Error).message).toContain("allowWaiting: true");
    expect(requests.map((r) => r.path)).toEqual(["/api/swap/quote"]);
    const other = clientWith({ [QUOTE]: ok({ best: null, routes: [{ error: { code: "RANGE_REFILLING", message: "Refilling." } }] }) });
    await expect(other.aqua0.prepareSwap(same)).rejects.not.toThrow("allowWaiting");
  });
  it("waits only when no market can fill now, and only when you allow it", async () => {
    const waiting = { ...same, allowWaiting: true };
    // The recorded trade is for another chain, so reaching its checks shows the waiting path was taken.
    const { aqua0, requests } = clientWith({ [QUOTE]: SHORT, [PREPARE]: ok(f.cases.evmToEvm.response) });
    await expect(aqua0.prepareSwap(waiting)).rejects.toBeTruthy();
    expect(requests[1]!.body).toMatchObject({ srcChainId: 8453, dstChainId: 8453, trader: trader.address });
    const moved = clientWith({ [QUOTE]: ok({ best: { venue: "v4", poolId: `0x${"11".repeat(32)}` } }), [PREPARE]: ok({ code: "PRICE_MOVED", message: "moved" }, 409) });
    await expect(moved.aqua0.prepareSwap(waiting)).rejects.toMatchObject({ code: "PRICE_MOVED" });
    expect(moved.requests).toHaveLength(2);
    expect(moved.requests[1]!.body).toMatchObject({ chainId: 8453 });
  });
  it("never waits on a refusal that more liquidity would not lift", async () => {
    const refusal = (code?: string) => ok({ best: null, routes: code ? [{ error: { code, message: "No." } }] : [] });
    const pair = { srcChainId: 8453, dstChainId: 8453, tokenIn: USDC, tokenOut: same.tokenOut, amountIn: 1n, allowWaiting: true };
    for (const code of ["PRICE_IMPACT_ABOVE_MAX", "POOL_OFF_MARKET", "RANGE_REFILLING", "MIN_TRADE_SIZE", "STRATEGY_PAUSED", undefined]) {
      const { aqua0, requests } = clientWith({ [QUOTE]: refusal(code) });
      await expect(aqua0.prepareSwap({ ...same, allowWaiting: true }), code).rejects.toMatchObject({ name: "NoSwapRouteError", shortOfLiquidity: false });
      await expect(aqua0.swapQuote(pair), code).resolves.toMatchObject({ kind: "instant" });
      expect(requests.map((r) => r.path)).toEqual(["/api/swap/quote", "/api/swap/quote"]);
    }
    for (const code of ["NOT_ENOUGH_BACKING", "AQUA_ONE_WAY", "AQUA_DEPTH", "INSUFFICIENT_LIQUIDITY", "FILL_TOO_LARGE"]) {
      const { aqua0, requests } = clientWith({ [QUOTE]: refusal(code), [PREPARE]: ok(f.cases.evmToEvm.response) });
      await expect(aqua0.prepareSwap({ ...same, allowWaiting: true }), code).rejects.toBeTruthy();
      expect(requests[1]?.body, code).toMatchObject({ srcChainId: 8453, dstChainId: 8453 });
      const quoted = clientWith({ [QUOTE]: [refusal(code), ok({ waits: true })] });
      await expect(quoted.aqua0.swapQuote(pair), code).resolves.toMatchObject({ kind: "trade", data: { waits: true } });
      const off = clientWith({ [QUOTE]: refusal(code) });
      await expect(off.aqua0.prepareSwap(same), code).rejects.toMatchObject({ name: "NoSwapRouteError", shortOfLiquidity: true });
      await expect(off.aqua0.swapQuote({ ...pair, allowWaiting: false }), code).resolves.toMatchObject({ kind: "instant" });
      expect(off.requests, code).toHaveLength(2);
    }
  });
  it("waits on Solana too, where the API refuses a quote with no route", async () => {
    const refusal = (details: object) => ok({ code: "SWAP_TOO_LARGE", message: "Too large.", details }, 409);
    const solanaWallet = await generateKeyPairSigner();
    const pair = { srcChainId: SOLANA_CHAIN_ID, dstChainId: SOLANA_CHAIN_ID, tokenIn: f.tokens.myrcSolana!, tokenOut: f.tokens.usdcSolana!, amountIn: 200_000_000n };
    const swap = { ...pair, minAmountOut: 46_000_000n };
    const client = (routes: Parameters<typeof fakeFetch>[0]) => {
      const made = fakeFetch(routes);
      return { aqua0: createAqua0Client({ wallet: chainWallet(8453).wallet, solanaWallet, fetch: made.fetch }), requests: made.requests };
    };
    const short = client({ [QUOTE]: [refusal({ backingShort: true }), ok({ waits: true }), refusal({ backingShort: true }), refusal({ backingShort: true }), refusal({ backingShort: true })], [PREPARE]: ok({}) });
    await expect(short.aqua0.swapQuote({ ...pair, allowWaiting: true })).resolves.toMatchObject({ kind: "trade", data: { waits: true } });
    expect(short.requests[1]!.body).toMatchObject({ srcChainId: SOLANA_CHAIN_ID, dstChainId: SOLANA_CHAIN_ID });
    await expect(short.aqua0.swapQuote(pair)).resolves.toMatchObject({ kind: "instant", data: { best: null, refusal: { code: "SWAP_TOO_LARGE" } } });
    await expect(short.aqua0.prepareSwap(swap)).rejects.toMatchObject({ name: "NoSwapRouteError", shortOfLiquidity: true, cause: { code: "SWAP_TOO_LARGE" } });
    await expect(short.aqua0.prepareSwap({ ...swap, allowWaiting: true })).rejects.toBeTruthy();
    expect(short.requests.at(-1)!.body).toMatchObject({ srcChainId: SOLANA_CHAIN_ID, dstChainId: SOLANA_CHAIN_ID, trader: trader.address, solanaOwner: solanaWallet.address });
    const other = client({ [QUOTE]: [refusal({}), refusal({})] });
    await expect(other.aqua0.swapQuote({ ...pair, allowWaiting: true })).resolves.toMatchObject({ kind: "instant", data: { best: null } });
    await expect(other.aqua0.prepareSwap({ ...swap, allowWaiting: true })).rejects.toMatchObject({ name: "Aqua0ApiError", code: "SWAP_TOO_LARGE" });
    expect(other.requests.map((r) => r.path)).toEqual(["/api/swap/quote", "/api/swap/quote"]);
  });
  it("answers a null best with the reason on Solana, in either form the API refuses in", async () => {
    const pair = { srcChainId: SOLANA_CHAIN_ID, dstChainId: SOLANA_CHAIN_ID, tokenIn: f.tokens.myrcSolana!, tokenOut: f.tokens.usdcSolana!, amountIn: 5n };
    const quote = (answer: FakeRoute | FakeRoute[], over: object = {}) => clientWith({ [QUOTE]: answer }).aqua0.swapQuote({ ...pair, ...over });
    const refusal = { code: "NO_BACKING", message: "No quote right now.", details: { backingShort: true } };
    const filled = { chainId: SOLANA_CHAIN_ID, tokenIn: pair.tokenIn, tokenOut: pair.tokenOut, tradeType: "exactIn", slippageBps: 50, maxPriceImpactBps: 500, best: null, routes: [], refusal };
    const documented = ok(filled);
    const thrown = ok(refusal, 409);
    for (const answer of [thrown, documented]) {
      await expect(quote(answer)).resolves.toMatchObject({ kind: "instant", data: filled });
      await expect(quote([answer, ok({ waits: true })], { allowWaiting: true })).resolves.toMatchObject({ kind: "trade", data: { waits: true } });
      const nothing = ok({ code: "CROSSCHAIN_NOT_ENOUGH_LIQUIDITY", message: "None.", details: { reason: "fills-here" } }, 422);
      await expect(quote([answer, nothing], { allowWaiting: true })).resolves.toMatchObject({ kind: "instant", data: { best: null, refusal } });
    }
    await expect(quote(thrown, { slippageBps: 10 })).resolves.toMatchObject({ data: { slippageBps: 10, maxPriceImpactBps: 500 } });
    for (const code of ["MIN_TRADE_SIZE", "PRICE_IMPACT_ABOVE_MAX"]) await expect(quote(ok({ code, message: "No." }, 400))).resolves.toMatchObject({ data: { best: null, refusal: { code } } });
    // A request the API could not judge is still an error.
    for (const [status, code] of [[400, "VALIDATION_ERROR"], [404, "NOT_FOUND"], [422, "NOT_CONFIGURED"]] as const) await expect(quote(ok({ code, message: "No." }, status)), code).rejects.toMatchObject({ code });
  });
  it("still passes on an EVM quote the API refuses as a whole", async () => {
    const { aqua0 } = clientWith({ [QUOTE]: ok({ code: "NO_BACKING", message: "No." }, 409) });
    await expect(aqua0.swapQuote({ srcChainId: 8453, dstChainId: 8453, tokenIn: USDC, tokenOut: same.tokenOut, amountIn: 1n })).rejects.toMatchObject({ code: "NO_BACKING" });
  });
  describe("a quote that already holds the swap that waits", () => {
    const evmPair = { srcChainId: 8453, dstChainId: 8453, tokenIn: USDC, tokenOut: same.tokenOut, amountIn: 1_000_000n };
    const solanaPair = { srcChainId: SOLANA_CHAIN_ID, dstChainId: SOLANA_CHAIN_ID, tokenIn: f.tokens.usdcSolana!, tokenOut: f.tokens.myrcSolana!, amountIn: 3_000_000n };
    const trade = { srcChainId: 8453, dstChainId: 8453, amountIn: "1000000", amountOut: "900000", minAmountOut: "900000", waits: true, etaSeconds: 127, refundAfterSeconds: 4140, bridgeFee: "50000", priceImpactBps: 633 };
    const offered = { status: "ok", ...trade };
    const refusal = (code: string, details?: object) => ({ status: "refused", error: { code, message: "None.", ...(details ? { details } : {}) } });
    // A code this version does not know, so only the API's own answer can say more liquidity would lift it.
    const answers = [
      ["an EVM chain", evmPair, (waiting: object) => ok({ best: null, routes: [{ status: "refused", error: { code: "SOMETHING_NEW", message: "Not enough liquidity." } }], waiting })],
      ["Solana", solanaPair, (waiting: object) => ok({ best: null, routes: [], refusal: { code: "NO_BACKING", message: "No quote right now.", details: { backingShort: true } }, waiting })],
    ] as const;
    const client = async (routes: Parameters<typeof fakeFetch>[0]) => {
      const made = fakeFetch(routes);
      return { aqua0: createAqua0Client({ wallet: chainWallet(8453).wallet, solanaWallet: await generateKeyPairSigner(), fetch: made.fetch }), requests: made.requests };
    };
    it.each(answers)("shows it without being asked, and answers allowWaiting from it in one request, on %s", async (_chain, pair, answer) => {
      const { aqua0, requests } = await client({ [QUOTE]: answer(offered) });
      await expect(aqua0.swapQuote(pair)).resolves.toMatchObject({ kind: "instant", data: { best: null, waiting: offered } });
      await expect(aqua0.swapQuote({ ...pair, allowWaiting: true })).resolves.toEqual({ kind: "trade", data: trade });
      expect(requests).toHaveLength(2);
    });
    it.each(answers)("says in the error that a swap can wait, and builds it only when you allow it, on %s", async (_chain, pair, answer) => {
      const { aqua0, requests } = await client({ [QUOTE]: answer(offered), [PREPARE]: ok({}) });
      const swap = { ...pair, minAmountOut: 1n };
      const error = (await aqua0.prepareSwap(swap).catch((e: unknown) => e)) as NoSwapRouteError;
      expect(error).toMatchObject({ name: "NoSwapRouteError", shortOfLiquidity: true, waiting: offered });
      expect(error.message).toContain("A swap that waits for liquidity from other chains can fill it. Set allowWaiting: true");
      expect(requests.map((r) => r.path)).toEqual(["/api/swap/quote"]);
      await expect(aqua0.prepareSwap({ ...swap, allowWaiting: true })).rejects.toBeTruthy();
      expect(requests.at(-1)).toMatchObject({ path: "/api/swap/prepare", body: { srcChainId: pair.srcChainId, dstChainId: pair.srcChainId } });
    });
    it.each(answers)("shows why none can wait, on %s", async (_chain, pair, answer) => {
      const none = refusal("CROSSCHAIN_NOT_ENOUGH_LIQUIDITY");
      const { aqua0 } = await client({ [QUOTE]: [answer(none), answer(none), answer(none), ok({ code: "CROSSCHAIN_NOT_ENOUGH_LIQUIDITY", message: "None." }, 400)] });
      await expect(aqua0.swapQuote(pair)).resolves.toMatchObject({ kind: "instant", data: { waiting: none } });
      const error = (await aqua0.prepareSwap({ ...pair, minAmountOut: 1n }).catch((e: unknown) => e)) as NoSwapRouteError;
      expect(error).toMatchObject({ name: "NoSwapRouteError", waiting: none });
      expect(error.message).not.toContain("allowWaiting");
      // With allowWaiting it is still the API's own error.
      await expect(aqua0.swapQuote({ ...pair, allowWaiting: true })).rejects.toMatchObject({ name: "Aqua0ApiError", code: "CROSSCHAIN_NOT_ENOUGH_LIQUIDITY" });
    });
    it("asks again when it could not be read, and still points at allowWaiting", async () => {
      const unread = answers[0][2](refusal("CROSSCHAIN_UNAVAILABLE"));
      const { aqua0, requests } = await client({ [QUOTE]: [unread, ok(trade), unread] });
      await expect(aqua0.swapQuote({ ...evmPair, allowWaiting: true })).resolves.toEqual({ kind: "trade", data: trade });
      expect(requests).toHaveLength(2);
      await expect(aqua0.prepareSwap({ ...evmPair, minAmountOut: 1n })).rejects.toThrow("allowWaiting: true");
    });
    it("answers the instant quote in one request when the chain itself can fill it", async () => {
      const { aqua0, requests } = await client({ [QUOTE]: answers[0][2](refusal("CROSSCHAIN_NOT_ENOUGH_LIQUIDITY", { reason: "fills-here" })) });
      await expect(aqua0.swapQuote({ ...evmPair, allowWaiting: true })).resolves.toMatchObject({ kind: "instant", data: { best: null } });
      expect(requests).toHaveLength(1);
    });
    it("asks for a venue's own waiting swap when you name one", async () => {
      const { aqua0, requests } = await client({ [QUOTE]: [answers[0][2](offered), ok({ ...trade, venue: "v4" })] });
      await expect(aqua0.swapQuote({ ...evmPair, allowWaiting: true, venue: "v4" })).resolves.toMatchObject({ kind: "trade", data: { venue: "v4" } });
      expect(requests[1]!.body).toMatchObject({ srcChainId: 8453, dstChainId: 8453, venue: "v4" });
    });
  });
  it("refuses an option that would do nothing, before any request", async () => {
    const { aqua0, requests } = clientWith({});
    const refused: [object, string][] = [
      [{ ...cross, slippageBps: 50 }, "slippageBps"], [{ ...cross, route: { venue: "v4", poolId: "0x" } }, "route"], [{ ...cross, trader: f.recipient }, "trader"],
      [{ ...same, venue: "v4" }, "venue"], [{ ...same, fee: 100 }, "fee"], [{ ...same, maxRefundSeconds: 600 }, "maxRefundSeconds"], [{ ...same, trader: f.recipient }, "trader"],
      [{ ...same, allowWaiting: true, route: { venue: "v4", poolId: "0x" } }, "route"], [{ ...same, allowWaiting: true, trader: f.recipient }, "trader"],
      [{ ...cross, dstChainId: undefined }, "dstChainId"], [{ ...cross, srcChainId: undefined }, "srcChainId"],
    ];
    for (const [input, field] of refused) await expect(aqua0.prepareSwap(input as SwapInput), field).rejects.toMatchObject({ name: "InvalidInputError", field });
    expect(requests).toHaveLength(0);
  });
  it("asks for the wallet a swap to or from Solana is missing", async () => {
    const { aqua0, requests } = clientWith({ [PREPARE]: ok({}) });
    const toSolana = { ...cross, dstChainId: SOLANA_CHAIN_ID, tokenOut: f.tokens.myrcSolana, recipient: undefined };
    await expect(aqua0.prepareSwap(toSolana)).rejects.toMatchObject({ field: "recipient" });
    await expect(aqua0.prepareSwap({ ...cross, srcChainId: SOLANA_CHAIN_ID, tokenIn: f.tokens.usdcSolana })).rejects.toMatchObject({ field: "owner" });
    expect(requests).toHaveLength(0);
    const solanaWallet = await generateKeyPairSigner();
    const made = fakeFetch({ [PREPARE]: ok({}) });
    const both = createAqua0Client({ wallet: chainWallet(8453).wallet, solanaWallet, fetch: made.fetch });
    await expect(both.prepareSwap(toSolana)).rejects.toBeTruthy();
    expect(made.requests[0]!.body).toMatchObject({ trader: trader.address, recipient: solanaWallet.address });
    await expect(both.prepareSwap({ ...cross, srcChainId: SOLANA_CHAIN_ID, tokenIn: f.tokens.usdcSolana, recipient: undefined })).rejects.toBeTruthy();
    expect(made.requests[1]!.body).toMatchObject({ trader: trader.address, recipient: trader.address, solanaOwner: solanaWallet.address });
  });
  it("sends your price impact limit with a cross-chain or waiting swap, and none when you set none", async () => {
    const { aqua0, requests } = clientWith({ [QUOTE]: SHORT, [PREPARE]: ok({}) });
    const limits = async (run: () => Promise<unknown>) => {
      requests.length = 0;
      await run().catch(() => undefined);
      return requests.map((r) => (r.body as { maxPriceImpactBps?: number }).maxPriceImpactBps);
    };
    expect(await limits(() => aqua0.prepareSwap({ ...cross, maxPriceImpactBps: 300 }))).toEqual([300]);
    expect(await limits(() => aqua0.prepareSwap(cross))).toEqual([undefined]);
    expect(await limits(() => aqua0.prepareSwap({ ...same, allowWaiting: true, maxPriceImpactBps: 300 }))).toEqual([300, 300]);
    expect(await limits(() => aqua0.prepareSwap({ ...same, allowWaiting: true }))).toEqual([undefined, undefined]);
    const pair = { tokenIn: USDC, tokenOut: same.tokenOut, srcChainId: 8453, dstChainId: 42161, amountIn: 1n };
    expect(await limits(() => aqua0.swapQuote({ ...pair, maxPriceImpactBps: 300 }))).toEqual([300]);
    expect(await limits(() => aqua0.swapQuote(pair))).toEqual([undefined]);
  });
  it("quotes both kinds the same way", async () => {
    const pair = { tokenIn: USDC, tokenOut: same.tokenOut, srcChainId: 8453, dstChainId: 8453, amountIn: 1n };
    const { aqua0, requests } = clientWith({ [QUOTE]: [SHORT, SHORT, ok({ srcChainId: 8453, waits: true }), ok({ srcChainId: 8453 })] });
    await expect(aqua0.swapQuote(pair)).resolves.toMatchObject({ kind: "instant", data: { best: null } });
    await expect(aqua0.swapQuote({ ...pair, allowWaiting: true })).resolves.toMatchObject({ kind: "trade", data: { waits: true } });
    await expect(aqua0.swapQuote({ ...pair, dstChainId: 42161, venue: "v4" })).resolves.toMatchObject({ kind: "trade" });
    expect(requests.map((r) => r.body)).toEqual([
      { tokenIn: USDC, tokenOut: same.tokenOut, tradeType: "exactIn", amountIn: "1", chainId: 8453 },
      { tokenIn: USDC, tokenOut: same.tokenOut, tradeType: "exactIn", amountIn: "1", chainId: 8453 },
      { tokenIn: USDC, tokenOut: same.tokenOut, tradeType: "exactIn", amountIn: "1", srcChainId: 8453, dstChainId: 8453 },
      { tokenIn: USDC, tokenOut: same.tokenOut, tradeType: "exactIn", amountIn: "1", srcChainId: 8453, dstChainId: 42161, venue: "v4" },
    ]);
  });
});

describe("execute waits for a cross-chain swap to end", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: f.now * 1000 }));
  afterEach(() => void vi.useRealTimers());
  const status = (value: string) => ok({ tradeId: id, status: value });
  const DOWN = ok({ code: "TIMEOUT", message: "down" }, 504);
  const start = async (reads: FakeRoute | FakeRoute[]) => {
    const { fetch, requests } = fakeFetch({ [PREPARE]: ok(f.cases.evmToEvm.response), [`POST /api/swap/trades/${id}/sign`]: status("signing"), [READ]: reads });
    const aqua0 = createAqua0Client({ wallet: chainWallet(8453).wallet, fetch, retry: { maxAttempts: 1 } });
    return { aqua0, requests, prepared: (await aqua0.prepareSwap(cross)) as PreparedTrade };
  };
  it("returns completed once it is paid, and reports each status", async () => {
    const { aqua0, prepared } = await start([status("moving"), DOWN, status("paid")]);
    const seen: string[] = [];
    const result = await aqua0.execute(prepared, { pollIntervalMs: 1, onStatus: (s) => void seen.push(s.kind === "trade" ? s.trade.status : s.kind === "signing" ? s.description : s.kind) });
    expect(result).toMatchObject({ kind: "trade", status: "completed", trade: { status: "paid" } });
    expect(seen).toEqual(["Sign the payment", "signing", "moving", "paid"]);
  });
  it("never reports a refunded or expired swap as completed", async () => {
    for (const end of ["refunded", "expired"]) {
      const { aqua0, prepared } = await start([status("moving"), status(end)]);
      await expect(aqua0.execute(prepared, { pollIntervalMs: 1 })).resolves.toMatchObject({ status: end });
    }
  });
  it("returns at once when you do not wait", async () => {
    const { aqua0, prepared, requests } = await start(status("paid"));
    await expect(aqua0.execute(prepared, { waitForPayout: false })).resolves.toMatchObject({ status: "started" });
    expect(requests.some((r) => r.method === "GET")).toBe(false);
  });
  it("stops with started when the automatic refund is late, so you can claim it", async () => {
    const { aqua0, prepared } = await start(status("moving"));
    const onStatus = (s: ExecutionStatus) => void (s.kind === "trade" && vi.setSystemTime((Number(prepared.order.refundAfter) + 15 * 60 + 1) * 1000));
    await expect(aqua0.execute(prepared, { pollIntervalMs: 1, onStatus })).resolves.toMatchObject({ status: "started" });
  });
  it("says the outcome is unknown, with the id, when the status stays unreadable", async () => {
    const { aqua0, prepared, requests } = await start(DOWN);
    const error = await aqua0.execute(prepared, { pollIntervalMs: 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TradeOutcomeUnknownError);
    expect((error as TradeOutcomeUnknownError).tradeId).toBe(id);
    expect(requests.filter((r) => r.path.endsWith("/sign"))).toHaveLength(1);
  });
  it("refuses a Safe, which cannot start one", async () => {
    const { prepared } = await start(status("paid"));
    const safe: EvmSigner = { kind: "evm", isSafe: true, getAddress: async () => trader.address, getChainId: async (c) => c, sendTransaction: async () => "0x", waitForReceipt: async () => "success" };
    const mine = createAqua0Client({ wallet: safe, evmReader: async (chainId, call) => (await chainWallet(chainId).wallet.request({ method: "eth_call", params: [call, "latest"] } as never)) as Hex, fetch: fakeFetch({}).fetch });
    await expect(mine.execute(prepared)).rejects.toBeInstanceOf(SafeTradeNotAllowedError);
  });
});

describe("a refund check through your wallet", () => {
  it("tells a settled swap, which reverts, from an RPC that is down", async () => {
    const order = { ...f.cases.evmToEvm.response.orderTypedData.message } as never;
    const failing = (error: object) => toEvmSigner(createWalletClient({ account: trader, transport: custom({ request: async ({ method }: { method: string }) => (method === "eth_chainId" ? "0x2105" : Promise.reject(Object.assign(new Error("failed"), error))) }, { retryCount: 0 }) })).read!;
    await expect(tradeRefundOpen(8453, order, failing({ code: 3, message: "execution reverted", data: "0x" }))).resolves.toBe(false);
    await expect(tradeRefundOpen(8453, order, failing({ code: -32005, message: "rate limited" }))).rejects.toBeTruthy();
  });
});

describe("reads", () => {
  it("cover every chain when you name none", async () => {
    const { fetch, requests } = fakeFetch({ "GET /api/vaults/markets/all": ok({ markets: [] }), "GET /api/solana/strategies": ok({ strategies: [] }), "GET /api/vaults/fee-yield/all": ok({}), "GET /api/solana/strategies/fee-yield": ok({}) });
    const aqua0 = createAqua0Client({ fetch });
    await expect(aqua0.markets()).resolves.toEqual({ evm: { markets: [] }, solana: { strategies: [] } });
    await aqua0.feeYield();
    expect(requests).toHaveLength(4);
  });
  it("keep Solana out of the EVM part, which its own read answers", async () => {
    const chains = [{ chainId: 8453, markets: [] }, { chainId: SOLANA_CHAIN_ID, markets: [] }];
    const { fetch } = fakeFetch({
      "GET /api/vaults/markets/all": ok({ chains, failedChainIds: [], pendingChainIds: [SOLANA_CHAIN_ID] }),
      "GET /api/solana/strategies": ok({ strategies: [] }),
      "GET /api/vaults/fee-yield/all": ok({ chains, failedChainIds: [137, SOLANA_CHAIN_ID] }),
      "GET /api/solana/strategies/fee-yield": ok({}),
    });
    const aqua0 = createAqua0Client({ fetch });
    expect((await aqua0.markets()).evm).toEqual({ chains: [chains[0]], failedChainIds: [] });
    expect((await aqua0.feeYield()).evm).toEqual({ chains: [chains[0]], failedChainIds: [137] });
  });
  it("answer for Solana where they answer for an EVM chain", async () => {
    const owner = "11111111111111111111111111111111";
    const { fetch, requests } = fakeFetch({
      "GET /api/tokens": ok({ tokens: [{ symbol: "USDC", decimals: 6 }] }),
      "GET /api/solana/prices": ok({ prices: [{ mint: owner, priceUsd: 1 }] }),
      "GET /api/vaults/pools": ok({ pools: [] }),
      "GET /api/vaults/strategies/marketplace": ok({ strategies: [] }),
      [`GET /api/vaults/positions/all/${owner}`]: ok({ chains: [] }),
      [`GET /api/vaults/commitments/all/${owner}`]: ok({ chains: [] }),
    });
    const aqua0 = createAqua0Client({ fetch });
    expect((await aqua0.tokens(SOLANA_CHAIN_ID)).data).toEqual({ tokens: [{ symbol: "USDC", decimals: 6 }], prices: [{ mint: owner, priceUsd: 1 }] });
    await aqua0.pools(SOLANA_CHAIN_ID);
    await aqua0.strategies(SOLANA_CHAIN_ID);
    await aqua0.positions(owner);
    await aqua0.commitments(owner);
    expect(requests.map((r) => r.path)).toContain(`/api/vaults/pools?chainId=${SOLANA_CHAIN_ID}`);
    expect(requests.map((r) => r.path)).toContain(`/api/vaults/strategies/marketplace?chainId=${SOLANA_CHAIN_ID}`);
    expect(() => aqua0.positions("not an address")).toThrow();
  });
  it("look up one swap by transaction or trade id, and a wallet's history", async () => {
    const { fetch, requests } = fakeFetch({ [READ]: ok({ status: "paid" }), "GET /api/swap/status/8453/0xab": ok({ status: "SETTLED" }), [`GET /api/swap/history/${f.trader}`]: ok({ swaps: [], nextCursor: null }) });
    const aqua0 = createAqua0Client({ fetch });
    await expect(aqua0.swapStatus({ tradeId: id })).resolves.toMatchObject({ status: "paid" });
    await expect(aqua0.swapStatus({ chainId: 8453, transaction: "0xab" })).resolves.toMatchObject({ status: "SETTLED" });
    await aqua0.swapHistory(f.trader, { chainId: 8453 });
    expect(requests[2]!.path).toBe(`/api/swap/history/${f.trader}?chainId=8453`);
  });
});

