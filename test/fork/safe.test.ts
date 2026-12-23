// Optional: a real 2-of-3 Safe deposits, swaps and withdraws on a local Anvil fork of Arbitrum One.
// Only Anvil's local chain receives transactions. The API is called for quotes and prepares only.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, encodeFunctionData, http, parseAbi, parseEventLogs, zeroAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createAqua0Client, SafeTradeNotAllowedError, type SwapRoute } from "../../src/index.js";
import { safeWallet, type SafeTransaction } from "../../src/evm/index.js";
import { ANVIL_DEV_KEY, startFork, USDC, type Fork } from "./anvil.js";

const USDT0 = "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9";
/** Safe 1.4.1's own factory and implementation. */
const FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67";
const SINGLETON = "0x41675C099F32341bf84BFc5382aF534df5C7461a";
const ABI = parseAbi([
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address)",
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "event ProxyCreation(address indexed proxy, address singleton)",
]);

let fork: Fork;
beforeAll(async () => {
  fork = await startFork(22_545);
});
afterAll(() => fork?.stop());

describe("a 2-of-3 Safe on an Arbitrum fork", () => {
  it("deposits, swaps and withdraws, each as one transaction, and cannot start a cross-chain swap", async () => {
    const owners = Array.from({ length: 3 }, () => privateKeyToAccount(generatePrivateKey()));
    const payer = privateKeyToAccount(ANVIL_DEV_KEY);
    const wallet = createWalletClient({ account: payer, transport: http(fork.url) });
    const initializer = encodeFunctionData({ abi: ABI, functionName: "setup", args: [owners.map((o) => o.address), 2n, zeroAddress, "0x", zeroAddress, zeroAddress, 0n, zeroAddress] });
    const created = await fork.reader.waitForTransactionReceipt({ hash: await wallet.writeContract({ chain: null, address: FACTORY, abi: ABI, functionName: "createProxyWithNonce", args: [SINGLETON, initializer, BigInt(Date.now())] }) });
    const safe = parseEventLogs({ abi: ABI, logs: created.logs, eventName: "ProxyCreation" })[0]!.args.proxy as Hex;
    await fork.giveUsdc(safe, 100_000_000n);

    const seen: SafeTransaction[] = [];
    const smart = safeWallet({
      safe,
      sender: wallet,
      collectSignatures: async (tx) => (seen.push(tx), Promise.all(owners.slice(1).map((o) => o.signTypedData(tx.typedData as never)))),
    });
    const client = createAqua0Client({ wallet: smart });

    const deposit = await client.execute(await client.prepareDeposit({ chainId: 42161, asset: USDC, amount: 25_000_000n }));
    expect(new Set(deposit.steps.map((s) => s.id)).size).toBe(1);
    expect(await fork.balance(USDC, safe)).toBe(75_000_000n);

    const quote = await client.swapQuote({ srcChainId: 42161, dstChainId: 42161, tokenIn: USDC, tokenOut: USDT0, amountIn: 10_000_000n });
    const routes = quote.kind === "instant" ? (quote.data.routes as unknown as { status: string; route: SwapRoute; minAmountOut: string }[]) : [];
    const best = routes.find((r) => r.status === "ok" && r.route.venue === "aqua");
    if (!best) throw new Error("no 1inch Aqua route is live for this pair now");
    await client.execute(await client.prepareSwap({ srcChainId: 42161, dstChainId: 42161, tokenIn: USDC, tokenOut: USDT0, amountIn: 10_000_000n, minAmountOut: best.minAmountOut, route: best.route }));
    expect(await fork.balance(USDC, safe)).toBe(65_000_000n);
    expect(await fork.balance(USDT0, safe)).toBeGreaterThanOrEqual(BigInt(best.minAmountOut));

    await client.execute(await client.prepareWithdraw({ chainId: 42161, asset: USDC, amount: 25_000_000n }));
    expect(await fork.balance(USDC, safe)).toBe(90_000_000n);
    expect(seen.map((tx) => tx.operation)).toEqual([1, 1, 0]);

    await expect(client.prepareSwap({ srcChainId: 42161, dstChainId: 8453, tokenIn: USDC, tokenOut: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amountIn: 1_000_000n, minAmountOut: 1n })).rejects.toBeInstanceOf(SafeTradeNotAllowedError);
  });
});
