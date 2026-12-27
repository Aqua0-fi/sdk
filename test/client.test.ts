import { describe, expect, it, vi } from "vitest";
import { address, generateKeyPairSigner, getBase64Decoder, getBase64Encoder, getTransactionDecoder, getTransactionEncoder, verifySignature, getPublicKeyFromAddress } from "@solana/kit";
import { createAqua0Client } from "../src/index.js";
import {
  AbortedError,
  ChainNotSupportedError,
  ExecutionError,
  MissingSignerError,
  PartialExecutionError,
  PreparedExpiredError,
  SignerMismatchError,
  isAqua0ApiError,
  SolanaTransactionFailedError,
  SolanaTransactionModifiedError,
  TransactionRevertedError,
  VerificationError,
  WrongChainError,
} from "../src/errors.js";
import { SOLANA_CHAIN_ID } from "../src/chains.js";
import type { EvmSigner, SolanaSigner } from "../src/signers.js";
import type { ExecutionStatus, PreparedEvm, PreparedSolana } from "../src/types.js";
import { solanaWalletFromStandard } from "../src/solana/index.js";
import { toSolanaSigner } from "../src/solana/wallet.js";
import { fakeFetch, fixture, signedBy, recordedReader, type Recorded } from "./helpers.js";
import { backingIx, build, computeLimit, computePrice, randomAddress } from "./solana-builders.js";

const meta = fixture<{ owner: `0x${string}`; strategyId: string; pair: [string, string]; range: [number, number]; commitAmount: string }>("meta");
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MYRC = "myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv";
const rec = (name: string) => fixture<Recorded>(name);
const route = (name: string) => ({ status: rec(name).status, body: rec(name).body });

describe("reads", () => {
  it("routes markets, tokens and fee yield by chain kind behind one chain id", async () => {
    const { fetch, requests } = fakeFetch({
      "GET /api/vaults/markets": route("markets-base"),
      "GET /api/solana/strategies": route("solana-strategies"),
      "GET /api/tokens": route("tokens-base"),
      "GET /api/solana/prices": route("solana-prices"),
      "GET /api/vaults/fee-yield": route("fee-yield-base"),
      "GET /api/solana/strategies/fee-yield": route("solana-fee-yield"),
      "GET /api/vaults/chains": route("chains"),
    });
    const client = createAqua0Client({ fetch });
    expect((await client.markets(8453)).kind).toBe("evm");
    expect((await client.markets(SOLANA_CHAIN_ID)).kind).toBe("solana");
    expect((await client.tokens(SOLANA_CHAIN_ID)).kind).toBe("solana");
    expect((await client.feeYield(8453)).kind).toBe("evm");
    expect((await client.feeYield(SOLANA_CHAIN_ID)).kind).toBe("solana");
    expect(await client.chains()).toEqual(rec("chains").body);
    expect(requests.map((r) => r.path)).toEqual([
      "/api/vaults/markets?chainId=8453",
      "/api/solana/strategies",
      `/api/tokens?chainId=${SOLANA_CHAIN_ID}`,
      "/api/solana/prices",
      "/api/vaults/fee-yield?chainId=8453",
      "/api/solana/strategies/fee-yield",
      "/api/vaults/chains",
    ]);
  });
  it("reads an LP on every chain and on Solana", async () => {
    const { fetch } = fakeFetch({
      [`GET /api/vaults/commitments/all/${meta.owner}`]: route("commitments-all"),
      [`GET /api/vaults/positions/all/${meta.owner}`]: route("positions-all"),
      "GET /api/vaults/positions/1151111081099710/11111111111111111111111111111111": route("positions-solana"),
    });
    const client = createAqua0Client({ fetch });
    await expect(client.commitments(meta.owner)).resolves.toBeTruthy();
    await expect(client.positions(meta.owner)).resolves.toBeTruthy();
    await expect(client.positions("11111111111111111111111111111111", SOLANA_CHAIN_ID)).resolves.toHaveProperty("positions");
  });
  it("posts a swap quote under the read policy", async () => {
    const quote = rec("swap-quote");
    const { fetch, requests } = fakeFetch({ "POST /api/swap/quote": [{ status: 503, body: {} }, { status: quote.status, body: quote.body }] });
    const client = createAqua0Client({ fetch, retry: { baseDelayMs: 1 } });
    const { chainId, tokenIn, tokenOut, amountIn } = quote.request as { chainId: number; tokenIn: string; tokenOut: string; amountIn: string };
    await expect(client.swapQuote({ srcChainId: chainId, dstChainId: chainId, tokenIn, tokenOut, amountIn })).resolves.toEqual({ kind: "instant", data: quote.body });
    expect(requests[0]!.body).toEqual({ ...(quote.request as object), tradeType: "exactIn" });
    expect(requests).toHaveLength(2);
  });
  it("refuses a chain Aqua0 is not on without a request", async () => {
    const { fetch, requests } = fakeFetch({});
    await expect(createAqua0Client({ fetch }).markets(1)).rejects.toBeInstanceOf(ChainNotSupportedError);
    expect(requests).toHaveLength(0);
  });
});

