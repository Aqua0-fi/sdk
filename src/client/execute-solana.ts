import { isPast } from "../expiry.js";
import { address, getBase58Decoder, getBase64Decoder, getBase64Encoder, getPublicKeyFromAddress, getTransactionEncoder, signatureBytes, verifySignature, type SignatureBytes } from "@solana/kit";
import {
  AbortedError,
  Aqua0ApiError,
  ExecutionError,
  InvalidApiResponseError,
  isAqua0ApiError,
  MissingSignerError,
  MissingSolanaRpcError,
  NetworkError,
  PartialExecutionError,
  PreparedExpiredError,
  SignerMismatchError,
  SolanaTransactionFailedError,
  SolanaTransactionModifiedError,
} from "../errors.js";
import type { ExecutedStep, ExecutionResult, PreparedSolana, SolanaStep, SolanaTransactionStatus } from "../types.js";
import type { SolanaSigner, SolanaWallet } from "../signers.js";
import { toSolanaSigner } from "../solana/wallet.js";
import { decodeWire } from "../verify/solana.js";
import type { SolanaRpcLike } from "../context.js";
import type { Aqua0Client } from "./index.js";
import type { Report } from "./progress.js";
import { wait } from "./wait.js";

interface Options {
  signal?: AbortSignal;
  pollIntervalMs: number;
  report: Report;
  now?: () => number;
}

/**
 * Signs one step with the owner's wallet and returns the signed transaction as base64. The signature must verify over the
 * exact prepared message bytes, so a signer cannot change what is sent.
 */
export async function signSolanaStep(step: SolanaStep, owner: string, wallet: SolanaWallet): Promise<string> {
  const signer = toSolanaSigner(wallet);
  const decoded = decodeWire(step.transaction);
  const ownerAddress = address(owner);
  if (!(ownerAddress in decoded.signatures)) throw new SolanaTransactionModifiedError("signers", "The prepared transaction has no signature slot for the owner.");
  const wire = new Uint8Array(getBase64Encoder().encode(step.transaction));
  const messageBytes = new Uint8Array(decoded.messageBytes);
  const signature = await signer.sign({ messageBytes: new Uint8Array(messageBytes), wire });
  if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new SolanaTransactionModifiedError("signature", "The signer did not return a 64-byte signature.");
  const key = await getPublicKeyFromAddress(ownerAddress);
  if (!(await verifySignature(key, signatureBytes(signature), messageBytes))) {
    throw new SolanaTransactionModifiedError("signature", "The signature does not verify over the prepared transaction. The signer may have changed it.");
  }
  const signatures = { ...decoded.signatures, [ownerAddress]: signature as SignatureBytes };
  const bytes = getTransactionEncoder().encode({ messageBytes: decoded.messageBytes, signatures } as never);
  return getBase64Decoder().decode(bytes);
}

const ACTION: Record<PreparedSolana["intent"]["action"], string> = {
  deposit: "Deposit",
  withdraw: "Withdraw",
  commit: "Commit",
  swap: "Swap",
  refund: "Refund the swap",
  link: "Link the wallets",
  "open-market": "Open the market",
  "create-vault": "Create the vault",
};
const signing = (prepared: PreparedSolana, step: SolanaStep) =>
  ({ kind: "signing", chainId: prepared.chainId, description: step.role === "setup" ? `Set up: ${step.setupStep ?? "accounts"}` : ACTION[prepared.intent.action] }) as const;

/** Signs, submits by request id, and reads the status of each step in order until it is final. */
export async function executeSolana(prepared: PreparedSolana, signer: SolanaSigner | undefined, client: Aqua0Client, options: Options): Promise<ExecutionResult> {
  const pause = () => wait(options.pollIntervalMs, options.signal);
  if (!signer || signer.kind !== "solana") throw new MissingSignerError("solana");
  if (signer.address !== prepared.owner) throw new SignerMismatchError(prepared.owner, signer.address);
  const now = options.now ?? Date.now;
  const submit = (id: string, signed: string) => (prepared.intent.action === "swap" ? client.advanced.submitSolanaSwap(id, signed, options.signal) : client.advanced.submitSolanaTransaction(id, signed, options.signal));
  const completed: ExecutedStep[] = [];
  const partial = (index: number, error: unknown): never => {
    if (completed.length === 0 || error instanceof AbortedError || (error instanceof ExecutionError && error.outcomeUnknown)) throw error;
    throw new PartialExecutionError(`Step ${index} did not land. Steps before it did.`, index, completed, { cause: error });
  };
  for (const [index, step] of prepared.steps.entries()) {
    const expired = () => isPast(step.expiresAt, now());
    if (expired()) partial(index, new PreparedExpiredError(step.requestId, step.expiresAt));
    options.report(signing(prepared, step));
    let signed: string;
    try {
      signed = await signSolanaStep(step, prepared.owner, signer);
    } catch (error) {
      return partial(index, error);
    }
    if (expired()) partial(index, new PreparedExpiredError(step.requestId, step.expiresAt));
    const id = getBase58Decoder().decode(decodeWire(signed).signatures[address(prepared.owner)]!);
    const unknown = (error: unknown): never => throwUnknown(error, id, index, completed);
    let status: SolanaTransactionStatus;
    try {
      status = await submitOnce(client, submit, step, signed, expired, pause, unknown, options.signal);
    } catch (error) {
      return partial(index, error);
    }
    const sent = { chainId: prepared.chainId, index, id: status.signature ?? id, requestId: step.requestId };
    if (status.status !== "pending_signature") options.report({ kind: "sent", ...sent });
    while (status.status === "submitted" || status.status === "pending_signature") {
      if (status.status === "pending_signature" && expired()) {
        return partial(index, new SolanaTransactionFailedError({ requestId: step.requestId, status: "expired", stepIndex: index, completed }));
      }
      await wait(options.pollIntervalMs, options.signal);
      status = await client.advanced.solanaTransactionStatus(step.requestId, options.signal).catch(unknown);
    }
    if (status.status !== "confirmed") {
      const failure = new SolanaTransactionFailedError({
        requestId: step.requestId,
        status: status.status === "expired" ? "expired" : "failed",
        signature: status.signature ?? undefined,
        reason: typeof status.error === "string" ? status.error : undefined,
        stepIndex: index,
        completed,
      });
      return partial(index, failure);
    }
    const landed = { ...sent, id: status.signature ?? id };
    completed.push(landed);
    options.report({ kind: "landed", ...landed });
  }
  return { kind: "solana", status: "completed", steps: completed };
}

