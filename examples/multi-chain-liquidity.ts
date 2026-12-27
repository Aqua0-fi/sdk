// Puts one balance to work on several chains with one signature, so it can fill swaps on all of them, cross-chain ones too.
// Aqua0 sends the commit on every chain and pays its network fees.
//
// Run: EVM_PRIVATE_KEY=0x... RPC_8453=https://... RPC_42161=https://... bun examples/multi-chain-liquidity.ts
// Add SOLANA_SECRET_KEY and SOLANA_RPC to count your Solana deposits too. It prints the plan and sends nothing.
// DRY_RUN=0 links the Solana wallet and commits. Deposit first: see provide-liquidity.ts.
import { CommitIncompleteError, SOLANA_CHAIN_ID, type MultiChainCommitInput } from "../src/index.js";
import { account, addressOf, aqua0, findMarket, needEnv, show, solanaWallet, step, walletEnv, worth } from "./setup.js";

const CHAINS = (process.env.CHAINS ?? "8453,42161").split(",").map(Number); // Base, Arbitrum
const SYMBOLS = [process.env.TOKEN_A ?? "USDC", process.env.TOKEN_B ?? "MYRC"];
const FEE = Number(process.env.FEE ?? 500); // 0.05%. Chains count together only for the same pair and fee
const USD_PER_SIDE = Number(process.env.USD_PER_SIDE ?? 25); // You need at least 10 USD of each token across these chains
needEnv(...CHAINS.flatMap(walletEnv));
const owner = account!.address;
const solanaOwner = solanaWallet?.address;
if (solanaOwner) CHAINS.push(SOLANA_CHAIN_ID);

// 1. Link the Solana wallet once, so its deposits count together with the EVM ones. It signs and pays for this.
if (solanaOwner) {
  const { links } = await aqua0.solanaLinks({ solana: solanaOwner });
  if (links.some((l) => l.evm?.toLowerCase() === owner.toLowerCase())) console.log(`${solanaOwner} is linked to ${owner}`);
  else await step(`Link ${solanaOwner} to ${owner}`, () => aqua0.prepareLinkSolana());
}

// 2. Find the pair's market on each chain. The same amount goes on each one, because it is one balance: a swap on one
// chain leaves less for the others.
const commitments: MultiChainCommitInput["commitments"] = [];
for (const chainId of CHAINS) {
  const { strategyId, pair, tokens, range } = await findMarket(chainId, await Promise.all(SYMBOLS.map((s) => addressOf(chainId, s))), { fee: FEE });
  const amounts: [bigint, bigint] = [worth(USD_PER_SIDE, tokens[0]), worth(USD_PER_SIDE, tokens[1])];
  console.log(`Chain ${chainId}: ${show(amounts[0], tokens[0])} and ${show(amounts[1], tokens[1])} from ${range.tickLower} to ${range.tickUpper}`);
  commitments.push({ chainId, pair, amounts, range, strategies: [{ strategyId }] });
}

// 3. Sign once. `execute` waits until every chain has it.
try {
  await step(`Commit on ${CHAINS.length} chains`, () => aqua0.prepareCommit({ commitments, ...(solanaOwner ? { solanaOwner } : {}) }));
} catch (error) {
  if (!(error instanceof CommitIncompleteError)) throw error;
  // The other chains keep the commit. Send each failed one again, with a new signature.
  for (const { chainId } of error.commit.chains.filter((c) => c.state === "failed")) {
    await aqua0.retryCommit(error.commit.approvalId, chainId).then(
      () => console.log(`  chain ${chainId} has it now`),
      (again: unknown) => console.log(`  chain ${chainId} failed again: ${again instanceof Error ? again.message : String(again)}`),
    );
  }
}