describe("EVM prepare", () => {
  it("prepares a deposit, sends only the intent, and checks the API's vault against the registry", async () => {
    const deposit = rec("evm-prepare-deposit");
    const { fetch, requests } = fakeFetch({ [`POST ${deposit.path}`]: { status: 200, body: deposit.body } });
    const reader = recordedReader();
    const client = createAqua0Client({ fetch, evmReader: reader });
    const prepared = await client.prepareDeposit({ chainId: 8453, owner: meta.owner, asset: USDC, amount: 1_000_000n });
    expect(prepared.kind).toBe("evm");
    expect(requests[0]!.body).toEqual({ amount: "1000000", owner: meta.owner });
    expect(reader.calls).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(prepared))).toEqual(prepared);
  });
  it("refuses a deposit whose echoed vault is not the registry's, even with matching calls", async () => {
    const deposit = rec("evm-prepare-deposit");
    const body = { ...(deposit.body as object), vault: "0x1111111111111111111111111111111111111111" };
    const { fetch } = fakeFetch({ [`POST ${deposit.path}`]: { status: 200, body } });
    const client = createAqua0Client({ fetch, evmReader: recordedReader() });
    await expect(client.prepareDeposit({ chainId: 8453, owner: meta.owner, asset: USDC, amount: "1000000" })).rejects.toBeInstanceOf(VerificationError);
  });
  it("prepares set-commitments with each group's vault read from the registry, never from the API", async () => {
    const commit = rec("evm-prepare-set-commitments");
    const { fetch, requests } = fakeFetch({ [`POST ${commit.path}`]: { status: 200, body: commit.body } });
    const client = createAqua0Client({ fetch, evmReader: recordedReader() });
    const prepared = await client.prepareCommit({
      chainId: 8453,
      owner: meta.owner,
      pair: meta.pair,
      amounts: [BigInt(meta.commitAmount), BigInt(meta.commitAmount)],
      range: { tickLower: meta.range[0], tickUpper: meta.range[1] },
      strategies: [{ strategyId: BigInt(meta.strategyId) }],
    });
    expect(prepared.steps).toHaveLength(2);
    const sent = requests[0]!.body as { lp: string; groups: { asset: string; expectedVault: string; updates: unknown[] }[] };
    const recorded = commit.request as { groups: { asset: string; expectedVault: string; updates: unknown[] }[] };
    expect(sent.lp).toBe(meta.owner);
    expect(sent.groups.map((g) => [g.asset, g.expectedVault, g.updates])).toEqual(recorded.groups.map((g) => [g.asset, g.expectedVault, g.updates]));
  });
  it("maps a 422 rule refusal to Aqua0ApiError by code", async () => {
    const e422 = rec("error-422");
    const { fetch } = fakeFetch({ [`POST ${e422.path}`]: { status: 422, body: e422.body } });
    const client = createAqua0Client({ fetch, evmReader: recordedReader() });
    const err = await client
      .prepareCommit({ chainId: 8453, owner: meta.owner, pair: meta.pair, amounts: ["1000000", "1000000"], range: { tickLower: meta.range[0], tickUpper: meta.range[1] }, strategies: [{ strategyId: meta.strategyId }] })
      .catch((e) => e);
    expect(err.code).toBe("BACKING_BELOW_MINIMUM");
  });
});

function fakeEvmSigner(over: Partial<EvmSigner> = {}, statuses: ("success" | "reverted")[] = []): EvmSigner & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    kind: "evm",
    sent,
    getAddress: async () => meta.owner,
    getChainId: async () => 8453,
    sendTransaction: async (_c, tx) => {
      sent.push(tx);
      return `0x${String(sent.length).padStart(64, "0")}` as `0x${string}`;
    },
    waitForReceipt: async () => statuses.shift() ?? "success",
    ...over,
  };
}

