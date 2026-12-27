// A transaction sped up, cancelled or replaced in the wallet, seen through viem's own receipt wait over a fake chain.
import { describe, expect, it } from "vitest";
import { createWalletClient, custom, numberToHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type ExecutionError, type ExecutionStatus, MarketNotOpenedError, PartialExecutionError, TransactionReplacedError, TransactionRevertedError, createAqua0Client } from "../src/index.js";
import { executeEvm } from "../src/client/execute-evm.js";
import { safeWallet } from "../src/evm/index.js";
import { toEvmSigner } from "../src/evm/wallet.js";
import { fakeFetch } from "./helpers.js";

const sender = privateKeyToAccount(generatePrivateKey()).address;
const TO = "0x1111111111111111111111111111111111111111" as Hex;
const step = { to: TO, data: "0x1234" as Hex, value: "0", description: "" };
const prepared = { chainId: 8453, sender, steps: [step, step] };
const hashOf = (n: number) => numberToHex(n, { size: 32 });
type Call = { to: Hex; value: Hex; input: Hex };
type Swap = (sent: Call) => Partial<Call>;
const spedUp: Swap = () => ({});
const cancelled: Swap = () => ({ to: sender, value: "0x0", input: "0x" });

/** A browser wallet on a chain where the send numbered `at` stays pending and another transaction takes its nonce. */
function wallet(replace: Swap, { at = 0, status = "0x1" as Hex } = {}) {
  const txs: (Call & { hash: Hex; nonce: Hex; from: Hex; blockNumber: Hex | null; status: Hex })[] = [];
  const mined = (tx: (typeof txs)[number]) => ({ ...tx, blockHash: tx.blockNumber && hashOf(1), transactionIndex: "0x0", type: "0x2", gas: "0x1", gasPrice: "0x1", v: "0x0", r: "0x0", s: "0x0" });
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    if (method === "eth_chainId") return numberToHex(8453);
    if (method === "eth_blockNumber") return "0x10";
    if (method === "eth_sendTransaction") {
      const { to, value = "0x0", data = "0x" } = (params as [{ to: Hex; value?: Hex; data?: Hex }])[0];
      const nonce = numberToHex(txs.filter((t) => t.blockNumber).length);
      const replaced = Number(nonce) === at;
      const call = { to, value, input: data };
      txs.push({ ...call, hash: hashOf(100 + Number(nonce)), nonce, from: sender, blockNumber: replaced ? null : "0x10", status: "0x1" });
      if (replaced) txs.push({ ...call, ...replace(call), hash: hashOf(900), nonce, from: sender, blockNumber: "0x10", status });
      return hashOf(100 + Number(nonce));
    }
    const tx = txs.find((t) => t.hash === (params as [Hex])[0]);
    if (method === "eth_getTransactionByHash") return tx ? mined(tx) : null;
    if (method === "eth_getTransactionReceipt") return tx?.blockNumber ? { ...mined(tx), transactionHash: tx.hash, logs: [], cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1" } : null;
    if (method === "eth_getBlockByNumber") return { number: "0x10", hash: hashOf(1), timestamp: "0x1", gasLimit: "0x1", gasUsed: "0x1", baseFeePerGas: "0x1", transactions: txs.filter((t) => t.blockNumber).map(mined) };
    throw Object.assign(new Error(`${method} is not here`), { code: -32601 });
  };
  const client = createWalletClient({ account: sender, transport: custom({ request }, { retryCount: 0 }), pollingInterval: 5 });
  return { client, sends: () => txs.filter((t) => t.hash !== hashOf(900)).length };
}
const failure = (run: Promise<unknown>) => run.then(() => expect.unreachable(), (e: unknown) => e as ExecutionError);

