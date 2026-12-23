// A market maker's loop: read your commitments on every chain, move each concentrated range to sit around the pool's
// current tick, then prepare, verify and execute the change. Your wallet signs and pays its own network fees.
//
// Run: EVM_PRIVATE_KEY=0x... RPC_8453=https://... SOLANA_SECRET_KEY='[...]' SOLANA_RPC=https://... bun examples/market-maker-loop.ts
// Set only the chains you use. Without DRY_RUN=0 it prints the plan and sends nothing.
import { createKeyPairSignerFromBytes, createSolanaRpc } from "@solana/kit";
import { createWalletClient, http, type Hex, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createAqua0Client, EVM_CHAIN_IDS, SOLANA_CHAIN_ID, isAqua0ApiError, type CommitInput, type CommitmentsResponse } from "../src/index.js";

/** Half the range width, in ticks, on each side of the current tick. */
const HALF_WIDTH = 200;
const DRY_RUN = process.env.DRY_RUN !== "0";

const account = process.env.EVM_PRIVATE_KEY ? privateKeyToAccount(process.env.EVM_PRIVATE_KEY as Hex) : undefined;
const wallet: Record<number, WalletClient> = {};
for (const id of EVM_CHAIN_IDS) if (account && process.env[`RPC_${id}`]) wallet[id] = createWalletClient({ account, transport: http(process.env[`RPC_${id}`]) });
const solanaWallet = process.env.SOLANA_SECRET_KEY ? await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(process.env.SOLANA_SECRET_KEY))) : undefined;

const aqua0 = createAqua0Client({
  wallet,
  ...(solanaWallet ? { solanaWallet } : {}),
  ...(process.env.SOLANA_RPC ? { solanaRpc: createSolanaRpc(process.env.SOLANA_RPC) } : {}),
});

/** A range of the same width as before, centred on `tick` and aligned to the pool's spacing. */
function recentre(tick: number, spacing: number): { tickLower: number; tickUpper: number } {
  const base = Math.floor(tick / spacing) * spacing;
  const half = Math.max(spacing, Math.round(HALF_WIDTH / spacing) * spacing);
  return { tickLower: base - half, tickUpper: base + half };
}

type Position = CommitmentsResponse["positions"][number];

/** Each strategy and position the LP backs, with its amount per asset. */
function byStrategy(positions: Position[]): Map<string, Position[]> {
  const out = new Map<string, Position[]>();
  for (const p of positions) {
    if (p.retired || BigInt(p.amount) === 0n || (p.tickLower === 0 && p.tickUpper === 0)) continue;
    const key = `${p.strategyId}:${p.position}`;
    out.set(key, [...(out.get(key) ?? []), p]);
  }
  return out;
}

async function rebalance(chainId: number, positions: Position[], currentTick: (strategyId: string) => Promise<{ tick: number; spacing: number; pair: [string, string] } | undefined>) {
  for (const sides of byStrategy(positions).values()) {
    const first = sides[0]!;
    const pool = await currentTick(first.strategyId);
    if (!pool) continue;
    const inRange = first.tickLower <= pool.tick && pool.tick < first.tickUpper;
    if (inRange) continue;
    const amountOf = (asset: string) => sides.find((s) => s.asset?.toLowerCase() === asset.toLowerCase())?.amount ?? "0";
    const input: CommitInput = {
      chainId,
      pair: pool.pair,
      amounts: [amountOf(pool.pair[0]), amountOf(pool.pair[1])],
      range: recentre(pool.tick, pool.spacing),
      strategies: [{ strategyId: first.strategyId, position: first.position }],
    };
    console.log(`chain ${chainId} strategy ${first.strategyId} position ${first.position}: ${first.tickLower}..${first.tickUpper} -> ${input.range!.tickLower}..${input.range!.tickUpper}`);
    try {
      const prepared = await aqua0.prepareCommit(input);
      const report = await aqua0.verify(prepared);
      console.log(report.checks.map((c) => `  ok: ${c}`).join("\n"));
      if (DRY_RUN) continue;
      const result = await aqua0.execute(prepared);
      console.log("  sent:", result.steps.map((s) => s.id).join(", "));
    } catch (error) {
      if (isAqua0ApiError(error)) console.log(`  refused: ${error.code} ${error.message}`);
      else throw error;
    }
  }
}

if (account) {
  const all = await aqua0.commitments(account.address);
  for (const chain of all.chains ?? []) {
    if (!wallet[chain.chainId]) continue;
    const [markets, pools] = await Promise.all([aqua0.markets(chain.chainId), aqua0.pools(chain.chainId)]);
    if (markets.kind !== "evm") continue;
    await rebalance(chain.chainId, chain.positions, async (strategyId) => {
      const market = markets.data.markets.find((m) => m.strategyId === strategyId);
      const pool = market && (pools.pools ?? []).find((p) => p.poolId === market.poolId);
      if (!market || pool?.currentTick === undefined) return undefined;
      return { tick: pool.currentTick, spacing: market.tickSpacing, pair: [market.token0, market.token1] };
    });
  }
}

if (solanaWallet) {
  const [mine, markets] = await Promise.all([aqua0.commitments(solanaWallet.address, SOLANA_CHAIN_ID), aqua0.markets(SOLANA_CHAIN_ID)]);
  if (markets.kind === "solana") {
    await rebalance(SOLANA_CHAIN_ID, mine.positions, async (strategyId) => {
      const pool = markets.data.strategies.find((s) => s.strategy === strategyId)?.pools[0];
      const [mint0, mint1] = pool?.mints ?? [];
      if (pool?.tickCurrent === undefined || !pool.tickSpacing || !mint0 || !mint1) return undefined;
      return { tick: pool.tickCurrent, spacing: pool.tickSpacing, pair: [mint0, mint1] };
    });
  }
}
