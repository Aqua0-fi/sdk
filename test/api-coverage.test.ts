import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Public paths the SDK does not call, each with the reason. A new path of the API is called or gets a line here. */
const NOT_CALLED: Record<string, string> = {
  "/api/tycho/rfq/markets": "For Tycho's solvers only.",
  "/api/tycho/rfq/chains": "For Tycho's solvers only.",
  "/api/tycho/rfq/state": "For Tycho's solvers only.",
  "/api/tycho/rfq/quote": "For Tycho's solvers only.",
  "/api/swap/authorize": "prepareSwap returns the whole Uniswap V4 swap, its authorization included.",
  "/api/swap/trades/permit": "The SDK sends an exact approval of Permit2 from the trader's own wallet.",
  "/api/swap/trades/approval-gas": "The trader's wallet pays its own approval.",
  "/api/vaults/chains/live": "strategies() and markets(SOLANA_CHAIN_ID) show which chains have markets.",
  "/api/vaults/lanes/routes": "Raw bridge settings. lanes() says which tokens can move between which chains.",
  "/api/vaults/markets/reach": "Its public answer holds market ids only. marketLiquidity() gives the amounts per chain.",
  "/api/vaults/pools/all": "pools(chainId) gives the same pools per chain.",
  "/api/vaults/strategies": "strategies(chainId) gives the same strategies with more about each.",
  "/api/solana/activity": "lpActivity() gives the same items for a Solana wallet.",
  "/api/solana/vaults/backings": "commitments(owner, SOLANA_CHAIN_ID) gives the same positions.",
  "/api/solana/strategies/ranges": "No function yet. It would be the Solana side of marketLiquidity().",
  "/api/solana/strategies/ranges/all": "No function yet. The same for every Solana market at once.",
  "/api/solana/strategies/ranges/depth": "No function yet. What a swap can draw from each range of a Solana market.",
  "/api/solana/strategies/fill-reach": "No function yet. What a planned Solana range would fill.",
  "/api/solana/strategies/{strategy}/stats": "No function yet. market() gives a Solana market's volume and swap count.",
};

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const spec = read("../src/generated/api.ts");
const publicPaths = [...spec.slice(spec.indexOf("export interface paths {"), spec.indexOf("export type webhooks")).matchAll(/^ {4}"(\/[^"]+)": \{$/gm)].map((m) => m[1]!);
/** Every path written in the client's code, with `{}` for each value put in. A nested call can stand for one path or two. */
const called = new Set(
  readdirSync(new URL("../src/client/", import.meta.url))
    .flatMap((file) => [...read(`../src/client/${file}`).matchAll(/"(\/api\/[^"]*)"|`((?:\/api\/|\$\{tradePath\()[^`]*)`/g)])
    .map((m) => (m[1] ?? m[2]!).replace(/^\$\{tradePath\([^}]*\}/, "/api/swap/trades/{}"))
    .flatMap((path) => (path.includes("${ownerPath(") ? ["{}/{}", "all/{}"].map((end) => path.replace(/\$\{ownerPath\(.*\}$/, end)) : path.includes('?? "all"}') ? ["{}", "all"].map((end) => path.replace(/\$\{[^}]*\}$/, end)) : [path]))
    .map((path) => path.replace(/\?.*$/, "").replace(/\$\{[^}]*\}/g, "{}")),
);
const undecided = (paths: string[]) => paths.filter((path) => !called.has(path.replace(/\{[^}]*\}/g, "{}")) && !(path in NOT_CALLED));

describe("the public API", () => {
  it("is called by the SDK, path by path, or left out for a reason", () => {
    expect(publicPaths.length).toBeGreaterThan(80);
    expect(undecided(publicPaths)).toEqual([]);
  });
  it("reports a path nobody decided on", () => {
    expect(undecided([...publicPaths, "/api/vaults/new/{chainId}"])).toEqual(["/api/vaults/new/{chainId}"]);
  });
  it("has no reason left for a path that is gone or called now", () => {
    expect(Object.keys(NOT_CALLED).filter((path) => !publicPaths.includes(path) || called.has(path.replace(/\{[^}]*\}/g, "{}")))).toEqual([]);
  });
});
