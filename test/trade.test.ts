import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeFunctionResult, hashTypedData, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getEvmChainAddresses } from "../src/addresses/index.js";
import { SOLANA_CHAIN_ID } from "../src/chains.js";
import type { EvmReader } from "../src/context.js";
import {
  AbortedError,
  Aqua0ApiError,
  BadSignatureError,
  CalldataMismatchError,
  InvalidInputError,
  PartialExecutionError,
  PreparedExpiredError,
  PriceMovedError,
  RefundNotAvailableError,
  SafeTradeNotAllowedError,
  SignerMismatchError,
  TradeOutcomeUnknownError,
  TypedDataNotSupportedError,
  UnexpectedCallCountError,
  UnexpectedTargetError,
  VerificationError,
} from "../src/errors.js";
import { createAqua0Client, type Aqua0Client } from "../src/index.js";
import type { EvmSigner, EvmTypedData } from "../src/signers.js";
import type { PreparedEvm, PreparedTrade, TradeIntent, TradeOrder } from "../src/types.js";
import { verifyEvmPrepared } from "../src/verify/evm.js";
import { ERC20_ALLOWANCE_ABI } from "../src/verify/evm-swap.js";
import { checkTradeSignature, encodeTradeRefund, tradeIdOf, tradeOrderOf, tradeTypedData, verifyTradePrepared } from "../src/verify/trade.js";
import { fakeFetch, fixture, signedBy, recordedReader, type FakeRoute } from "./helpers.js";

// Orders, ids and digests here come from the contracts' own encoding, so a match means the SDK signs what they check.
type Case = { response: { tradeId: Hex; permitTypedData: { message: { nonce: string; deadline: string } } | null; orderTypedData: { message: Record<string, unknown> }; orderSignatureRequired: boolean; expiresAt: string }; permitHash: Hex | null; orderHash: Hex; refund: Hex };
const f = fixture<{ now: number; trader: Hex; recipient: Hex; solanaOwner: string; tokens: Record<"usdcBase" | "usdcArbitrum" | "usdcSolana" | "myrcSolana", string>; cases: Record<"evmToEvm" | "evmToSolana" | "solanaToEvm" | "solanaToSolana", Case> }>("trades-built");
const NOW = f.now;
/** Anvil's well-known default dev account 1. It holds value only on local dev chains. */
const trader = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const SAFE = parseAbi(["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])"]);

interface Chain { allowance?: bigint; safe?: boolean; refund?: "open" | "revert"; owner?: Hex }
/** Answers what a trade check reads on Base. */
function chainReader(state: Chain = {}): EvmReader {
  const registry = recordedReader();
  const roots = getEvmChainAddresses(8453);
  return async (chainId, call) => {
    if (call.to.toLowerCase() === f.tokens.usdcBase.toLowerCase()) return encodeFunctionResult({ abi: ERC20_ALLOWANCE_ABI, functionName: "allowance", result: state.allowance ?? 0n });
    if (call.to.toLowerCase() === (state.owner ?? trader.address).toLowerCase()) {
      if (!state.safe) return "0x";
      const { functionName } = decodeFunctionData({ abi: SAFE, data: call.data });
      return functionName === "getThreshold" ? encodeFunctionResult({ abi: SAFE, functionName, result: 1n }) : encodeFunctionResult({ abi: SAFE, functionName, result: [f.recipient] });
    }
    if (call.to.toLowerCase() === roots.composer.toLowerCase()) {
      if (state.refund === "revert") throw new Error("execution reverted");
      return "0x";
    }
    return registry(chainId, call);
  };
}

