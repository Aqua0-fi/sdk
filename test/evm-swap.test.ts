import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, keccak256, stringToHex, type Hex } from "viem";
import { getEvmChainAddresses } from "../src/addresses/index.js";
import type { EvmReader } from "../src/context.js";
import { CalldataMismatchError, InvalidInputError, MissingEvmReaderError, NoSwapRouteError, PartialExecutionError, PreparedExpiredError, UnexpectedCallCountError, UnexpectedValueError, VerificationError } from "../src/errors.js";
import { createAqua0Client } from "../src/index.js";
import type { EvmSigner } from "../src/signers.js";
import type { EvmCall, PreparedEvm, SwapIntent } from "../src/types.js";
import { verifyEvmPrepared } from "../src/verify/evm.js";
import { AQUA_ADAPTER_ABI, AQUA_ROUTER_ABI, ERC20_ALLOWANCE_ABI, PERMIT2_ABI, V4_ADAPTER_ABI, approveCall } from "../src/verify/evm-swap.js";
import { fakeFetch, fixture, signedBy } from "./helpers.js";

// Calldata here was built once by the API's own encoders, with a random key as the fill signer.
interface AquaCase { chainId: number; tokenIn: Hex; tokenOut: Hex; amount: string; bound: string; strategyId: Hex; aquaHash: Hex; call: EvmCall }
interface V4Case { chainId: number; tokenIn: Hex; tokenOut: Hex; tradeType: "exactIn" | "exactOut"; amount: string; bound: string; poolId: Hex; version: string; call: EvmCall }
const built = fixture<{ owner: Hex; recipient: Hex; deadline: number; v4Signer: Hex; aqua: Record<"exactIn" | "exactOut", AquaCase>; v4: Record<string, V4Case> }>("swaps-built");
const NOW = built.deadline - 45;
const OTHER = "0x000000000000000000000000000000000000dEaD" as Hex;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

interface Chain { allowance?: bigint; permit2?: [bigint, number]; signer?: Hex; strategyId?: Hex; liveOrder?: boolean }
/** Answers the reads a swap check makes, only for pinned contracts and the input token. */
function chainReader(c: AquaCase | V4Case, state: Chain = {}): EvmReader {
  const roots = getEvmChainAddresses(c.chainId);
  return async (chainId, { to, data }) => {
    if (chainId !== c.chainId) throw new Error("another chain");
    if (same(to, c.tokenIn)) return encodeFunctionResult({ abi: ERC20_ALLOWANCE_ABI, functionName: "allowance", result: state.allowance ?? 0n });
    if (same(to, roots.permit2)) return encodeFunctionResult({ abi: PERMIT2_ABI, functionName: "allowance", result: [...(state.permit2 ?? [0n, 0]), 0] as [bigint, number, number] });
    if (roots.aquaAdapter && same(to, roots.aquaAdapter)) {
      const { args } = decodeFunctionData({ abi: AQUA_ADAPTER_ABI, data });
      if (state.liveOrder === false || !same(args[0], (c as AquaCase).aquaHash)) throw new Error("execution reverted: StrategyNotLive");
      return encodeFunctionResult({ abi: AQUA_ADAPTER_ABI, functionName: "orderOf", result: [state.strategyId ?? (c as AquaCase).strategyId, 1n] });
    }
    if (same(to, roots.v4Adapter!)) {
      const { functionName, args } = decodeFunctionData({ abi: V4_ADAPTER_ABI, data });
      if (functionName === "eip712Domain") return encodeFunctionResult({ abi: V4_ADAPTER_ABI, functionName, result: ["0x0f", "V4Adapter", (c as V4Case).version, BigInt(chainId), roots.v4Adapter as Hex, `0x${"0".repeat(64)}`, []] });
      return encodeFunctionResult({ abi: V4_ADAPTER_ABI, functionName, result: args![0] === keccak256(stringToHex("SIGNER_ROLE")) && same(args![1] as string, state.signer ?? built.v4Signer) });
    }
    throw new Error(`read of an unpinned contract ${to}`);
  };
}

const intentOf = (c: AquaCase | V4Case, tradeType: "exactIn" | "exactOut", over: Partial<SwapIntent> = {}): SwapIntent =>
  ({
    action: "swap",
    chainId: c.chainId,
    owner: built.owner,
    tokenIn: c.tokenIn,
    tokenOut: c.tokenOut,
    recipient: built.recipient,
    route: "poolId" in c ? { venue: "v4", poolId: c.poolId } : { venue: "aqua", strategyId: c.strategyId },
    ...(tradeType === "exactIn" ? { tradeType, amountIn: c.amount, minAmountOut: c.bound } : { tradeType, amountOut: c.amount, maxAmountIn: c.bound }),
    ...over,
  }) as SwapIntent;
