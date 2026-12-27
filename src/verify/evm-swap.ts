// Checks for swaps on one EVM chain. A 1inch Aqua or Uniswap V4 swap call is decoded, tied to the pinned routers and
// adapters and to the user's route, then built again from the user's request and required to be the same bytes.
import {
  decodeAbiParameters,
  decodeFunctionData,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
  recoverTypedDataAddress,
  stringToHex,
  zeroAddress,
  type Hex,
} from "viem";
import { getEvmChainAddresses, type EvmChainAddresses } from "../addresses/index.js";
import type { EvmReader } from "../context.js";
import { checkSwapIntent, swapBounds } from "../client/mapping.js";
import { CalldataMismatchError, MissingEvmReaderError, PreparedExpiredError, UnexpectedCallCountError, UnexpectedTargetError, VerificationError } from "../errors.js";
import type { EvmCall, PreparedEvm, SwapIntent } from "../types.js";
import { ERC20_APPROVE_ABI } from "./abis.js";
import { assertCalldata, assertTarget } from "./evm-calldata.js";

export const AQUA_ROUTER_ABI = parseAbi([
  "function swap((address maker, uint256 traits, bytes data) order, address tokenIn, address tokenOut, uint256 amount, bytes takerTraitsAndData) payable returns (uint256, uint256, bytes32)",
]);
export const AQUA_ADAPTER_ABI = parseAbi(["function orderOf(bytes32 aquaHash) view returns (bytes32 strategyId, uint256 program)"]);
export const UNIVERSAL_ROUTER_ABI = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
export const PERMIT2_ABI = parseAbi([
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
  "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
]);
export const ERC20_ALLOWANCE_ABI = parseAbi(["function allowance(address owner, address spender) view returns (uint256)"]);
export const V4_ADAPTER_ABI = parseAbi([
  "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
]);

const ORDER = parseAbiParameters("(address maker, uint256 traits, bytes data)");
/** The one trait set every Aqua0 order carries: Aqua balances, and the adapter's two hooks. */
const AQUA_TRAITS = (1n << 254n) | (1n << 250n) | (1n << 251n);
const AQUA_FLAGS = { exactIn: "0041", exactOut: "0040" } as const;

const POOL_KEY = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";
// `amount` is the exact side and `bound` the other one. Both directions share these layouts.
const SINGLE_SWAP = {
  withoutMinHopPrice: parseAbiParameters(`(${POOL_KEY} poolKey, bool zeroForOne, uint128 amount, uint128 bound, bytes hookData)`),
  withMinHopPrice: parseAbiParameters(`(${POOL_KEY} poolKey, bool zeroForOne, uint128 amount, uint128 bound, uint256 minHopPrice, bytes hookData)`),
};
const POOL_KEY_PARAM = parseAbiParameters(POOL_KEY);
const V4_INPUT = parseAbiParameters("bytes, bytes[]");
const CURRENCY_AMOUNT = parseAbiParameters("address, uint256");
const CURRENCY_TO_AMOUNT = parseAbiParameters("address, address, uint256");
const V4_SWAP_COMMAND = "0x10";
/** Swap, settle all of the input, take the output to the recipient. */
const V4_ACTIONS = { exactIn: "0x060c0e", exactOut: "0x080c0e" } as const;

const RANGES = "(address lp, uint8 position, int24 tickLower, int24 tickUpper, uint128 liquidity)[]";
const RANGES_PARAM = parseAbiParameters(RANGES);
const HOOK_DATA = parseAbiParameters(`bytes32, bytes, ${RANGES}, bytes`);
const FILL = parseAbiParameters(
  "(bytes32 swapId, bytes32 poolId, uint256 classId, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, uint160 sqrtPriceStartX96, uint256 nonce, uint256 deadline, address executor, address trader, bytes signature)",
);
const FILL_MAGIC = keccak256(stringToHex("AQUA0_JIT_PAYLOAD"));
const FILL_TYPES = {
  JIT: parseAbiParameters(
    "bytes32 swapId, bytes32 poolId, uint256 classId, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, uint160 sqrtPriceStartX96, uint256 nonce, uint256 deadline, address executor, address trader, bytes32 rangesHash",
  ),
} as const;
const SIGNER_ROLE = keccak256(stringToHex("SIGNER_ROLE"));
const MAX_RANGES = 16;
/** The router's own price limits: one step inside the lowest and highest price a pool can hold. */
const PRICE_LIMIT = { down: 4_295_128_740n, up: 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_341n };

