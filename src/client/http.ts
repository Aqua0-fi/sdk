import { AbortedError, Aqua0ApiError, InvalidApiResponseError, NetworkError, RetriesExhaustedError } from "../errors.js";

/**
 * How a request may be retried.
 * - `read`: network errors, 429, 502, 503 and 504, with backoff, until it answers.
 * - `prepare`: builds a transaction and moves nothing. Network errors, 502, 503 and 504 only.
 * - `submit`: never retried here. The caller reads the status instead.
 */
export type RetryPolicy = "read" | "prepare" | "submit";

export interface RetryOptions {
  /** Stop after this many attempts. Unset means no cap: only your AbortSignal stops a retry. */
  maxAttempts?: number;
  /** First backoff ceiling in ms. Each retry doubles it, up to `maxDelayMs`. Default 250. */
  baseDelayMs?: number;
  /** Largest wait between two attempts in ms, unless the API asks for longer. Default 30000. */
  maxDelayMs?: number;
  /** Called before each wait, for logging. */
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown; method: string; path: string }) => void;
}

export interface TransportOptions {
  /** API origin. Default https://api.aqua0.xyz. */
  baseUrl?: string;
  /** Your fetch, for proxies or tests. Default globalThis.fetch. */
  fetch?: typeof fetch;
  /** Extra headers on every request. */
  headers?: Record<string, string>;
  /** Aborts every request made by this client. */
  signal?: AbortSignal;
  /** Per-attempt timeout in ms. Default 30000. */
  timeoutMs?: number;
  retry?: RetryOptions;
  /** Test hooks. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface RequestInit {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  policy: RetryPolicy;
  signal?: AbortSignal;
}

export interface ApiResponse<T> {
  data: T;
  status: number;
  /** True when the API answered from older synced data (`X-Data-Stale`). */
  stale: boolean;
  /** With `stale`, when that data was read (`X-Data-As-Of`). */
  asOf: string | undefined;
  requestId: string | undefined;
}

const RETRY_STATUS: Record<RetryPolicy, ReadonlySet<number>> = {
  read: new Set([429, 502, 503, 504]),
  prepare: new Set([502, 503, 504]),
  submit: new Set(),
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError({ cause: signal.reason }));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortedError({ cause: signal?.reason }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Seconds from a `Retry-After` header: a number of seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, (at - now) / 1000);
}

function anySignal(signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  const controller = new AbortController();
  for (const s of present) {
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    s.addEventListener("abort", () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

function buildUrl(baseUrl: string, path: string, query?: RequestInit["query"]): string {
  const url = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url.toString();
}

interface ErrorBody {
  error?: unknown;
  code?: unknown;
  message?: unknown;
  details?: unknown;
  requestId?: unknown;
}

/** The HTTP layer: one fetch per attempt, typed errors, and the retry policy above. */
export class Transport {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Record<string, string>;
  private readonly signal: AbortSignal | undefined;
  private readonly timeoutMs: number;
  private readonly retry: Required<Pick<RetryOptions, "baseDelayMs" | "maxDelayMs">> & RetryOptions;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  constructor(options: TransportOptions = {}) {
    this.baseUrl = options.baseUrl ?? "https://api.aqua0.xyz";
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new TypeError("No fetch available. Pass fetch to createAqua0Client.");
    // A browser refuses fetch called as a method of another object.
    this.fetchImpl = (input, init) => fetchImpl(input, init);
    this.headers = { ...(options.headers ?? {}) };
    this.signal = options.signal;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.retry = { baseDelayMs: 250, maxDelayMs: 30_000, ...options.retry };
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
  }

  /** Sends one request under its retry policy and returns the parsed JSON. */
  async request<T>(init: RequestInit): Promise<ApiResponse<T>> {
    const signal = anySignal([this.signal, init.signal]);
    const retryable = RETRY_STATUS[init.policy];
    let attempt = 0;
    for (;;) {
      attempt++;
      if (signal?.aborted) throw new AbortedError({ cause: signal.reason });
      let failure: unknown;
      let retryAfterSeconds: number | undefined;
      try {
        return await this.once<T>(init, signal);
      } catch (error) {
        if (error instanceof AbortedError) throw error;
        failure = error;
        const isNetwork = error instanceof NetworkError;
        const isRetryableStatus = error instanceof Aqua0ApiError && retryable.has(error.status);
        if (init.policy === "submit" || !(isNetwork || isRetryableStatus)) throw error;
        if (error instanceof Aqua0ApiError) retryAfterSeconds = error.retryAfterSeconds;
      }
      if (this.retry.maxAttempts !== undefined && attempt >= this.retry.maxAttempts) {
        throw new RetriesExhaustedError(attempt, failure);
      }
      const delayMs = this.delayFor(attempt, retryAfterSeconds);
      this.retry.onRetry?.({ attempt, delayMs, error: failure, method: init.method, path: init.path });
      await this.sleep(delayMs, signal);
    }
  }

  /** Full jitter exponential backoff, or exactly what the API asked for. */
  delayFor(attempt: number, retryAfterSeconds: number | undefined): number {
    if (retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
      return Math.ceil(retryAfterSeconds * 1000);
    }
    const ceiling = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** Math.min(attempt - 1, 30));
    return Math.floor(this.random() * ceiling);
  }

  private async once<T>(init: RequestInit, signal: AbortSignal | undefined): Promise<ApiResponse<T>> {
    const url = buildUrl(this.baseUrl, init.path, init.query);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.timeoutMs);
    const combined = anySignal([signal, timeout.signal]);
    const headers: Record<string, string> = {
      accept: "application/json",
      ...this.headers,
    };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw new AbortedError({ cause: signal.reason });
      const timedOut = timeout.signal.aborted;
      throw new NetworkError(timedOut ? `${init.method} ${init.path} timed out after ${this.timeoutMs} ms.` : `${init.method} ${init.path} got no answer.`, {
        cause: error,
        timedOut,
      });
    } finally {
      clearTimeout(timer);
    }

    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) throw new AbortedError({ cause: signal.reason });
      throw new NetworkError(`${init.method} ${init.path} answer was cut off.`, { cause: error });
    }
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    const requestId = response.headers.get("x-request-id") ?? undefined;

    if (!response.ok) {
      const body = (parsed && typeof parsed === "object" ? parsed : {}) as ErrorBody;
      const details = body.details && typeof body.details === "object" ? (body.details as Record<string, unknown>) : undefined;
      const fromDetails = typeof details?.retryAfterSeconds === "number" ? details.retryAfterSeconds : undefined;
      const fromHeader = parseRetryAfter(response.headers.get("retry-after"));
      throw new Aqua0ApiError({
        status: response.status,
        code: typeof body.code === "string" ? body.code : typeof body.error === "string" ? body.error : `HTTP_${response.status}`,
        message: typeof body.message === "string" ? body.message : response.statusText || "No message",
        details,
        requestId: typeof body.requestId === "string" ? body.requestId : requestId,
        retryAfterSeconds: fromHeader ?? fromDetails,
        method: init.method,
        path: init.path,
      });
    }
    if (parsed === undefined || parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new InvalidApiResponseError(init.path, "the body is not a JSON object");
    }
    return {
      data: parsed as T,
      status: response.status,
      stale: response.headers.get("x-data-stale") === "true",
      asOf: response.headers.get("x-data-as-of") ?? undefined,
      requestId,
    };
  }
}