describe("EVM execute", () => {
  const deposit = rec("evm-prepare-deposit");
  const prepare = async () => {
    const { fetch } = fakeFetch({ [`POST ${deposit.path}`]: { status: 200, body: deposit.body } });
    const client = createAqua0Client({ fetch, evmReader: recordedReader() });
    return { client, prepared: (await client.prepareDeposit({ chainId: 8453, owner: meta.owner, asset: USDC, amount: 1_000_000n })) as PreparedEvm };
  };
  it("sends every call in order from the LP", async () => {
    const { client, prepared } = await prepare();
    const signer = fakeEvmSigner();
    const result = await signedBy(client, { wallet: signer }).execute(prepared);
    expect(result.steps).toHaveLength(2);
    expect(signer.sent).toEqual(prepared.steps.map((s) => ({ to: s.to, data: s.data, value: 0n })));
  });
  it("refuses a signer that is not the LP, a missing signer and the wrong chain, before sending anything", async () => {
    const { client, prepared } = await prepare();
    const other = fakeEvmSigner({ getAddress: async () => "0x000000000000000000000000000000000000dEaD" });
    await expect(signedBy(client, { wallet: other }).execute(prepared)).rejects.toBeInstanceOf(SignerMismatchError);
    await expect(client.execute(prepared)).rejects.toBeInstanceOf(MissingSignerError);
    const wrong = fakeEvmSigner({ getChainId: async () => 1 });
    await expect(signedBy(client, { wallet: wrong }).execute(prepared)).rejects.toBeInstanceOf(WrongChainError);
    expect(other.sent.length + wrong.sent.length).toBe(0);
  });
  it("re-verifies before signing, so a prepared value changed after prepare is refused", async () => {
    const { client, prepared } = await prepare();
    const tampered: PreparedEvm = { ...prepared, steps: prepared.steps.map((s, i) => (i === 1 ? { ...s, to: "0x1111111111111111111111111111111111111111" } : s)) };
    const signer = fakeEvmSigner();
    await expect(signedBy(client, { wallet: signer }).execute(tampered)).rejects.toBeInstanceOf(VerificationError);
    expect(signer.sent).toHaveLength(0);
  });
  it("stops at a revert and reports which steps landed", async () => {
    const { client, prepared } = await prepare();
    await expect(signedBy(client, { wallet: fakeEvmSigner({}, ["reverted"]) }).execute(prepared)).rejects.toBeInstanceOf(TransactionRevertedError);
    const e = await signedBy(client, { wallet: fakeEvmSigner({}, ["success", "reverted"]) }).execute(prepared).catch((x) => x);
    expect(e).toBeInstanceOf(PartialExecutionError);
    expect(e.completed).toHaveLength(1);
    expect(e.cause).toBeInstanceOf(TransactionRevertedError);
  });
  it("keeps the hash when a receipt cannot be read, so nothing is sent twice", async () => {
    const { client, prepared } = await prepare();
    const signer = fakeEvmSigner({ waitForReceipt: async () => Promise.reject(new Error("rpc down")) });
    const e = await signedBy(client, { wallet: signer }).execute(prepared).catch((x) => x);
    expect(e).toBeInstanceOf(ExecutionError);
    expect(e.message).toContain("0x0000000000000000000000000000000000000000000000000000000000000001");
    expect(signer.sent).toHaveLength(1);
  });
});

