// One signature for every chain, and the Solana link behind it. The approval, its id and the link transactions here come
// from the API's own encoders, so a match means the SDK signs what the vaults and the Solana program check.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeFunctionData, encodeFunctionResult, hashTypedData, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { getEvmChainAddresses } from "../src/addresses/index.js";
import type { EvmReader } from "../src/context.js";
import {
  BadSignatureError, CalldataMismatchError, CommitIncompleteError, CommitOutcomeUnknownError, createAqua0Client, InvalidInputError, PreparedExpiredError, SignerMismatchError, SOLANA_CHAIN_ID, SolanaCostAboveCapError,
  TypedDataNotSupportedError, UnexpectedCallCountError, UnexpectedInstructionError, UnexpectedTargetError, VerificationError,
  type ChainCommitmentInput, type CommitInput, type EvmSigner, type EvmTypedData, type ExecutionStatus, type MultiChainCommitInput, type PreparedEvm, type PreparedMultiChainCommit, type PreparedSolana,
} from "../src/index.js";
import { ASSET_VAULT_SET_COMMITMENTS_ABI } from "../src/verify/abis.js";
import { commitEntries, commitIdOf, commitRetryTypedData } from "../src/verify/commit.js";
import { verifySolanaPrepared } from "../src/verify/solana.js";
import { fakeFetch, fixture, recordedReader, signedBy, type FakeRoute } from "./helpers.js";

const f = fixture<{ lp: Hex; solanaOwner: string; strategy: string; now: number; vaults: Record<string, Hex>; approvalId: Hex; approval: PreparedMultiChainCommit["entries"]; retry: { chainId: number; issuedAt: number; hash: Hex }; link: string; safeLink: string; unlink: string }>("commits-built");
/** Anvil's well-known default dev account 1. It holds value only on local dev chains. */
const lp = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const SAFE = parseAbi(["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])", "function asset() view returns (address)"]);
const [MYRC, USDC, USDC_ARB] = ["0x3eD03E95DD894235090B3d4A49E0C3239EDcE59e", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"];
const [SOLANA_MYRC, SOLANA_USDC] = ["myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"];
const range = { tickLower: -291300, tickUpper: -290100 };
const [BASE_ID, ARB_ID] = [f.approval.evm[0]!.updates[0]!.strategyId, f.approval.evm[2]!.updates[0]!.strategyId];
const input: Omit<MultiChainCommitInput, "commitments"> & { commitments: [ChainCommitmentInput, ChainCommitmentInput, ChainCommitmentInput] } = {
  solanaOwner: f.solanaOwner,
  commitments: [
    { chainId: 8453, pair: [MYRC, USDC], amounts: [50n * 10n ** 18n, 12_000_000n], range, strategies: [{ strategyId: BASE_ID }] },
    { chainId: 42161, pair: [MYRC, USDC_ARB], amounts: [50n * 10n ** 18n, 12_000_000n], range, strategies: [{ strategyId: BigInt(ARB_ID) }] },
    { chainId: SOLANA_CHAIN_ID, pair: [SOLANA_MYRC, SOLANA_USDC], amounts: [50_000_000n, 12_000_000n], range: { tickLower: -14980, tickUpper: -13780 }, strategies: [{ strategyId: f.strategy }, { strategyId: f.strategy, position: 1, amounts: [0n, 0n] }] },
  ],
};

const reader = (safeOn?: number, others: Record<string, Hex> = {}): EvmReader => {
  const registry = recordedReader(f.vaults);
  return async (chainId, call) => {
    if (call.to.toLowerCase() === f.lp.toLowerCase()) {
      if (chainId !== safeOn) return "0x";
      return call.data === encodeFunctionData({ abi: SAFE, functionName: "getThreshold" }) ? encodeFunctionResult({ abi: SAFE, functionName: "getThreshold", result: 1n }) : encodeFunctionResult({ abi: SAFE, functionName: "getOwners", result: [f.lp] });
    }
    const asset = others[call.to.toLowerCase()];
    return asset ? encodeFunctionResult({ abi: SAFE, functionName: "asset", result: asset }) : registry(chainId, call);
  };
};
const signerOf = (over: Partial<EvmSigner> = {}) => {
  const signed: EvmTypedData[] = [];
  const signer: EvmSigner = {
    kind: "evm",
    getAddress: async () => lp.address,
    getChainId: async (id) => id,
    sendTransaction: async () => Promise.reject(new Error("a commit across chains sends nothing from the wallet")),
    waitForReceipt: async () => "success",
    signTypedData: async (t) => (signed.push(t), lp.signTypedData(t as never)),
    ...over,
  };
  return { signer, signed };
};
const ok = (body: unknown, status = 200): FakeRoute => ({ status, body });
const refuse = (status: number, code: string): FakeRoute => ok({ code, message: code }, status);
const deadline = f.approval.evm[0]!.deadline;
const statusOf = (...states: string[]) => ({ approvalId: f.approvalId, lp: f.lp, deadline, chains: states.map((state, i) => ({ chainId: ["8453", "42161", String(SOLANA_CHAIN_ID)][i], state, ...(state === "applied" ? { txHash: `0x${i}` } : state === "failed" ? { error: "the send failed" } : {}) })) });
const answer = { approvalId: f.approvalId, approval: f.approval, typedData: {} };
const [PREPARE, SUBMIT, READ, RETRY] = ["POST /api/vaults/approvals/prepare", "POST /api/vaults/approvals", `GET /api/vaults/approvals/${f.approvalId}`, `POST /api/vaults/approvals/${f.approvalId}/retry`];
const LINK = "POST /api/solana/vaults/link-remote/transactions";
const clientWith = (routes: Parameters<typeof fakeFetch>[0] = {}, evmReader = reader(), wallet: EvmSigner = signerOf().signer) => {
  const { fetch, requests } = fakeFetch({ [PREPARE]: ok(answer), ...routes });
  return { client: createAqua0Client({ fetch, evmReader, wallet, retry: { maxAttempts: 1 } }), requests };
};
const run = { pollIntervalMs: 1 };

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: f.now * 1000 }));
afterEach(() => void vi.useRealTimers());

