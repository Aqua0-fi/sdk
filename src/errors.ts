/**
 * Every error the SDK throws. Each failure mode has its own class, so you can branch with `instanceof`.
 * API refusals are one class, `Aqua0ApiError`, keyed on the API's `code`.
 */

/** Base class for every SDK error. */
export class Aqua0Error extends Error {
  override readonly name: string = "Aqua0Error";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** Codes the API documents for the flows this SDK covers. Any other string can still arrive. */
export type KnownApiErrorCode =
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "VAULT_PAUSED"
  | "VAULT_MISMATCH"
  | "MAINTENANCE"
  | "ONE_SIDED_COMMITMENT"
  | "INVALID_RANGE"
  | "RANGE_EXCLUDES_PRICE"
  | "ASSET_NOT_IN_PAIR"
  | "UNKNOWN_STRATEGY"
  | "NO_PRINCIPAL"
  | "CONCENTRATED_ONLY"
  | "BACKING_BELOW_MINIMUM"
  | "BACKING_UNPRICED"
  | "REQUEST_EXPIRED"
  | "SIGNED_TRANSACTION_REJECTED"
  | "SUBMIT_REFUSED"
  | "TOKEN_ACCOUNT_BLOCKED"
  | "FEE_SHORTFALL"
  | "PRINCIPAL_BELOW_MINIMUM"
  | "VAULT_FULL"
  | "PRICE_IMPACT_ABOVE_MAX"
  | "PRICE_MOVED"
  | "BOUND_TOO_LOOSE"
  | "ROUTE_UNAVAILABLE"
  | "NOT_ENOUGH_BACKING"
  | "RANGE_REFILLING"
  | "POOL_OFF_MARKET"
  | "MIN_TRADE_SIZE"
  | "BACKING_RESERVATION_CONFLICT"
  | "REQUEST_CONFLICT"
  | "CROSSCHAIN_ABOVE_MAX_IN"
  | "CROSSCHAIN_NO_MARKET"
  | "CROSSCHAIN_BALANCE"
  | "CROSSCHAIN_PERMIT2_ALLOWANCE"
  | "CROSSCHAIN_BAD_SIGNATURE"
  | "CROSSCHAIN_BAD_TRANSACTION"
  | "CROSSCHAIN_TRADE_SIGNED"
  | "CROSSCHAIN_TRADE_EXPIRED"
  | "CROSSCHAIN_TRADE_NOT_FOUND"
  | "CROSSCHAIN_UNAVAILABLE"
  | "RATE_LIMITED";

/** The API refused a request. Branch on `code`, never on `message`. */
export class Aqua0ApiError extends Aqua0Error {
  override readonly name: string = "Aqua0ApiError";
  readonly status: number;
  readonly code: KnownApiErrorCode | (string & {});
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

/** Your AbortSignal fired. Nothing more is sent after this. */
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
    super(`Gave up after ${attempts} attempts. The last failure is in cause.`, { cause });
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

/** A Solana transaction would cost the owner more lamports than the cap you set. */
export class SolanaCostAboveCapError extends VerificationError {
  override readonly name: string = "SolanaCostAboveCapError";
  readonly lamports: bigint;
  readonly maxLamports: bigint;
  constructor(lamports: bigint, maxLamports: bigint) {
    super("lamports", `The transaction costs your wallet ${lamports} lamports, above the cap of ${maxLamports}.`);
    this.lamports = lamports;
    this.maxLamports = maxLamports;
  }
}

/** The signer changed the Solana transaction, or its signature does not verify over the prepared bytes. */
export class SolanaTransactionModifiedError extends VerificationError {
  override readonly name: string = "SolanaTransactionModifiedError";
}

/** One step of an execution failed. `completed` lists the steps that already landed. */
export class ExecutionError extends Aqua0Error {
  override readonly name: string = "ExecutionError";
  readonly stepIndex: number;
  readonly completed: readonly ExecutedStep[];
  constructor(message: string, stepIndex: number, completed: readonly ExecutedStep[], options?: { cause?: unknown }) {
    super(message, options);
    this.stepIndex = stepIndex;
    this.completed = completed;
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
const SHORT_OF_LIQUIDITY = new Set(["NOT_ENOUGH_BACKING", "AQUA_DEPTH", "INSUFFICIENT_LIQUIDITY", "FILL_TOO_LARGE"]);

/** No market can fill this swap now. `reasons` holds the API's refusal for each market, and `shortOfLiquidity` says more liquidity would lift one. */
export class NoSwapRouteError extends Aqua0Error {
  override readonly name: string = "NoSwapRouteError";
  readonly reasons: readonly { code: string; message: string }[];
  readonly shortOfLiquidity: boolean;
  constructor(reasons: readonly { code: string; message: string }[], short = reasons.some((r) => SHORT_OF_LIQUIDITY.has(r.code)), options?: ErrorOptions) {
    super(`No market can fill this swap now${reasons[0] ? `: ${reasons[0].message}` : "."}${short ? " Try a smaller amount, or set allowWaiting: true to let it wait for liquidity from other chains." : ""}`, options);
    this.reasons = reasons;
    this.shortOfLiquidity = short;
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

/** A swap's refund cannot be claimed now. `reason` says why. */
export class RefundNotAvailableError extends Aqua0Error {
  override readonly name: string = "RefundNotAvailableError";
  readonly tradeId: string;
  readonly reason: "too-early" | "settled" | "not-found";
  /** Unix seconds from which the refund opens, when it is too early. */
  readonly refundAfter: number | undefined;
  constructor(tradeId: string, reason: "too-early" | "settled" | "not-found", refundAfter?: number) {
    const why = { "too-early": `it opens at ${refundAfter ? new Date(refundAfter * 1000).toISOString() : "its refund time"}`, settled: "the swap already paid out or was refunded", "not-found": "the chain holds no open input for it" };
    super(`Swap ${tradeId} cannot be refunded now: ${why[reason]}. Nothing was signed.`);
    this.tradeId = tradeId;
    this.reason = reason;
    this.refundAfter = refundAfter;
  }
}

/** One step that landed, as returned by `execute`. */
export interface ExecutedStep {
  readonly index: number;
  /** EVM transaction hash, or Solana transaction signature. */
  readonly id: string;
  /** Solana only: the API request id. */
  readonly requestId?: string;
}
