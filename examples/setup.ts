// What the examples share: your wallets from env vars, the client, token amounts and price ranges.
import { createKeyPairSignerFromBytes, createSolanaRpc } from "@solana/kit";
import { createWalletClient, formatUnits, http, parseUnits, type Hex, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createAqua0Client, EVM_CHAIN_IDS, isAqua0ApiError, SOLANA_CHAIN_ID, type ExecutionResult, type ExecutionStatus, type Prepared, type TickRange } from "../src/index.js";

/** True unless DRY_RUN=0. A dry run prepares and checks everything, and sends nothing. */
export const DRY_RUN = process.env.DRY_RUN !== "0";

export const account = process.env.EVM_PRIVATE_KEY ? privateKeyToAccount(process.env.EVM_PRIVATE_KEY as Hex) : undefined;
/** One viem wallet per chain that has an RPC_<chain id>. */
export const wallet: Record<number, WalletClient> = {};
for (const id of EVM_CHAIN_IDS) if (account && process.env[`RPC_${id}`]) wallet[id] = createWalletClient({ account, transport: http(process.env[`RPC_${id}`]) });

export const solanaWallet = process.env.SOLANA_SECRET_KEY ? await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(process.env.SOLANA_SECRET_KEY))) : undefined;
export const solanaRpc = process.env.SOLANA_RPC ? createSolanaRpc(process.env.SOLANA_RPC) : undefined;

/** The client, with every wallet you set. */
export const aqua0 = createAqua0Client({ wallet, ...(solanaWallet ? { solanaWallet } : {}), ...(solanaRpc ? { solanaRpc } : {}) });

/** Stops with the env vars this example still needs. */
export function needEnv(...names: string[]): void {
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length === 0) return;
  console.error(`Set ${missing.join(", ")} first. See examples/README.md.`);
  process.exit(1);
}

/** The env vars that sign and read on a chain. */
export const walletEnv = (chainId: number): string[] => (chainId === SOLANA_CHAIN_ID ? ["SOLANA_SECRET_KEY", "SOLANA_RPC"] : ["EVM_PRIVATE_KEY", `RPC_${chainId}`]);

/** Prints each step while it runs: what your wallet is asked for, and each transaction as it is sent and lands. */
function progress(status: ExecutionStatus): void {
  if (status.kind === "signing" || status.kind === "waiting") console.log(`  ${status.kind}: ${status.description}`);
  else if (status.kind === "sent" || status.kind === "landed") console.log(`  ${status.kind}: ${status.id} on chain ${status.chainId}`);
  else if (status.kind === "trade") console.log(`  swap: ${status.trade.status}`);
  else console.log(`  commit: ${status.commit.chains.map((c) => `${c.chainId} ${c.state}`).join(", ")}`);
}

/**
 * Prepares one write and prints what was checked. With DRY_RUN=0 it also executes it. In a dry run a refusal is printed
 * and the example goes on, because a later step often needs an earlier one to have landed.
 */
export async function step(label: string, prepare: () => Promise<Prepared>): Promise<ExecutionResult | undefined> {
  console.log(`\n${label}`);
  let prepared: Prepared;
  try {
    prepared = await prepare();
  } catch (error) {
    if (!DRY_RUN || !isAqua0ApiError(error)) throw error;
    console.log(`  refused: ${error.code} ${error.message}`);
    return undefined;
  }
  const report = await aqua0.verify(prepared);
  for (const check of report.checks) console.log(`  ok: ${check}`);
  if (report.lamports) console.log(`  costs your wallet ${report.lamports.reduce((sum, l) => sum + BigInt(l), 0n)} lamports`);
  if (DRY_RUN) {
    console.log("  dry run, nothing sent");
    return undefined;
  }
  const result = await aqua0.execute(prepared, { onStatus: progress });
  console.log(`  ${result.status}: ${result.steps.map((s) => s.id).join(", ") || "nothing to sign"}`);
  return result;
}

export interface Token {
  address: string;
  symbol: string;
  decimals: number;
  priceUsd: number | undefined;
}

const tokenLists = new Map<number, Promise<Token[]>>();

/** The tokens of one chain, with their decimals and today's price. */
function tokensOf(chainId: number): Promise<Token[]> {
  const read = async (): Promise<Token[]> => {
    const list = await aqua0.tokens(chainId);
    if (list.kind === "evm") return (list.data.tokens ?? []).map((t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals, priceUsd: t.priceUsd ?? undefined }));
    // On Solana the symbol and the mint account come with the vault. Byte 44 of a mint account holds its decimals.
    const { vaults } = await aqua0.vaults(chainId);
    const prices = new Map(list.data.prices.map((p) => [p.mint, p.priceUsd]));
    return vaults.map((v) => ({ address: v.asset, symbol: v.symbol ?? v.asset, decimals: Buffer.from(v.mintData ?? "", "base64")[44] ?? 0, priceUsd: prices.get(v.asset) ?? undefined }));
  };
  const cached = tokenLists.get(chainId) ?? read();
  tokenLists.set(chainId, cached);
  return cached;
}

