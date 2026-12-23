import type { Aqua0Client, EvmWallet, SolanaWallet } from "../src/index.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { encodeFunctionResult, type Hex } from "viem";
import type { EvmReader } from "../src/context.js";
import { VAULT_REGISTRY_VAULT_FOR_ASSET_ABI } from "../src/verify/abis.js";
import { getEvmChainAddresses } from "../src/addresses/index.js";

export interface Recorded<T = unknown> {
  method: string;
  path: string;
  status: number;
  body: T;
  request: unknown;
}

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", `${name}.json`), "utf8")) as T;
}

/** Vaults read from the pinned vault registry on chain when the fixtures were recorded. */
export const CHAIN_VAULTS = fixture<Record<string, Record<string, Hex>>>("chain-vaults");

/** Answers vaultForAsset from the recorded chain reads, only for calls to the pinned registry. */
export function recordedReader(overrides: Record<string, Hex> = {}): EvmReader & { calls: number } {
  const reader = (async (chainId: number, call: { to: Hex; data: Hex }) => {
    reader.calls++;
    if (call.to.toLowerCase() !== getEvmChainAddresses(chainId).vaultRegistry.toLowerCase()) throw new Error("read of an unpinned contract");
    const asset = ("0x" + call.data.slice(-40)).toLowerCase();
    const vault = overrides[asset] ?? CHAIN_VAULTS[String(chainId)]?.[asset] ?? "0x0000000000000000000000000000000000000000";
    return encodeFunctionResult({ abi: VAULT_REGISTRY_VAULT_FOR_ASSET_ABI, functionName: "vaultForAsset", result: vault as Hex });
  }) as EvmReader & { calls: number };
  reader.calls = 0;
  return reader;
}

export interface FakeRoute {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/** A fetch that answers from a queue per "METHOD path" key, and records each request. */
export function fakeFetch(routes: Record<string, FakeRoute | FakeRoute[] | ((body: unknown) => FakeRoute)>) {
  const requests: { method: string; path: string; body: unknown; headers: Record<string, string> }[] = [];
  const fn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: url.pathname + url.search, body, headers: (init?.headers ?? {}) as Record<string, string> });
    const route = routes[`${method} ${url.pathname}`] ?? routes[`${method} ${url.pathname}${url.search}`];
    if (!route) return new Response(JSON.stringify({ code: "NOT_FOUND", message: "no route" }), { status: 404 });
    const next = typeof route === "function" ? route(body) : Array.isArray(route) ? (route.length > 1 ? route.shift()! : route[0]!) : route;
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json", ...(next.headers ?? {}) } });
  }) as typeof fetch;
  return { fetch: fn, requests };
}

/** The same client, with these wallets. */
export function signedBy(client: Aqua0Client, wallets: { wallet?: EvmWallet; solanaWallet?: SolanaWallet }): Aqua0Client {
  return Object.assign(Object.create(client) as Aqua0Client, { wallets });
}