const preparedOf = (c: AquaCase | V4Case, tradeType: "exactIn" | "exactOut", over: Partial<SwapIntent> = {}, steps: EvmCall[] = [c.call]): PreparedEvm => ({
  kind: "evm",
  version: 1,
  chainId: c.chainId,
  sender: built.owner,
  intent: intentOf(c, tradeType, over),
  steps,
  ...("poolId" in c ? { expiresAt: new Date(built.deadline * 1000).toISOString() } : {}),
});

const cases: [string, AquaCase | V4Case, "exactIn" | "exactOut"][] = [
  ["1inch Aqua exactIn", built.aqua.exactIn, "exactIn"],
  ["1inch Aqua exactOut", built.aqua.exactOut, "exactOut"],
  ...Object.entries(built.v4).map(([name, c]): [string, V4Case, "exactIn" | "exactOut"] => [`Uniswap V4 ${name}`, c, c.tradeType]),
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
});
afterEach(() => vi.useRealTimers());

describe.each(cases)("%s", (_name, c, tradeType) => {
  const reader = chainReader(c);
  const refuse = (prepared: PreparedEvm, r: EvmReader = reader) => expect(verifyEvmPrepared(prepared, r)).rejects.toBeInstanceOf(VerificationError);

  it("passes what the API builds, and reports the bounds", async () => {
    const report = await verifyEvmPrepared(preparedOf(c, tradeType), reader);
    expect(report.checks.join("\n")).toContain(built.recipient);
    expect(report.checks.join("\n")).toContain(c.bound);
  });

  it("refuses the call when any one byte changes", async () => {
    const hex = c.call.data.slice(2);
    const accepted: number[] = [];
    for (let i = 0; i < hex.length / 2; i++) {
      const byte = (parseInt(hex.slice(2 * i, 2 * i + 2), 16) ^ (1 << i % 8)).toString(16).padStart(2, "0");
      const data = `0x${hex.slice(0, 2 * i)}${byte}${hex.slice(2 * i + 2)}` as Hex;
      const ok = await verifyEvmPrepared(preparedOf(c, tradeType, {}, [{ ...c.call, data }]), reader).then(() => true, (e) => {
        if (!(e instanceof VerificationError) && !(e instanceof PreparedExpiredError)) throw e;
        return false;
      });
      if (ok) accepted.push(i);
    }
    expect(accepted).toEqual([]);
  });

  it("refuses extra bytes, a shorter call, another target and native value", async () => {
    await refuse(preparedOf(c, tradeType, {}, [{ ...c.call, data: `${c.call.data}00` }]));
    await refuse(preparedOf(c, tradeType, {}, [{ ...c.call, data: c.call.data.slice(0, -2) as Hex }]));
    await refuse(preparedOf(c, tradeType, {}, [{ ...c.call, to: OTHER }]));
    await expect(verifyEvmPrepared(preparedOf(c, tradeType, {}, [{ ...c.call, value: "1" }]), reader)).rejects.toBeInstanceOf(UnexpectedValueError);
  });

  it("refuses when any field of the request differs from the call", async () => {
    const amounts = tradeType === "exactIn" ? ["amountIn", "minAmountOut"] : ["amountOut", "maxAmountIn"];
    for (const field of amounts) {
      for (const step of [1n, -1n]) {
        const value = String(BigInt(field === "amountIn" || field === "amountOut" ? c.amount : c.bound) + step);
        await refuse(preparedOf(c, tradeType, { [field]: value } as never));
      }
    }
    await refuse(preparedOf(c, tradeType, { recipient: built.owner }));
    await refuse(preparedOf(c, tradeType, { tokenIn: c.tokenOut, tokenOut: c.tokenIn }));
    await refuse(preparedOf(c, tradeType, { tokenOut: OTHER }));
    await refuse(preparedOf(c, tradeType, { route: "poolId" in c ? { venue: "v4", poolId: `0x${"11".repeat(32)}` } : { venue: "aqua", strategyId: `0x${"11".repeat(32)}` } }));
    await refuse({ ...preparedOf(c, tradeType), chainId: 143 });
    await refuse({ ...preparedOf(c, tradeType), sender: OTHER });
  });

  it("takes only its own exact approvals, in order", async () => {
    const roots = getEvmChainAddresses(c.chainId);
    const v4 = "poolId" in c;
    const maxIn = BigInt(tradeType === "exactIn" ? c.amount : c.bound);
    const spender = v4 ? roots.permit2 : roots.aquaRouter!;
    const approve = approveCall(c.tokenIn, spender, maxIn);
    const p2 = (amount = maxIn, expiration = NOW + 1800, to: string = roots.universalRouter!, token: string = c.tokenIn): EvmCall => ({ to: roots.permit2 as Hex, data: encodeFunctionData({ abi: PERMIT2_ABI, functionName: "approve", args: [token as Hex, to as Hex, amount, expiration] }), value: "0", description: "" });
    await expect(verifyEvmPrepared(preparedOf(c, tradeType, {}, [approve, ...(v4 ? [p2()] : []), c.call]), reader)).resolves.toBeTruthy();
    await refuse(preparedOf(c, tradeType, {}, [approveCall(c.tokenIn, spender, maxIn + 1n), c.call]));
    await refuse(preparedOf(c, tradeType, {}, [approveCall(c.tokenIn, OTHER, maxIn), c.call]));
    await refuse(preparedOf(c, tradeType, {}, [approveCall(c.tokenOut, spender, maxIn), c.call]));
    await expect(verifyEvmPrepared(preparedOf(c, tradeType, {}, [approve, approve, c.call]), reader)).rejects.toBeInstanceOf(UnexpectedCallCountError);
    await refuse(preparedOf(c, tradeType, {}, [c.call, approve]));
    await refuse(preparedOf(c, tradeType, {}, []));
    if (v4) {
      await refuse(preparedOf(c, tradeType, {}, [p2(), approve, c.call]));
      await refuse(preparedOf(c, tradeType, {}, [p2(maxIn + 1n), c.call]));
      await refuse(preparedOf(c, tradeType, {}, [p2(maxIn, NOW + 1801), c.call]));
      await refuse(preparedOf(c, tradeType, {}, [p2(maxIn, NOW + 1800, OTHER), c.call]));
      await refuse(preparedOf(c, tradeType, {}, [p2(maxIn, NOW + 1800, roots.universalRouter!, c.tokenOut), c.call]));
    }
  });

  it("needs a reader", async () => {
    await expect(verifyEvmPrepared(preparedOf(c, tradeType), undefined)).rejects.toBeInstanceOf(MissingEvmReaderError);
  });
});

