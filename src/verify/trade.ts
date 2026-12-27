// Waiting and cross-chain trades: the order a trader signs, the typed data built from it here, and the checks on both.
// The order holds the input on the paying chain. It is released to the liquidity side only with the secret behind
// `hashlock`, before `claimBy`, and anyone may refund it to the payer from `refundAfter`.
import { isPast } from "../expiry.js";
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, hashTypedData, keccak256, parseAbi, recoverAddress, toHex, zeroAddress, type Hex } from "viem";
import { getEvmChainAddresses } from "../addresses/index.js";
import { isSolanaChain } from "../chains.js";
import { base58ToBytes, checkTradeIntent, swapBounds } from "../client/mapping.js";
import type { EvmReader } from "../context.js";
import { BadSignatureError, CalldataMismatchError, MissingEvmReaderError, PreparedExpiredError, SafeTradeNotAllowedError, UnexpectedCallCountError, UnexpectedValueError, VerificationError } from "../errors.js";
import type { EvmTypedData } from "../signers.js";
import type { EvmCall, PreparedTrade, TradeOrder, RefundIntent, VerificationReport } from "../types.js";
import { ERC20_APPROVE_ABI } from "./abis.js";
import { assertCalldata, assertTarget } from "./evm-calldata.js";
import { approveCall, ERC20_ALLOWANCE_ABI, isRevert } from "./evm-swap.js";
import { readEvmVault } from "./evm.js";

const PAYOUT = [
  { name: "recipient", type: "address" },
  { name: "token", type: "address" },
  { name: "minAmount", type: "uint256" },
  { name: "claimBy", type: "uint64" },
  { name: "refundAfter", type: "uint64" },
] as const;
const ORDER = [
  { name: "side", type: "uint8" },
  { name: "vault", type: "address" },
  { name: "strategyId", type: "uint256" },
  { name: "trader", type: "address" },
  { name: "amount", type: "uint256" },
  { name: "hashlock", type: "bytes32" },
  { name: "claimBy", type: "uint64" },
  { name: "refundAfter", type: "uint64" },
  { name: "srcChain", type: "uint256" },
  { name: "dstChain", type: "uint256" },
  { name: "legs", type: "bytes32" },
] as const;
const ORDER_PARAM = [{ type: "tuple", components: [...ORDER, { name: "payout", type: "tuple", components: PAYOUT }] }] as const;
const ORDER_TYPES = { LockOrder: [...ORDER, { name: "payout", type: "Payout" }], Payout: PAYOUT } as const;
const PERMIT_TYPES = {
  PermitWitnessTransferFrom: [
    { name: "permitted", type: "TokenPermissions" },
    { name: "spender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "witness", type: "LockOrder" },
  ],
  TokenPermissions: [
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
  ],
  ...ORDER_TYPES,
} as const;

export const COMPOSER_REFUND_ABI = [
  {
    type: "function",
    name: "refund",
    stateMutability: "nonpayable",
    inputs: [
      { name: "o", ...ORDER_PARAM[0] },
      { name: "legs", type: "tuple[]", components: [{ name: "lp", type: "address" }, { name: "position", type: "uint8" }, { name: "amount", type: "uint256" }] },
    ],
    outputs: [],
  },
] as const;
const SAFE_ABI = parseAbi(["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])"]);
const ERC1271_ABI = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);

/** The input side of a trade. The other side is the payout. */
const TRADER_SIDE = 1;
/** The input stays claimable at least this long after the payout's own claim time. */
const MIN_CLAIM_GAP_SECONDS = 1_800n;
/** The longest a trade's Permit2 signature may stay valid. */
export const MAX_TRADE_PERMIT_SECONDS = 900;
const ZERO_32 = /^0x0{64}$/;

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000));
const refuse = (field: string, message: string): never => {
  throw new VerificationError(field, message);
};

/** A Solana key's 20-byte name in an order: the last 20 bytes of the keccak-256 of its 32 bytes. */
export function solanaKeyName(key: string): Hex {
  return getAddress(`0x${keccak256(toHex(base58ToBytes(key))).slice(26)}`);
}

const orderValues = (o: TradeOrder) => ({
  side: o.side,
  vault: o.vault,
  strategyId: BigInt(o.strategyId),
  trader: o.trader,
  amount: BigInt(o.amount),
  hashlock: o.hashlock,
  claimBy: BigInt(o.claimBy),
  refundAfter: BigInt(o.refundAfter),
  srcChain: BigInt(o.srcChain),
  dstChain: BigInt(o.dstChain),
  legs: o.legs,
  payout: { recipient: o.payout.recipient, token: o.payout.token, minAmount: BigInt(o.payout.minAmount), claimBy: BigInt(o.payout.claimBy), refundAfter: BigInt(o.payout.refundAfter) },
});

