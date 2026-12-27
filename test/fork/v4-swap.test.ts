// Optional: runs a real same-chain Uniswap V4 swap on a local Anvil fork of Base, against live liquidity.
// Only Anvil's local chain receives transactions. The swap carries the signature the live API made for this address.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createAqua0Client, VerificationError, type MarketsResult, type PreparedEvm, type SwapRoute } from "../../src/index.js";
import { BASE_USDC, startFork, type Fork } from "./anvil.js";

const AMOUNT = 11_000_000n;
type Route = { status: string; route: SwapRoute; minAmountOut: string };
let fork: Fork;
beforeAll(async () => {
  fork = await startFork(24_545, 8453);
});
afterAll(() => fork?.stop());

describe("a Uniswap V4 swap on a Base fork", () => {
  it("fills on chain with the API's signature, and pays at least the bound", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const owner = account.address;
    await fork.giveUsdc(owner, 100_000_000n);
    const client = createAqua0Client({ wallet: createWalletClient({ account, transport: http(fork.url) }) });

    // Liquidity moves, so take the first USDC pair with a V4 route that fills now.
    const { data } = (await client.markets(8453)) as Extract<MarketsResult, { kind: "evm" }>;
    const others = new Set(data.markets.filter((m) => m.venue === "v4").map((m) => [m.token0, m.token1].map((t) => t.toLowerCase())).filter((t) => t.includes(BASE_USDC.toLowerCase())).map(([a, b]) => (a === BASE_USDC.toLowerCase() ? b! : a!)));
    const pair = { srcChainId: 8453, dstChainId: 8453, tokenIn: BASE_USDC, amountIn: AMOUNT };
    let found: { tokenOut: string; best: Route } | undefined;
    for (const tokenOut of others) {
      const quote = await client.swapQuote({ ...pair, tokenOut });
      const best = quote.kind === "instant" ? (quote.data.routes as unknown as Route[]).find((r) => r.status === "ok" && r.route.venue === "v4") : undefined;
      if (best) found = { tokenOut, best };
      if (best) break;
    }
    if (!found) throw new Error("no Uniswap V4 route is live for USDC on Base now");
    const { tokenOut, best } = found;

    const swap = (await client.prepareSwap({ ...pair, tokenOut, minAmountOut: best.minAmountOut, route: best.route })) as PreparedEvm;
    expect(swap.intent).toMatchObject({ route: { venue: "v4" } });
    // The bound is checked in what you sign, so a changed one never reaches your wallet.
    await expect(client.execute({ ...swap, intent: { ...swap.intent, minAmountOut: String(BigInt(best.minAmountOut) * 2n) } } as PreparedEvm)).rejects.toBeInstanceOf(VerificationError);

    const result = await client.execute(swap);
    expect(result.steps).toHaveLength(swap.steps.length);
    expect(await fork.balance(BASE_USDC, owner)).toBe(100_000_000n - AMOUNT);
    expect(await fork.balance(tokenOut, owner)).toBeGreaterThanOrEqual(BigInt(best.minAmountOut));
  });
});