const intentOf = (name: keyof typeof f.cases, over: Partial<Record<string, unknown>> = {}): TradeIntent => {
  const src = name.startsWith("evm") ? 8453 : SOLANA_CHAIN_ID;
  const toSolana = name.endsWith("ToSolana");
  return {
    action: "trade",
    srcChainId: src,
    dstChainId: toSolana ? SOLANA_CHAIN_ID : src === 8453 ? 42161 : 8453,
    tokenIn: src === 8453 ? f.tokens.usdcBase : f.tokens.usdcSolana,
    tokenOut: toSolana ? f.tokens.myrcSolana : src === 8453 ? f.tokens.usdcArbitrum : f.tokens.usdcBase,
    trader: f.trader,
    recipient: toSolana ? f.solanaOwner : f.recipient,
    ...(src === 8453 ? {} : { solanaOwner: f.solanaOwner }),
    maxRefundSeconds: 21_600,
    tradeType: "exactIn",
    amountIn: "1000000",
    minAmountOut: "4000000",
    ...over,
  } as TradeIntent;
};
const preparedOf = (name: keyof typeof f.cases, over: Partial<PreparedTrade> = {}, intent: Partial<Record<string, unknown>> = {}): PreparedTrade => {
  const { response: r } = f.cases[name];
  const order = tradeOrderOf(r.orderTypedData.message);
  return {
    kind: "trade",
    version: 1,
    tradeId: r.tradeId,
    intent: intentOf(name, intent),
    amountIn: order.amount,
    amountOut: order.payout.minAmount,
    order,
    ...(r.permitTypedData ? { permit: { nonce: r.permitTypedData.message.nonce, deadline: r.permitTypedData.message.deadline } } : {}),
    orderSignatureRequired: r.orderSignatureRequired,
    expiresAt: new Date(Number(r.expiresAt) * 1000).toISOString(),
    ...over,
  };
};
/** The prepared trade with its order changed and its id and shown amounts brought in line, as a lying API would. */
const withOrder = (name: keyof typeof f.cases, change: (o: TradeOrder) => void): PreparedTrade => {
  const order = structuredClone(preparedOf(name).order);
  change(order);
  return preparedOf(name, { order, tradeId: tradeIdOf(order), amountIn: order.amount, amountOut: order.payout.minAmount });
};
const names = Object.keys(f.cases) as (keyof typeof f.cases)[];
const evmNames = names.filter((n) => n.startsWith("evm"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
});
afterEach(() => vi.useRealTimers());