/** Reads an order from the API's JSON, number by number. Anything that is not exactly an order is refused. */
export function tradeOrderOf(value: unknown): TradeOrder {
  const hex = (v: unknown, bytes: number): Hex => {
    if (typeof v !== "string" || !new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(v)) throw new Error("not hex");
    return v as Hex;
  };
  const uint = (v: unknown): string => {
    if (typeof v === "number" ? !Number.isSafeInteger(v) || v < 0 : typeof v !== "string" || !/^(0|[1-9]\d{0,77})$/.test(v)) throw new Error("not a number");
    return String(v);
  };
  try {
    const o = value as Record<string, unknown>;
    const p = o.payout as Record<string, unknown>;
    const order: TradeOrder = {
      side: Number(uint(o.side)),
      vault: hex(o.vault, 20),
      strategyId: uint(o.strategyId),
      trader: hex(o.trader, 20),
      amount: uint(o.amount),
      hashlock: hex(o.hashlock, 32),
      claimBy: uint(o.claimBy),
      refundAfter: uint(o.refundAfter),
      srcChain: uint(o.srcChain),
      dstChain: uint(o.dstChain),
      legs: hex(o.legs, 32),
      payout: { recipient: hex(p.recipient, 20), token: hex(p.token, 20), minAmount: uint(p.minAmount), claimBy: uint(p.claimBy), refundAfter: uint(p.refundAfter) },
    };
    tradeIdOf(order);
    return order;
  } catch {
    return refuse("order", "The trade's order cannot be read.");
  }
}

/** The trade id: the keccak-256 of the order's ABI encoding. */
export function tradeIdOf(order: TradeOrder): Hex {
  return keccak256(encodeAbiParameters(ORDER_PARAM, [orderValues(order)]));
}

/**
 * The typed data to sign for a prepared trade, built from its own fields: the Permit2 transfer with the order as its
 * witness from an EVM chain, and the order itself when the trade needs it.
 */
export function tradeTypedData(prepared: PreparedTrade): { permit?: EvmTypedData; order?: EvmTypedData } {
  const message = orderValues(prepared.order);
  const order: EvmTypedData = { domain: { name: "Aqua0", version: "1" }, types: ORDER_TYPES, primaryType: "LockOrder", message };
  if (!prepared.permit) return { order };
  const roots = getEvmChainAddresses(prepared.intent.srcChainId);
  const permit: EvmTypedData = {
    domain: { name: "Permit2", chainId: prepared.intent.srcChainId, verifyingContract: roots.permit2 as Hex },
    types: PERMIT_TYPES,
    primaryType: "PermitWitnessTransferFrom",
    message: {
      permitted: { token: prepared.intent.tokenIn, amount: message.amount },
      spender: roots.composer,
      nonce: BigInt(prepared.permit.nonce),
      deadline: BigInt(prepared.permit.deadline),
      witness: message,
    },
  };
  return prepared.orderSignatureRequired ? { permit, order } : { permit };
}

/** True when `account` answers like a Safe on `chainId`. */
export async function isSafeAccount(chainId: number, account: string, reader: EvmReader): Promise<boolean> {
  try {
    const [threshold, owners] = await Promise.all(
      (["getThreshold", "getOwners"] as const).map((functionName) => reader(chainId, { to: account as Hex, data: encodeFunctionData({ abi: SAFE_ABI, functionName }) })),
    );
    if (threshold === "0x" || owners === "0x") return false;
    return decodeFunctionResult({ abi: SAFE_ABI, functionName: "getThreshold", data: threshold! }) > 0n && decodeFunctionResult({ abi: SAFE_ABI, functionName: "getOwners", data: owners! }).length > 0;
  } catch (error) {
    // A contract that has no such functions reverts or answers something else. An RPC failure is passed on.
    if (isRevert(error) || /Abi|Decod|Position/i.test((error as Error).name)) return false;
    throw error;
  }
}

/** The exact Permit2 approval this trade still needs, or undefined when enough is allowed already. */
export async function neededTradeApproval(chainId: number, token: string, trader: string, amount: string, reader: EvmReader | undefined): Promise<EvmCall | undefined> {
  if (!reader) throw new MissingEvmReaderError(chainId);
  const { permit2 } = getEvmChainAddresses(chainId);
  const raw = await reader(chainId, { to: token as Hex, data: encodeFunctionData({ abi: ERC20_ALLOWANCE_ABI, functionName: "allowance", args: [trader as Hex, permit2 as Hex] }) });
  const allowed = raw === "0x" ? refuse("tokenIn", `${token} is not a token on chain ${chainId}.`) : decodeFunctionResult({ abi: ERC20_ALLOWANCE_ABI, functionName: "allowance", data: raw });
  return allowed >= BigInt(amount) ? undefined : approveCall(token, permit2, BigInt(amount));
}