export async function token(chainId: number, address: string): Promise<Token> {
  const same = (a: string) => (chainId === SOLANA_CHAIN_ID ? a === address : a.toLowerCase() === address.toLowerCase());
  const found = (await tokensOf(chainId)).find((t) => same(t.address));
  if (!found) throw new Error(`${address} is not listed on chain ${chainId}.`);
  return found;
}

export interface Market {
  strategyId: string;
  /** The pair in the pool's own order, which amounts and ticks follow. */
  pair: [string, string];
  tokens: readonly [Token, Token];
  /** The pool's price now, and a range around it. */
  tick: number;
  range: TickRange;
  venue: string;
}

/**
 * The market of a pair with the most LPs, at one fee when you name it, or the one named by `strategyId`. On an EVM chain it is a Uniswap V4 one: a
 * 1inch Aqua market has its own range, so it takes `range: null`. On Solana its pool is on Orca or Raydium.
 */
export async function findMarket(chainId: number, assets: string[], { strategyId, fee }: { strategyId?: string | undefined; fee?: number } = {}): Promise<Market> {
  const markets = await aqua0.markets(chainId);
  const found = async (id: string, pair: [string, string], venue: string, tick: number, spacing: number): Promise<Market> => {
    const tokens = [await token(chainId, pair[0]), await token(chainId, pair[1])] as const;
    return { strategyId: id, pair, tokens, tick, range: rangeAround(tick, spacing), venue };
  };
  if (markets.kind === "solana") {
    const matching = markets.data.strategies.filter((s) => !s.paused && assets.every((mint) => s.sides.some((side) => side.asset === mint)) && (!strategyId || s.strategy === strategyId) && (fee === undefined || s.pools[0]?.feeRate === fee));
    const market = matching.sort((a, b) => b.makers - a.makers)[0];
    const pool = market?.pools[0];
    if (!market || !pool?.mints || pool.tickCurrent === undefined || !pool.tickSpacing) throw new Error("This pair has no market on Solana. See open-market-solana.ts.");
    return found(market.strategy, [pool.mints[0]!, pool.mints[1]!], pool.venue, pool.tickCurrent, pool.tickSpacing);
  }
  const isPair = (m: { token0: string; token1: string }) => assets.every((t) => [m.token0, m.token1].some((side) => side.toLowerCase() === t.toLowerCase()));
  const matching = markets.data.markets.filter((m) => m.venue === "v4" && isPair(m) && (!strategyId || m.strategyId === strategyId) && (fee === undefined || m.fee === fee));
  const market = matching.sort((a, b) => b.backers - a.backers)[0];
  const tick = (await aqua0.pools(chainId)).pools?.find((p) => p.poolId === market?.poolId)?.currentTick;
  if (!market || tick === undefined) throw new Error(`This pair has no Uniswap V4 market on chain ${chainId}. See open-market.ts.`);
  return found(market.strategyId, [market.token0, market.token1], market.venue, tick, market.tickSpacing);
}

/** The address of a token on a chain, by its symbol. */
export async function addressOf(chainId: number, symbol: string): Promise<string> {
  const found = (await tokensOf(chainId)).find((t) => t.symbol.toLowerCase() === symbol.toLowerCase());
  if (!found) throw new Error(`${symbol} is not listed on chain ${chainId}.`);
  return found.address;
}

/** An amount in smallest units as text, such as "12.5 USDC". */
export const show = (amount: bigint | string, t: Token): string => `${formatUnits(BigInt(amount), t.decimals)} ${t.symbol}`;

/** How much of a token is worth `usd` today, in its smallest unit. */
export function worth(usd: number, t: Token): bigint {
  if (!t.priceUsd) throw new Error(`${t.symbol} has no price.`);
  return parseUnits((usd / t.priceUsd).toFixed(t.decimals), t.decimals);
}

/** The tick at today's prices. `token0` and `token1` are in the pool's own order. */
export function tickAtPrices(token0: Token, token1: Token): number {
  if (!token0.priceUsd || !token1.priceUsd) throw new Error(`${token0.symbol} and ${token1.symbol} both need a price.`);
  return Math.floor(Math.log((token0.priceUsd / token1.priceUsd) * 10 ** (token1.decimals - token0.decimals)) / Math.log(1.0001));
}

/** Half the width of a range, in ticks. 200 is about 2% on each side. */
const HALF_WIDTH = 200;

/** A range centred on `tick`, on the pool's tick spacing. */
export function rangeAround(tick: number, spacing: number): TickRange {
  const base = Math.floor(tick / spacing) * spacing;
  const half = Math.max(spacing, Math.round(HALF_WIDTH / spacing) * spacing);
  return { tickLower: base - half, tickUpper: base + half };
}