describe.each(names)("%s", (name) => {
  const c = f.cases[name];
  const refuse = (p: PreparedTrade, reader = chainReader()) => expect(verifyTradePrepared(p, reader)).rejects.toBeInstanceOf(VerificationError);

  it("rebuilds the id, both digests and the refund the contracts use", () => {
    const p = preparedOf(name);
    expect(tradeIdOf(p.order)).toBe(c.response.tradeId);
    const typed = tradeTypedData({ ...p, orderSignatureRequired: true });
    expect(hashTypedData(typed.order as never)).toBe(c.orderHash);
    if (c.permitHash) expect(hashTypedData(typed.permit as never)).toBe(c.permitHash);
    else expect(typed.permit).toBeUndefined();
    expect(encodeTradeRefund(p.order)).toBe(c.refund);
  });

  it("passes, and survives a JSON round trip", async () => {
    const report = await verifyTradePrepared(JSON.parse(JSON.stringify(preparedOf(name))), chainReader());
    expect(report.checks.join("\n")).toContain("4000000");
  });

  it("refuses every order field that moves money, even with a matching id", async () => {
    const other = "0x000000000000000000000000000000000000dEaD" as Hex;
    const changes: Record<string, (o: TradeOrder) => void> = {
      side: (o) => (o.side = 0),
      vault: (o) => (o.vault = other),
      trader: (o) => (o.trader = other),
      amountUp: (o) => (o.amount = "1000001"),
      amountDown: (o) => (o.amount = "999999"),
      noHash: (o) => (o.hashlock = `0x${"0".repeat(64)}`),
      claimAfterRefund: (o) => (o.claimBy = o.refundAfter),
      claimTooEarly: (o) => (o.claimBy = String(BigInt(o.payout.claimBy) + 1799n)),
      refundTooLate: (o) => (o.refundAfter = String(NOW + 21_601)),
      srcChain: (o) => (o.srcChain = "137"),
      dstChain: (o) => (o.dstChain = "137"),
      recipient: (o) => (o.payout.recipient = other),
      token: (o) => (o.payout.token = other),
      minAmount: (o) => (o.payout.minAmount = "3999999"),
      payoutClaimPassed: (o) => (o.payout.claimBy = String(NOW)),
      payoutRefundFirst: (o) => (o.payout.refundAfter = o.payout.claimBy),
    };
    for (const [field, change] of Object.entries(changes)) {
      const p = withOrder(name, change);
      await expect(verifyTradePrepared(p, chainReader()), field).rejects.toBeInstanceOf(VerificationError);
    }
    if (!name.startsWith("evm")) await refuse(withOrder(name, (o) => (o.legs = `0x${"11".repeat(32)}`)));
  });

  it("accepts only these unchecked order fields to differ: who funds it, its hash, and times inside the bounds", async () => {
    const free: ((o: TradeOrder) => void)[] = [
      (o) => (o.strategyId = "7"),
      (o) => (o.hashlock = `0x${"22".repeat(32)}`),
      (o) => (o.refundAfter = String(NOW + 21_600)),
      (o) => (o.payout.minAmount = "4000001"),
      ...(name.startsWith("evm") ? [(o: TradeOrder) => (o.legs = `0x${"11".repeat(32)}`)] : []),
    ];
    for (const change of free) await expect(verifyTradePrepared(withOrder(name, change), chainReader())).resolves.toBeTruthy();
  });

  it("refuses a changed id, shown amount, request, expiry, or missing part", async () => {
    await refuse(preparedOf(name, { tradeId: `0x${"33".repeat(32)}` }));
    await refuse(preparedOf(name, { amountIn: "999999" }));
    await refuse(preparedOf(name, { amountOut: "4000001" }));
    await refuse(preparedOf(name, {}, { amountIn: "999999" }));
    await refuse(preparedOf(name, {}, { minAmountOut: "4000001" }));
    await refuse(preparedOf(name, {}, { maxRefundSeconds: 600 }));
    await refuse(preparedOf(name, {}, { trader: f.recipient }));
    await expect(verifyTradePrepared(preparedOf(name, { expiresAt: new Date(NOW * 1000).toISOString() }), chainReader())).rejects.toBeInstanceOf(PreparedExpiredError);
    const exactOut = { tradeType: "exactOut", amountIn: undefined, minAmountOut: undefined, amountOut: "4000000", maxAmountIn: "1000001" };
    await expect(verifyTradePrepared(preparedOf(name, {}, exactOut), chainReader())).resolves.toBeTruthy();
    await refuse(preparedOf(name, {}, { ...exactOut, maxAmountIn: "999999" }));
    await refuse(preparedOf(name, {}, { ...exactOut, amountOut: "4000001" }));
    await refuse(preparedOf(name, {}, { ...exactOut, amountOut: "3999999" }));
    if (!name.startsWith("evm")) {
      await refuse(preparedOf(name, { orderSignatureRequired: false }));
      await refuse(preparedOf(name, { permit: { nonce: "1", deadline: String(NOW + 60) } }));
    }
  });
});

describe.each(evmNames)("%s Permit2 transfer", (name) => {
  it("binds the token, amount, spender, chain and deadline", async () => {
    const p = preparedOf(name);
    const { permit } = tradeTypedData(p);
    expect(permit!.domain).toEqual({ name: "Permit2", chainId: 8453, verifyingContract: getEvmChainAddresses(8453).permit2 });
    expect(permit!.message).toMatchObject({ permitted: { token: f.tokens.usdcBase, amount: 1_000_000n }, spender: getEvmChainAddresses(8453).composer });
    const refuse = (over: Partial<PreparedTrade>) => expect(verifyTradePrepared(preparedOf(name, over), chainReader())).rejects.toBeInstanceOf(VerificationError);
    await refuse({ permit: undefined });
    await refuse({ permit: { nonce: "x", deadline: String(NOW + 60) } });
    await refuse({ permit: { nonce: String(1n << 256n), deadline: String(NOW + 60) } });
    await refuse({ permit: { nonce: "1", deadline: String(NOW + 901) } });
    await expect(verifyTradePrepared(preparedOf(name, { permit: { nonce: "1", deadline: String(NOW) } }), chainReader())).rejects.toBeInstanceOf(PreparedExpiredError);
  });
  it("takes a second signature only for a payout on an EVM chain", async () => {
    const check = verifyTradePrepared(preparedOf(name, { orderSignatureRequired: true }), chainReader());
    if (name === "evmToSolana") await expect(check).rejects.toMatchObject({ field: "orderSignatureRequired" });
    else await expect(check).resolves.toBeTruthy();
  });
  it("refuses a Safe as the trader", async () => {
    await expect(verifyTradePrepared(preparedOf(name), chainReader({ safe: true }))).rejects.toBeInstanceOf(SafeTradeNotAllowedError);
  });
});

