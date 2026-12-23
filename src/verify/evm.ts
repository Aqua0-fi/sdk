// EVM checks for prepared deposits, withdrawals, set-commitments and swaps. Ported from the web app's
// lib/vault-deposit-calldata-guard.ts, lib/eip712-guard.ts (assertPositionCommitmentCalls) and the deposit and
// withdraw hooks. Every expected value comes from the caller's intent, the pinned root addresses, or a read of the
// pinned vault registry through the caller's own RPC.
import { decodeFunctionResult, encodeFunctionData, getAddress, isAddress, pad, zeroAddress, type Hex } from "viem";
import { getEvmChainAddresses } from "../addresses/index.js";
import type { EvmReader } from "../context.js";
import {
  InvalidInputError,
  MissingEvmReaderError,
  UnexpectedCallCountError,
  UnexpectedValueError,
  UnknownVaultError,
  VerificationError,
} from "../errors.js";
import { checkCommitIntent, evmCommitmentGroups } from "../client/mapping.js";
import type { PreparedEvm, VerificationReport } from "../types.js";
import {
  ASSET_VAULT_DEPOSIT_ABI,
  ASSET_VAULT_SET_COMMITMENTS_ABI,
  ASSET_VAULT_WITHDRAW_ABI,
  ERC20_APPROVE_ABI,
  VAULT_REGISTRY_VAULT_FOR_ASSET_ABI,
} from "./abis.js";
import { assertCalldata, assertTarget } from "./evm-calldata.js";
import { verifyEvmSwap } from "./evm-swap.js";
import { verifyTradeRefund } from "./trade.js";

const ZERO_BYTES32 = pad("0x", { size: 32 });

/** The asset vault the pinned vault registry holds for `asset`, read through `reader`. */
export async function readEvmVault(chainId: number, asset: string, reader: EvmReader | undefined): Promise<Hex> {
  const roots = getEvmChainAddresses(chainId);
  if (!reader) throw new MissingEvmReaderError(chainId);
  if (!isAddress(asset)) throw new InvalidInputError("asset", "must be a 0x address.");
  const data = encodeFunctionData({ abi: VAULT_REGISTRY_VAULT_FOR_ASSET_ABI, functionName: "vaultForAsset", args: [asset] });
  const raw = await reader(chainId, { to: roots.vaultRegistry as Hex, data });
  const vault = decodeFunctionResult({ abi: VAULT_REGISTRY_VAULT_FOR_ASSET_ABI, functionName: "vaultForAsset", data: raw });
  if (vault === zeroAddress) throw new UnknownVaultError(chainId, asset);
  return getAddress(vault);
}

