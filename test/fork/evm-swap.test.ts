// Optional: runs real same-chain 1inch Aqua swaps on a local Anvil fork of Arbitrum One, against live liquidity.
// Only Anvil's local chain receives transactions. The API is called for a quote and a prepare, for a random address.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, erc20Abi, http, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createAqua0Client, VerificationError, type PreparedEvm, type SwapQuote, type SwapRoute } from "../../src/index.js";
import { getEvmChainAddresses } from "../../src/addresses/index.js";
import { startFork, USDC, type Fork } from "./anvil.js";

const USDT0 = "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9";
/** The routes of a same-chain quote. */
const routesOf = (quote: SwapQuote) => (quote.kind === "instant" ? (quote.data.routes as unknown as { status: string; route: SwapRoute; minAmountOut: string }[]) : []);
let fork: Fork;
beforeAll(async () => {
  fork = await startFork(20_545);
});
afterAll(() => fork?.stop());

describe("1inch Aqua swaps on an Arbitrum fork", () => {
  it("sells an exact amount, buys an exact amount, and pays another recipient", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const recipient = privateKeyToAccount(generatePrivateKey()).address;
    const owner = account.address;
    const router = getEvmChainAddresses(42161).aquaRouter as Hex;
    const allowance = () => fork.reader.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [owner, router] });
    await fork.giveUsdc(owner, 100_000_000n);
    const client = createAqua0Client({ wallet: createWalletClient({ account, transport: http(fork.url) }) });
    const pair = { srcChainId: 42161, dstChainId: 42161, tokenIn: USDC, tokenOut: USDT0 };

    const quote = await client.swapQuote({ ...pair, amountIn: 10_000_000n });
    const best = routesOf(quote).find((r) => r.status === "ok" && r.route.venue === "aqua");
    if (!best) throw new Error("no 1inch Aqua route is live for this pair now");

    const before = await fork.test.snapshot();
    const sell = (await client.prepareSwap({ ...pair, amountIn: 10_000_000n, minAmountOut: best.minAmountOut, route: best.route })) as PreparedEvm;
    expect(sell.steps).toHaveLength(2);
    await client.execute(sell);
    expect(await fork.balance(USDC, owner)).toBe(90_000_000n);
    expect(await fork.balance(USDT0, owner)).toBeGreaterThanOrEqual(BigInt(best.minAmountOut));
    expect(await allowance()).toBe(0n);

    // Back to the live state, which is the one the API prices the next swap against.
    await fork.test.revert({ id: before });
    const buy = (await client.prepareSwap({ ...pair, recipient, amountOut: 5_000_000n, maxAmountIn: 5_050_000n, slippageBps: 100, route: best.route })) as PreparedEvm;
    await client.execute(buy);
    expect(await fork.balance(USDT0, recipient)).toBe(5_000_000n);
    expect(await fork.balance(USDC, owner)).toBeGreaterThanOrEqual(94_950_000n);

    // The same call for another recipient is refused before anything is signed.
    const swap = buy.steps[buy.steps.length - 1]!;
    const data = swap.data.replace(recipient.slice(2).toLowerCase(), "11".repeat(20)) as Hex;
    await expect(client.execute({ ...buy, steps: [{ ...swap, data }] })).rejects.toBeInstanceOf(VerificationError);
  });

  it("does not swap below the bound", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await fork.giveUsdc(account.address, 10_000_000n);
    const wallet = createWalletClient({ account, transport: http(fork.url) });
    // An approval alone moves nothing, so the balance shows whether the swap ran.
    const hash = await wallet.writeContract({ chain: null, address: USDC, abi: erc20Abi, functionName: "approve", args: [getEvmChainAddresses(42161).aquaRouter as Hex, 10_000_000n] });
    await fork.reader.waitForTransactionReceipt({ hash });
    const client = createAqua0Client({ wallet });
    await expect(client.prepareSwap({ srcChainId: 42161, dstChainId: 42161, tokenIn: USDC, tokenOut: USDT0, amountIn: 10_000_000n, minAmountOut: 10_500_000n })).rejects.toMatchObject({ code: "PRICE_MOVED" });
    expect(await fork.balance(USDC, account.address)).toBe(10_000_000n);
  });
});