describe("an order the API sends", () => {
  it("matches the API spec's own example, field by field and type by type", () => {
    const { prepared: value, inputOrder } = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "trade-api-example.json"), "utf8"));
    const order = tradeOrderOf(value.orderTypedData.message);
    const p = preparedOf("evmToEvm", { order, permit: value.permitTypedData.message, orderSignatureRequired: true }, { tokenIn: value.quote.tokenIn });
    const wire = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
    const { permit, order: typedOrder } = tradeTypedData(p);
    for (const [mine, theirs] of [[permit, value.permitTypedData], [typedOrder, value.orderTypedData]]) {
      expect(wire(mine!.types)).toEqual(theirs.types);
      expect(mine!.primaryType).toBe(theirs.primaryType);
      expect(hashTypedData(mine as never)).toBe(hashTypedData({ ...theirs, domain: mine!.domain, message: { ...theirs.message, ...(theirs.message.spender ? { spender: mine!.message.spender } : {}) } }));
    }
    expect(tradeOrderOf(inputOrder)).toEqual(order);
  });

  it("is read number by number, or refused", () => {
    const message = f.cases.evmToEvm.response.orderTypedData.message;
    expect(tradeOrderOf({ ...message, srcChain: 8453, dstChain: 42161 }).srcChain).toBe("8453");
    for (const bad of [undefined, null, {}, { ...message, amount: "-1" }, { ...message, amount: "1e6" }, { ...message, amount: 1.5 }, { ...message, vault: "0x12" }, { ...message, side: 256 }, { ...message, claimBy: String(1n << 64n) }, { ...message, payout: undefined }]) {
      expect(() => tradeOrderOf(bad)).toThrow(VerificationError);
    }
  });
});

describe("signatures", () => {
  const typed = () => tradeTypedData(preparedOf("evmToEvm")).permit!;
  it("must recover to the trader, and gets a recovery byte contracts accept", async () => {
    const signature = await trader.signTypedData(typed() as never);
    await expect(checkTradeSignature(typed(), signature, f.trader, "s", undefined, undefined)).resolves.toBe(signature);
    const low = `${signature.slice(0, 130)}0${parseInt(signature.slice(130), 16) - 27}` as Hex;
    await expect(checkTradeSignature(typed(), low, f.trader, "s", undefined, undefined)).resolves.toBe(signature);
    const stranger = privateKeyToAccount(generatePrivateKey());
    for (const bad of [await stranger.signTypedData(typed() as never), await trader.signMessage({ message: "x" }), "0x" as Hex, undefined as never]) {
      await expect(checkTradeSignature(typed(), bad, f.trader, "s", 8453, chainReader())).rejects.toBeInstanceOf(BadSignatureError);
    }
  });
  it("of a contract wallet are asked for on chain", async () => {
    const answer = (raw: Hex): EvmReader => async () => raw;
    const signature = `0x${"ab".repeat(100)}` as Hex;
    await expect(checkTradeSignature(typed(), signature, f.trader, "s", 8453, answer(`0x1626ba7e${"0".repeat(56)}`))).resolves.toBe(signature);
    await expect(checkTradeSignature(typed(), signature, f.trader, "s", 8453, answer(`0x${"f".repeat(64)}`))).rejects.toBeInstanceOf(BadSignatureError);
  });
});