/** Checks a prepared trade against its own request, the pinned addresses and the paying chain. */
export async function verifyTradePrepared(prepared: PreparedTrade, reader: EvmReader | undefined): Promise<VerificationReport> {
  if (prepared.kind !== "trade" || prepared.version !== 1) refuse("kind", "Not a version 1 prepared trade.");
  const { intent } = prepared;
  checkTradeIntent(intent);
  const order = tradeOrderOf(prepared.order);
  const checks: string[] = [];
  const fromSolana = isSolanaChain(intent.srcChainId);
  const toSolana = isSolanaChain(intent.dstChainId);
  const { maxIn, minOut } = swapBounds(intent);
  const exactIn = intent.tradeType === "exactIn";

  if (!eq(tradeIdOf(order), prepared.tradeId)) refuse("tradeId", "The trade id is not the hash of its order.");
  if (order.side !== TRADER_SIDE) refuse("order.side", "The order does not hold your input.");
  if (!eq(order.trader, intent.trader)) refuse("order.trader", `The order names ${order.trader}, not ${intent.trader}.`);
  if (order.amount !== prepared.amountIn || order.payout.minAmount !== prepared.amountOut) refuse("order.amount", "The order's amounts differ from the ones shown.");
  const amountIn = BigInt(order.amount);
  const amountOut = BigInt(order.payout.minAmount);
  if (exactIn ? amountIn !== maxIn : amountIn > maxIn || amountIn === 0n) refuse("order.amount", "The order takes another amount than you agreed to.");
  if (exactIn ? amountOut < minOut : amountOut !== minOut) refuse("order.payout.minAmount", "The order pays out less than you agreed to.");
  if (order.srcChain !== String(intent.srcChainId) || order.dstChain !== String(intent.dstChainId)) refuse("order.chains", "The order is for other chains.");
  const recipient = toSolana ? solanaKeyName(intent.recipient) : intent.recipient;
  const tokenOut = toSolana ? solanaKeyName(intent.tokenOut) : intent.tokenOut;
  if (!eq(order.payout.recipient, recipient)) refuse("order.payout.recipient", "The order pays another address.");
  if (!eq(order.payout.token, tokenOut)) refuse("order.payout.token", "The order pays another token.");
  if (ZERO_32.test(order.hashlock)) refuse("order.hashlock", "The order has no hash to release it by.");
  checks.push(`${intent.trader} ${exactIn ? "pays exactly" : "pays at most"} ${maxIn} of ${intent.tokenIn} on ${intent.srcChainId}`, `${intent.recipient} gets ${amountOut} of ${intent.tokenOut} on ${intent.dstChainId}, in full or not at all`);

  const now = nowSeconds();
  const claimBy = BigInt(order.claimBy);
  const refundAfter = BigInt(order.refundAfter);
  const payoutClaimBy = BigInt(order.payout.claimBy);
  if (isPast(prepared.expiresAt)) throw new PreparedExpiredError(prepared.tradeId, prepared.expiresAt);
  if (payoutClaimBy <= now || BigInt(order.payout.refundAfter) <= payoutClaimBy || payoutClaimBy + MIN_CLAIM_GAP_SECONDS > claimBy || refundAfter <= claimBy) refuse("order.times", "The order's times are not in the order a trade needs.");
  if (refundAfter > now + BigInt(intent.maxRefundSeconds)) refuse("order.refundAfter", `The refund would open later than the ${intent.maxRefundSeconds} seconds you accept.`);
  checks.push(`an unpaid trade can be refunded from ${new Date(Number(refundAfter) * 1000).toISOString()}`);

  if (fromSolana) {
    if (prepared.permit || prepared.approval) refuse("permit", "A trade from Solana has no Permit2 transfer.");
    if (!prepared.orderSignatureRequired) refuse("orderSignatureRequired", "A trade from Solana needs the order's signature.");
    if (!eq(order.vault, zeroAddress) || !ZERO_32.test(order.legs)) refuse("order.vault", "A trade from Solana names no asset vault in its order.");
    return { kind: "trade", checks };
  }

  // A payout on Solana is proved by the Permit2 signature alone, so a second signature is never asked for.
  if (toSolana && prepared.orderSignatureRequired) refuse("orderSignatureRequired", "A trade to Solana needs only the Permit2 signature.");
  if (!prepared.permit) return refuse("permit", "The trade has no Permit2 transfer.");
  let deadline: bigint;
  try {
    BigInt.asUintN(256, BigInt(prepared.permit.nonce));
    deadline = BigInt(prepared.permit.deadline);
    hashTypedData(tradeTypedData(prepared).permit as never);
  } catch {
    return refuse("permit", "The Permit2 nonce or deadline cannot be read.");
  }
  if (deadline <= now) throw new PreparedExpiredError(prepared.tradeId, prepared.expiresAt);
  if (deadline > now + BigInt(MAX_TRADE_PERMIT_SECONDS)) refuse("permit.deadline", "The Permit2 signature would stay valid too long.");
  if (!reader) throw new MissingEvmReaderError(intent.srcChainId);
  const [vault, safe] = await Promise.all([readEvmVault(intent.srcChainId, intent.tokenIn, reader), isSafeAccount(intent.srcChainId, intent.trader, reader)]);
  if (safe) throw new SafeTradeNotAllowedError(intent.trader);
  if (!eq(order.vault, vault)) refuse("order.vault", "The order names another asset vault than the registry holds for your token.");
  checks.push(`asset vault ${vault}, read from the vault registry`, `Permit2 transfer of exactly ${amountIn} to the Aqua0 composer, valid until ${new Date(Number(deadline) * 1000).toISOString()}`);
  if (prepared.approval) {
    const { permit2 } = getEvmChainAddresses(intent.srcChainId);
    if (prepared.approval.value !== "0") throw new UnexpectedValueError("approval.value", "The approval sends native value.");
    assertTarget(prepared.approval.to, intent.tokenIn, "approval");
    assertCalldata({ data: prepared.approval.data, abi: ERC20_APPROVE_ABI, functionName: "approve", args: [permit2, amountIn], label: "approval" });
    checks.push(`approval of exactly ${amountIn} to Permit2`);
  }
  return { kind: "trade", checks };
}