/** The furthest a V4 swap's deadline may sit ahead, in seconds. */
export const MAX_SWAP_DEADLINE_SECONDS = 1_800;
/** How long the Permit2 allowance the SDK sets for one V4 swap lasts, in seconds. */
export const PERMIT2_ALLOWANCE_SECONDS = 1_800;

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const nowSeconds = () => Math.floor(Date.now() / 1000);

const mismatch = (field: string, message: string): never => {
  throw new CalldataMismatchError(field, message);
};

/** True when a read failed because the contract reverted, not because the RPC did. */
export function isRevert(error: unknown): boolean {
  for (let e = error as { name?: string; message?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (/revert|evm error|invalid opcode/i.test(`${e.name ?? ""} ${e.message ?? ""}`)) return true;
  }
  return false;
}

type ReadAbi = Parameters<typeof encodeFunctionData>[0]["abi"];

/** One contract read through the caller's own RPC. A revert or an empty answer is a refusal, an RPC failure is thrown as is. */
export async function read<T>(reader: EvmReader, chainId: number, to: string, abi: ReadAbi, functionName: string, args: readonly unknown[], what: string): Promise<T> {
  let raw: Hex;
  try {
    raw = await reader(chainId, { to: to as Hex, data: encodeFunctionData({ abi, functionName, args }) });
  } catch (error) {
    if (isRevert(error)) throw new VerificationError(what, `The chain refuses ${what}.`);
    throw error;
  }
  try {
    return decodeFunctionResult({ abi, functionName, data: raw }) as T;
  } catch {
    throw new VerificationError(what, `The chain gave no readable answer for ${what}.`);
  }
}

/** 1inch taker data for one bound and one recipient, in the pinned router's ten-slice header. */
function aquaTakerData(tradeType: SwapIntent["tradeType"], bound: bigint, recipient: string): Hex {
  return `0x${"0034".repeat(9)}0020${AQUA_FLAGS[tradeType]}${bound.toString(16).padStart(64, "0")}${recipient.slice(2).toLowerCase()}`;
}

interface AquaOrder {
  maker: Hex;
  traits: bigint;
  data: Hex;
}

/** The 1inch Aqua swap call for a request, filling `order`. */
export function encodeAquaSwap(intent: SwapIntent, order: AquaOrder): Hex {
  const exactIn = intent.tradeType === "exactIn";
  const { maxIn, minOut } = swapBounds(intent);
  return encodeFunctionData({
    abi: AQUA_ROUTER_ABI,
    functionName: "swap",
    args: [order, intent.tokenIn as Hex, intent.tokenOut as Hex, exactIn ? maxIn : minOut, aquaTakerData(intent.tradeType, exactIn ? minOut : maxIn, intent.recipient)],
  });
}

async function checkAquaSwap(call: EvmCall, intent: SwapIntent, strategyId: string, roots: EvmChainAddresses, reader: EvmReader): Promise<string[]> {
  if (!roots.aquaRouter || !roots.aquaAdapter) throw new VerificationError("route.venue", "1inch Aqua is not on this chain.");
  assertTarget(call.to, roots.aquaRouter, "swap");
  let order: AquaOrder;
  try {
    order = decodeFunctionData({ abi: AQUA_ROUTER_ABI, data: call.data }).args[0];
  } catch {
    return mismatch("swap.data", "The swap call does not decode as a 1inch swap.");
  }
  if (!eq(order.maker, roots.aquaAdapter)) throw new UnexpectedTargetError("swap.order.maker", `The swap fills an order of ${order.maker}, not of the Aqua0 adapter.`);
  if (order.traits !== AQUA_TRAITS) mismatch("swap.order.traits", "The order does not carry the settings every Aqua0 order has.");
  const hash = keccak256(encodeAbiParameters(ORDER, [order]));
  if (!eq(call.data, encodeAquaSwap(intent, order))) mismatch("swap.data", "The swap call differs from the one your request makes: its tokens, amount, bound, recipient or extra bytes.");
  const [strategy] = await read<readonly [Hex, bigint]>(reader, intent.chainId, roots.aquaAdapter, AQUA_ADAPTER_ABI, "orderOf", [hash], "swap.order");
  if (!eq(strategy, strategyId)) mismatch("swap.order", "The order belongs to another market than the route you chose.");
  return [`1inch router ${roots.aquaRouter}, filling a live order of strategy ${strategyId} read from the Aqua0 adapter`];
}

interface PoolKey {
  currency0: Hex;
  currency1: Hex;
  fee: number;
  tickSpacing: number;
  hooks: Hex;
}

/** The Universal Router call for a request, on one pool with one signed fill. */
export function encodeV4Swap(intent: SwapIntent, layout: EvmChainAddresses["v4SwapLayout"], poolKey: PoolKey, hookData: Hex, deadline: bigint): Hex {
  const exactIn = intent.tradeType === "exactIn";
  const { maxIn, minOut } = swapBounds(intent);
  const swap = {
    poolKey,
    zeroForOne: eq(poolKey.currency0, intent.tokenIn),
    amount: exactIn ? maxIn : minOut,
    bound: exactIn ? minOut : maxIn,
    hookData,
  };
  const single =
    layout === "withMinHopPrice"
      ? encodeAbiParameters(SINGLE_SWAP.withMinHopPrice, [{ ...swap, minHopPrice: 0n }])
      : encodeAbiParameters(SINGLE_SWAP.withoutMinHopPrice, [swap]);
  const settle = encodeAbiParameters(CURRENCY_AMOUNT, [intent.tokenIn as Hex, maxIn]);
  // An exact input takes the whole output. An exact output takes exactly that amount, so a short fill reverts.
  const take = encodeAbiParameters(CURRENCY_TO_AMOUNT, [intent.tokenOut as Hex, intent.recipient as Hex, exactIn ? 0n : minOut]);
  const input = encodeAbiParameters(V4_INPUT, [V4_ACTIONS[intent.tradeType], [single, settle, take]]);
  return encodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, functionName: "execute", args: [V4_SWAP_COMMAND, [input], deadline] });
}