const signerOf = (over: Partial<EvmSigner> = {}) => {
  const log: string[] = [];
  const signer: EvmSigner = {
    kind: "evm",
    getAddress: async () => trader.address,
    getChainId: async (id) => id,
    sendTransaction: async () => (log.push("send"), `0x${"ab".repeat(32)}`),
    waitForReceipt: async () => "success",
    signTypedData: async (t: EvmTypedData) => (log.push(`sign ${t.primaryType}`), trader.signTypedData(t as never)),
    ...over,
  };
  return { signer, log };
};
const id = f.cases.evmToEvm.response.tradeId;
const PREPARE = "POST /api/swap/prepare";
const SIGN = `POST /api/swap/trades/${id}/sign`;
const READ = `GET /api/swap/trades/${id}`;
const ok = (body: unknown, status = 200): FakeRoute => ({ status, body });
const apiError = (status: number, code: string): FakeRoute => ok({ code, message: code }, status);
const input = { srcChainId: 8453, dstChainId: 42161, tokenIn: f.tokens.usdcBase, tokenOut: f.tokens.usdcArbitrum, owner: f.trader, recipient: f.recipient, amountIn: 1_000_000n, minAmountOut: 4_000_000n };
const clientWith = (routes: Parameters<typeof fakeFetch>[0], state: Chain = {}) => {
  const { fetch, requests } = fakeFetch({ [PREPARE]: ok(f.cases.evmToEvm.response), ...routes });
  return { client: createAqua0Client({ fetch, evmReader: chainReader(state) }), requests };
};
const run = { pollIntervalMs: 1, waitForPayout: false };
const prepareTrade = async (client: Aqua0Client, over: object = {}) => (await client.prepareSwap({ ...input, ...over })) as PreparedTrade;