/**
 * Checks a signature over typed data the SDK built, by recovery or, for a contract wallet, by asking the wallet on
 * chain. Returns it with a recovery byte contracts accept.
 */
export async function checkTradeSignature(typedData: EvmTypedData, signature: Hex, trader: string, field: string, chainId: number | undefined, reader: EvmReader | undefined): Promise<Hex> {
  if (typeof signature !== "string" || !/^0x([0-9a-fA-F]{2}){65,}$/.test(signature)) throw new BadSignatureError(field, "The signer did not return a signature.");
  const hash = hashTypedData(typedData as never);
  if (signature.length === 132) {
    const last = parseInt(signature.slice(130), 16);
    const fixed = (last < 27 ? `${signature.slice(0, 130)}${(last + 27).toString(16)}` : signature) as Hex;
    const signer = await recoverAddress({ hash, signature: fixed }).catch(() => undefined);
    if (signer && eq(signer, trader)) return fixed;
  }
  if (chainId !== undefined && reader) {
    const raw = await reader(chainId, { to: trader as Hex, data: encodeFunctionData({ abi: ERC1271_ABI, functionName: "isValidSignature", args: [hash, signature] }) }).catch((error: unknown) => {
      if (isRevert(error)) return "0x" as Hex;
      throw error;
    });
    if (raw.length === 66 && eq(raw.slice(0, 10), "0x1626ba7e")) return signature;
  }
  throw new BadSignatureError(field, `The signature is not ${trader}'s over what you prepared.`);
}

/** The one call that refunds an order's input. Anyone may send it, and it pays only the order's trader. */
export function encodeTradeRefund(order: TradeOrder): Hex {
  return encodeFunctionData({ abi: COMPOSER_REFUND_ABI, functionName: "refund", args: [orderValues(order), []] });
}

/** Checks a refund's one call: the order hashes to the trade id, holds this account's input, and the call is its refund. */
export function verifyTradeRefund(intent: RefundIntent, steps: readonly EvmCall[]): string[] {
  const order = tradeOrderOf(intent.order);
  if (!eq(tradeIdOf(order), intent.tradeId)) refuse("order", "The order is not this trade's.");
  if (order.side !== TRADER_SIDE) refuse("order.side", "The order does not hold your input.");
  if (!eq(order.trader, intent.owner)) refuse("order.trader", "The refund would go to another account.");
  if (order.srcChain !== String(intent.chainId)) refuse("order.srcChain", "The trade was paid on another chain.");
  const [call] = steps;
  if (!call || steps.length !== 1) throw new UnexpectedCallCountError("steps", `A refund is one call, not ${steps.length}.`);
  assertTarget(call.to, getEvmChainAddresses(intent.chainId).composer, "refund");
  if (!eq(call.data, encodeTradeRefund(order))) throw new CalldataMismatchError("refund.data", "The call is not the refund of this order.");
  return [`refunds ${order.amount} to ${intent.owner}, through the Aqua0 composer`];
}

/** Whether the chain takes the refund now, asked with a read of the same call. */
export async function tradeRefundOpen(chainId: number, order: TradeOrder, reader: EvmReader | undefined): Promise<boolean> {
  if (!reader) throw new MissingEvmReaderError(chainId);
  try {
    await reader(chainId, { to: getEvmChainAddresses(chainId).composer as Hex, data: encodeTradeRefund(order) });
    return true;
  } catch (error) {
    if (isRevert(error)) return false;
    throw error;
  }
}