function decodeV4Swap(data: Hex, layout: EvmChainAddresses["v4SwapLayout"]): { poolKey: PoolKey; poolId: Hex; hookData: Hex; deadline: bigint } {
  try {
    const [, inputs, deadline] = decodeFunctionData({ abi: UNIVERSAL_ROUTER_ABI, data }).args;
    const [, params] = decodeAbiParameters(V4_INPUT, inputs[0]!);
    const [swap] = layout === "withMinHopPrice" ? decodeAbiParameters(SINGLE_SWAP.withMinHopPrice, params[0]!) : decodeAbiParameters(SINGLE_SWAP.withoutMinHopPrice, params[0]!);
    // Encoding the pool key again also refuses a fee or tick spacing beyond its own type.
    return { poolKey: swap.poolKey, poolId: keccak256(encodeAbiParameters(POOL_KEY_PARAM, [swap.poolKey] as never)), hookData: swap.hookData, deadline };
  } catch {
    return mismatch("swap.data", "The swap call does not decode as one Uniswap V4 swap.");
  }
}

/** The signed fill inside the hook data must be for this pool, direction, amount, router and deadline, by an Aqua0 signer. */
async function checkV4Fill(hookData: Hex, intent: SwapIntent, poolId: string, zeroForOne: boolean, deadline: bigint, roots: EvmChainAddresses, reader: EvmReader): Promise<void> {
  const decoded = (() => {
    try {
      const [magic, payload, ranges, extra] = decodeAbiParameters(HOOK_DATA, hookData);
      const [fill] = decodeAbiParameters(FILL, payload);
      const again = encodeAbiParameters(HOOK_DATA, [magic, encodeAbiParameters(FILL, [fill]), ranges, extra]);
      return { magic, fill, ranges, extra, exact: eq(again, hookData) };
    } catch {
      return mismatch("swap.hookData", "The signed fill does not decode.");
    }
  })();
  const { magic, fill, ranges, extra, exact } = decoded;
  if (!exact || !eq(magic, FILL_MAGIC) || extra !== "0x") mismatch("swap.hookData", "The signed fill carries bytes beyond its fields.");
  if (!eq(fill.poolId, poolId) || fill.classId !== BigInt(poolId)) mismatch("swap.hookData.poolId", "The signed fill is for another pool.");
  if (fill.zeroForOne !== zeroForOne) mismatch("swap.hookData.zeroForOne", "The signed fill sells the other token.");
  const { maxIn, minOut } = swapBounds(intent);
  if (fill.amountSpecified !== (intent.tradeType === "exactIn" ? -maxIn : minOut)) mismatch("swap.hookData.amountSpecified", "The signed fill is for another amount.");
  if (fill.sqrtPriceLimitX96 !== (zeroForOne ? PRICE_LIMIT.down : PRICE_LIMIT.up)) mismatch("swap.hookData.sqrtPriceLimitX96", "The signed fill has another price limit than the router sends.");
  if (fill.deadline !== deadline) mismatch("swap.hookData.deadline", "The signed fill and the swap have different deadlines.");
  if (!eq(fill.executor, roots.universalRouter!)) mismatch("swap.hookData.executor", "The signed fill is for another router.");
  if (!eq(fill.trader, zeroAddress) && !eq(fill.trader, intent.owner)) mismatch("swap.hookData.trader", "The signed fill names another trader.");
  if (ranges.length === 0 || ranges.length > MAX_RANGES) mismatch("swap.hookData.ranges", "The signed fill names no liquidity, or more than a fill may use.");

  const adapter = getAddress(roots.v4Adapter!);
  const [, name, version, domainChain, contract] = await read<readonly [Hex, string, string, bigint, Hex]>(reader, intent.chainId, adapter, V4_ADAPTER_ABI, "eip712Domain", [], "swap.hookData.signature");
  if (name !== "V4Adapter" || domainChain !== BigInt(intent.chainId) || !eq(contract, adapter)) throw new VerificationError("swap.hookData.signature", "The Aqua0 V4 adapter reports another signing domain.");
  const { signature, ...signed } = fill;
  // The adapter takes only a plain 65-byte signature, so any other shape would only fail on chain.
  if (!/^0x[0-9a-fA-F]{128}(1b|1c)$/i.test(signature)) mismatch("swap.hookData.signature", "The signed fill has no plain 65-byte signature.");
  let signer: Hex;
  try {
    signer = await recoverTypedDataAddress({
      domain: { name, version, chainId: intent.chainId, verifyingContract: adapter },
      types: FILL_TYPES,
      primaryType: "JIT",
      message: { ...signed, rangesHash: keccak256(encodeAbiParameters(RANGES_PARAM, [ranges])) },
      signature,
    });
  } catch {
    return mismatch("swap.hookData.signature", "The signed fill has no readable signature.");
  }
  const allowed = await read<boolean>(reader, intent.chainId, adapter, V4_ADAPTER_ABI, "hasRole", [SIGNER_ROLE, signer], "swap.hookData.signature");
  if (!allowed) mismatch("swap.hookData.signature", "The signed fill is not signed by a signer the Aqua0 V4 adapter accepts.");
}