describe("what only the chain can tell", () => {
  it("a 1inch order that is not live, or belongs to another strategy", async () => {
    const c = built.aqua.exactIn;
    await expect(verifyEvmPrepared(preparedOf(c, "exactIn"), chainReader(c, { liveOrder: false }))).rejects.toBeInstanceOf(VerificationError);
    await expect(verifyEvmPrepared(preparedOf(c, "exactIn"), chainReader(c, { strategyId: `0x${"22".repeat(32)}` }))).rejects.toBeInstanceOf(CalldataMismatchError);
  });
  it("a V4 fill signed by a key the adapter does not accept", async () => {
    const c = built.v4["8453-exactIn-0to1"]!;
    await expect(verifyEvmPrepared(preparedOf(c, "exactIn"), chainReader(c, { signer: OTHER }))).rejects.toBeInstanceOf(CalldataMismatchError);
  });
  it("an RPC failure is passed on, not read as a refusal", async () => {
    const c = built.aqua.exactIn;
    await expect(verifyEvmPrepared(preparedOf(c, "exactIn"), async () => { throw new Error("fetch failed"); })).rejects.toThrow("fetch failed");
  });
  it("a V4 deadline that passed, sits too far ahead, or is not the one shown", async () => {
    const c = built.v4["8453-exactIn-0to1"]!;
    vi.setSystemTime(built.deadline * 1000);
    await expect(verifyEvmPrepared(preparedOf(c, "exactIn"), chainReader(c))).rejects.toBeInstanceOf(PreparedExpiredError);
    vi.setSystemTime((built.deadline - 1801) * 1000);
    await expect(verifyEvmPrepared(preparedOf(c, "exactIn"), chainReader(c))).rejects.toBeInstanceOf(CalldataMismatchError);
    vi.setSystemTime(NOW * 1000);
    await expect(verifyEvmPrepared({ ...preparedOf(c, "exactIn"), expiresAt: "2030-01-01T00:00:00.000Z" }, chainReader(c))).rejects.toBeInstanceOf(VerificationError);
  });
  it("a swap call of the router that is not the one prepared", async () => {
    const c = built.aqua.exactIn;
    const { args } = decodeFunctionData({ abi: AQUA_ROUTER_ABI, data: c.call.data });
    const data = encodeFunctionData({ abi: AQUA_ROUTER_ABI, functionName: "swap", args: [args[0], args[1], args[2], args[3], "0x"] });
    await expect(verifyEvmPrepared(preparedOf(c, "exactIn", {}, [{ ...c.call, data }]), chainReader(c))).rejects.toBeInstanceOf(CalldataMismatchError);
  });
});

