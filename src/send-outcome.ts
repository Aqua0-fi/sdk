// Tells a send that was certainly refused from one whose answer was lost. After a lost answer the transaction can still land.

/** Codes a wallet or node answers with when it sent nothing: the user or wallet refused, or the call is not supported. */
const REFUSED_CODES = new Set<unknown>([4001, 4100, 4200, -32601, "ACTION_REJECTED", "INSUFFICIENT_FUNDS"]);
/**
 * viem's names for a transaction the node refused, or whose gas could not be estimated. NonceTooLowError is not here,
 * because viem also uses it when the node already has the transaction.
 */
const REFUSED_NAMES = new Set([
  "EstimateGasExecutionError",
  "FeeCapTooHighError",
  "FeeCapTooLowError",
  "InsufficientFundsError",
  "IntrinsicGasTooHighError",
  "IntrinsicGasTooLowError",
  "NonceMaxValueError",
  "NonceTooHighError",
  "TipAboveFeeCapError",
  "TransactionTypeNotSupportedError",
]);
const MAX_CAUSES = 20;

const unsent = new WeakSet<object>();

/** Runs work that comes before a send, so its failure is known to have sent nothing. */
export async function beforeSending<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (typeof error === "object" && error !== null) unsent.add(error);
    throw error;
  }
}

/** True only when it is certain that nothing was sent. Any failure this does not know counts as a lost answer. */
export function nothingWasSent(error: unknown): boolean {
  let e = error as { name?: unknown; code?: unknown; cause?: unknown } | null | undefined;
  for (let i = 0; i < MAX_CAUSES && typeof e === "object" && e !== null; i++) {
    if (unsent.has(e) || REFUSED_CODES.has(e.code) || REFUSED_NAMES.has(String(e.name))) return true;
    e = e.cause as typeof e;
  }
  return false;
}
