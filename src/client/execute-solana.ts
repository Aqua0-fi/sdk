import { address, getBase58Decoder, getBase64Decoder, getBase64Encoder, getPublicKeyFromAddress, getTransactionEncoder, signatureBytes, verifySignature, type SignatureBytes } from "@solana/kit";
import {
  Aqua0ApiError,
  isAqua0ApiError,
  MissingSignerError,
  MissingSolanaRpcError,
  NetworkError,
  PartialExecutionError,
  PreparedExpiredError,
  SignerMismatchError,
  SolanaTransactionFailedError,
  SolanaTransactionModifiedError,
  type ExecutedStep,
} from "../errors.js";
import type { ExecutionResult, PreparedSolana, SolanaStep, SolanaTransactionStatus } from "../types.js";
import type { SolanaSigner, SolanaWallet } from "../signers.js";
import { toSolanaSigner } from "../solana/wallet.js";
import { decodeWire } from "../verify/solana.js";
import type { SolanaRpcLike } from "../context.js";
import type { Aqua0Client } from "./index.js";
import { wait } from "./wait.js";

interface Options {
  signal?: AbortSignal;
  pollIntervalMs: number;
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

/** Signs, submits by request id, and reads the status of each step in order until it is final. */
export async function executeSolana(prepared: PreparedSolana, signer: SolanaSigner | undefined, client: Aqua0Client, options: Options): Promise<ExecutionResult> {
  const pause = () => wait(options.pollIntervalMs, options.signal);
  if (!signer || signer.kind !== "solana") throw new MissingSignerError("solana");
  if (signer.address !== prepared.owner) throw new SignerMismatchError(prepared.owner, signer.address);
  const now = options.now ?? Date.now;
  const submit = (id: string, signed: string) => (prepared.intent.action === "swap" ? client.advanced.submitSolanaSwap(id, signed, options.signal) : client.advanced.submitSolanaTransaction(id, signed, options.signal));
  const completed: ExecutedStep[] = [];
  const partial = (index: number, error: unknown): never => {
    if (completed.length === 0) throw error;
    throw new PartialExecutionError(`Step ${index} did not land. Steps before it did.`, index, completed, { cause: error });
  };
  for (const [index, step] of prepared.steps.entries()) {
    const expired = () => now() >= Date.parse(step.expiresAt);
    if (expired()) partial(index, new PreparedExpiredError(step.requestId, step.expiresAt));
    let signed: string;
    try {
      signed = await signSolanaStep(step, prepared.owner, signer);
    } catch (error) {
      return partial(index, error);
    }
    if (expired()) partial(index, new PreparedExpiredError(step.requestId, step.expiresAt));
    let status: SolanaTransactionStatus;
    try {
      status = await submitOnce(client, submit, step, signed, expired, pause, options.signal);
    } catch (error) {
      return partial(index, error);
    }
    while (status.status === "submitted" || status.status === "pending_signature") {
      if (status.status === "pending_signature" && expired()) {
        return partial(index, new SolanaTransactionFailedError({ requestId: step.requestId, status: "expired", stepIndex: index, completed }));
      }
      await wait(options.pollIntervalMs, options.signal);
      status = await client.advanced.solanaTransactionStatus(step.requestId, options.signal);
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
    completed.push({ index, id: status.signature ?? "", requestId: step.requestId });
  }
  return { kind: "solana", status: "completed", steps: completed.map((s) => ({ index: s.index, id: s.id, requestId: s.requestId })) };
}

/**
 * One submit. When the answer is lost (a network error, 502, 503 or 504) the status is read instead of sending again. Only a
 * status that shows the API never received it (`pending_signature`) leads to another submit of the same bytes.
 */
async function submitOnce(client: Aqua0Client, submit: (id: string, signed: string) => Promise<SolanaTransactionStatus>, step: SolanaStep, signed: string, expired: () => boolean, pause: () => Promise<void>, signal?: AbortSignal): Promise<SolanaTransactionStatus> {
  for (;;) {
    try {
      return await submit(step.requestId, signed);
    } catch (error) {
      if (isAqua0ApiError(error) && error.status === 409) return client.advanced.solanaTransactionStatus(step.requestId, signal);
      if (isAqua0ApiError(error) && error.status === 410) throw new PreparedExpiredError(step.requestId, step.expiresAt);
      const lost = error instanceof NetworkError || (error instanceof Aqua0ApiError && [502, 503, 504].includes(error.status));
      if (!lost) throw error;
    }
    await pause();
    const status = await client.advanced.solanaTransactionStatus(step.requestId, signal);
    if (status.status !== "pending_signature") return status;
    if (expired()) throw new PreparedExpiredError(step.requestId, step.expiresAt);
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
  const signed = await signSolanaStep(step, prepared.owner, signer);
  if (Date.now() >= Date.parse(step.expiresAt)) throw new PreparedExpiredError(step.requestId, step.expiresAt);
  const signature = solanaTransactionId(signed);
  const failed = (status: "failed" | "expired", reason?: string) => new SolanaTransactionFailedError({ requestId: step.requestId, status, signature, reason, stepIndex: 0, completed: [] });
  let refused: unknown;
  try {
    await rpc.sendTransaction(signed as never, { encoding: "base64" }).send();
  } catch (error) {
    // The answer may be lost, not the transaction, so its signature decides.
    refused = error;
  }
  const until = Date.now() + REFUND_WAIT_MS;
  for (;;) {
    const status = await rpc.getSignatureStatuses([signature] as never).send().then((r) => r.value[0], () => undefined);
    if (status?.err) throw failed("failed", JSON.stringify(status.err, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return { kind: "solana", status: "completed", steps: [{ index: 0, id: signature }] };
    if (Date.now() >= until) throw failed("expired", refused instanceof Error ? refused.message : undefined);
    await wait(options.pollIntervalMs, options.signal);
  }
}