async function checkV4Swap(call: EvmCall, intent: SwapIntent, routePool: string, roots: EvmChainAddresses, reader: EvmReader): Promise<{ checks: string[]; deadline: bigint }> {
  if (!roots.universalRouter || !roots.v4Adapter) throw new VerificationError("route.venue", "Uniswap V4 is not on this chain.");
  assertTarget(call.to, roots.universalRouter, "swap");
  const { poolKey, poolId, hookData, deadline } = decodeV4Swap(call.data, roots.v4SwapLayout);
  const zeroForOne = eq(poolKey.currency0, intent.tokenIn);
  if (!eq(zeroForOne ? poolKey.currency1 : poolKey.currency0, intent.tokenOut) || (!zeroForOne && !eq(poolKey.currency1, intent.tokenIn))) {
    mismatch("swap.poolKey", "The swap uses a pool of other tokens.");
  }
  if (!eq(poolKey.hooks, roots.v4Adapter)) throw new UnexpectedTargetError("swap.poolKey.hooks", `The pool's hook is ${poolKey.hooks}, not the Aqua0 V4 adapter.`);
  if (!eq(poolId, routePool)) mismatch("swap.poolKey", "The swap uses another pool than the route you chose.");
  if (!eq(call.data, encodeV4Swap(intent, roots.v4SwapLayout, poolKey, hookData, deadline))) mismatch("swap.data", "The swap call differs from the one your request makes: its amount, bound, recipient or extra bytes.");
  await checkV4Fill(hookData, intent, routePool, zeroForOne, deadline, roots, reader);
  return {
    checks: [`Universal Router ${roots.universalRouter}, pool ${routePool} with the Aqua0 V4 adapter as its hook`, "the fill is signed by a signer the adapter accepts, for exactly this swap"],
    deadline,
  };
}