describe("prepareCommit with commitments", () => {
  it("prepares a list of one as a commit on its chain, which your wallet sends", async () => {
    const [base, , solana] = input.commitments;
    for (const [list, alone, path] of [
      [{ solanaOwner: f.solanaOwner, commitments: [base] }, { solanaOwner: f.solanaOwner, ...base }, "/api/vaults/8453/prepare-set-commitments"],
      [{ owner: f.lp, solanaOwner: f.solanaOwner, commitments: [solana] }, { owner: f.solanaOwner, ...solana }, "/api/solana/vaults/prepare-set-commitments"],
    ] as [MultiChainCommitInput, CommitInput, string][]) {
      const [asList, asItem] = [clientWith(), clientWith()];
      await asList.client.prepareCommit(list).catch(() => undefined);
      await asItem.client.prepareCommit(alone).catch(() => undefined);
      expect(asList.requests.map((r) => r.path)).toEqual([path]);
      expect(asList.requests[0]!.body).toEqual(asItem.requests[0]!.body);
    }
  });

  it("refuses several items on one chain, and never mixes the two shapes", async () => {
    const { client, requests } = clientWith();
    const base = input.commitments[0]!;
    await expect(client.prepareCommit({ commitments: [base, { ...base, strategies: [{ strategyId: "7" }] }] })).rejects.toMatchObject({ name: "InvalidInputError", field: "commitments" });
    for (const field of ["chainId", "pair", "amounts", "range", "strategies"] as const) {
      const mixed = { ...input, [field]: base[field] } as MultiChainCommitInput;
      await expect(client.prepareCommit(mixed), field).rejects.toMatchObject({ name: "InvalidInputError", field });
    }
    expect(requests).toHaveLength(0);
  });

  it("builds the approval the API builds, from the intent and the pinned registry", async () => {
    const { client, requests } = clientWith();
    const prepared = await client.prepareCommit(input);
    expect(prepared).toMatchObject({ approvalId: f.approvalId, expiresAt: new Date(Number(deadline) * 1000).toISOString() });
    expect(prepared.entries).toEqual(f.approval);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toEqual({
      lp: f.lp,
      solanaOwner: f.approval.evm[0]!.solanaOwner,
      evm: f.approval.evm.map(({ chainId, vault, updates }) => ({ chainId, vault, updates })),
      solana: f.approval.solana.map(({ strategy, index, amount0, amount1, tickLower, tickUpper }) => ({ strategy, index, amount0, amount1, tickLower, tickUpper })),
    });
    const { checks } = await client.verify(JSON.parse(JSON.stringify(prepared)));
    expect(checks[0]).toContain("chain 8453, chain 42161, Solana");
  });

  it("puts two markets that share a token in one entry of its vault", async () => {
    const two = [input.commitments[0]!, { ...input.commitments[0]!, strategies: [{ strategyId: "7" }] }].map((c) => ({ ...c, amounts: ["1", "2"] as [string, string], strategies: c.strategies.map((s) => ({ strategyId: String(s.strategyId), position: 0 })) }));
    const { evm } = await commitEntries({ action: "multi-chain-commit", owner: f.lp, commitments: two }, { deadline: "1" }, reader());
    expect(evm.map((e) => e.updates.map((u) => u.strategyId))).toEqual([[BASE_ID, "7"], [BASE_ID, "7"]]);
    expect(evm[0]!.solanaOwner).toBe(`0x${"0".repeat(64)}`);
  });

  it("refuses an answer for anything else, whatever id it carries", async () => {
    const edit = (change: (a: typeof f.approval) => void) => {
      const approval = structuredClone(f.approval);
      change(approval);
      return { approval, approvalId: commitIdOf(approval) };
    };
    const answers = [
      edit((a) => (a.evm[0]!.updates[0]!.amount = "1")),
      edit((a) => (a.evm[1]!.vault = f.lp)),
      edit((a) => (a.evm[0]!.updates[0]!.tickLower -= 10)),
      edit((a) => (a.evm[0]!.solanaOwner = `0x${"1".repeat(64)}`)),
      edit((a) => a.evm.pop()),
      edit((a) => (a.solana[0]!.strategy = `0x${"1".repeat(64)}`)),
      { approval: f.approval, approvalId: `0x${"1".repeat(64)}` },
    ];
    for (const body of answers) await expect(clientWith({ [PREPARE]: ok(body) }).client.prepareCommit(input)).rejects.toBeInstanceOf(VerificationError);
  });

  it("refuses times that let the signature live too long, start later or end now", async () => {
    const timed = (seq: number, ends: number) => {
      const approval = structuredClone(f.approval);
      for (const e of approval.evm) Object.assign(e, { seq: String(seq), deadline: String(ends) });
      for (const e of approval.solana) e.deadline = String(ends);
      return clientWith({ [PREPARE]: ok({ approval, approvalId: commitIdOf(approval) }) }).client.prepareCommit(input);
    };
    await expect(timed(f.now, f.now + 3600)).resolves.toBeTruthy();
    await expect(timed(f.now, f.now + 4000)).rejects.toMatchObject({ field: "deadline" });
    await expect(timed(f.now - 100, f.now + 3550)).rejects.toMatchObject({ field: "seq" });
    await expect(timed(f.now + 400, f.now + 3000)).rejects.toMatchObject({ field: "seq" });
    await expect(timed(f.now - 100, f.now)).rejects.toBeInstanceOf(PreparedExpiredError);
    await expect(clientWith({ [PREPARE]: ok({ ...answer, approval: { evm: [], solana: [] } }) }).client.prepareCommit(input)).rejects.toMatchObject({ name: "InvalidApiResponseError" });
  });

  it("refuses a Safe on any of its chains", async () => {
    await expect(clientWith({}, reader(42161)).client.prepareCommit(input)).rejects.toMatchObject({ field: "owner" });
    await expect(clientWith({}, reader(1)).client.prepareCommit(input)).resolves.toBeTruthy();
  });

  it("refuses what can never be right, before any request", async () => {
    const { client, requests } = clientWith();
    const [base, , solana] = input.commitments as [(typeof input.commitments)[number], unknown, (typeof input.commitments)[number]];
    const bad: [Partial<MultiChainCommitInput>, string][] = [
      [{ commitments: [] }, "commitments"],
      [{ solanaOwner: undefined }, "solanaOwner"],
      [{ solanaOwner: f.lp }, "solanaOwner"],
      [{ owner: f.solanaOwner }, "owner"],
      [{ commitments: [base, solana, base] }, "commitments[2]"],
      [{ commitments: [{ ...base, amounts: [1n, 0n] }] }, "strategies[0].amounts"],
      [{ commitments: [base, { ...solana, strategies: Array.from({ length: 9 }, (_, position) => ({ strategyId: f.strategy, position })) }] }, "commitments"],
    ];
    for (const [over, field] of bad) await expect(client.prepareCommit({ ...input, ...over }), field).rejects.toMatchObject({ name: "InvalidInputError", field });
    expect(requests).toHaveLength(0);
  });

  it("does not pass a prepared value that was changed after", async () => {
    const { client } = clientWith();
    const prepared = await client.prepareCommit(input);
    const amount = structuredClone(prepared);
    amount.entries.evm[0]!.updates[0]!.amount = "1";
    const intent = structuredClone(prepared);
    intent.intent.commitments[0]!.amounts[0] = "1";
    for (const changed of [amount, { ...amount, approvalId: commitIdOf(amount.entries) }, intent, { ...prepared, expiresAt: new Date(0).toISOString() }]) {
      await expect(client.execute(changed, run)).rejects.toBeInstanceOf(VerificationError);
    }
  });
});