function addrEq(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Checks every call of a prepared EVM value against its intent. Throws a `VerificationError` subclass on the first
 * mismatch. `vaults` may carry asset vaults already read for this check, keyed by lowercase asset.
 */
export async function verifyEvmPrepared(
  prepared: PreparedEvm,
  reader: EvmReader | undefined,
  vaults: Map<string, Hex> = new Map(),
): Promise<VerificationReport> {
  const checks: string[] = [];
  const { intent, chainId, steps } = prepared;
  if (prepared.kind !== "evm" || prepared.version !== 1) throw new VerificationError("kind", "Not a version 1 EVM prepared value.");
  if (intent.chainId !== chainId) throw new VerificationError("chainId", "The prepared chain differs from the intent's chain.");
  getEvmChainAddresses(chainId);
  if (!addrEq(prepared.sender, intent.owner)) {
    throw new VerificationError("sender", `The calls must be sent by ${intent.owner}, not ${prepared.sender}.`);
  }
  checks.push(`sender is ${intent.owner}`);
  if (!Array.isArray(steps)) throw new UnexpectedCallCountError("steps", "The prepared value has no call list.");
  steps.forEach((step, i) => {
    let value: bigint;
    try {
      value = BigInt(step.value);
    } catch {
      throw new UnexpectedValueError(`steps[${i}].value`, `Call ${i} has an unreadable value.`);
    }
    if (value !== 0n) throw new UnexpectedValueError(`steps[${i}].value`, `Call ${i} sends ${value} wei of native value. Aqua0 calls send none.`);
  });
  checks.push("no call sends native value");

  const vaultOf = async (asset: string): Promise<Hex> => {
    const key = asset.toLowerCase();
    const known = vaults.get(key);
    if (known) return known;
    const read = await readEvmVault(chainId, asset, reader);
    vaults.set(key, read);
    return read;
  };

  if (intent.action === "deposit") {
    const vault = await vaultOf(intent.asset);
    checks.push(`asset vault ${vault} read from the vault registry`);
    if (steps.length < 1 || steps.length > 2) {
      throw new UnexpectedCallCountError("steps", `A deposit is at most an approval and a deposit, but the API returned ${steps.length} calls.`);
    }
    const amount = BigInt(intent.amount);
    if (steps.length === 2) {
      assertTarget(steps[0]!.to, intent.asset, "deposit/approve");
      assertCalldata({ data: steps[0]!.data, abi: ERC20_APPROVE_ABI, functionName: "approve", args: [vault, amount], label: "deposit/approve" });
      checks.push(`approve(${vault}, ${amount}) on ${intent.asset}`);
    }
    const last = steps[steps.length - 1]!;
    assertTarget(last.to, vault, "deposit/deposit");
    assertCalldata({ data: last.data, abi: ASSET_VAULT_DEPOSIT_ABI, functionName: "deposit", args: [amount, intent.owner], label: "deposit/deposit" });
    checks.push(`deposit(${amount}, ${intent.owner}) on ${vault}`);
  } else if (intent.action === "withdraw") {
    const vault = await vaultOf(intent.asset);
    checks.push(`asset vault ${vault} read from the vault registry`);
    if (steps.length !== 1) throw new UnexpectedCallCountError("steps", `A withdrawal is one call, but the API returned ${steps.length}.`);
    const amount = BigInt(intent.amount);
    assertTarget(steps[0]!.to, vault, "withdraw");
    assertCalldata({
      data: steps[0]!.data,
      abi: ASSET_VAULT_WITHDRAW_ABI,
      functionName: "withdraw",
      args: [amount, intent.receiver, intent.owner],
      label: "withdraw",
    });
    checks.push(`withdraw(${amount}, ${intent.receiver}, ${intent.owner}) on ${vault}`);
  } else if (intent.action === "swap") {
    checks.push(...(await verifyEvmSwap(prepared, intent, reader)));
  } else if (intent.action === "refund") {
    checks.push(...verifyTradeRefund(intent, steps));
  } else {
    checkCommitIntent(intent);
    const groups = evmCommitmentGroups(intent);
    if (steps.length !== groups.length) {
      throw new UnexpectedCallCountError("steps", `Set-commitments needs one call per asset vault (${groups.length}), but the API returned ${steps.length}.`);
    }
    for (const [i, group] of groups.entries()) {
      const vault = await vaultOf(group.asset);
      const label = `set-commitments[${i}]`;
      assertTarget(steps[i]!.to, vault, label);
      assertCalldata({
        data: steps[i]!.data,
        abi: ASSET_VAULT_SET_COMMITMENTS_ABI,
        functionName: "setCommitments",
        args: [
          intent.owner,
          group.updates.map((u) => ({
            strategyId: BigInt(u.strategyId),
            position: u.position,
            amount: BigInt(u.amount),
            tickLower: u.tickLower,
            tickUpper: u.tickUpper,
          })),
          ZERO_BYTES32,
          "0x",
        ],
        label,
      });
      checks.push(`setCommitments on ${vault} for ${group.asset} with ${group.updates.length} update(s), no Solana owner, no signed approval`);
    }
  }
  return { kind: "evm", checks };
}
