/**
 * Maps the pair-centric set-commitments intent onto each backend's request, and checks its shape.
 * The range and backing rules live in the backend. These checks only refuse what can never be right.
 */
import { InvalidInputError } from "../errors.js";
import { isSolanaChain, SOLANA_CHAIN_ID } from "../chains.js";
import type { CommitIntent, CreateVaultIntent, EvmOpenMarketIntent, LinkIntent, MultiChainCommitIntent, SolanaOpenMarketIntent, StrategyCommitment, SwapAmounts, SwapIntent, TickRange, TradeIntent } from "../types.js";

/** Any EVM chain: an account is the same on all of them. */
export const EVM_ACCOUNT = 1;
const ZERO_EVM = `0x${"0".repeat(40)}`;
const MAX_TICK = 887272;
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** The 32 key bytes of a base58 Solana address. */
export function base58ToBytes(value: string): Uint8Array {
  let n = 0n;
  for (const char of value) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new InvalidInputError("address", `${value} is not base58.`);
    n = n * 58n + BigInt(digit);
  }
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  if (n !== 0n) throw new InvalidInputError("address", `${value} is longer than 32 bytes.`);
  return out;
}

/** A Solana address as 32 bytes of hex, the way EVM contracts and typed data name it. */
export const solanaKeyHex = (value: string) => `0x${Array.from(base58ToBytes(value), (b) => b.toString(16).padStart(2, "0")).join("")}` as const;

