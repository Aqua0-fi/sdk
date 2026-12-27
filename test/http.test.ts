import { afterEach, describe, expect, it, vi, expectTypeOf } from "vitest";
import { Transport, parseRetryAfter } from "../src/client/http.js";
import { AbortedError, Aqua0ApiError, NetworkError, RetriesExhaustedError, InvalidApiResponseError, isAqua0ApiError, type KnownApiErrorCode } from "../src/errors.js";
import type { components } from "../src/generated/api.js";
import { fixture, type Recorded } from "./helpers.js";

const ok = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers });
const err = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

function seq(...responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.length > 1 ? responses.shift()! : responses[0]!;
    if (next instanceof Error) throw next;
    return next.clone();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

afterEach(() => vi.useRealTimers());

describe("request building", () => {
  it("sends only standard headers plus yours, a JSON body, and builds the query", async () => {
    const { fetch, calls } = seq(ok({ a: 1 }));
    const t = new Transport({ fetch, headers: { "x-trace": "1" }, baseUrl: "https://example.test" });
    await t.request({ method: "POST", path: "/api/swap/quote", query: { chainId: 8453, skip: undefined }, body: { x: 1 }, policy: "read" });
    expect(calls[0]!.url).toBe("https://example.test/api/swap/quote?chainId=8453");
    const headers = calls[0]!.init.headers as Record<string, string>;
    // No custom header by default: the API allows only standard ones in a browser preflight.
    expect(Object.keys(headers).sort()).toEqual(["accept", "content-type", "x-trace"]);
    expect(headers["x-trace"]).toBe("1");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.authorization).toBeUndefined();
    expect(calls[0]!.init.body).toBe('{"x":1}');
  });

  it("calls fetch on its own, because a browser refuses it as a method of another object", async () => {
    const strict = function (this: unknown) {
      if (this !== undefined && this !== globalThis) return Promise.reject(new TypeError("Illegal invocation"));
      return Promise.resolve(ok({ a: 1 }));
    } as typeof globalThis.fetch;
    const request = (t: Transport) => t.request({ method: "GET", path: "/x", policy: "read" });
    expect((await request(new Transport({ fetch: strict, retry: { maxAttempts: 1 } }))).data).toEqual({ a: 1 });
    vi.stubGlobal("fetch", strict);
    try {
      expect((await request(new Transport({ retry: { maxAttempts: 1 } }))).data).toEqual({ a: 1 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports stale data headers", async () => {
    const { fetch } = seq(ok({}, { "x-data-stale": "true", "x-data-as-of": "2026-12-22T00:00:00Z", "x-request-id": "r1" }));
    const res = await new Transport({ fetch }).request({ method: "GET", path: "/x", policy: "read" });
    expect(res).toMatchObject({ stale: true, asOf: "2026-12-22T00:00:00Z", requestId: "r1" });
  });

  it("refuses a body that is not a JSON object", async () => {
    const { fetch } = seq(new Response("[1]", { status: 200 }));
    await expect(new Transport({ fetch }).request({ method: "GET", path: "/x", policy: "read" })).rejects.toBeInstanceOf(InvalidApiResponseError);
  });
});

describe("error mapping", () => {
  it("maps a recorded 400 to Aqua0ApiError keyed on code", async () => {
    const rec = fixture<Recorded>("error-400");
    const { fetch } = seq(err(rec.status, rec.body));
    const e = await new Transport({ fetch }).request({ method: "GET", path: rec.path, policy: "read" }).catch((x) => x);
    expect(e).toBeInstanceOf(Aqua0ApiError);
    expect(isAqua0ApiError(e, "VALIDATION_ERROR")).toBe(true);
    expect(e).toMatchObject({ status: 400, code: "VALIDATION_ERROR", method: "GET", path: rec.path });
    expect(e.requestId).toBe((rec.body as { requestId: string }).requestId);
  });

  it("maps a recorded 422 with its details and does not retry it", async () => {
    const rec = fixture<Recorded>("error-422");
    const { fetch, calls } = seq(err(rec.status, rec.body));
    const e = await new Transport({ fetch }).request({ method: "POST", path: rec.path, body: {}, policy: "prepare" }).catch((x) => x);
    expect(isAqua0ApiError(e, "BACKING_BELOW_MINIMUM")).toBe(true);
    expect(e.details).toMatchObject({ minUsd: 10 });
    expect(calls).toHaveLength(1);
  });

  it("falls back to HTTP_<status> when the body has no code", async () => {
    const { fetch } = seq(new Response("oops", { status: 500, statusText: "Internal" }));
    const e = await new Transport({ fetch }).request({ method: "GET", path: "/x", policy: "submit" }).catch((x) => x);
    expect(e).toMatchObject({ code: "HTTP_500", status: 500 });
  });
});

describe("the known error codes", () => {
  it("are the ones the API's spec names, so a new spec brings its new codes", () => {
    expectTypeOf<components["schemas"]["ErrorCode"]>().toExtend<KnownApiErrorCode>();
    // Codes the API answers with that a hand-kept list had missed.
    expectTypeOf<"CROSSCHAIN_NOT_ENOUGH_LIQUIDITY" | "NO_BACKING" | "SWAP_TOO_LARGE" | "VAULT_CREATE_PENDING">().toExtend<KnownApiErrorCode>();
    expectTypeOf<"NOT_A_CODE">().not.toExtend<KnownApiErrorCode>();
  });
});

describe("retry policy", () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };

  it("retries reads on 429, 502, 503, 504 and network errors with no cap", async () => {
    sleeps.length = 0;
    const { fetch, calls } = seq(err(429, {}), err(502, {}), err(503, {}), err(504, {}), new TypeError("socket"), ok({ done: true }));
    const res = await new Transport({ fetch, sleep, random: () => 0.5 }).request({ method: "GET", path: "/x", policy: "read" });
    expect(res.data).toEqual({ done: true });
    expect(calls).toHaveLength(6);
    expect(sleeps).toEqual([125, 250, 500, 1000, 2000]);
  });

  it("keeps retrying a read well past any small cap until it answers", async () => {
    const responses: (Response | Error)[] = Array.from({ length: 40 }, () => err(503, {}));
    responses.push(ok({ n: 1 }));
    const { fetch, calls } = seq(...responses);
    await new Transport({ fetch, sleep: async () => {}, random: () => 0 }).request({ method: "GET", path: "/x", policy: "read" });
    expect(calls).toHaveLength(41);
  });

  it("caps backoff at maxDelayMs and honours Retry-After and details.retryAfterSeconds", async () => {
    sleeps.length = 0;
    const { fetch } = seq(err(429, {}, { "retry-after": "7" }), err(503, { code: "BUSY", details: { retryAfterSeconds: 3 } }), ok({}));
    await new Transport({ fetch, sleep, random: () => 1 }).request({ method: "GET", path: "/x", policy: "read" });
    expect(sleeps).toEqual([7000, 3000]);
    const t = new Transport({ fetch: seq(ok({})).fetch, random: () => 0.999999, retry: { baseDelayMs: 1000, maxDelayMs: 5000 } });
    expect(t.delayFor(20, undefined)).toBeLessThan(5000);
    expect(t.delayFor(20, undefined)).toBeGreaterThan(4990);
  });

  it("stops at an explicit maxAttempts", async () => {
    const { fetch, calls } = seq(err(503, {}));
    const e = await new Transport({ fetch, sleep: async () => {}, retry: { maxAttempts: 3 } }).request({ method: "GET", path: "/x", policy: "read" }).catch((x) => x);
    expect(e).toBeInstanceOf(RetriesExhaustedError);
    expect(calls).toHaveLength(3);
  });

  it("retries prepare only on network errors and 502, 503, 504, never 429", async () => {
    const a = seq(err(502, {}), new TypeError("reset"), ok({ ok: 1 }));
    await expect(new Transport({ fetch: a.fetch, sleep: async () => {} }).request({ method: "POST", path: "/p", body: {}, policy: "prepare" })).resolves.toBeTruthy();
    expect(a.calls).toHaveLength(3);
    const b = seq(err(429, { code: "RATE_LIMITED" }));
    await expect(new Transport({ fetch: b.fetch, sleep: async () => {} }).request({ method: "POST", path: "/p", body: {}, policy: "prepare" })).rejects.toBeInstanceOf(Aqua0ApiError);
    expect(b.calls).toHaveLength(1);
  });

  it("never retries a submit, not even on a network error", async () => {
    const a = seq(new TypeError("reset"));
    await expect(new Transport({ fetch: a.fetch, sleep: async () => {} }).request({ method: "POST", path: "/s", body: {}, policy: "submit" })).rejects.toBeInstanceOf(NetworkError);
    expect(a.calls).toHaveLength(1);
    const b = seq(err(503, {}));
    await expect(new Transport({ fetch: b.fetch, sleep: async () => {} }).request({ method: "POST", path: "/s", body: {}, policy: "submit" })).rejects.toBeInstanceOf(Aqua0ApiError);
    expect(b.calls).toHaveLength(1);
  });

  it("waits on real timers between attempts and an AbortSignal stops the wait", async () => {
    vi.useFakeTimers();
    const { fetch, calls } = seq(err(503, {}, { "retry-after": "10" }), ok({}));
    const controller = new AbortController();
    const pending = new Transport({ fetch }).request({ method: "GET", path: "/x", policy: "read", signal: controller.signal });
    const settled = pending.catch((e) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(1);
    controller.abort();
    expect(await settled).toBeInstanceOf(AbortedError);
  });

  it("sends the next attempt after the Retry-After wait elapses", async () => {
    vi.useFakeTimers();
    const { fetch, calls } = seq(err(503, {}, { "retry-after": "10" }), ok({ ok: true }));
    const pending = new Transport({ fetch }).request({ method: "GET", path: "/x", policy: "read" });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ data: { ok: true } });
    expect(calls).toHaveLength(2);
  });

  it("times out one attempt as a NetworkError and retries it under the read policy", async () => {
    vi.useFakeTimers();
    let n = 0;
    const fetch = (async (_url: string | URL, init?: RequestInit) => {
      n++;
      if (n === 1) {
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return ok({ ok: true });
    }) as typeof globalThis.fetch;
    const pending = new Transport({ fetch, timeoutMs: 1_000, random: () => 0 }).request({ method: "GET", path: "/x", policy: "read" });
    await vi.advanceTimersByTimeAsync(1_001);
    await expect(pending).resolves.toMatchObject({ data: { ok: true } });
    expect(n).toBe(2);
  });

  it("reports every retry to onRetry", async () => {
    const seen: number[] = [];
    const { fetch } = seq(err(503, {}), ok({}));
    await new Transport({ fetch, sleep: async () => {}, retry: { onRetry: (i) => seen.push(i.attempt) } }).request({ method: "GET", path: "/x", policy: "read" });
    expect(seen).toEqual([1]);
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    expect(parseRetryAfter("5")).toBe(5);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
  });
});
