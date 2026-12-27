import { isPast, timeOf } from "../expiry.js";
import { CommitIncompleteError, CommitOutcomeUnknownError, isAqua0ApiError, MissingSignerError, PreparedExpiredError, SignerMismatchError, TypedDataNotSupportedError } from "../errors.js";
import type { EvmSigner, EvmTypedData } from "../signers.js";
import type { ExecutionResult, Hex, CommitStatus, PreparedMultiChainCommit } from "../types.js";
import { commitRetryTypedData, commitTypedData, safeCannotSign } from "../verify/commit.js";
import { checkTradeSignature } from "../verify/trade.js";
import type { Aqua0Client } from "./index.js";
import type { Report } from "./progress.js";
import { follow, submitOnce } from "./submit.js";

export interface CommitOptions {
  evm?: EvmSigner;
  signal?: AbortSignal;
  pollIntervalMs: number;
  report: Report;
}

const RUNNING = new Set(["pending", "submitting"]);
/** How long after the signature ends a send that went out in time may take to show. */
const LATE_MS = 60_000;

/** The wallet's signature over `typedData`, by its own key: the vaults and the API take no other here. */
async function signWith(evm: EvmSigner | undefined, owner: string | undefined, typedData: EvmTypedData, report: Report): Promise<Hex> {
  if (!evm || evm.kind !== "evm") throw new MissingSignerError("evm");
  if (evm.isSafe) throw safeCannotSign();
  const account = await evm.getAddress();
  if (owner !== undefined && account.toLowerCase() !== owner.toLowerCase()) throw new SignerMismatchError(owner, account);
  if (!evm.signTypedData) throw new TypedDataNotSupportedError();
  report({ kind: "signing", description: "Sign the commit" });
  return checkTradeSignature(typedData, await evm.signTypedData(typedData), account, "signature", undefined, undefined);
}

/** Signs a checked commit once, sends it, and waits until every chain has it. */
export async function executeMultiChainCommit(prepared: PreparedMultiChainCommit, client: Aqua0Client, options: CommitOptions): Promise<ExecutionResult> {
  const { approvalId, entries, intent, expiresAt } = prepared;
  const { signal, pollIntervalMs } = options;
  const signature = await signWith(options.evm, intent.owner, commitTypedData(entries), options.report);
  if (isPast(expiresAt)) throw new PreparedExpiredError(approvalId, expiresAt);
  const sent = await submitOnce({
    submit: () => client.advanced.submitCommit(entries, signature, signal),
    read: () => client.commitStatus(approvalId, signal),
    started: () => true,
    notFound: "APPROVAL_NOT_FOUND",
    refused: (error) => (isAqua0ApiError(error, "APPROVAL_EXPIRED") ? new PreparedExpiredError(approvalId, expiresAt) : undefined),
    unknown: (cause) => new CommitOutcomeUnknownError(approvalId, { cause }),
    expiresAt,
    signal,
    pollIntervalMs,
  });
  const commit = await followCommit(sent, () => true, client, options);
  if (commit.chains.some((c) => c.state !== "applied")) throw new CommitIncompleteError(commit);
  const steps = commit.chains.flatMap((c, index) => (c.transaction ? [{ chainId: c.chainId, index, id: c.transaction }] : []));
  return { kind: "multi-chain-commit", status: "completed", steps, commit };
}

/** Signs for one failed chain to be sent again, and waits until it lands. */
export async function retryCommit(approvalId: Hex, chainId: number, client: Aqua0Client, options: CommitOptions): Promise<CommitStatus> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const signature = await signWith(options.evm, undefined, commitRetryTypedData(approvalId, chainId, issuedAt), options.report);
  const sent = await client.advanced.submitCommitRetry(approvalId, chainId, issuedAt, signature, options.signal);
  const commit = await followCommit(sent, (c) => c.chainId === chainId, client, options);
  if (commit.chains.some((c) => c.chainId === chainId && c.state !== "applied")) throw new CommitIncompleteError(commit);
  return commit;
}

/** Waits until the watched chains end. No chain takes the signature after `expiresAt`, so waiting ends there too. */
async function followCommit(first: CommitStatus, watched: (chain: CommitStatus["chains"][number]) => boolean, client: Aqua0Client, options: CommitOptions): Promise<CommitStatus> {
  const running = (status: CommitStatus) => status.chains.some((c) => watched(c) && RUNNING.has(c.state));
  const last = await follow(first, {
    read: (signal) => client.commitStatus(first.approvalId, signal),
    done: (status) => !running(status) || Date.now() > timeOf(status.expiresAt) + LATE_MS,
    unknown: (cause) => new CommitOutcomeUnknownError(first.approvalId, { cause }),
    onStatus: (commit) => options.report({ kind: "commit", commit }),
    signal: options.signal,
    pollIntervalMs: options.pollIntervalMs,
  });
  if (running(last)) throw new CommitOutcomeUnknownError(first.approvalId);
  return last;
}
