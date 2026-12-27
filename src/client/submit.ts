// Sending a signed message once, and following it. Neither ever sends something a second time that may have arrived.
import { isPast } from "../expiry.js";
import { Aqua0ApiError, InvalidApiResponseError, isAqua0ApiError, NetworkError } from "../errors.js";
import { wait } from "./wait.js";

/** One status read, retries included, ends after this long, so an API that is down cannot hold a wait for ever. */
const READ_LIMIT_MS = 60_000;
/** Reads that may fail in a row while something runs. */
const FAILED_READS = 10;

interface SubmitOnce<T> {
  submit: () => Promise<T>;
  /** Reads its status. */
  read: () => Promise<T>;
  /** True for a status that shows the API took it. */
  started: (status: T) => boolean;
  /** The API's code for one it never saw. */
  notFound: string;
  /** What a refusal means here: an error to throw, or `taken` when it was sent before. */
  refused?: (error: unknown) => Error | "taken" | undefined;
  /** The error for one that may have arrived. */
  unknown: (cause: unknown) => Error;
  expiresAt: string;
  signal?: AbortSignal;
  pollIntervalMs: number;
}

/**
 * One submit. When the answer is lost the status is read instead of sending again. Only a read that shows the API never
 * took it leads to another submit, of the same signed bytes, so it can never start twice.
 */
export async function submitOnce<T>(o: SubmitOnce<T>): Promise<T> {
  for (;;) {
    let lost: unknown;
    try {
      return await o.submit();
    } catch (error) {
      const refused = o.refused?.(error);
      if (refused instanceof Error) throw refused;
      const unanswered = error instanceof NetworkError || error instanceof InvalidApiResponseError || (error instanceof Aqua0ApiError && error.status >= 500);
      if (refused !== "taken" && !unanswered) throw error;
      lost = error;
    }
    await wait(o.pollIntervalMs, o.signal);
    try {
      const status = await o.read();
      if (o.started(status)) return status;
    } catch (error) {
      if (!isAqua0ApiError(error, o.notFound)) throw o.unknown(error);
    }
    if (isPast(o.expiresAt)) throw o.unknown(lost);
  }
}

/** Reads a status until `done`, and gives up only after many failed reads in a row, because it is running all the while. */
export async function follow<T>(
  first: T,
  o: { read: (signal: AbortSignal) => Promise<T>; done: (status: T) => boolean; unknown: (cause: unknown) => Error; onStatus?: (status: T) => void; signal?: AbortSignal; pollIntervalMs: number },
): Promise<T> {
  let status = first;
  let failed = 0;
  for (;;) {
    if (failed === 0) o.onStatus?.(status);
    if (o.done(status)) return status;
    await wait(o.pollIntervalMs, o.signal);
    try {
      const limit = AbortSignal.timeout(READ_LIMIT_MS);
      status = await o.read(o.signal ? AbortSignal.any([o.signal, limit]) : limit);
      failed = 0;
    } catch (error) {
      if (o.signal?.aborted) throw error;
      if (++failed === FAILED_READS) throw o.unknown(error);
    }
  }
}
