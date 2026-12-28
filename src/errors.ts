/**
 * Every error the SDK throws. Each failure mode has its own class, so you can branch with `instanceof`.
 * API refusals are one class, `Aqua0ApiError`, keyed on the API's `code`.
 */
import type { components } from "./generated/api.js";
import type { CommitStatus, ExecutedStep, WaitingOption } from "./types.js";

/** Base class for every SDK error. */
export class Aqua0Error extends Error {
  override readonly name: string = "Aqua0Error";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/**
 * The codes the API's own spec lists. Any other string can still arrive. `RATE_LIMITED` and `VAULT_FULL` are not in the
 * spec, and stay here so code that names them compiles.
 */
export type KnownApiErrorCode = components["schemas"]["ErrorCode"] | "RATE_LIMITED" | "VAULT_FULL";

/** The API refused a request. Branch on `code`, never on `message`. */
export class Aqua0ApiError extends Aqua0Error {
  override readonly name: string = "Aqua0ApiError";
  readonly status: number;
  readonly code: KnownApiErrorCode | (string & {});
  /** The API's own message, without the request in front of it. */
  readonly apiMessage: string;
  readonly details: Record<string, unknown> | undefined;
  readonly requestId: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly method: string;
  readonly path: string;
  constructor(init: {
    status: number;
    code: string;
    message: string;
    details?: Record<string, unknown> | undefined;
    requestId?: string | undefined;
    retryAfterSeconds?: number | undefined;
    method: string;
    path: string;
  }) {
    super(`${init.method} ${init.path} failed with ${init.status} ${init.code}: ${init.message}`);
    this.status = init.status;
    this.code = init.code;
    this.apiMessage = init.message;
    this.details = init.details;
    this.requestId = init.requestId;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.method = init.method;
    this.path = init.path;
  }
}

/** True when `error` is an API refusal, and when `code` is given, one with that code. */
export function isAqua0ApiError(error: unknown, code?: KnownApiErrorCode | (string & {})): error is Aqua0ApiError {
  return error instanceof Aqua0ApiError && (code === undefined || error.code === code);
}

/** The request never got an HTTP answer: DNS, TLS, a reset connection or a timeout. */
export class NetworkError extends Aqua0Error {
  override readonly name: string = "NetworkError";
  readonly timedOut: boolean;
  constructor(message: string, options: { cause?: unknown; timedOut?: boolean } = {}) {
    super(message, { cause: options.cause });
    this.timedOut = options.timedOut ?? false;
  }
}

/** Your AbortSignal fired. Nothing more is sent after this, but a step that was already sent can still land. */
export class AbortedError extends Aqua0Error {
  override readonly name: string = "AbortedError";
  constructor(options?: { cause?: unknown }) {
    super("The request was aborted by your AbortSignal.", options);
  }
}

/** Retrying stopped because it reached the `maxAttempts` you set. `cause` is the last failure. */
export class RetriesExhaustedError extends Aqua0Error {
  override readonly name: string = "RetriesExhaustedError";
  readonly attempts: number;
  constructor(attempts: number, cause: unknown) {
    super(`Gave up after ${attempts} attempt${attempts === 1 ? "" : "s"}. The last one failed with: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.attempts = attempts;
  }
}

/** The API answered 2xx with a body that does not have the documented shape. */
export class InvalidApiResponseError extends Aqua0Error {
  override readonly name: string = "InvalidApiResponseError";
  readonly path: string;
  constructor(path: string, problem: string) {
    super(`The API answer for ${path} is malformed: ${problem}. Nothing was signed.`);
    this.path = path;
  }
}

/** An argument you passed is not valid. `field` names it. */
export class InvalidInputError extends Aqua0Error {
  override readonly name: string = "InvalidInputError";
  readonly field: string;
  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.field = field;
  }
}

/** The chain id is not one Aqua0 runs on. */
export class ChainNotSupportedError extends Aqua0Error {
  override readonly name: string = "ChainNotSupportedError";
  readonly chainId: number;
  constructor(chainId: number) {
    super(`Chain ${chainId} is not an Aqua0 chain. Use a chain from GET /api/vaults/chains.`);
    this.chainId = chainId;
  }
}

/** The chain's vault registry holds no asset vault for this token. */
export class UnknownVaultError extends Aqua0Error {
  override readonly name: string = "UnknownVaultError";
  readonly chainId: number;
  readonly asset: string;
  constructor(chainId: number, asset: string) {
    super(`The vault registry on chain ${chainId} holds no asset vault for ${asset}.`);
    this.chainId = chainId;
    this.asset = asset;
  }
}

/** A chain feature needs an optional peer dependency that is not installed. */
export class MissingPeerDependencyError extends Aqua0Error {
  override readonly name: string = "MissingPeerDependencyError";
  readonly packageName: string;
  constructor(packageName: string, cause?: unknown) {
    super(`This needs ${packageName}. Install it next to @aqua0/sdk.`, { cause });
    this.packageName = packageName;
  }
}

/** EVM verification reads the asset vault from the chain's vault registry through your own RPC, and none was given. */
export class MissingEvmReaderError extends Aqua0Error {
  override readonly name: string = "MissingEvmReaderError";
  readonly chainId: number;
  constructor(chainId: number) {
    super(`Checking calls on chain ${chainId} reads its vault registry through your own RPC. Pass your viem wallet to createAqua0Client, or an evmReader.`);
    this.chainId = chainId;
  }
}

/** A Solana transaction names accounts through a lookup table, which is read through your own RPC, and none was given. */
export class MissingSolanaRpcError extends Aqua0Error {
  override readonly name: string = "MissingSolanaRpcError";
  constructor(why = "This Solana transaction uses a lookup table, which is read through your own RPC.") {
    super(`${why} Pass solanaRpc to createAqua0Client.`);
  }
}

/** `execute` got a prepared value for a chain kind the client has no wallet for. */
export class MissingSignerError extends Aqua0Error {
  override readonly name: string = "MissingSignerError";
  readonly kind: "evm" | "solana";
  constructor(kind: "evm" | "solana") {
    super(`This prepared value needs ${kind === "evm" ? "an EVM" : "a Solana"} wallet. Pass ${kind === "evm" ? "wallet" : "solanaWallet"} to createAqua0Client.`);
    this.kind = kind;
  }
}

/** The signing account is not the one the value was prepared for. */
export class SignerMismatchError extends Aqua0Error {
  override readonly name: string = "SignerMismatchError";
  readonly expected: string;
  readonly actual: string;
  constructor(expected: string, actual: string) {
    super(`Prepared for ${expected} but the signer is ${actual}. The signer must be the account it was prepared for. Nothing was sent.`);
    this.expected = expected;
    this.actual = actual;
  }
}

/** The wallet is on another chain than the prepared calls. */
export class WrongChainError extends Aqua0Error {
  override readonly name: string = "WrongChainError";
  readonly expected: number;
  readonly actual: number;
  constructor(expected: number, actual: number) {
    super(`The calls are for chain ${expected} but the wallet is on chain ${actual}. Switch the wallet first. Nothing was sent.`);
    this.expected = expected;
    this.actual = actual;
  }
}

/** A prepared transaction or trade passed its `expiresAt`. Prepare it again. */
export class PreparedExpiredError extends Aqua0Error {
  override readonly name: string = "PreparedExpiredError";
  readonly requestId: string;
  readonly expiresAt: string;
  constructor(requestId: string, expiresAt: string) {
    super(`Request ${requestId} expired at ${expiresAt}. Prepare it again. Nothing was sent.`);
    this.requestId = requestId;
    this.expiresAt = expiresAt;
  }
}

/**
 * A prepared transaction does not match what you asked for or the pinned addresses.
 * Nothing was signed. Subclasses name the kind of mismatch, `field` names where.
 */
export class VerificationError extends Aqua0Error {
  override readonly name: string = "VerificationError";
  readonly field: string;
  constructor(field: string, message: string) {
    super(`${message} Nothing was signed.`);
    this.field = field;
  }
}

/** A call goes to another contract than the pinned one. */
export class UnexpectedTargetError extends VerificationError {
  override readonly name: string = "UnexpectedTargetError";
}

/** A call's calldata decodes to another function or other arguments than you asked for. */
export class CalldataMismatchError extends VerificationError {
  override readonly name: string = "CalldataMismatchError";
}

/** The API returned more or fewer calls or transactions than the request needs. */
export class UnexpectedCallCountError extends VerificationError {
  override readonly name: string = "UnexpectedCallCountError";
}

/** A call carries native value. Aqua0 vault calls never do. */
export class UnexpectedValueError extends VerificationError {
  override readonly name: string = "UnexpectedValueError";
}

/** A Solana transaction holds an instruction, account or signer outside the allowed shape. */
export class UnexpectedInstructionError extends VerificationError {
  override readonly name: string = "UnexpectedInstructionError";
}

/** A Solana transaction would cost the owner more lamports than the cap you set, or could when `upperBound` is true. */
export class SolanaCostAboveCapError extends VerificationError {
  override readonly name: string = "SolanaCostAboveCapError";
  readonly lamports: bigint;
  readonly maxLamports: bigint;
  /** True when the rent rate could not be read, so `lamports` is an upper bound and not the cost. */
  readonly upperBound: boolean;
  constructor(lamports: bigint, maxLamports: bigint, upperBound = false) {
    super(
      "lamports",
      upperBound
        ? `The transaction could cost your wallet up to ${lamports} lamports, above the cap of ${maxLamports}. This is an upper bound, because the rent rate was not read. Pass solanaRpc to createAqua0Client, or check that it answers.`
        : `The transaction costs your wallet ${lamports} lamports, above the cap of ${maxLamports}.`,
    );
    this.lamports = lamports;
    this.maxLamports = maxLamports;
    this.upperBound = upperBound;
  }
}

/** The signer changed the Solana transaction, or its signature does not verify over the prepared bytes. */
export class SolanaTransactionModifiedError extends VerificationError {
  override readonly name: string = "SolanaTransactionModifiedError";
}

/**
 * One step of an execution failed. `completed` lists the steps that already landed. When `outcomeUnknown` is true the
 * step may have landed too, so look it up before you prepare again.
 */
export class ExecutionError extends Aqua0Error {
  override readonly name: string = "ExecutionError";
  readonly stepIndex: number;
  readonly completed: readonly ExecutedStep[];
  /** The step's own transaction, when its id is known but its outcome could not be read. */
  readonly sent: string | undefined;
  /** True when the step was sent or may have been, and how it ended could not be read. */
  readonly outcomeUnknown: boolean;
  constructor(message: string, stepIndex: number, completed: readonly ExecutedStep[], options?: { cause?: unknown; sent?: string; outcomeUnknown?: boolean }) {
    super(message, options);
    this.stepIndex = stepIndex;
    this.completed = completed;
    this.sent = options?.sent;
    this.outcomeUnknown = options?.outcomeUnknown ?? false;
  }
}

/** An EVM transaction was mined and reverted. Later steps were not sent. */
export class TransactionRevertedError extends ExecutionError {
  override readonly name: string = "TransactionRevertedError";
  readonly hash: string;
  constructor(hash: string, stepIndex: number, completed: readonly ExecutedStep[]) {
    super(`Step ${stepIndex} reverted on chain (${hash}). Later steps were not sent.`, stepIndex, completed);
    this.hash = hash;
  }
}

/**
 * The wallet cancelled the transaction or sent another call in its place, so this step did not land and never will.
 * Later steps were not sent. `replacedBy` is the transaction that landed instead.
 */
export class TransactionReplacedError extends ExecutionError {
  override readonly name: string = "TransactionReplacedError";
  readonly hash: string;
  readonly replacedBy: string;
  constructor(hash: string, replacedBy: string, stepIndex = 0, completed: readonly ExecutedStep[] = []) {
    super(`Step ${stepIndex} did not land: your wallet cancelled ${hash} or replaced it with another call, which landed as ${replacedBy}. Later steps were not sent.`, stepIndex, completed);
    this.hash = hash;
    this.replacedBy = replacedBy;
  }
}

/** A Solana request ended as failed or expired. Later steps were not sent. */
export class SolanaTransactionFailedError extends ExecutionError {
  override readonly name: string = "SolanaTransactionFailedError";
  readonly requestId: string;
  readonly status: "failed" | "expired";
  readonly signature: string | undefined;
  readonly reason: string | undefined;
  constructor(init: { requestId: string; status: "failed" | "expired"; signature?: string; reason?: string; stepIndex: number; completed: readonly ExecutedStep[] }) {
    super(
      `Solana request ${init.requestId} ended as ${init.status}${init.reason ? ` (${init.reason})` : ""}. Later steps were not sent.`,
      init.stepIndex,
      init.completed,
    );
    this.requestId = init.requestId;
    this.status = init.status;
    this.signature = init.signature;
    this.reason = init.reason;
  }
}

/**
 * Some steps landed and a later one did not. The two sides of a commitment can then be out of step.
 * Read your commitments and prepare again. `cause` is the step's own failure.
 */
export class PartialExecutionError extends ExecutionError {
  override readonly name: string = "PartialExecutionError";
}

/** Refusals more liquidity would lift. */
const SHORT_OF_LIQUIDITY = new Set(["NOT_ENOUGH_BACKING", "AQUA_ONE_WAY", "AQUA_DEPTH", "INSUFFICIENT_LIQUIDITY", "FILL_TOO_LARGE"]);

/** What to try next, by what the API said of a swap that waits. An API that says nothing leaves it to `allowWaiting` to find out. */
function nextStep(short: boolean, waiting: WaitingOption | undefined): string {
  if (waiting?.status === "ok") return " A swap that waits for liquidity from other chains can fill it. Set allowWaiting: true to prepare one. Your input is then held until it is paid or refunded.";
  if (waiting && waiting.error.code !== "CROSSCHAIN_UNAVAILABLE") return " Try a smaller amount.";
  return short ? " Try a smaller amount, or set allowWaiting: true to let it wait for liquidity from other chains." : "";
}

/**
 * No market can fill this swap now. `reasons` holds the API's refusal for each market, and `shortOfLiquidity` says more
 * liquidity would lift one. `waiting` is the swap that can wait for it, or why none can, when the API says.
 */
export class NoSwapRouteError extends Aqua0Error {
  override readonly name: string = "NoSwapRouteError";
  readonly reasons: readonly { code: string; message: string }[];
  readonly shortOfLiquidity: boolean;
  readonly waiting?: WaitingOption;
  constructor(reasons: readonly { code: string; message: string }[], short = reasons.some((r) => SHORT_OF_LIQUIDITY.has(r.code)), options: ErrorOptions & { waiting?: WaitingOption } = {}) {
    const { waiting, ...cause } = options;
    super(`No market can fill this swap now${reasons[0] ? `: ${reasons[0].message}` : "."}${nextStep(short, waiting)}`, cause);
    if (waiting) this.waiting = waiting;
    this.reasons = reasons;
    this.shortOfLiquidity = short;
  }
}

/** Opening this market costs a network fee above your `maxNetworkFee`. Nothing was sent. */
export class NetworkFeeAboveMaxError extends Aqua0Error {
  override readonly name: string = "NetworkFeeAboveMaxError";
  /** In the native token's smallest unit. */
  readonly amount: string;
  readonly maxNetworkFee: string;
  constructor(amount: string, maxNetworkFee: string, symbol = "native token") {
    super(`Opening this market takes a payment of ${amount} in the smallest unit of ${symbol}, above your maxNetworkFee of ${maxNetworkFee}. Raise it to accept. Nothing was sent.`);
    this.amount = amount;
    this.maxNetworkFee = maxNetworkFee;
  }
}

/**
 * The market is not known to be open. Payments already sent still count toward it for 24 hours: prepare the same market
 * again with `payments` and nothing is paid twice. `cause` is the failure.
 */
export class MarketNotOpenedError extends Aqua0Error {
  override readonly name: string = "MarketNotOpenedError";
  readonly strategyId: string;
  readonly payments: readonly `0x${string}`[];
  constructor(strategyId: string, payments: readonly `0x${string}`[], options?: { cause?: unknown }) {
    const { cause } = options ?? {};
    const why = cause instanceof Error ? ` ${cause.message}` : "";
    const lost = cause instanceof ExecutionError && cause.outcomeUnknown && cause.sent === undefined ? " If your wallet shows the payment, prepare again with its hash in payments, so you do not pay twice." : "";
    super(`Market ${strategyId} is not open yet.${payments.length > 0 ? ` You paid with ${payments.join(", ")}. Prepare it again with these as payments, so you do not pay twice.` : ""}${why}${lost}`, options);
    this.strategyId = strategyId;
    this.payments = payments;
  }
}

/** The fresh quote no longer meets your bound. `amount` is what it offers now. Nothing was signed. */
export class PriceMovedError extends Aqua0Error {
  override readonly name: string = "PriceMovedError";
  readonly amount: string;
  constructor(amount: string, tradeType: "exactIn" | "exactOut") {
    super(`The price moved: it now ${tradeType === "exactIn" ? "pays" : "takes"} ${amount}. Nothing was signed.`);
    this.amount = amount;
  }
}

/** Fewer owners signed than the Safe needs. Nothing was sent. */
export class SafeSignaturesMissingError extends Aqua0Error {
  override readonly name: string = "SafeSignaturesMissingError";
  readonly needed: number;
  readonly signed: number;
  constructor(needed: number, signed: number) {
    super(`The Safe needs ${needed} owner signatures and has ${signed}. Nothing was sent.`);
    this.needed = needed;
    this.signed = signed;
  }
}

/** A Safe cannot start a cross-chain or waiting swap. It can swap on one chain, deposit, withdraw and commit. */
export class SafeTradeNotAllowedError extends Aqua0Error {
  override readonly name: string = "SafeTradeNotAllowedError";
  readonly safe: string;
  constructor(safe: string) {
    super(`${safe} is a Safe, and a Safe cannot start a cross-chain or waiting swap. Use a same-chain swap, or another wallet. Nothing was signed.`);
    this.safe = safe;
  }
}

/** The signer cannot sign typed data, which a cross-chain or waiting swap needs. */
export class TypedDataNotSupportedError extends Aqua0Error {
  override readonly name: string = "TypedDataNotSupportedError";
  constructor() {
    super("This wallet cannot sign typed data. Use a viem WalletClient, or add signTypedData to your own signer. Nothing was signed.");
  }
}

/** A signature you collected does not verify for its signer. Nothing was submitted. */
export class BadSignatureError extends VerificationError {
  override readonly name: string = "BadSignatureError";
}

/**
 * A cross-chain or waiting swap was sent, but how it ended could not be read. It may be running. Read
 * `swapStatus({ tradeId })` before you prepare another one. `cause` is the lost answer.
 */
export class TradeOutcomeUnknownError extends Aqua0Error {
  override readonly name: string = "TradeOutcomeUnknownError";
  readonly tradeId: string;
  constructor(tradeId: string, options?: { cause?: unknown }) {
    super(`Swap ${tradeId} was sent, but its outcome could not be read. It may be running. Read swapStatus({ tradeId }) before preparing another.`, options);
    this.tradeId = tradeId;
  }
}

/** A commit across chains was sent, but how it ended could not be read. Read `commitStatus(approvalId)` before you prepare another. `cause` is the lost answer. */
export class CommitOutcomeUnknownError extends Aqua0Error {
  override readonly name: string = "CommitOutcomeUnknownError";
  readonly approvalId: string;
  constructor(approvalId: string, options?: { cause?: unknown }) {
    super(`Commit ${approvalId} was sent, but its outcome could not be read. It may be running. Read commitStatus("${approvalId}") before preparing another.`, options);
    this.approvalId = approvalId;
  }
}

/** A commit across chains did not land on every chain. The chains that are `applied` keep it. `commit` says how each one stands. */
export class CommitIncompleteError extends Aqua0Error {
  override readonly name: string = "CommitIncompleteError";
  readonly commit: CommitStatus;
  constructor(commit: CommitStatus) {
    const missed = commit.chains.filter((c) => c.state !== "applied").map((c) => `chain ${c.chainId} ${c.state}${c.error ? ` (${c.error})` : ""}`);
    super(`The commit did not land everywhere: ${missed.join(", ")}. Send a failed chain again with retryCommit until ${commit.expiresAt}, or prepare a new commit.`);
    this.commit = commit;
  }
}

/**
 * A swap's refund cannot be claimed now. `reason` says why: its refund time has not come, it already paid out or was
 * refunded (`settled`), or the chain holds no tokens for it (`not-found`), because it never started or already ended.
 */
export class RefundNotAvailableError extends Aqua0Error {
  override readonly name: string = "RefundNotAvailableError";
  readonly tradeId: string;
  readonly reason: "too-early" | "settled" | "not-found";
  /** Unix seconds from which the refund opens, when it is too early. */
  readonly refundAfter: number | undefined;
  constructor(tradeId: string, reason: "too-early" | "settled" | "not-found", refundAfter?: number) {
    const why = { "too-early": `a refund opens at ${refundAfter ? new Date(refundAfter * 1000).toISOString() : "its refund time"}, if the swap still holds your tokens then`, settled: "the swap already paid out or was refunded", "not-found": "the chain holds none of your tokens for it, so it never started or it already ended" };
    super(`Swap ${tradeId} cannot be refunded now: ${why[reason]}. Nothing was signed.`);
    this.tradeId = tradeId;
    this.reason = reason;
    this.refundAfter = refundAfter;
  }
}