describe("prepareSwap", () => {
  const v4 = built.v4["8453-exactIn-0to1"]!;
  const aqua = built.aqua.exactIn;
  const input = (c: AquaCase | V4Case) => ({ srcChainId: c.chainId, dstChainId: c.chainId, owner: built.owner, recipient: built.recipient, tokenIn: c.tokenIn, tokenOut: c.tokenOut, amountIn: BigInt(c.amount), minAmountOut: c.bound });
  const answer = (c: AquaCase | V4Case) => ({ status: 200, body: { transaction: { chainId: c.chainId, to: c.call.to, data: c.call.data, value: "0" }, approvals: [{ to: OTHER, data: "0xdead" }] } });

  it("takes the best route, builds its own approvals, and never uses the API's", async () => {
    const { fetch, requests } = fakeFetch({
      "POST /api/swap/quote": { status: 200, body: { best: { venue: "v4", poolId: v4.poolId }, routes: [] } },
      "POST /api/swap/prepare": answer(v4),
    });
    const client = createAqua0Client({ fetch, evmReader: chainReader(v4) });
    const prepared = (await client.prepareSwap(input(v4))) as PreparedEvm;
    expect(prepared.steps.map((s) => s.to.toLowerCase())).toEqual([v4.tokenIn, getEvmChainAddresses(8453).permit2, v4.call.to].map((a) => a.toLowerCase()));
    expect(prepared.expiresAt).toBe(new Date(built.deadline * 1000).toISOString());
    const sent = requests[1]!.body as Record<string, unknown>;
    expect(sent).toMatchObject({ chainId: 8453, amountIn: v4.amount, minAmountOut: v4.bound, recipient: built.recipient, route: { venue: "v4", poolId: v4.poolId } });
    expect(sent.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(JSON.stringify(prepared))).toEqual(prepared);
  });

  it("leaves out approvals that are already there", async () => {
    const { fetch } = fakeFetch({ "POST /api/swap/prepare": answer(aqua) });
    const client = createAqua0Client({ fetch, evmReader: chainReader(aqua, { allowance: BigInt(aqua.amount) }) });
    const prepared = (await client.prepareSwap({ ...input(aqua), route: { venue: "aqua", strategyId: aqua.strategyId } })) as PreparedEvm;
    expect(prepared.steps).toHaveLength(1);
  });

  it("refuses bad input before any request, and an empty quote with its reasons", async () => {
    const { fetch, requests } = fakeFetch({ "POST /api/swap/quote": { status: 200, body: { best: null, routes: [{ error: { code: "RANGE_REFILLING", message: "The range is refilling." } }] } } });
    const client = createAqua0Client({ fetch, evmReader: chainReader(aqua) });
    await expect(client.prepareSwap({ ...input(aqua), minAmountOut: 0n })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(client.prepareSwap({ ...input(aqua), minAmountOut: undefined } as never)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(client.prepareSwap({ ...input(aqua), tokenOut: aqua.tokenIn })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(client.prepareSwap({ ...input(aqua), recipient: `0x${"0".repeat(40)}` })).rejects.toBeInstanceOf(InvalidInputError);
    expect(requests).toHaveLength(0);
    const error = await client.prepareSwap(input(aqua)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoSwapRouteError);
    expect((error as NoSwapRouteError).reasons[0]?.code).toBe("RANGE_REFILLING");
  });

  it("does not send the swap once its deadline passed, and says which approvals landed", async () => {
    const { fetch } = fakeFetch({ "POST /api/swap/prepare": answer(v4) });
    const client = createAqua0Client({ fetch, evmReader: chainReader(v4) });
    const prepared = await client.prepareSwap({ ...input(v4), route: { venue: "v4", poolId: v4.poolId } });
    const sent: Hex[] = [];
    const seen: string[] = [];
    const signer: EvmSigner = {
      kind: "evm",
      getAddress: async () => built.owner,
      getChainId: async (id) => id,
      sendTransaction: async (_c, tx) => { sent.push(tx.to); if (sent.length === 2) vi.setSystemTime(built.deadline * 1000); return `0x${"ab".repeat(32)}`; },
      waitForReceipt: async () => "success",
    };
    const error = await signedBy(client, { wallet: signer }).execute(prepared, { onStatus: (s) => void seen.push("index" in s ? `${s.kind} ${s.index}` : s.kind) }).catch((e: unknown) => e);
    expect(seen).toEqual(["signing", "sent 0", "landed 0", "signing", "sent 1", "landed 1"]);
    expect(error).toBeInstanceOf(PartialExecutionError);
    expect((error as PartialExecutionError).cause).toBeInstanceOf(PreparedExpiredError);
    expect(sent).toHaveLength(2);
  });
});
