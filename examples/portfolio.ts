// Reads every deposit, commitment, fee and swap of a wallet, on every chain. No key and no RPC.
//
// Run: EVM_ADDRESS=0x... SOLANA_ADDRESS=... bun examples/portfolio.ts
// Set one or both.
import { SOLANA_CHAIN_ID } from "../src/index.js";
import { aqua0, show, token } from "./setup.js";

const { EVM_ADDRESS, SOLANA_ADDRESS } = process.env;
if (!EVM_ADDRESS && !SOLANA_ADDRESS) {
  console.error("Set EVM_ADDRESS, SOLANA_ADDRESS or both.");
  process.exit(1);
}

/** An amount as text. A token that is no longer listed is shown by its address. */
const text = async (chainId: number, asset: string | null, amount: string | null) => (asset === null || amount === null ? "an unknown amount" : token(chainId, asset).then((t) => show(amount, t), () => `${amount} units of ${asset}`));

// With no chain id, a read covers every EVM chain. A Solana account needs the Solana chain id.
const [evm, solana] = await Promise.all([
  EVM_ADDRESS ? Promise.all([aqua0.positions(EVM_ADDRESS), aqua0.commitments(EVM_ADDRESS), aqua0.lpEarnings(EVM_ADDRESS)]) : undefined,
  SOLANA_ADDRESS ? Promise.all([aqua0.positions(SOLANA_ADDRESS, SOLANA_CHAIN_ID), aqua0.commitments(SOLANA_ADDRESS, SOLANA_CHAIN_ID), aqua0.lpEarnings(SOLANA_ADDRESS, SOLANA_CHAIN_ID)]) : undefined,
]);

console.log("Deposits");
const deposits = [...(evm?.[0].chains.flatMap((c) => c.positions) ?? []), ...(solana?.[0].positions ?? [])];
for (const d of deposits) if (d.principal !== "0") console.log(`  chain ${d.chainId}: ${await text(d.chainId, d.asset!, d.principal)}`);

console.log("\nCommitments");
const commitments = [...(evm?.[1].chains ?? []), ...(solana ? [solana[1]] : [])];
for (const { chainId, positions } of commitments) {
  for (const p of positions) console.log(`  chain ${chainId}: ${await text(chainId, p.asset!, p.amount)} from ${p.tickLower} to ${p.tickUpper} on ${p.strategyId}, position ${p.position}`);
}

console.log("\nFees earned to date");
const earnings = [...(evm?.[2].chains ?? []), ...(solana ? [solana[2]] : [])];
for (const { chainId, earnedToDate } of earnings) for (const e of earnedToDate) console.log(`  chain ${chainId}: ${await text(chainId, e.asset!, e.amount)} from ${e.swaps} swaps on ${e.strategy}`);

// A chain that could not be read is named, so a gap is never taken for a zero.
const unread = new Set(evm?.flatMap((r) => r.failedChainIds ?? []));
if (unread.size > 0) console.log(`\nNot read just now, so ask again: chains ${[...unread].join(", ")}`);

for (const wallet of [EVM_ADDRESS, SOLANA_ADDRESS]) {
  if (!wallet) continue;
  const [oneChain, crossChain] = await Promise.all([aqua0.swapHistory(wallet), aqua0.crossChainHistory(wallet, { limit: 20 })]);
  console.log(`\nSwaps on one chain by ${wallet}, newest first`);
  for (const s of oneChain.swaps) console.log(`  ${s.timestamp === null ? "no time" : new Date(s.timestamp * 1000).toISOString()} chain ${s.chainId}: ${await text(s.chainId, s.tokenIn, s.amountIn)} for ${await text(s.chainId, s.tokenOut, s.amountOut)}`);
  if (oneChain.nextCursor) console.log("  and more. Pass nextCursor as `cursor` for the next page");
  console.log(`\nSwaps across chains by ${wallet}, newest first`);
  for (const t of crossChain.trades) console.log(`  ${t.status} from chain ${t.srcChainId} to ${t.dstChainId}: ${await text(t.srcChainId, t.tokenIn, t.amountIn)} for ${await text(t.dstChainId, t.tokenOut, t.minAmountOut)}, ${t.tradeId}`);
}