/** The approvals a swap may need, in order: the 1inch router, or Permit2 and then the Universal Router through it. */
function approvalTargets(intent: SwapIntent, roots: EvmChainAddresses): { to: string; spender: string; permit2: boolean }[] {
  if (intent.route.venue === "aqua") return [{ to: intent.tokenIn, spender: roots.aquaRouter!, permit2: false }];
  return [
    { to: intent.tokenIn, spender: roots.permit2, permit2: false },
    { to: roots.permit2, spender: roots.universalRouter!, permit2: true },
  ];
}

/** Builds the exact approvals this swap still needs, reading what is already allowed through the caller's RPC. */
export async function neededSwapApprovals(intent: SwapIntent, reader: EvmReader | undefined): Promise<EvmCall[]> {
  const roots = getEvmChainAddresses(intent.chainId);
  if (!reader) throw new MissingEvmReaderError(intent.chainId);
  const { maxIn } = swapBounds(intent);
  const now = nowSeconds();
  const calls = await Promise.all(
    approvalTargets(intent, roots).map(async (a): Promise<EvmCall | undefined> => {
      if (!a.permit2) {
        const allowed = await read<bigint>(reader, intent.chainId, intent.tokenIn, ERC20_ALLOWANCE_ABI, "allowance", [intent.owner, a.spender], "allowance");
        if (allowed >= maxIn) return undefined;
        return approveCall(intent.tokenIn, a.spender, maxIn);
      }
      const [amount, expiration] = await read<readonly [bigint, number, number]>(reader, intent.chainId, a.to, PERMIT2_ABI, "allowance", [intent.owner, intent.tokenIn, a.spender], "allowance");
      if (amount >= maxIn && expiration >= now + 600) return undefined;
      return {
        to: a.to as Hex,
        data: encodeFunctionData({ abi: PERMIT2_ABI, functionName: "approve", args: [intent.tokenIn as Hex, a.spender as Hex, maxIn, now + PERMIT2_ALLOWANCE_SECONDS] }),
        value: "0",
        description: `Let the Universal Router take up to ${maxIn} through Permit2`,
      };
    }),
  );
  return calls.filter((c) => c !== undefined);
}

/** An exact ERC-20 approval as a prepared call. */
export function approveCall(token: string, spender: string, amount: bigint): EvmCall {
  return {
    to: token as Hex,
    data: encodeFunctionData({ abi: ERC20_APPROVE_ABI, functionName: "approve", args: [spender as Hex, amount] }),
    value: "0",
    description: `Approve ${spender} for ${amount}`,
  };
}

/**
 * Checks a prepared swap: at most the approvals it needs, each for the exact amount, then the one swap call.
 * An approval that is missing is fine, since the swap then only works when enough is already allowed.
 */
