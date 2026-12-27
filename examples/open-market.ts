// Opens a Uniswap V4 market for a pair that has none, then commits liquidity to it.
//
// Run: EVM_PRIVATE_KEY=0x... RPC_8453=https://... bun examples/open-market.ts
// It prints the plan and sends nothing. DRY_RUN=0 opens the market for real. Your wallet pays the network fee, up to
// MAX_NETWORK_FEE. Deposit both tokens first, as provide-liquidity.ts does.
import { formatEther, parseEther } from "viem";
import { NetworkFeeAboveMaxError, type PreparedRequest } from "../src/index.js";
import { aqua0, needEnv, rangeAround, show, step, tickAtPrices, token, walletEnv, worth } from "./setup.js";

const CHAIN_ID = Number(process.env.CHAIN_ID ?? 8453); // Base
const PAIR: [string, string] = [process.env.TOKEN_A ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", process.env.TOKEN_B ?? "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42"]; // USDC, EURC
const FEE = Number(process.env.FEE ?? 3000); // 0.3%. Uniswap V4 takes 100, 500, 3000 and 10000
const TICK_SPACING = { 100: 1, 500: 10, 3000: 60, 10000: 200 }[FEE] ?? 60;
const USD_PER_SIDE = Number(process.env.USD_PER_SIDE ?? 25);
const MAX_NETWORK_FEE = parseEther(process.env.MAX_NETWORK_FEE ?? "0"); // The most you pay to open the market, in the native token
needEnv(...walletEnv(CHAIN_ID));

// 1. Both tokens need an asset vault. Your wallet creates a missing one and pays for it.
const { vaults } = await aqua0.vaults(CHAIN_ID);
for (const asset of PAIR) {
  if (vaults.some((v) => v.asset.toLowerCase() === asset.toLowerCase())) continue;
  await step(`Create the vault of ${asset}`, () => aqua0.prepareCreateVault({ chainId: CHAIN_ID, asset }));
}

// 2. A market opens at the market price. Only a token with no price yet takes yours.
let launchPriceUsd: number | undefined;
for (const asset of PAIR) {
  const { priced, suggestion } = await aqua0.launchPrice(CHAIN_ID, asset);
  if (priced) continue;
  if (!process.env.LAUNCH_PRICE_USD) throw new Error(`${asset} has no price. Set LAUNCH_PRICE_USD. The suggestion is ${JSON.stringify(suggestion)}.`);
  launchPriceUsd = Number(process.env.LAUNCH_PRICE_USD);
}

// 3. Open it. The id is worked out on your side, so you know it before anything happens.
let strategyId = "";
try {
  await step(`Open a market at a ${FEE / 10_000}% fee`, async () => {
    const prepared: PreparedRequest = await aqua0.prepareOpenMarket({ chainId: CHAIN_ID, venue: "v4", pair: PAIR, fee: FEE, maxNetworkFee: MAX_NETWORK_FEE, ...(launchPriceUsd ? { launchPriceUsd } : {}) });
    strategyId = prepared.strategyId;
    console.log(`  strategyId ${strategyId}${prepared.open ? ", already open" : ""}`);
    console.log(`  network fee you pay: ${formatEther(BigInt(prepared.payment?.value ?? 0))}`);
    return prepared;
  });
} catch (error) {
  // `MarketNotOpenedError` holds any payment you made. Pass them as `payments` next time and you never pay twice.
  if (!(error instanceof NetworkFeeAboveMaxError)) throw error;
  console.log(`  Opening it costs ${formatEther(BigInt(error.amount))}. Set MAX_NETWORK_FEE to that or more to accept`);
  process.exit(1);
}

if (!strategyId) process.exit(1); // A dry run whose open was refused has no market to commit to.

// 4. Commit to it, around the pool's price. Before the market is open, today's prices say where it will start.
const tokens = await Promise.all(PAIR.map((asset) => token(CHAIN_ID, asset)));
const [token0, token1] = tokens.sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1)) as [(typeof tokens)[0], (typeof tokens)[0]];
const { pools = [] } = await aqua0.pools(CHAIN_ID);
const tick = pools.find((p) => p.aquaClass?.classId === strategyId)?.currentTick ?? tickAtPrices(token0, token1);
const amounts: [bigint, bigint] = [worth(USD_PER_SIDE, token0), worth(USD_PER_SIDE, token1)];
await step(`Commit ${show(amounts[0], token0)} and ${show(amounts[1], token1)}`, () =>
  aqua0.prepareCommit({ chainId: CHAIN_ID, pair: [token0.address, token1.address], amounts, range: rangeAround(tick, TICK_SPACING), strategies: [{ strategyId }] }),
);
