// What `execute` says when a send fails: refused for certain, or an answer that was lost after the wallet was asked.
import { describe, expect, it } from "vitest";
import { address, generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { createWalletClient, custom, numberToHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { AbortedError, Aqua0ApiError, createAqua0Client, ExecutionError, MarketNotOpenedError, PartialExecutionError, SOLANA_CHAIN_ID, type EvmSigner, type PreparedSolana } from "../src/index.js";
import { executeEvm } from "../src/client/execute-evm.js";
import { safeWallet } from "../src/evm/index.js";
import { toEvmSigner } from "../src/evm/wallet.js";
import { fakeFetch, signedBy, type FakeRoute } from "./helpers.js";
import { build, computeLimit, vaultIx } from "./solana-builders.js";

const account = privateKeyToAccount(generatePrivateKey());
const TO = "0x1111111111111111111111111111111111111111" as Hex;
const hashOf = (n: number) => `0x${String(n).padStart(64, "0")}` as Hex;
const step = { to: TO, data: "0x12" as Hex, value: "0", description: "" };
const twoSteps = { chainId: 8453, sender: account.address, steps: [step, step] };
const rpcError = (code: number, message: string) => Object.assign(new Error(message), { code });
const timeout = () => new Error("The request timed out.");

/** A viem wallet over a fake node. The send that fails is the one numbered `failsAt`. */
function viemWallet(error: () => Error, options: { failsAt?: number; local?: boolean; failing?: string } = {}): EvmSigner {
  const { failsAt = 0, local = true } = options;
  const failing = options.failing ?? (local ? "eth_sendRawTransaction" : "eth_sendTransaction");
  let n = 0;
  const block = { baseFeePerGas: "0x1", number: "0x1", timestamp: "0x1", gasLimit: "0x1c9c380", transactions: [] };
  const answers: Record<string, unknown> = { eth_chainId: numberToHex(8453), eth_getTransactionCount: "0x0", eth_getBlockByNumber: block, eth_maxPriorityFeePerGas: "0x1", eth_gasPrice: "0x1", eth_estimateGas: "0x5208" };
  const request = async ({ method }: { method: string }) => {
    if (method === failing && n++ === failsAt) throw error();
    if (method === "eth_sendRawTransaction" || method === "eth_sendTransaction") return hashOf(n);
    if (method in answers) return answers[method];
    throw rpcError(-32601, `${method} is not here`);
  };
  const signer = toEvmSigner(createWalletClient({ account: local ? account : account.address, transport: custom({ request }, { retryCount: 0 }) }));
  return { ...signer, waitForReceipt: async () => "success" };
}
const failure = (run: Promise<unknown>) => run.then(() => expect.unreachable(), (e: unknown) => e as ExecutionError);

describe("an EVM send that fails", () => {
  const lost: [string, () => Error, object?][] = [
    ["a timeout", timeout],
    ["a dropped connection in a browser wallet", () => rpcError(4900, "The provider is disconnected."), { local: false }],
    ["an unknown wallet error", () => rpcError(-32603, "Internal error"), { local: false }],
    ["a node that already has the transaction", () => rpcError(-32000, "already known")],
    ["a nonce that was used", () => rpcError(-32000, "nonce too low")],
  ];
  it.each(lost)("has an unknown outcome after %s, on the first step and on a later one", async (_name, error, options) => {
    for (const failsAt of [0, 1]) {
      const e = await failure(executeEvm(twoSteps, viemWallet(error, { ...options, failsAt })));
      expect(e).toBeInstanceOf(ExecutionError);
      expect(e).not.toBeInstanceOf(PartialExecutionError);
      expect(e).toMatchObject({ outcomeUnknown: true, sent: undefined, stepIndex: failsAt });
      expect(e.completed).toHaveLength(failsAt);
      expect(e.message).toContain("may have been sent");
      expect(e.message).toContain("wallet's activity");
      expect(e.message).not.toContain("not sent");
      expect(e.cause).toBeInstanceOf(Error);
    }
  });
  const refused: [string, () => Error, object?][] = [
    ["you rejected it", () => rpcError(4001, "User rejected the request."), { local: false }],
    ["the account has too little for the fee", () => rpcError(-32000, "insufficient funds for gas * price + value")],
    ["the fee is below the block's", () => rpcError(-32000, "max fee per gas less than block base fee")],
    ["its gas could not be estimated", timeout, { failing: "eth_estimateGas" }],
  ];
  it.each(refused)("was not sent when %s", async (_name, error, options) => {
    const first = await failure(executeEvm(twoSteps, viemWallet(error, options)));
    expect(first).not.toBeInstanceOf(ExecutionError);
    const later = await failure(executeEvm(twoSteps, viemWallet(error, { ...options, failsAt: 1 })));
    expect(later).toBeInstanceOf(PartialExecutionError);
    expect(later).toMatchObject({ outcomeUnknown: false, stepIndex: 1, completed: [{ index: 0 }] });
    expect(later.message).toContain("was not sent");
  });
  it("marks a step whose receipt could not be read as unknown too, with its hash", async () => {
    const signer: EvmSigner = { ...viemWallet(timeout, { failsAt: 9 }), waitForReceipt: () => Promise.reject(timeout()) };
    expect(await failure(executeEvm(twoSteps, signer))).toMatchObject({ outcomeUnknown: true, sent: hashOf(1) });
  });
  it("is told apart for a Safe: a failed read or signature sent nothing, a lost send may have landed", async () => {
    const batch = (sendBatch: EvmSigner["sendBatch"]) => failure(executeEvm(twoSteps, { ...viemWallet(timeout), sendBatch }));
    expect(await batch(() => Promise.reject(timeout()))).toMatchObject({ outcomeUnknown: true, stepIndex: 0, completed: [] });
    const unread = safeWallet({ safe: TO, sender: viemWallet(timeout), reader: () => Promise.reject(timeout()) });
    const e = await failure(executeEvm({ ...twoSteps, sender: TO }, unread));
    expect(e).not.toBeInstanceOf(ExecutionError);
    expect(e.message).toBe("The request timed out.");
  });
});

describe("a network fee payment whose answer was lost", () => {
  it("is not lost: the error says to add the payment your wallet shows", async () => {
    const market = "27627000038250431941941019583222790167883148766397542947010879197845912111709";
    const quote = { chainId: 8453, venue: "v4", strategyId: market, nativeSymbol: "ETH", open: false, payer: "requester", costWei: "9", amountWei: "1000", payment: { to: TO, value: "1000" } };
    const { fetch, requests } = fakeFetch({ "GET /api/vaults/markets/open-quote": { status: 200, body: quote } });
    const aqua0 = createAqua0Client({ fetch, wallet: viemWallet(timeout) });
    const pair: [string, string] = ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42"];
    const prepared = await aqua0.prepareOpenMarket({ chainId: 8453, venue: "v4", pair, fee: 3000, maxNetworkFee: 1000n });
    const e = await aqua0.execute(prepared).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(MarketNotOpenedError);
    expect(e).toMatchObject({ payments: [], cause: { outcomeUnknown: true } });
    expect((e as Error).message).toContain("with its hash in payments");
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });
});

describe("a Solana step whose answer was lost", () => {
  const mint = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  const at = (id: string) => `GET /api/solana/vaults/transactions/${id}`;
  const submit = (id: string) => `POST /api/solana/vaults/transactions/${id}/submit`;
  const ok = (requestId: string, status: string): FakeRoute => ({ status: 200, body: { requestId, status, signature: status === "confirmed" ? `sig-${requestId}` : null } });
  const down: FakeRoute = { status: 503, body: {} };
  const gone: FakeRoute = { status: 404, body: { code: "REQUEST_NOT_FOUND", message: "Not found." } };
  /** Runs one or two steps of a deposit and returns what `execute` threw. */
  async function run(routes: Record<string, FakeRoute | FakeRoute[]>, { steps = 1, livesMs = 60_000, signal }: { steps?: number; livesMs?: number; signal?: AbortSignal } = {}) {
    const kp: KeyPairSigner = await generateKeyPairSigner();
    const { fetch, requests } = fakeFetch(routes);
    const transaction = build([computeLimit(), await vaultIx("deposit", kp.address, mint, 5n)], kp.address);
    const expiresAt = new Date(Date.now() + livesMs).toISOString();
    const prepared: PreparedSolana = {
      kind: "solana", version: 1, chainId: SOLANA_CHAIN_ID, owner: kp.address, intent: { action: "deposit", chainId: SOLANA_CHAIN_ID, owner: kp.address, asset: mint, amount: "5" },
      steps: Array.from({ length: steps }, (_, i) => ({ role: "main", requestId: `r${i}`, transaction, expiresAt })),
    };
    const client = signedBy(createAqua0Client({ fetch, retry: { baseDelayMs: 1 } }), { solanaWallet: kp });
    // Two mains stand for two steps, which `verify` does not take, so the steps are run on their own.
    const { executeSolana } = await import("../src/client/execute-solana.js");
    const { toSolanaSigner } = await import("../src/solana/wallet.js");
    const error = await failure(executeSolana(prepared, toSolanaSigner(kp), client, { pollIntervalMs: 1, signal, report: () => undefined }));
    return { error, submits: requests.filter((r) => r.path.endsWith("/submit")) };
  }
  const isUnknown = (e: ExecutionError, stepIndex: number) => {
    expect(e).toBeInstanceOf(ExecutionError);
    expect(e).not.toBeInstanceOf(PartialExecutionError);
    expect(e).toMatchObject({ outcomeUnknown: true, stepIndex, sent: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/) });
    expect(e.completed).toHaveLength(stepIndex);
    expect(e.message).not.toMatch(/not sent|did not land|Nothing was sent/);
  };

  it("is unknown when its status cannot be read after a lost submit or while it runs", async () => {
    isUnknown((await run({ [submit("r0")]: down, [at("r0")]: gone })).error, 0);
    isUnknown((await run({ [submit("r0")]: ok("r0", "submitted"), [at("r0")]: gone })).error, 0);
    isUnknown((await run({ [submit("r0")]: { status: 409, body: { code: "REQUEST_CONFLICT" } }, [at("r0")]: gone })).error, 0);
  });
  it("is unknown on a later step, with the steps that landed", async () => {
    const { error } = await run({ [submit("r0")]: ok("r0", "confirmed"), [submit("r1")]: down, [at("r1")]: gone }, { steps: 2 });
    isUnknown(error, 1);
    expect(error.completed).toEqual([{ chainId: SOLANA_CHAIN_ID, index: 0, id: "sig-r0", requestId: "r0" }]);
  });
  it("is unknown when its time runs out after a lost submit", async () => {
    isUnknown((await run({ [submit("r0")]: down, [at("r0")]: ok("r0", "pending_signature") }, { livesMs: 150 })).error, 0);
  });
  it("reads the status after a server error or a malformed answer instead of calling it failed", async () => {
    for (const answer of [{ status: 500, body: { code: "INTERNAL" } }, { status: 200, body: "not an object" }]) {
      const { error, submits } = await run({ [submit("r0")]: answer, [at("r0")]: ok("r0", "failed") });
      expect(error).toMatchObject({ name: "SolanaTransactionFailedError", status: "failed" });
      expect(submits).toHaveLength(1);
    }
  });
  it("still says a refused step did not land", async () => {
    const { error } = await run({ [submit("r0")]: ok("r0", "confirmed"), [submit("r1")]: { status: 422, body: { code: "SUBMIT_REFUSED", message: "Refused." } } }, { steps: 2 });
    expect(error).toBeInstanceOf(PartialExecutionError);
    expect(error).toMatchObject({ outcomeUnknown: false, cause: { code: "SUBMIT_REFUSED" } });
    expect(error.cause).toBeInstanceOf(Aqua0ApiError);
  });
  it("passes your abort on as it is, with no claim about the step", async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 30);
    const { error } = await run({ [submit("r0")]: ok("r0", "confirmed"), [submit("r1")]: down, [at("r1")]: ok("r1", "pending_signature") }, { steps: 2, signal: stop.signal });
    expect(error).toBeInstanceOf(AbortedError);
  });
});