export async function verifyEvmSwap(prepared: PreparedEvm, intent: SwapIntent, reader: EvmReader | undefined): Promise<string[]> {
  checkSwapIntent(intent);
  const roots = getEvmChainAddresses(intent.chainId);
  if (!reader) throw new MissingEvmReaderError(intent.chainId);
  const { steps } = prepared;
  const swap = steps[steps.length - 1];
  if (!swap) throw new UnexpectedCallCountError("steps", "The prepared swap has no calls.");
  const route = intent.route as { venue: string; strategyId: string; poolId: string };
  const checks: string[] = [];
  const now = nowSeconds();
  if (route.venue === "aqua") {
    checks.push(...(await checkAquaSwap(swap, intent, route.strategyId, roots, reader)));
    if (prepared.expiresAt !== undefined) throw new VerificationError("expiresAt", "A 1inch Aqua swap has no deadline, but this one names one.");
  } else {
    const v4 = await checkV4Swap(swap, intent, route.poolId, roots, reader);
    checks.push(...v4.checks);
    if (v4.deadline > BigInt(now + MAX_SWAP_DEADLINE_SECONDS)) mismatch("swap.deadline", "The swap's deadline is too far ahead.");
    const expiresAt = isoOf(v4.deadline);
    if (prepared.expiresAt !== expiresAt) throw new VerificationError("expiresAt", `The prepared value says it expires at ${prepared.expiresAt}, but the swap's deadline is ${expiresAt}.`);
    if (v4.deadline <= BigInt(now)) throw new PreparedExpiredError("swap", expiresAt);
    checks.push(`deadline ${expiresAt}`);
  }
  const { maxIn, minOut } = swapBounds(intent);
  const targets = approvalTargets(intent, roots);
  let next = 0;
  for (const step of steps.slice(0, -1)) {
    while (next < targets.length && !eq(targets[next]!.to, step.to)) next++;
    const target = targets[next++];
    if (!target) throw new UnexpectedCallCountError("steps", "The prepared swap holds a call that is neither an approval it needs nor the swap.");
    checkApproval(step, target, intent.tokenIn, maxIn, now);
    checks.push(`${target.permit2 ? "Permit2 allowance" : "approval"} of exactly ${maxIn} to ${target.spender}`);
  }
  checks.push(`${intent.tradeType === "exactIn" ? "pays exactly" : "pays at most"} ${maxIn} of ${intent.tokenIn}, sends ${intent.tradeType === "exactIn" ? "at least" : "exactly"} ${minOut} of ${intent.tokenOut} to ${intent.recipient}`);
  return checks;
}

function checkApproval(step: EvmCall, target: { spender: string; permit2: boolean }, token: string, amount: bigint, now: number): void {
  const label = "swap/approve";
  if (!target.permit2) return assertCalldata({ data: step.data, abi: ERC20_APPROVE_ABI, functionName: "approve", args: [target.spender, amount], label });
  let expiration: number;
  try {
    const decoded = decodeFunctionData({ abi: PERMIT2_ABI, data: step.data });
    if (decoded.functionName !== "approve") throw new Error("not an approval");
    expiration = decoded.args[3];
  } catch {
    return mismatch(label, "The Permit2 call is not an approval.");
  }
  assertCalldata({ data: step.data, abi: PERMIT2_ABI, functionName: "approve", args: [token, target.spender, amount, expiration], label });
  if (expiration > now + PERMIT2_ALLOWANCE_SECONDS) mismatch(label, "The Permit2 allowance lasts too long.");
}

/** Unix seconds as an ISO time. */
export function isoOf(seconds: bigint): string {
  const ms = Number(seconds) * 1000;
  if (!Number.isFinite(ms) || ms > 8.64e15) return mismatch("swap.deadline", "The swap's deadline is not a time.");
  return new Date(ms).toISOString();
}

/** The deadline inside a prepared V4 swap call. */
export function v4SwapDeadline(chainId: number, data: Hex): bigint {
  return decodeV4Swap(data, getEvmChainAddresses(chainId).v4SwapLayout).deadline;
}