describe("execute of a commit across chains", () => {
  it("signs once, sends the entries, and waits until every chain has it", async () => {
    const { signer, signed } = signerOf();
    const { client, requests } = clientWith({ [SUBMIT]: ok(statusOf("pending", "pending", "pending"), 202), [READ]: [ok(statusOf("submitting", "applied", "pending")), ok(statusOf("applied", "applied", "applied"))] }, reader(), signer);
    const seen: string[] = [];
    const result = await client.execute(await client.prepareCommit(input), { ...run, onStatus: (s) => seen.push(s.kind === "commit" ? s.commit.chains.map((c) => c.state).join() : s.kind) });
    expect(signed).toHaveLength(1);
    expect(hashTypedData(signed[0] as never)).toBe(f.approvalId);
    expect(requests[1]!.body).toEqual({ approval: f.approval, signature: await lp.signTypedData(signed[0] as never) });
    expect(result).toMatchObject({ kind: "multi-chain-commit", status: "completed", steps: [{ chainId: 8453, index: 0, id: "0x0" }, { chainId: 42161, index: 1, id: "0x1" }, { chainId: SOLANA_CHAIN_ID, index: 2, id: "0x2" }], commit: { chains: [{ chainId: 8453, state: "applied" }, { chainId: 42161 }, { chainId: SOLANA_CHAIN_ID }] } });
    expect(seen).toEqual(["signing", "pending,pending,pending", "submitting,applied,pending", "applied,applied,applied"]);
  });

  it("says which chain missed it, and retries that one with a new signature", async () => {
    const { signer, signed } = signerOf();
    const { client, requests } = clientWith({ [SUBMIT]: ok(statusOf("applied", "failed", "applied"), 202), [RETRY]: ok(statusOf("applied", "submitting", "applied")), [READ]: ok(statusOf("applied", "applied", "applied")) }, reader(), signer);
    const error = await client.execute(await client.prepareCommit(input), run).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CommitIncompleteError);
    expect((error as Error).message).toContain("chain 42161 failed (the send failed)");
    const status = await client.retryCommit(f.approvalId, 42161, run);
    expect(status.chains[1]).toEqual({ chainId: 42161, state: "applied", transaction: "0x1" });
    const retry = requests.find((r) => r.path.endsWith("/retry?chain=42161"))!;
    expect(retry.body).toEqual({ issuedAt: String(f.now), signature: await lp.signTypedData(signed[1] as never) });
    expect(signed[1]!.primaryType).toBe("ApprovalRetry");
    expect(hashTypedData(commitRetryTypedData(f.approvalId, f.retry.chainId, f.retry.issuedAt) as never)).toBe(f.retry.hash);
    await expect(client.retryCommit("0x12", 42161)).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("throws when the retried chain misses it again, and not for another chain", async () => {
    const { client } = clientWith({ [RETRY]: ok(statusOf("failed", "failed", "applied")) });
    await expect(client.retryCommit(f.approvalId, 42161, run)).rejects.toBeInstanceOf(CommitIncompleteError);
    const other = clientWith({ [RETRY]: ok(statusOf("failed", "applied", "applied")) });
    await expect(other.client.retryCommit(f.approvalId, 42161, run)).resolves.toMatchObject({ chains: [{ state: "failed" }, { state: "applied" }, {}] });
  });

  it("reads the status when the answer is lost, and sends the same bytes again only when the API never saw it", async () => {
    const lost = refuse(503, "SERVICE_UNAVAILABLE");
    const taken = clientWith({ [SUBMIT]: lost, [READ]: ok(statusOf("applied", "applied", "applied")) });
    await expect(taken.client.execute(await taken.client.prepareCommit(input), run)).resolves.toMatchObject({ status: "completed" });
    expect(taken.requests.filter((r) => r.method === "POST")).toHaveLength(2);
    const unseen = clientWith({ [SUBMIT]: [lost, ok(statusOf("applied", "applied", "applied"), 202)], [READ]: refuse(404, "APPROVAL_NOT_FOUND") });
    await expect(unseen.client.execute(await unseen.client.prepareCommit(input), run)).resolves.toMatchObject({ status: "completed" });
    const sent = unseen.requests.filter((r) => r.path === "/api/vaults/approvals");
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    const unread = clientWith({ [SUBMIT]: lost, [READ]: refuse(400, "INVALID_REQUEST") });
    await expect(unread.client.execute(await unread.client.prepareCommit(input), run)).rejects.toBeInstanceOf(CommitOutcomeUnknownError);
  });

  it("stops waiting for a chain that never ends, once no chain takes the signature any more", async () => {
    const { client } = clientWith({ [SUBMIT]: ok(statusOf("applied", "pending", "applied"), 202), [RETRY]: ok(statusOf("applied", "submitting", "applied")), [READ]: ok(statusOf("applied", "pending", "applied")) });
    const prepared = await client.prepareCommit(input);
    const late = { ...run, onStatus: (s: ExecutionStatus) => void (s.kind === "commit" && vi.setSystemTime((Number(deadline) + 61) * 1000)) };
    await expect(client.execute(prepared, late)).rejects.toBeInstanceOf(CommitOutcomeUnknownError);
    await expect(client.retryCommit(f.approvalId, 42161, late)).rejects.toBeInstanceOf(CommitOutcomeUnknownError);
  });

  it("passes on a refusal, and says when it expired", async () => {
    const refused = clientWith({ [SUBMIT]: [refuse(400, "APPROVAL_IN_FLIGHT"), refuse(400, "APPROVAL_EXPIRED")] });
    const prepared = await refused.client.prepareCommit(input);
    await expect(refused.client.execute(prepared, run)).rejects.toMatchObject({ name: "Aqua0ApiError", code: "APPROVAL_IN_FLIGHT" });
    await expect(refused.client.execute(prepared, run)).rejects.toBeInstanceOf(PreparedExpiredError);
  });

  it("sends nothing when the wallet cannot sign it", async () => {
    const { client, requests } = clientWith();
    const prepared = await client.prepareCommit(input);
    const stranger = privateKeyToAccount(generatePrivateKey());
    const cases: [Partial<EvmSigner>, new (...a: never[]) => Error][] = [
      [{ getAddress: async () => stranger.address }, SignerMismatchError],
      [{ signTypedData: undefined }, TypedDataNotSupportedError],
      [{ isSafe: true }, InvalidInputError],
      [{ signTypedData: async (t) => stranger.signTypedData(t as never) }, BadSignatureError],
    ];
    for (const [over, error] of cases) await expect(signedBy(client, { wallet: signerOf(over).signer }).execute(prepared, run)).rejects.toBeInstanceOf(error);
    expect(requests).toHaveLength(1);
  });
});

describe("prepareCommit with a Solana wallet to name", () => {
  const OTHER = "0x9999999999999999999999999999999999999999" as Hex;
  const other = { asset: "0x8888888888888888888888888888888888888888" as Hex, vault: OTHER };
  const set = (to: Hex, updates: unknown[], owner: Hex = f.approval.evm[0]!.solanaOwner) => ({ to, data: encodeFunctionData({ abi: ASSET_VAULT_SET_COMMITMENTS_ABI, functionName: "setCommitments", args: [f.lp, updates as never, owner, "0x"] }), value: "0", description: "" });
  const own = f.approval.evm.slice(0, 2).map((e) => set(e.vault, e.updates.map((u) => ({ ...u, strategyId: BigInt(u.strategyId), amount: BigInt(u.amount) }))));
  const chain: EvmReader = async (chainId, call) => {
    if (call.to.toLowerCase() === getEvmChainAddresses(8453).vaultRegistry.toLowerCase() && call.data.toLowerCase().endsWith(other.asset.slice(2))) return `0x${other.vault.slice(2).padStart(64, "0")}`;
    return reader(undefined, { [OTHER]: other.asset, [f.lp.toLowerCase()]: other.asset, "0x7777777777777777777777777777777777777777": other.asset })(chainId, call);
  };
  const commit = (calls: unknown[], solanaOwner: string | undefined = f.solanaOwner) => {
    const { client, requests } = clientWith({ "POST /api/vaults/8453/prepare-set-commitments": ok({ calls }) }, chain);
    return { prepared: client.prepareCommit({ ...input.commitments[0]!, ...(solanaOwner ? { solanaOwner } : {}) }) as Promise<PreparedEvm>, requests };
  };
  it("names it on the pair's vaults and on the LP's others", async () => {
    const { prepared, requests } = commit([...own, set(OTHER, [])]);
    expect((await prepared).steps).toHaveLength(3);
    expect(requests[0]!.body).toMatchObject({ lp: f.lp, solanaOwner: f.solanaOwner });
    await expect(commit(own).prepared).resolves.toBeTruthy();
  });
  it("refuses another wallet, a commitment you did not ask for, and a contract that is no vault", async () => {
    await expect(commit([...own, set(OTHER, [], `0x${"1".repeat(64)}`)]).prepared).rejects.toBeInstanceOf(CalldataMismatchError);
    await expect(commit([...own, set(OTHER, [{ strategyId: 7n, position: 0, amount: 1n, tickLower: 0, tickUpper: 0 }])]).prepared).rejects.toBeInstanceOf(CalldataMismatchError);
    await expect(commit([...own, set("0x7777777777777777777777777777777777777777", [])]).prepared).rejects.toBeInstanceOf(UnexpectedTargetError);
    await expect(commit([...own, set(OTHER, []), set(OTHER, [])]).prepared).rejects.toBeInstanceOf(UnexpectedTargetError);
    await expect(commit(own.slice(0, 1)).prepared).rejects.toBeInstanceOf(UnexpectedCallCountError);
    await expect(commit(own, "").prepared).rejects.toBeInstanceOf(CalldataMismatchError);
  });
  it("is for an EVM chain only", async () => {
    await expect(clientWith().client.prepareCommit({ ...input.commitments[2]!, owner: f.solanaOwner, solanaOwner: f.solanaOwner })).rejects.toMatchObject({ field: "solanaOwner" });
  });
});

describe("prepareLinkSolana", () => {
  const link = (transaction: string, over: object = {}) => {
    const { client, requests } = clientWith({ [LINK]: ok({ requestId: "r", transaction, expiresAt: new Date((f.now + 60) * 1000).toISOString(), feePayer: f.solanaOwner, rentLamports: "1", feeLamports: "1" }) });
    return { prepared: client.prepareLinkSolana({ solanaOwner: f.solanaOwner, ...over }), requests };
  };
  const zero = `0x${"0".repeat(40)}`;
  it("links to your EVM wallet, to a Safe, or to nothing", async () => {
    const plain = link(f.link);
    expect((await plain.prepared).intent).toEqual({ action: "link", chainId: SOLANA_CHAIN_ID, owner: f.solanaOwner, evmOwner: f.lp });
    expect(plain.requests[0]!.body).toEqual({ owner: f.solanaOwner, remote: f.lp, approver: f.lp, payer: "owner" });
    const safe = link(f.safeLink, { evmOwner: f.lp, safeChainId: 8453 });
    expect((await verifySolanaPrepared(await safe.prepared, undefined)).checks.join()).toContain("Only this wallet commits or withdraws its own");
    expect(safe.requests[0]!.body).toEqual({ owner: f.solanaOwner, remote: f.lp, approver: zero, payer: "owner", chainId: 8453 });
    const none = link(f.unlink, { evmOwner: null });
    await none.prepared;
    expect(none.requests[0]!.body).toMatchObject({ remote: zero, approver: zero });
  });
  it("refuses a link to another account, or one that lets another wallet sign", async () => {
    await expect(link(f.unlink).prepared).rejects.toMatchObject({ field: "remote" });
    await expect(link(f.safeLink).prepared).rejects.toMatchObject({ field: "approver" });
    await expect(link(f.link, { evmOwner: f.lp, safeChainId: 8453 }).prepared).rejects.toMatchObject({ field: "approver" });
    await expect(link(f.link, { evmOwner: MYRC }).prepared).rejects.toMatchObject({ field: "remote" });
    await expect(link(f.link, { evmOwner: null, safeChainId: 8453 }).prepared).rejects.toMatchObject({ field: "safeChainId" });
    await expect(link(f.link, { evmOwner: zero }).prepared).rejects.toMatchObject({ field: "evmOwner" });
  });
  it("refuses changed bytes, another owner, and a cost above the cap", async () => {
    const prepared = await link(f.link).prepared;
    await expect(verifySolanaPrepared(prepared, undefined, { main: 1_000n })).rejects.toBeInstanceOf(SolanaCostAboveCapError);
    const stranger = { ...prepared, owner: f.strategy, intent: { ...prepared.intent, owner: f.strategy } } as PreparedSolana;
    await expect(verifySolanaPrepared(stranger, undefined)).rejects.toMatchObject({ field: "feePayer" });
    const wire = Buffer.from(f.link, "base64");
    let refused = 0;
    for (let i = 65; i < wire.length; i++) {
      const bent = Buffer.from(wire);
      bent[i]! ^= 1;
      const step = { ...prepared.steps[0]!, transaction: bent.toString("base64") };
      const bad = await verifySolanaPrepared({ ...prepared, steps: [step] }, undefined).then(() => false, (e: unknown) => e instanceof UnexpectedInstructionError || e instanceof SolanaCostAboveCapError);
      if (bad) refused++;
    }
    // Only the 32 blockhash bytes, the compute limit and an account flag may differ from what you asked for.
    expect(wire.length - 65 - refused).toBeLessThanOrEqual(38);
  });
});