describe("a step your wallet replaced", () => {
  it("counts as landed under its new hash when it is the same call sped up", async () => {
    const { client } = wallet(spedUp);
    const seen: ExecutionStatus[] = [];
    const result = await executeEvm(prepared, toEvmSigner(client), (s) => void seen.push(s));
    expect(result.steps).toEqual([{ chainId: 8453, index: 0, id: hashOf(900) }, { chainId: 8453, index: 1, id: hashOf(101) }]);
    expect(seen.map((s) => ("id" in s ? [s.kind, s.index, s.id] : [s.kind]))).toEqual([
      ["signing"], ["sent", 0, hashOf(100)], ["sent", 0, hashOf(900)], ["landed", 0, hashOf(900)],
      ["signing"], ["sent", 1, hashOf(101)], ["landed", 1, hashOf(101)],
    ]);
  });
  it("is reported under the new hash when the sped up call reverts", async () => {
    const e = await failure(executeEvm(prepared, toEvmSigner(wallet(spedUp, { status: "0x0" }).client)));
    expect(e).toBeInstanceOf(TransactionRevertedError);
    expect(e).toMatchObject({ hash: hashOf(900) });
  });
  const others: [string, Swap][] = [
    ["a cancel", cancelled],
    ["another recipient", () => ({ to: sender })],
    ["other data", () => ({ input: "0x1235" })],
    ["another value", () => ({ value: "0x1" })],
  ];
  it.each(others)("never counts as landed after %s, and no later step is sent", async (_name, replace) => {
    const { client, sends } = wallet(replace);
    const e = await failure(executeEvm(prepared, toEvmSigner(client)));
    expect(e).toBeInstanceOf(TransactionReplacedError);
    expect(e).toMatchObject({ hash: hashOf(100), replacedBy: hashOf(900), stepIndex: 0, completed: [], outcomeUnknown: false });
    expect(e.message).toContain("did not land");
    expect(sends()).toBe(1);
  });
  it("keeps the steps that landed before it", async () => {
    const e = await failure(executeEvm(prepared, toEvmSigner(wallet(cancelled, { at: 1 }).client)));
    expect(e).toBeInstanceOf(PartialExecutionError);
    expect(e).toMatchObject({ stepIndex: 1, completed: [{ index: 0, id: hashOf(100) }], cause: { name: "TransactionReplacedError", stepIndex: 1, replacedBy: hashOf(900) } });
  });
  it("is told apart for a Safe's sender too", async () => {
    const safe = (replace: Swap) => {
      const sent = toEvmSigner(wallet(replace).client);
      return { ...safeWallet({ safe: TO, sender: sent, reader: async () => "0x" }), sendBatch: (chainId: number) => sent.sendTransaction(chainId, { to: TO, data: "0x12", value: 0n }) };
    };
    const batch = { ...prepared, sender: TO };
    await expect(executeEvm(batch, safe(spedUp))).resolves.toMatchObject({ steps: [{ id: hashOf(900) }, { id: hashOf(900) }] });
    expect(await failure(executeEvm(batch, safe(cancelled)))).toBeInstanceOf(TransactionReplacedError);
  });
});

describe("a network fee payment your wallet replaced", () => {
  const strategyId = "27627000038250431941941019583222790167883148766397542947010879197845912111709";
  const pair: [string, string] = ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42"];
  const open = async (replace: Swap) => {
    const quote = { chainId: 8453, venue: "v4", strategyId, nativeSymbol: "ETH", open: false, payer: "requester", costWei: "9", amountWei: "1000", payment: { to: TO, value: "1000" } };
    const { fetch, requests } = fakeFetch({ "GET /api/vaults/markets/open-quote": { status: 200, body: quote }, "POST /api/vaults/markets/open": { status: 200, body: { strategyId, created: true } } });
    const aqua0 = createAqua0Client({ fetch, wallet: wallet(replace).client });
    const market = await aqua0.prepareOpenMarket({ chainId: 8453, venue: "v4", pair, fee: 3000, maxNetworkFee: 1000n });
    return { requests, run: aqua0.execute(market) };
  };
  it("is claimed under the hash that landed, and not at all after a cancel", async () => {
    const paid = await open(spedUp);
    await paid.run;
    expect(paid.requests.at(-1)!.body).toMatchObject({ payments: [hashOf(900)] });
    const stopped = await open(cancelled);
    const e = await failure(stopped.run);
    expect(e).toBeInstanceOf(TransactionReplacedError);
    expect(e).not.toBeInstanceOf(MarketNotOpenedError);
    expect(stopped.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });
});