describe("Solana signing", () => {
  it("signs with a kit key pair signer over the exact prepared bytes", async () => {
    const kp = await generateKeyPairSigner();
    const { signSolanaStep } = await import("../src/client/execute-solana.js");
    const tx = build([computeLimit()], kp.address);
    const signed = await signSolanaStep({ role: "main", requestId: "r", transaction: tx, expiresAt: "" }, kp.address, kp);
    const decoded = getTransactionDecoder().decode(getBase64Encoder().encode(signed));
    const original = getTransactionDecoder().decode(getBase64Encoder().encode(tx));
    expect(Buffer.from(decoded.messageBytes).equals(Buffer.from(original.messageBytes))).toBe(true);
    const sig = decoded.signatures[kp.address]!;
    expect(await verifySignature(await getPublicKeyFromAddress(kp.address), sig, decoded.messageBytes)).toBe(true);
  });
  it("refuses a signature over other bytes", async () => {
    const kp = await generateKeyPairSigner();
    const { signSolanaStep } = await import("../src/client/execute-solana.js");
    const tx = build([computeLimit()], kp.address);
    const other = build([computeLimit(1)], kp.address);
    const cheat: SolanaSigner = {
      kind: "solana",
      address: kp.address,
      sign: async () => toSolanaSigner(kp).sign({ messageBytes: new Uint8Array(getTransactionDecoder().decode(getBase64Encoder().encode(other)).messageBytes), wire: new Uint8Array(getBase64Encoder().encode(other)) }),
    };
    await expect(signSolanaStep({ role: "main", requestId: "r", transaction: tx, expiresAt: "" }, kp.address, cheat)).rejects.toBeInstanceOf(SolanaTransactionModifiedError);
  });
  it("refuses a Wallet Standard wallet that changes the transaction, and accepts one that does not", async () => {
    const kp = await generateKeyPairSigner();
    const { signSolanaStep } = await import("../src/client/execute-solana.js");
    const tx = build([computeLimit(), computePrice(1n)], kp.address);
    const walletFor = (changed: boolean) => ({
      features: {
        "solana:signTransaction": {
          signTransaction: async ({ transaction }: { transaction: Uint8Array }) => {
            const source = changed ? getBase64Encoder().encode(build([computeLimit(), computePrice(999n)], kp.address)) : transaction;
            const decoded = getTransactionDecoder().decode(source);
            const signature = await toSolanaSigner(kp).sign({ messageBytes: new Uint8Array(decoded.messageBytes), wire: new Uint8Array(source) });
            return [{ signedTransaction: new Uint8Array(getTransactionEncoder().encode({ ...decoded, signatures: { [kp.address]: signature } } as never)) }];
          },
        },
      },
    });
    const step = { role: "main" as const, requestId: "r", transaction: tx, expiresAt: "" };
    await expect(signSolanaStep(step, kp.address, solanaWalletFromStandard(walletFor(false), { address: kp.address }))).resolves.toBeTypeOf("string");
    await expect(signSolanaStep(step, kp.address, solanaWalletFromStandard(walletFor(true), { address: kp.address }))).rejects.toBeInstanceOf(SolanaTransactionModifiedError);
  });
});