describe("a cross-chain prepareSwap and execute from an EVM chain", () => {
  it("approves Permit2 for the exact input, signs, and starts the trade once", async () => {
    const { client, requests } = clientWith({ [SIGN]: ok({ tradeId: id, status: "signing" }, 202) });
    const prepared = await prepareTrade(client);
    expect(requests[0]!.body).toEqual({ srcChainId: 8453, dstChainId: 42161, tokenIn: input.tokenIn, tokenOut: input.tokenOut, tradeType: "exactIn", amountIn: "1000000", trader: f.trader, recipient: f.recipient });
    expect(prepared.approval).toBeTruthy();
    const seen: string[] = [];
    const { signer, log } = signerOf();
    const result = await signedBy(client, { wallet: signer }).execute(prepared, { ...run, onStatus: (u) => void seen.push(u.kind) });
    expect(seen).toEqual(["signing", "sent", "landed", "signing"]);
    expect(log).toEqual(["send", "sign PermitWitnessTransferFrom"]);
    expect(result).toMatchObject({ kind: "trade", steps: [{ index: 0 }], trade: { status: "signing" } });
    expect(Object.keys(requests[1]!.body as object)).toEqual(["permitSignature"]);
  });
  it("skips the approval when enough is allowed, and signs the order too when asked", async () => {
    const { client } = clientWith({ [PREPARE]: ok({ ...f.cases.evmToEvm.response, orderSignatureRequired: true }), [SIGN]: ok({ status: "signing" }, 202) }, { allowance: 1_000_000n });
    const prepared = await prepareTrade(client);
    expect(prepared.approval).toBeUndefined();
    const { signer, log } = signerOf();
    await signedBy(client, { wallet: signer }).execute(prepared, run);
    expect(log).toEqual(["sign PermitWitnessTransferFrom", "sign LockOrder"]);
  });
  it("refuses a worse price, a bad input, a Safe and a forged approval", async () => {
    const { client, requests } = clientWith({});
    await expect(prepareTrade(client, { minAmountOut: 4_000_001n })).rejects.toBeInstanceOf(PriceMovedError);
    await expect(prepareTrade(client, { trader: f.recipient })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(prepareTrade(client, { dstChainId: SOLANA_CHAIN_ID, tokenOut: f.tokens.myrcSolana, recipient: undefined })).rejects.toBeInstanceOf(InvalidInputError);
    expect(requests).toHaveLength(1);
    await expect(prepareTrade(clientWith({}, { safe: true }).client)).rejects.toBeInstanceOf(SafeTradeNotAllowedError);
    const prepared = await prepareTrade(client);
    for (const approval of [{ ...prepared.approval!, to: f.recipient }, { ...prepared.approval!, value: "1" }, { ...prepared.approval!, data: prepared.approval!.data.replace(/.$/, "1") as Hex }]) {
      await expect(signedBy(client, { wallet: signerOf().signer }).execute({ ...prepared, approval })).rejects.toBeInstanceOf(VerificationError);
    }
  });
  it("refuses an expiry it cannot read, before anything is signed", async () => {
    const { client, requests } = clientWith({});
    const prepared = await prepareTrade(client);
    const { signer, log } = signerOf();
    for (const expiresAt of ["", "not a date", "2999-01-01T00:00:00"]) await expect(signedBy(client, { wallet: signer }).execute({ ...prepared, expiresAt }, run)).rejects.toMatchObject({ name: "VerificationError", field: "expiresAt" });
    expect(log).toEqual([]);
    expect(requests).toHaveLength(1);
  });
  it("names the account that is zero", async () => {
    const { client, requests } = clientWith({});
    const zero = `0x${"0".repeat(40)}` as Hex;
    await expect(client.prepareSwap({ ...input, owner: zero, recipient: undefined })).rejects.toMatchObject({ name: "InvalidInputError", field: "owner" });
    await expect(client.prepareSwap({ ...input, recipient: zero })).rejects.toMatchObject({ field: "recipient" });
    await expect(client.prepareSwap({ ...input, dstChainId: SOLANA_CHAIN_ID, tokenOut: f.tokens.myrcSolana, recipient: "1".repeat(32) })).rejects.toMatchObject({ field: "recipient" });
    expect(requests).toHaveLength(0);
  });
  it("refuses a Safe signer, another account, and a signer without typed data, before anything is sent", async () => {
    const { client } = clientWith({});
    const prepared = await prepareTrade(client);
    for (const [over, kind] of [[{ isSafe: true }, SafeTradeNotAllowedError], [{ getAddress: async () => f.recipient }, SignerMismatchError], [{ signTypedData: undefined }, TypedDataNotSupportedError]] as const) {
      const { signer, log } = signerOf(over as Partial<EvmSigner>);
      await expect(signedBy(client, { wallet: signer }).execute(prepared)).rejects.toBeInstanceOf(kind);
      expect(log).toEqual([]);
    }
  });
  it("sends nothing when the wallet signs something else", async () => {
    const { client, requests } = clientWith({}, { allowance: 1_000_000n });
    const prepared = await prepareTrade(client);
    const { signer } = signerOf({ signTypedData: (t) => trader.signTypedData({ ...t, message: { ...t.message, nonce: 5n } } as never) });
    await expect(signedBy(client, { wallet: signer }).execute(prepared)).rejects.toBeInstanceOf(BadSignatureError);
    expect(requests.some((r) => r.path.endsWith("/sign"))).toBe(false);
  });
  it("says the approval landed when the trade could not start after it", async () => {
    const { client } = clientWith({ [SIGN]: apiError(409, "CROSSCHAIN_TRADE_EXPIRED") });
    const error = await signedBy(client, { wallet: signerOf().signer }).execute(await prepareTrade(client)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PartialExecutionError);
    expect((error as PartialExecutionError).cause).toBeInstanceOf(PreparedExpiredError);
  });
});

describe("an abort while the signatures are sent", () => {
  it("is passed on, and never says that the swap was not started", async () => {
    const { client } = clientWith({ [SIGN]: apiError(503, "CROSSCHAIN_UNAVAILABLE"), [READ]: apiError(404, "CROSSCHAIN_TRADE_NOT_FOUND") });
    const stop = new AbortController();
    const { signer } = signerOf({ signTypedData: async (t) => (setTimeout(() => stop.abort(), 20), trader.signTypedData(t as never)) });
    const error = await signedBy(client, { wallet: signer }).execute(await prepareTrade(client), { ...run, signal: stop.signal }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AbortedError);
  });
});

describe("a lost answer to the signatures", () => {
  const prepare = async (routes: Parameters<typeof fakeFetch>[0]) => {
    const made = clientWith(routes, { allowance: 1_000_000n });
    return { ...made, prepared: await prepareTrade(made.client) };
  };
  const signs = (requests: { path: string }[]) => requests.filter((r) => r.path.endsWith("/sign")).length;
  it("is settled by reading the trade, not by sending again", async () => {
    const { client, prepared, requests } = await prepare({ [SIGN]: apiError(502, "BAD_GATEWAY"), [READ]: ok({ tradeId: id, status: "locked" }) });
    const result = await signedBy(client, { wallet: signerOf().signer }).execute(prepared, run);
    expect(result.trade!.status).toBe("locked");
    expect(signs(requests)).toBe(1);
  });
  it("sends the same signature again only after a read shows it never arrived", async () => {
    const { client, prepared, requests } = await prepare({ [SIGN]: [apiError(503, "CROSSCHAIN_UNAVAILABLE"), ok({ status: "signing" }, 202)], [READ]: apiError(404, "CROSSCHAIN_TRADE_NOT_FOUND") });
    const { signer, log } = signerOf();
    await signedBy(client, { wallet: signer }).execute(prepared, run);
    const sent = requests.filter((r) => r.path.endsWith("/sign"));
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body).toEqual(sent[1]!.body);
    expect(requests.findIndex((r) => r.path === READ.slice(4))).toBeGreaterThan(requests.indexOf(sent[0]!));
    expect(log).toHaveLength(1);
  });
  it("is reported as unknown when it cannot be told", async () => {
    const { client, prepared, requests } = await prepare({ [SIGN]: apiError(504, "TIMEOUT"), [READ]: apiError(400, "VALIDATION_ERROR") });
    const error = await signedBy(client, { wallet: signerOf().signer }).execute(prepared, run).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TradeOutcomeUnknownError);
    expect((error as TradeOutcomeUnknownError).cause).toBeInstanceOf(Aqua0ApiError);
    expect(signs(requests)).toBe(1);
  });
  it("passes a refusal on at once", async () => {
    const { client, prepared, requests } = await prepare({ [SIGN]: apiError(400, "CROSSCHAIN_BALANCE") });
    await expect(signedBy(client, { wallet: signerOf().signer }).execute(prepared, run)).rejects.toMatchObject({ code: "CROSSCHAIN_BALANCE" });
    expect(signs(requests)).toBe(1);
  });
});

