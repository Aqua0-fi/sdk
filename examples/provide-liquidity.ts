// Deposits both tokens of a market, commits them around the current price, and reads the position and what it earned.
//
// Run: EVM_PRIVATE_KEY=0x... RPC_8453=https://... bun examples/provide-liquidity.ts
// It prints the plan and sends nothing. DRY_RUN=0 deposits and commits. DRY_RUN=0 WITHDRAW=1 takes it out again.
import { account, aqua0, DRY_RUN, findMarket, needEnv, show, step, tickAtPrices, token, walletEnv, worth } from "./setup.js";

const CHAIN_ID = Number(process.env.CHAIN_ID ?? 8453); // Base
const PAIR = [process.env.TOKEN_A ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", process.env.TOKEN_B ?? "0x0000006238e3C7797Ae71827da303560bae1B125"]; // USDC, BRS
const USD_PER_SIDE = Number(process.env.USD_PER_SIDE ?? 25); // A commit takes at least 10 USD on each side
const WITHDRAW = process.env.WITHDRAW === "1";
needEnv(...walletEnv(CHAIN_ID));
const owner = account!.address;

// 1. Find a Uniswap V4 market of the pair, and its price. STRATEGY_ID picks one.
const market = await findMarket(CHAIN_ID, PAIR, { strategyId: process.env.STRATEGY_ID });
const { pair, tokens, range, tick } = market;
const amounts: [bigint, bigint] = [worth(USD_PER_SIDE, tokens[0]), worth(USD_PER_SIDE, tokens[1])];
console.log(`Market ${market.strategyId}\n${tokens[0].symbol}/${tokens[1].symbol} at tick ${tick}, range ${range.tickLower} to ${range.tickUpper}`);
// A pool nobody trades can sit off the market price, and traders then take the difference from you.
console.log(`Today's prices put it at tick ${tickAtPrices(...tokens)}`);

if (!WITHDRAW) {
  // 2. Deposit each token into its asset vault. The first deposit of a token sends an approval too.
  for (const [i, asset] of pair.entries()) await step(`Deposit ${show(amounts[i]!, tokens[i]!)}`, () => aqua0.prepareDeposit({ chainId: CHAIN_ID, asset, amount: amounts[i]! }));

  // 3. Commit both to the market. The amounts replace what this position held before.
  await step(`Commit ${show(amounts[0], tokens[0])} and ${show(amounts[1], tokens[1])}`, () =>
    aqua0.prepareCommit({ chainId: CHAIN_ID, pair, amounts, range, strategies: [{ strategyId: market.strategyId }] }),
  );
}

// 4. Read the position and the fees it earned.
const [{ positions: committed }, { positions: deposits }, earnings] = await Promise.all([
  aqua0.commitments(owner, CHAIN_ID),
  aqua0.positions(owner, CHAIN_ID),
  aqua0.lpEarnings(owner, CHAIN_ID),
]);
const depositOf = (asset: string) => deposits.find((d) => d.asset?.toLowerCase() === asset.toLowerCase());
console.log("\nYour position");
for (const t of tokens) console.log(`  deposited ${show(depositOf(t.address)?.principal ?? "0", t)}`);
for (const c of committed.filter((p) => p.strategyId === market.strategyId)) console.log(`  committed ${show(c.amount, await token(CHAIN_ID, c.asset!))} from ${c.tickLower} to ${c.tickUpper}`);
for (const e of earnings.earnedToDate.filter((f) => f.strategy === market.strategyId)) console.log(`  earned ${show(e.amount, await token(CHAIN_ID, e.asset!))} in fees`);

if (WITHDRAW || DRY_RUN) {
  // 5. Clear the commitment, then withdraw. Swaps move the balance between the tokens, so take no more than there is.
  await step("Clear the commitment", () => aqua0.prepareCommit({ chainId: CHAIN_ID, pair, amounts: [0n, 0n], range: null, strategies: [{ strategyId: market.strategyId }] }));
  for (const [i, asset] of pair.entries()) {
    const free = BigInt(depositOf(asset)?.freePrincipal ?? 0);
    const amount = free < amounts[i]! ? free : amounts[i]!;
    if (amount === 0n) console.log(`\nNo ${tokens[i]!.symbol} to withdraw`);
    else await step(`Withdraw ${show(amount, tokens[i]!)}`, () => aqua0.prepareWithdraw({ chainId: CHAIN_ID, asset, amount }));
  }
}