/** True when Solana mint `a` sorts before `b` by key bytes, the order strategies keep their sides in. */
export function mintIsLower(a: string, b: string): boolean {
  const x = base58ToBytes(a);
  const y = base58ToBytes(b);
  for (let i = 0; i < 32; i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
  return false;
}

export function assertAmount(field: string, value: string): void {
  if (typeof value !== "string" || !DECIMAL.test(value)) {
    throw new InvalidInputError(field, "must be a decimal string of the token's smallest unit, such as \"1000000\".");
  }
}

/** A bigint amount as the API's decimal string. */
export function amountString(field: string, value: bigint): string {
  if (typeof value !== "bigint" || value < 0n) throw new InvalidInputError(field, "must be a non-negative bigint in the token's smallest unit.");
  return value.toString();
}

export function assertAccount(field: string, chainId: number, value: string): void {
  const ok = isSolanaChain(chainId) ? BASE58.test(value) : EVM_ADDRESS.test(value);
  if (!ok) throw new InvalidInputError(field, isSolanaChain(chainId) ? "must be a base58 Solana address." : "must be a 0x address.");
}

function rangeOf(intent: CommitIntent, s: StrategyCommitment): TickRange {
  const range = s.range !== undefined ? s.range : intent.range;
  return range ?? { tickLower: 0, tickUpper: 0 };
}

function amountsOf(intent: CommitIntent, s: StrategyCommitment): [string, string] {
  return s.amounts ?? intent.amounts;
}

/** Throws `InvalidInputError` for an intent no backend would accept. */
export function checkCommitIntent(intent: CommitIntent): void {
  const solana = isSolanaChain(intent.chainId);
  assertAccount("owner", intent.chainId, intent.owner);
  if (intent.solanaOwner !== undefined) {
    if (solana) throw new InvalidInputError("solanaOwner", "is for an EVM chain only. On Solana the owner is the Solana wallet.");
    assertAccount("solanaOwner", SOLANA_CHAIN_ID, intent.solanaOwner);
  }
  if (!Array.isArray(intent.pair) || intent.pair.length !== 2) throw new InvalidInputError("pair", "must hold two tokens.");
  intent.pair.forEach((t, i) => assertAccount(`pair[${i}]`, intent.chainId, t));
  if (intent.pair[0].toLowerCase() === intent.pair[1].toLowerCase()) throw new InvalidInputError("pair", "must hold two different tokens.");
  if (!Array.isArray(intent.strategies) || intent.strategies.length === 0) throw new InvalidInputError("strategies", "must name at least one strategy.");
  const seen = new Set<string>();
  intent.strategies.forEach((s, i) => {
    const at = `strategies[${i}]`;
    if (solana) {
      if (!BASE58.test(s.strategyId)) throw new InvalidInputError(`${at}.strategyId`, "must be the strategy's base58 address on Solana.");
    } else if (!DECIMAL.test(s.strategyId)) {
      throw new InvalidInputError(`${at}.strategyId`, "must be the strategy id as a decimal uint256.");
    }
    const maxPosition = solana ? 65535 : 255;
    if (!Number.isInteger(s.position) || s.position < 0 || s.position > maxPosition) {
      throw new InvalidInputError(`${at}.position`, `must be an integer from 0 to ${maxPosition}.`);
    }
    const key = `${solana ? s.strategyId : BigInt(s.strategyId).toString()}:${s.position}`;
    if (seen.has(key)) throw new InvalidInputError(at, "names the same strategy and position twice.");
    seen.add(key);
    const amounts = amountsOf(intent, s);
    if (!Array.isArray(amounts) || amounts.length !== 2) throw new InvalidInputError(`${at}.amounts`, "must hold two amounts.");
    amounts.forEach((a, k) => assertAmount(`${at}.amounts[${k}]`, a));
    const zero = amounts.map((a) => BigInt(a) === 0n);
    if (zero[0] !== zero[1]) throw new InvalidInputError(`${at}.amounts`, "must both be above 0, or both 0 to clear.");
    if (zero[0]) return;
    const { tickLower, tickUpper } = rangeOf(intent, s);
    const empty = tickLower === 0 && tickUpper === 0;
    if (solana && empty) throw new InvalidInputError(`${at}.range`, "a Solana backing needs a range.");
    if (empty) return;
    if (!Number.isInteger(tickLower) || !Number.isInteger(tickUpper) || tickLower < -MAX_TICK || tickUpper > MAX_TICK || !(tickLower < tickUpper)) {
      throw new InvalidInputError(`${at}.range`, `must run low to high within ${-MAX_TICK} and ${MAX_TICK}.`);
    }
  });
}

/** The most Solana positions one signature may change. */
const MAX_SOLANA_COMMITS = 8;

/** Throws `InvalidInputError` for a commit across chains nothing would accept. */
export function checkMultiChainCommitIntent(intent: MultiChainCommitIntent): void {
  assertAccount("owner", EVM_ACCOUNT, intent.owner);
  assertNotZero("owner", intent.owner);
  if (intent.solanaOwner !== undefined) assertAccount("solanaOwner", SOLANA_CHAIN_ID, intent.solanaOwner);
  if (!Array.isArray(intent.commitments) || intent.commitments.length === 0) throw new InvalidInputError("commitments", "must name at least one commitment.");
  const seen = new Set<string>();
  let solana = 0;
  intent.commitments.forEach((c, i) => {
    const onSolana = isSolanaChain(c.chainId);
    if (onSolana && intent.solanaOwner === undefined) throw new InvalidInputError("solanaOwner", "is required to commit on Solana.");
    checkCommitIntent({ ...c, action: "commit", owner: onSolana ? intent.solanaOwner! : intent.owner });
    if (onSolana) solana += c.strategies.length;
    for (const s of c.strategies) {
      const key = `${c.chainId}:${onSolana ? s.strategyId : BigInt(s.strategyId)}:${s.position}`;
      if (seen.has(key)) throw new InvalidInputError(`commitments[${i}]`, "names the same strategy and position twice.");
      seen.add(key);
    }
  });
  if (solana > MAX_SOLANA_COMMITS) throw new InvalidInputError("commitments", `may change at most ${MAX_SOLANA_COMMITS} Solana positions at once.`);
}

/** The two EVM accounts a link names: the one that provides liquidity, and the one that signs for it. A Safe signs none. */
export function linkPair(intent: LinkIntent): { remote: string; approver: string } {
  assertAccount("owner", SOLANA_CHAIN_ID, intent.owner);
  if (intent.evmOwner === null) {
    if (intent.safeChainId !== undefined) throw new InvalidInputError("safeChainId", "is not used to remove a link.");
    return { remote: ZERO_EVM, approver: ZERO_EVM };
  }
  assertAccount("evmOwner", EVM_ACCOUNT, intent.evmOwner);
  assertNotZero("evmOwner", intent.evmOwner);
  return { remote: intent.evmOwner, approver: intent.safeChainId === undefined ? intent.evmOwner : ZERO_EVM };
}

export interface EvmCommitmentUpdate {
  strategyId: string;
  position: number;
  amount: string;
  tickLower: number;
  tickUpper: number;
}

export interface EvmCommitmentGroup {
  asset: string;
  updates: EvmCommitmentUpdate[];
}

/**
 * One group per token in pair order, one update per strategy in each. A clear sends the range (0, 0), as the backend
 * encodes it. The caller adds each group's `expectedVault`.
 */
export function evmCommitmentGroups(intent: CommitIntent): EvmCommitmentGroup[] {
  return intent.pair.map((asset, side) => ({
    asset,
    updates: intent.strategies.map((s) => {
      const amounts = amountsOf(intent, s);
      const clearing = BigInt(amounts[0]) === 0n && BigInt(amounts[1]) === 0n;
      const range = rangeOf(intent, s);
      return {
        strategyId: s.strategyId,
        position: s.position,
        amount: amounts[side]!,
        tickLower: clearing ? 0 : range.tickLower,
        tickUpper: clearing ? 0 : range.tickUpper,
      };
    }),
  }));
}

/** One Solana backing change with amounts in the strategy's side order (lower mint first). */
export interface SolanaBackingChange {
  strategy: string;
  index: number;
  action: "commit" | "uncommit";
  amounts: [bigint, bigint];
  tickLower: number;
  tickUpper: number;
}

export function solanaBackingChanges(intent: CommitIntent): SolanaBackingChange[] {
  const lowerFirst = mintIsLower(intent.pair[0], intent.pair[1]);
  return intent.strategies.map((s) => {
    const a = amountsOf(intent, s);
    const sided: [bigint, bigint] = lowerFirst ? [BigInt(a[0]), BigInt(a[1])] : [BigInt(a[1]), BigInt(a[0])];
    const range = rangeOf(intent, s);
    const uncommit = sided[0] === 0n && sided[1] === 0n;
    return { strategy: s.strategyId, index: s.position, action: uncommit ? "uncommit" : "commit", amounts: sided, tickLower: range.tickLower, tickUpper: range.tickUpper };
  });
}

/** The Solana request body. Every backing also carries its own side-ordered amounts and range, so nothing is implied. */
export function solanaCommitBody(intent: CommitIntent) {
  return {
    owner: intent.owner,
    payer: "owner" as const,
    tokens: [intent.pair[0], intent.pair[1]],
    amounts: [intent.amounts[0], intent.amounts[1]],
    ...(intent.range ? { tickLower: intent.range.tickLower, tickUpper: intent.range.tickUpper } : {}),
    backings: solanaBackingChanges(intent).map((b) => ({
      strategy: b.strategy,
      index: b.index,
      amounts: [b.amounts[0].toString(), b.amounts[1].toString()],
      ...(b.action === "commit" ? { tickLower: b.tickLower, tickUpper: b.tickUpper } : {}),
    })),
  };
}

const HEX_32 = /^0x[0-9a-fA-F]{64}$/;
/** The zero address, and Solana's own form of it, the system program. */
const ZERO_ADDRESS = /^(0x0{40}|1{32})$/;
const MAX_UINT128 = (1n << 128n) - 1n;

/** What the swap takes at most and pays at least, whichever side is exact. */
export function swapBounds(a: SwapAmounts): { maxIn: bigint; minOut: bigint } {
  return a.tradeType === "exactIn" ? { maxIn: BigInt(a.amountIn), minOut: BigInt(a.minAmountOut) } : { maxIn: BigInt(a.maxAmountIn), minOut: BigInt(a.amountOut) };
}

/** Checks both amounts of a swap or trade: decimal strings above 0 that fit in 128 bits. */
export function checkSwapAmounts(a: SwapAmounts): void {
  if (a.tradeType !== "exactIn" && a.tradeType !== "exactOut") throw new InvalidInputError("tradeType", "must be exactIn or exactOut.");
  const named: [string, string][] = a.tradeType === "exactIn" ? [["amountIn", a.amountIn], ["minAmountOut", a.minAmountOut]] : [["amountOut", a.amountOut], ["maxAmountIn", a.maxAmountIn]];
  for (const [field, value] of named) {
    assertAmount(field, value);
    if (BigInt(value) === 0n || BigInt(value) > MAX_UINT128) throw new InvalidInputError(field, "must be above 0 and fit in 128 bits.");
  }
}

/** Refuses an account that nobody holds. */
export function assertNotZero(field: string, value: string): void {
  if (ZERO_ADDRESS.test(value)) throw new InvalidInputError(field, "must not be the zero address.");
}

/** Throws `InvalidInputError` for a swap no route could fill. */
export function checkSwapIntent(intent: SwapIntent): void {
  const solana = isSolanaChain(intent.chainId);
  for (const field of ["owner", "tokenIn", "tokenOut", "recipient"] as const) {
    assertAccount(field, intent.chainId, intent[field]);
    assertNotZero(field, intent[field]);
  }
  if (solana ? intent.tokenIn === intent.tokenOut : intent.tokenIn.toLowerCase() === intent.tokenOut.toLowerCase()) throw new InvalidInputError("tokenOut", "must differ from tokenIn.");
  checkSwapAmounts(intent);
  const route = intent.route as { venue?: unknown; poolId?: unknown; strategyId?: unknown } | undefined;
  if (!route || typeof route !== "object") throw new InvalidInputError("route", "must be a route from a quote.");
  if (solana) {
    if (intent.recipient !== intent.owner) throw new InvalidInputError("recipient", "A Solana swap pays the owner only.");
    if (typeof route.poolId !== "string" || typeof route.strategyId !== "string") throw new InvalidInputError("route", "must name a Solana pool and strategy.");
    assertAccount("route.poolId", intent.chainId, route.poolId);
    assertAccount("route.strategyId", intent.chainId, route.strategyId);
    return;
  }
  const id = route.venue === "aqua" ? route.strategyId : route.venue === "v4" ? route.poolId : undefined;
  if (typeof id !== "string" || !HEX_32.test(id)) throw new InvalidInputError("route", "must be { venue: \"aqua\", strategyId } or { venue: \"v4\", poolId } with a 32-byte id.");
}

/** The refund wait accepted when you give none: six hours. */
export const DEFAULT_MAX_REFUND_SECONDS = 21_600;

/** Throws `InvalidInputError` for a trade that could never be right. */
export function checkTradeIntent(intent: TradeIntent): void {
  const from = intent.srcChainId;
  const to = intent.dstChainId;
  for (const [field, chainId, value] of [["tokenIn", from, intent.tokenIn], ["tokenOut", to, intent.tokenOut], ["recipient", to, intent.recipient]] as const) {
    assertAccount(field, chainId, value);
    assertNotZero(field, value);
  }
  if (!EVM_ADDRESS.test(intent.trader)) throw new InvalidInputError("trader", "must be a 0x address, also for a trade from Solana.");
  assertNotZero("trader", intent.trader);
  if (isSolanaChain(from)) {
    if (!intent.solanaOwner) throw new InvalidInputError("solanaOwner", "must name the Solana wallet that pays.");
    assertAccount("solanaOwner", from, intent.solanaOwner);
  } else if (intent.solanaOwner !== undefined) {
    throw new InvalidInputError("solanaOwner", "is only for a trade paid from Solana.");
  }
  if (from === to && (isSolanaChain(from) ? intent.tokenIn === intent.tokenOut : intent.tokenIn.toLowerCase() === intent.tokenOut.toLowerCase())) throw new InvalidInputError("tokenOut", "must differ from tokenIn.");
  checkSwapAmounts(intent);
  if (!Number.isSafeInteger(intent.maxRefundSeconds) || intent.maxRefundSeconds <= 0) throw new InvalidInputError("maxRefundSeconds", "must be a whole number of seconds above 0.");
}

function checkPair(chainId: number, pair: [string, string]): void {
  if (!Array.isArray(pair) || pair.length !== 2) throw new InvalidInputError("pair", "must hold two tokens.");
  pair.forEach((t, i) => assertAccount(`pair[${i}]`, chainId, t));
  const [a, b] = isSolanaChain(chainId) ? pair : pair.map((t) => t.toLowerCase());
  if (a === b) throw new InvalidInputError("pair", "must hold two different tokens.");
}

function checkRange(range: TickRange): void {
  const { tickLower, tickUpper } = range;
  if (!Number.isInteger(tickLower) || !Number.isInteger(tickUpper) || tickLower >= tickUpper || tickLower < -MAX_TICK || tickUpper > MAX_TICK) {
    throw new InvalidInputError("range", "must be whole ticks with tickLower below tickUpper.");
  }
}

function checkLaunchPrice(price: number | undefined): void {
  if (price !== undefined && !(Number.isFinite(price) && price > 0)) throw new InvalidInputError("launchPriceUsd", "must be a positive number of US dollars.");
}

const AQUA_FEE_STEP = 100;
const AQUA_MAX_FEE = 1_000_000;

/** Throws `InvalidInputError` for an EVM market no backend would open. */
export function checkEvmOpenMarketIntent(intent: EvmOpenMarketIntent): void {
  assertAccount("owner", intent.chainId, intent.owner);
  checkPair(intent.chainId, intent.pair);
  checkLaunchPrice(intent.launchPriceUsd);
  assertAmount("maxNetworkFee", intent.maxNetworkFee);
  if (intent.venue === "v4") {
    if (intent.range !== null) throw new InvalidInputError("range", "is chosen when you commit on Uniswap V4, not when the market opens.");
  } else if (intent.venue === "aqua") {
    if (!intent.range) throw new InvalidInputError("range", "is required on 1inch Aqua, where it is part of the market.");
    checkRange(intent.range);
    if (!Number.isInteger(intent.fee) || intent.fee < AQUA_FEE_STEP || intent.fee > AQUA_MAX_FEE || intent.fee % AQUA_FEE_STEP !== 0) {
      throw new InvalidInputError("fee", `must be a multiple of ${AQUA_FEE_STEP}, up to ${AQUA_MAX_FEE}.`);
    }
  } else throw new InvalidInputError("venue", "must be v4 or aqua.");
}

/** Throws `InvalidInputError` for a Solana market no backend would open. */
export function checkSolanaOpenMarketIntent(intent: SolanaOpenMarketIntent): void {
  assertAccount("owner", intent.chainId, intent.owner);
  checkPair(intent.chainId, intent.pair);
  checkLaunchPrice(intent.launchPriceUsd);
  if (!intent.range) throw new InvalidInputError("range", "is required on Solana.");
  checkRange(intent.range);
  const { pool } = intent;
  if (!pool || (pool.venue !== "orca" && pool.venue !== "raydium")) throw new InvalidInputError("pool", "must be one that marketOptions lists.");
  assertAccount("pool.config", intent.chainId, pool.config);
  for (const [field, value] of Object.entries({ tickSpacing: pool.tickSpacing, feeTierIndex: pool.feeTierIndex })) {
    if (value === undefined && field === "feeTierIndex") continue;
    if (!Number.isInteger(value) || value! < 1 || value! > 65535) throw new InvalidInputError(`pool.${field}`, "must be a whole number from 1 to 65535.");
  }
}

export function checkCreateVaultIntent(intent: CreateVaultIntent): void {
  assertAccount("asset", intent.chainId, intent.asset);
  assertAccount("owner", intent.chainId, intent.owner);
}