describe("reads", () => {
  it("lists trades and capacity", async () => {
    const { client, requests } = clientWith({ "GET /api/swap/trades": ok({ trades: [], nextCursor: null }), "GET /api/swap/trades/capacity": ok({ waitingCapacity: "1" }) });
    await client.crossChainHistory(f.trader, { limit: 5 });
    await client.swapCapacity({ chainId: 8453, tokenIn: f.tokens.usdcBase, tokenOut: f.tokens.usdcArbitrum });
    expect(requests.map((r) => r.path)).toEqual([`/api/swap/trades?wallet=${f.trader}&limit=5`, `/api/swap/trades/capacity?chainId=8453&tokenIn=${f.tokens.usdcBase}&tokenOut=${f.tokens.usdcArbitrum}`]);
  });
});

describe("the trader's own refund on an EVM chain", () => {
  const late = () => vi.setSystemTime((NOW + 10_000) * 1000);
  it("is built from the kept trade with no API, and pays only the trader", async () => {
    late();
    const { client, requests } = clientWith({}, { refund: "open" });
    const p = (await client.prepareRefund({ prepared: preparedOf("evmToEvm") })) as PreparedEvm;
    expect(requests).toHaveLength(0);
    expect(p.steps).toEqual([{ to: getEvmChainAddresses(8453).composer, data: f.cases.evmToEvm.refund, value: "0", description: "Refund the swap" }]);
    const { signer, log } = signerOf();
    await signedBy(client, { wallet: signer }).execute(p);
    expect(log).toEqual(["send"]);
  });
  it("is built from the trade id through the API's order, which must hash to that id", async () => {
    late();
    const order = f.cases.evmToEvm.response.orderTypedData.message;
    const { client } = clientWith({ [READ]: ok({ status: "locked", srcChainId: 8453, tokenIn: f.tokens.usdcBase, inputOrder: order }) }, { refund: "open" });
    await expect(client.prepareRefund({ tradeId: id, owner: f.trader })).resolves.toMatchObject({ kind: "evm" });
    await expect(client.prepareRefund({ tradeId: id, owner: f.recipient })).rejects.toBeInstanceOf(VerificationError);
    const lying = clientWith({ [READ]: ok({ status: "locked", srcChainId: 8453, tokenIn: f.tokens.usdcBase, inputOrder: { ...order, amount: "2" } }) }, { refund: "open" }).client;
    await expect(lying.prepareRefund({ tradeId: id, owner: f.trader })).rejects.toBeInstanceOf(VerificationError);
  });
  it("says when it is too early, and from a kept trade only that the chain holds nothing for it", async () => {
    const early = await clientWith({}).client.prepareRefund({ prepared: preparedOf("evmToEvm") }).catch((e: unknown) => e);
    expect(early).toBeInstanceOf(RefundNotAvailableError);
    expect(early).toMatchObject({ reason: "too-early", refundAfter: NOW + 4920 });
    late();
    const gone = await clientWith({}, { refund: "revert" }).client.prepareRefund({ prepared: preparedOf("evmToEvm") }).catch((e: unknown) => e);
    expect(gone).toMatchObject({ name: "RefundNotAvailableError", reason: "not-found", refundAfter: undefined });
    expect((gone as Error).message).not.toContain("already paid out or was refunded");
  });
  it("by id, tells a swap that never started from one that ended", async () => {
    const inputOrder = f.cases.evmToEvm.response.orderTypedData.message;
    const refund = (status: string, over: object = {}, state: Chain = { refund: "revert" }) =>
      clientWith({ [READ]: ok({ status, srcChainId: 8453, tokenIn: f.tokens.usdcBase, inputOrder, ...over }) }, state).client.prepareRefund({ tradeId: id, owner: f.trader });
    const check = async (over: object = {}) => {
      for (const status of ["signing", "expired"]) {
        const e = await refund(status, over).catch((x: unknown) => x);
        expect(e, status).toMatchObject({ reason: "not-found", refundAfter: undefined });
        expect((e as Error).message, status).not.toContain("already paid out or was refunded");
      }
      for (const status of ["paid", "refunded"]) await expect(refund(status, over), status).rejects.toMatchObject({ reason: "settled" });
    };
    // Before its refund time, a swap that never started must not be told to come back later.
    await check();
    await expect(refund("moving")).rejects.toMatchObject({ reason: "too-early", refundAfter: NOW + 4920 });
    late();
    await check();
    await check({ inputOrder: undefined });
    await expect(refund("moving")).rejects.toMatchObject({ reason: "settled" });
    // Tokens the chain still holds can be claimed whatever the API says.
    await expect(refund("expired", {}, { refund: "open" })).resolves.toMatchObject({ kind: "evm" });
  });
  it("refuses any other call", async () => {
    const { order, tradeId } = preparedOf("evmToEvm");
    const step = { to: getEvmChainAddresses(8453).composer as Hex, data: f.cases.evmToEvm.refund, value: "0", description: "" };
    const refund = (steps = [step], over = {}): PreparedEvm => ({ kind: "evm", version: 1, chainId: 8453, sender: f.trader, intent: { action: "refund", chainId: 8453, owner: f.trader, tradeId, tokenIn: f.tokens.usdcBase, order, ...over }, steps });
    await expect(verifyEvmPrepared(refund(), undefined)).resolves.toBeTruthy();
    await expect(verifyEvmPrepared(refund([{ ...step, to: f.recipient }]), undefined)).rejects.toBeInstanceOf(UnexpectedTargetError);
    await expect(verifyEvmPrepared(refund([step, step]), undefined)).rejects.toBeInstanceOf(UnexpectedCallCountError);
    for (let i = 2; i < step.data.length; i += 2) {
      const byte = (parseInt(step.data.slice(i, i + 2), 16) ^ 1).toString(16).padStart(2, "0");
      await expect(verifyEvmPrepared(refund([{ ...step, data: `${step.data.slice(0, i)}${byte}${step.data.slice(i + 2)}` as Hex }]), undefined)).rejects.toBeInstanceOf(CalldataMismatchError);
    }
    await expect(verifyEvmPrepared(refund([step], { tradeId: `0x${"44".repeat(32)}` }), undefined)).rejects.toBeInstanceOf(VerificationError);
    await expect(verifyEvmPrepared(refund([step], { order: { ...order, side: 0 } }), undefined)).rejects.toBeInstanceOf(VerificationError);
  });
});