/** Stops at a step that was submitted and whose outcome could not be read. An abort stays an abort. */
function throwUnknown(error: unknown, id: string, index: number, completed: readonly ExecutedStep[]): never {
  if (error instanceof AbortedError) throw error;
  throw new ExecutionError(`Step ${index} was submitted as ${id}, but what became of it could not be read. Its outcome is unknown. Look up the signature before preparing again.`, index, completed, { cause: error, sent: id, outcomeUnknown: true });
}

/**
 * One submit. When the answer is lost (a network error, a 5xx or a malformed answer) the status is read instead of sending
 * again. Only a status that shows the API did not receive it (`pending_signature`) leads to another submit of the same bytes.
 */
async function submitOnce(client: Aqua0Client, submit: (id: string, signed: string) => Promise<SolanaTransactionStatus>, step: SolanaStep, signed: string, expired: () => boolean, pause: () => Promise<void>, unknown: (error: unknown) => never, signal?: AbortSignal): Promise<SolanaTransactionStatus> {
  for (;;) {
    let lost: unknown;
    try {
      return await submit(step.requestId, signed);
    } catch (error) {
      if (isAqua0ApiError(error) && error.status === 409) return client.advanced.solanaTransactionStatus(step.requestId, signal).catch(unknown);
      if (isAqua0ApiError(error) && error.status === 410) throw new PreparedExpiredError(step.requestId, step.expiresAt);
      if (!(error instanceof NetworkError || error instanceof InvalidApiResponseError || (error instanceof Aqua0ApiError && error.status >= 500))) throw error;
      lost = error;
    }
    await pause();
    const status = await client.advanced.solanaTransactionStatus(step.requestId, signal).catch(unknown);
    if (status.status !== "pending_signature") return status;
    // The lost submit may still be on its way, so its time running out does not show that nothing was sent.
    if (expired()) unknown(lost);
  }
}

/** How long a refund is waited for. Its blockhash is dead well before that. */
const REFUND_WAIT_MS = 120_000;

/** The transaction id of a signed transaction: the fee payer's signature, which comes first. */
export const solanaTransactionId = (signed: string): string => getBase58Decoder().decode(new Uint8Array(getBase64Encoder().encode(signed)).subarray(1, 65));

/** Signs a trade's refund, sends it once through the caller's own RPC, and waits for it by its signature. */
export async function executeSolanaRefund(prepared: PreparedSolana, signer: SolanaSigner | undefined, rpc: SolanaRpcLike | undefined, options: Options): Promise<ExecutionResult> {
  if (!signer || signer.kind !== "solana") throw new MissingSignerError("solana");
  if (signer.address !== prepared.owner) throw new SignerMismatchError(prepared.owner, signer.address);
  if (!rpc?.sendTransaction || !rpc.getSignatureStatuses) throw new MissingSolanaRpcError("A refund on Solana is sent through your own RPC.");
  const step = prepared.steps[0]!;
  options.report(signing(prepared, step));
  const signed = await signSolanaStep(step, prepared.owner, signer);
  if (isPast(step.expiresAt)) throw new PreparedExpiredError(step.requestId, step.expiresAt);
  const signature = solanaTransactionId(signed);
  const sent = { chainId: prepared.chainId, index: 0, id: signature };
  const failed = (status: "failed" | "expired", reason?: string) => new SolanaTransactionFailedError({ requestId: step.requestId, status, signature, reason, stepIndex: 0, completed: [] });
  let refused: unknown;
  try {
    await rpc.sendTransaction(signed as never, { encoding: "base64" }).send();
  } catch (error) {
    // The answer may be lost, not the transaction, so its signature decides.
    refused = error;
  }
  if (refused === undefined) options.report({ kind: "sent", ...sent });
  const until = Date.now() + REFUND_WAIT_MS;
  for (;;) {
    // No status at all is null. A read that failed, or a status not confirmed yet, does not show that it expired.
    let unread: unknown;
    const status = await rpc.getSignatureStatuses([signature] as never).send().then((r) => r.value[0] ?? null, (error: unknown) => void (unread = error));
    if (status?.err) throw failed("failed", JSON.stringify(status.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
      options.report({ kind: "landed", ...sent });
      return { kind: "solana", status: "completed", steps: [sent] };
    }
    if (Date.now() >= until && status !== null) throwUnknown(unread ?? refused, signature, 0, []);
    if (Date.now() >= until) throw failed("expired", refused instanceof Error ? refused.message : undefined);
    await wait(options.pollIntervalMs, options.signal);
  }
}
