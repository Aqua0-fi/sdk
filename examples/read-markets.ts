// Lists the markets of a chain with the yearly fee yield their liquidity earned over the last week. No key and no RPC.
//
// Run: bun examples/read-markets.ts
// CHAIN_ID picks one chain. Without it, Base and Solana are listed.
import { SOLANA_CHAIN_ID } from "../src/index.js";
import { aqua0, token } from "./setup.js";

const YEAR = 365 * 24 * 60 * 60;
type Side = { asset: string; fees: string | null; backing: string };

/** Fees over the average liquidity committed in the window, as a yearly rate. */
async function yearlyYield(chainId: number, sides: Side[], windowSeconds: number): Promise<string> {
  let fees = 0;
  let committed = 0;
  for (const side of sides) {
    const { priceUsd, decimals } = await token(chainId, side.asset);
    if (!priceUsd || side.fees === null) return "not known";
    fees += (Number(side.fees) / 10 ** decimals) * priceUsd;
    committed += (Number(side.backing) / 10 ** decimals) * priceUsd;
  }
  return committed === 0 ? "no liquidity" : `${((fees / committed) * (YEAR / windowSeconds) * 100).toFixed(2)}% a year on $${committed.toFixed(2)}`;
}

for (const chainId of process.env.CHAIN_ID ? [Number(process.env.CHAIN_ID)] : [8453, SOLANA_CHAIN_ID]) {
  const [markets, yields] = await Promise.all([aqua0.markets(chainId), aqua0.feeYield(chainId)]);
  const sidesOf = new Map<string, Side[]>(
    yields.kind === "evm" ? yields.data.markets.map((m) => [m.strategyId, m.sides]) : yields.data.strategies.map((s) => [s.strategy, s.sides]),
  );
  // The two chain kinds name a market's fields differently, so bring them to one shape. Fees are in hundredths of a basis point.
  const rows =
    markets.kind === "evm"
      ? markets.data.markets.map((m) => ({ id: m.strategyId, venue: m.venue, fee: m.fee, pair: [m.token0, m.token1] }))
      : markets.data.strategies.map((s) => ({ id: s.strategy, venue: s.pools[0]?.venue, fee: s.pools[0]?.feeRate ?? 0, pair: s.sides.map((side) => side.asset) }));

  console.log(`\nChain ${chainId}: ${rows.length} markets`);
  for (const row of rows) {
    const symbols = await Promise.all(row.pair.map(async (address) => (await token(chainId, address)).symbol));
    const earned = await yearlyYield(chainId, sidesOf.get(row.id) ?? [], yields.data.windowSeconds);
    console.log(`${symbols.join("/")} ${row.venue} ${row.fee / 10_000}%: ${earned}\n  strategyId ${row.id}`);
  }
}