describe("Solana prepare and execute", () => {
  const S1 = randomAddress();
  const setup = async (owner: string, statusRoutes: Record<string, unknown>, expiresInMs = 60_000) => {
    const tx = build([computeLimit(), await backingIx(address(owner), { strategy: S1, index: 0, action: "commit", amounts: [50_000_000n, 12_000_000n], tickLower: -15200, tickUpper: -13200 })], address(owner));
    const expiresAt = new Date(Date.now() + expiresInMs).toISOString();
    const prepareBody = { owner, transactions: [{ requestId: "req-1", transaction: tx, expiresAt, strategy: S1, venue: "orca", pool: randomAddress(), index: 0, action: "commit" }] };
    const { fetch, requests } = fakeFetch({ "POST /api/solana/vaults/prepare-set-commitments": { status: 200, body: prepareBody }, ...(statusRoutes as Record<string, never>) });
    const client = createAqua0Client({ fetch, retry: { baseDelayMs: 1 } });
    const prepared = (await client.prepareCommit({
      chainId: SOLANA_CHAIN_ID,
      owner,
      pair: [USDC_SOL, MYRC],
      amounts: [12_000_000n, 50_000_000n],
      range: { tickLower: -15200, tickUpper: -13200 },
      strategies: [{ strategyId: S1 }],
    })) as PreparedSolana;
    return { client, prepared, requests };
  };
  const run = { pollIntervalMs: 1 };

  it("submits once, reads the status after a lost answer, and polls until confirmed", async () => {
    const kp = await generateKeyPairSigner();
    const { client, prepared, requests } = await setup(kp.address, {
      "POST /api/solana/vaults/transactions/req-1/submit": { status: 503, body: { code: "SOLANA_UNAVAILABLE" } },
      "GET /api/solana/vaults/transactions/req-1": [
        { status: 200, body: { requestId: "req-1", status: "submitted", signature: "sig1" } },
        { status: 200, body: { requestId: "req-1", status: "confirmed", signature: "sig1" } },
      ],
    });
    const seen: ExecutionStatus[] = [];
    const body = requests[0]!.body as { payer: string; backings: { amounts: string[] }[] };
    expect(body.payer).toBe("owner");
    expect(body.backings[0]!.amounts).toEqual(["50000000", "12000000"]);
    const result = await signedBy(client, { solanaWallet: kp }).execute(prepared, { ...run, onStatus: (s) => void seen.push(s) });
    const step = { chainId: SOLANA_CHAIN_ID, index: 0, id: "sig1", requestId: "req-1" };
    expect(result.steps).toEqual([step]);
    expect(seen).toEqual([{ kind: "signing", chainId: SOLANA_CHAIN_ID, description: "Commit" }, { kind: "sent", ...step }, { kind: "landed", ...step }]);
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(1);
  });
  it("treats 409 as already sent and reads the status", async () => {
    const kp = await generateKeyPairSigner();
    const { client, prepared, requests } = await setup(kp.address, {
      "POST /api/solana/vaults/transactions/req-1/submit": { status: 409, body: { code: "ALREADY_SUBMITTED" } },
      "GET /api/solana/vaults/transactions/req-1": { status: 200, body: { requestId: "req-1", status: "confirmed", signature: "s" } },
    });
    await expect(signedBy(client, { solanaWallet: kp }).execute(prepared, run)).resolves.toBeTruthy();
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(1);
  });
  it("stops on a refused submit, sends it once, and keeps the API's code", async () => {
    const kp = await generateKeyPairSigner();
    const { client, prepared, requests } = await setup(kp.address, {
      "POST /api/solana/vaults/transactions/req-1/submit": { status: 422, body: { code: "SUBMIT_REFUSED", message: "This transaction was not sent. Try again." } },
    });
    const error = await signedBy(client, { solanaWallet: kp }).execute(prepared, run).catch((e: unknown) => e);
    expect(isAqua0ApiError(error, "SUBMIT_REFUSED")).toBe(true);
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(1);
  });
  it("submits the same bytes again only when the status shows it never arrived", async () => {
    const kp = await generateKeyPairSigner();
    const { client, prepared, requests } = await setup(kp.address, {
      "POST /api/solana/vaults/transactions/req-1/submit": [{ status: 503, body: {} }, { status: 200, body: { requestId: "req-1", status: "confirmed", signature: "s" } }],
      "GET /api/solana/vaults/transactions/req-1": { status: 200, body: { requestId: "req-1", status: "pending_signature" } },
    });
    await signedBy(client, { solanaWallet: kp }).execute(prepared, run);
    const submits = requests.filter((r) => r.path.endsWith("/submit"));
    expect(submits).toHaveLength(2);
    expect(submits[0]!.body).toEqual(submits[1]!.body);
  });
  it("reports a failed request", async () => {
    const kp = await generateKeyPairSigner();
    const { client, prepared } = await setup(kp.address, {
      "POST /api/solana/vaults/transactions/req-1/submit": { status: 200, body: { requestId: "req-1", status: "failed", error: "custom program error" } },
    });
    const e = await signedBy(client, { solanaWallet: kp }).execute(prepared, run).catch((x) => x);
    expect(e).toBeInstanceOf(SolanaTransactionFailedError);
    expect(e.reason).toBe("custom program error");
  });
  it("refuses a step whose expiry cannot be read, before anything is signed", async () => {
    const kp = await generateKeyPairSigner();
    const { client, prepared, requests } = await setup(kp.address, {});
    for (const expiresAt of ["", "not a date", "2999-01-01T00:00:00"]) {
      const bad = { ...prepared, steps: prepared.steps.map((s) => ({ ...s, expiresAt })) };
      await expect(signedBy(client, { solanaWallet: kp }).execute(bad, run)).rejects.toMatchObject({ name: "VerificationError", field: "expiresAt" });
    }
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(0);
  });
  it("refuses to sign after expiresAt, and refuses a signer that is not the owner", async () => {
    const kp = await generateKeyPairSigner();
    const { client, prepared, requests } = await setup(kp.address, {}, -1);
    await expect(signedBy(client, { solanaWallet: kp }).execute(prepared, run)).rejects.toBeInstanceOf(PreparedExpiredError);
    const other = await generateKeyPairSigner();
    await expect(signedBy(client, { solanaWallet: other }).execute(prepared, run)).rejects.toBeInstanceOf(SignerMismatchError);
    expect(requests.filter((r) => r.path.endsWith("/submit"))).toHaveLength(0);
  });
  it("caps the local signing window at about 50 s from prepare", async () => {
    const kp = await generateKeyPairSigner();
    const { prepared } = await setup(kp.address, {}, 10 * 60_000);
    expect(Date.parse(prepared.steps[0]!.expiresAt) - Date.now()).toBeLessThanOrEqual(50_000);
  });
  it("stops polling on abort", async () => {
    const kp = await generateKeyPairSigner();
    const { client, prepared } = await setup(kp.address, {
      "POST /api/solana/vaults/transactions/req-1/submit": { status: 200, body: { requestId: "req-1", status: "submitted" } },
      "GET /api/solana/vaults/transactions/req-1": { status: 200, body: { requestId: "req-1", status: "submitted" } },
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await expect(signedBy(client, { solanaWallet: kp }).execute(prepared, { pollIntervalMs: 5, signal: controller.signal })).rejects.toBeInstanceOf(AbortedError);
  });
});

void vi;
void getBase64Decoder;
