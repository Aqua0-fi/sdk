// Opens an Orca or Raydium market for a pair that has none on Solana, then commits liquidity to it.
//
// Run: SOLANA_SECRET_KEY='[...]' SOLANA_RPC=https://... bun examples/open-market-solana.ts
// It prints the plan and sends nothing. DRY_RUN=0 opens the market, and your wallet pays rent for its accounts.
// Deposit both tokens first, as provide-liquidity-solana.ts does.
import { type SolanaPoolChoice, SOLANA_CHAIN_ID } from "../src/index.js";
import { aqua0, needEnv, rangeAround, show, solanaWallet, step, tickAtPrices, token, walletEnv, worth } from "./setup.js";

const PAIR: [string, string] = [process.env.TOKEN_A ?? "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr", process.env.TOKEN_B ?? "myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv"]; // EURC, MYRC
const VENUE = process.env.VENUE ?? "orca"; // Or raydium
const FEE = Number(process.env.FEE ?? 3000); // 0.3%, in hundredths of a basis point
const USD_PER_SIDE = Number(process.env.USD_PER_SIDE ?? 25);
needEnv(...walletEnv(SOLANA_CHAIN_ID));
const owner = solanaWallet!.address;

// 1. Both tokens need an asset vault. On Solana your wallet signs and pays for a missing one, so read the cost first.
const { vaults } = await aqua0.vaults(SOLANA_CHAIN_ID);
for (const asset of PAIR) {
  if (vaults.some((v) => v.asset === asset)) continue;
  console.log(`Creating the vault of ${asset} costs ${(await aqua0.vaultCreationCost({ owner, asset })).lamports} lamports`);
  await step(`Create the vault of ${asset}`, () => aqua0.prepareCreateVault({ chainId: SOLANA_CHAIN_ID, asset }));
}

// 2. Choose a pool option with no market on it. `tokenA` is token0, which sets the direction of the ticks.
const { tokenA, tokenB, options } = await aqua0.marketOptions(PAIR);
const option = options.find((o) => o.usable && !o.strategy && !o.adaptiveFee && o.venue === VENUE && o.feeRate === FEE);
if (!option) throw new Error(`No free ${VENUE} option at this fee. The pair may have this market already.`);
const pool: SolanaPoolChoice = { venue: option.venue, config: option.config, tickSpacing: option.tickSpacing, ...(option.feeTierIndex === undefined ? {} : { feeTierIndex: option.feeTierIndex }) };

// 3. Take a range around the price. A new pool starts at the market price, and a pool that exists has its own.
const tokens = [await token(SOLANA_CHAIN_ID, tokenA), await token(SOLANA_CHAIN_ID, tokenB)] as const;
const range = rangeAround(option.tickCurrent ?? tickAtPrices(tokens[0], tokens[1]), option.tickSpacing);
const pair: [string, string] = [tokenA, tokenB];

// 4. Read what the accounts cost, then open. `execute` signs every round until the market is ready.
const cost = await aqua0.marketSetupCost({ owner, pair, pool, range });
console.log(`Opening ${tokens[0].symbol}/${tokens[1].symbol} on ${VENUE} at a ${FEE / 10_000}% fee costs ${cost.lamports} lamports`);
let strategyId = "";
await step("Open the market", async () => {
  const prepared = await aqua0.prepareOpenMarket({ chainId: SOLANA_CHAIN_ID, pair, pool, range });
  const { market } = prepared;
  strategyId = market!.strategyId;
  console.log(`  strategyId ${strategyId}`);
  // Your wallet signs the start price of a new pool, so compare it with the market price before you send.
  if (market!.startSqrtPrice) console.log(`  the pool starts at ${priceOf(market!.startSqrtPrice)} ${tokens[1].symbol} per ${tokens[0].symbol}, the market is at ${tokens[0].priceUsd! / tokens[1].priceUsd!}`);
  return prepared;
});

// 5. Commit to it at the range it was opened for.
const amounts: [bigint, bigint] = [worth(USD_PER_SIDE, tokens[0]), worth(USD_PER_SIDE, tokens[1])];
if (strategyId) {
  await step(`Commit ${show(amounts[0], tokens[0])} and ${show(amounts[1], tokens[1])}`, () =>
    aqua0.prepareCommit({ chainId: SOLANA_CHAIN_ID, pair, amounts, range, strategies: [{ strategyId }] }),
  );
}

/** A Q64.64 square root price as token1 per token0, in whole tokens. */
function priceOf(sqrtPrice: string): number {
  return (Number(sqrtPrice) / 2 ** 64) ** 2 * 10 ** (tokens[0].decimals - tokens[1].decimals);
}
