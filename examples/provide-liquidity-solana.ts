// The same as provide-liquidity.ts on Solana, where your wallet also pays rent for new accounts, so it reads that cost first.
//
// Run: SOLANA_SECRET_KEY='[...]' SOLANA_RPC=https://... bun examples/provide-liquidity-solana.ts
// It prints the plan and sends nothing. DRY_RUN=0 deposits and commits. DRY_RUN=0 WITHDRAW=1 takes it out again.
import { SOLANA_CHAIN_ID } from "../src/index.js";
import { aqua0, DRY_RUN, findMarket, needEnv, show, solanaWallet, step, tickAtPrices, token, walletEnv, worth } from "./setup.js";

const PAIR = [process.env.TOKEN_A ?? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", process.env.TOKEN_B ?? "myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv"]; // USDC, MYRC
const USD_PER_SIDE = Number(process.env.USD_PER_SIDE ?? 25); // A commit takes at least 10 USD on each side
const WITHDRAW = process.env.WITHDRAW === "1";
needEnv(...walletEnv(SOLANA_CHAIN_ID));
const owner = solanaWallet!.address;

// 1. Find a market of the pair, and its price. On Solana its strategyId is the `strategy` address. STRATEGY_ID picks one.
const market = await findMarket(SOLANA_CHAIN_ID, PAIR, { strategyId: process.env.STRATEGY_ID });
const { strategyId, pair, tokens, range, tick } = market;
const amounts: [bigint, bigint] = [worth(USD_PER_SIDE, tokens[0]), worth(USD_PER_SIDE, tokens[1])];
console.log(`Market ${strategyId}\n${tokens[0].symbol}/${tokens[1].symbol} on ${market.venue} at tick ${tick}, range ${range.tickLower} to ${range.tickUpper}`);
// A pool nobody trades can sit off the market price, and traders then take the difference from you.
console.log(`Today's prices put it at tick ${tickAtPrices(...tokens)}`);

if (!WITHDRAW) {
  // 2. Read about what this costs in SOL first: the range's own accounts, then each action. Each step below prints its exact cost.
  const [setup, costs] = await Promise.all([aqua0.commitSetupCost({ owner, strategyId, range }), aqua0.solanaNetworkCosts(owner)]);
  console.log(`\nYour wallet holds ${costs.walletLamports} lamports`);
  console.log(`  setting up the range costs about ${setup.lamports}, a deposit ${costs.actions.deposit.lamports}, a commit ${costs.actions.commit.lamports}`);

  // 3. Deposit each token into its asset vault.
  for (const [i, asset] of pair.entries()) await step(`Deposit ${show(amounts[i]!, tokens[i]!)}`, () => aqua0.prepareDeposit({ chainId: SOLANA_CHAIN_ID, asset, amount: amounts[i]! }));

  // 4. Commit both to the market. The amounts replace what this position held before.
  await step(`Commit ${show(amounts[0], tokens[0])} and ${show(amounts[1], tokens[1])}`, () =>
    aqua0.prepareCommit({ chainId: SOLANA_CHAIN_ID, pair, amounts, range, strategies: [{ strategyId }] }),
  );
}

// 5. Read the position and the fees it earned. On Solana these reads need the chain id.
const [{ positions: committed }, { positions: deposits }, earnings] = await Promise.all([
  aqua0.commitments(owner, SOLANA_CHAIN_ID),
  aqua0.positions(owner, SOLANA_CHAIN_ID),
  aqua0.lpEarnings(owner, SOLANA_CHAIN_ID),
]);
const depositOf = (asset: string) => deposits.find((d) => d.asset === asset);
const mine = committed.filter((p) => p.strategyId === strategyId);
console.log("\nYour position");
for (const t of tokens) console.log(`  deposited ${show(depositOf(t.address)?.principal ?? "0", t)}`);
for (const c of mine) console.log(`  committed ${show(c.amount, await token(SOLANA_CHAIN_ID, c.asset!))} from ${c.tickLower} to ${c.tickUpper}`);
for (const e of earnings.earnedToDate.filter((f) => f.strategy === strategyId)) console.log(`  earned ${show(e.amount, await token(SOLANA_CHAIN_ID, e.asset!))} in fees`);

if (WITHDRAW || DRY_RUN) {
  // 6. Clear the commitment at the range it has, then withdraw no more than there is. Clearing returns its rent.
  const at = mine[0] ?? range;
  await step("Clear the commitment", () =>
    aqua0.prepareCommit({ chainId: SOLANA_CHAIN_ID, pair, amounts: [0n, 0n], range: { tickLower: at.tickLower, tickUpper: at.tickUpper }, strategies: [{ strategyId }] }),
  );
  for (const [i, asset] of pair.entries()) {
    const free = BigInt(depositOf(asset)?.freePrincipal ?? 0);
    const amount = free < amounts[i]! ? free : amounts[i]!;
    if (amount === 0n) console.log(`\nNo ${tokens[i]!.symbol} to withdraw`);
    else await step(`Withdraw ${show(amount, tokens[i]!)}`, () => aqua0.prepareWithdraw({ chainId: SOLANA_CHAIN_ID, asset, amount }));
  }
}
