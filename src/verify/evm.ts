// EVM checks for prepared deposits, withdrawals, set-commitments and swaps. Ported from the web app's
// lib/vault-deposit-calldata-guard.ts, lib/eip712-guard.ts (assertPositionCommitmentCalls) and the deposit and
// withdraw hooks. Every expected value comes from the caller's intent, the pinned root addresses, or a read of the
// pinned vault registry through the caller's own RPC.
import { expiryOf } from "../expiry.js";
import { decodeFunctionData, decodeFunctionResult, encodeFunctionData, getAddress, isAddress, pad, zeroAddress, type Hex } from "viem";
import { getEvmChainAddresses } from "../addresses/index.js";
import type { EvmReader } from "../context.js";
import {
  InvalidInputError,
  MissingEvmReaderError,
  UnexpectedCallCountError,
  UnexpectedTargetError,
  UnexpectedValueError,
  UnknownVaultError,
  VerificationError,
} from "../errors.js";
import { assertNotZero, checkCommitIntent, checkCreateVaultIntent, evmCommitmentGroups, solanaKeyHex } from "../client/mapping.js";
import type { PreparedEvm, VerificationReport } from "../types.js";
import {
  ASSET_VAULT_ASSET_ABI,
  ASSET_VAULT_DEPOSIT_ABI,
  ASSET_VAULT_SET_COMMITMENTS_ABI,
  ASSET_VAULT_WITHDRAW_ABI,
  ERC20_APPROVE_ABI,
  VAULT_FACTORY_CREATE_VAULT_ABI,
  VAULT_REGISTRY_VAULT_FOR_ASSET_ABI,
} from "./abis.js";
import { assertCalldata, assertTarget } from "./evm-calldata.js";
import { read, verifyEvmSwap } from "./evm-swap.js";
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

/** `address` when the pinned vault registry holds it as the vault of its own asset. */
async function readKnownVault(chainId: number, address: Hex, reader: EvmReader | undefined, field: string): Promise<Hex> {
  if (!reader) throw new MissingEvmReaderError(chainId);
  const asset = await read<Hex>(reader, chainId, address, ASSET_VAULT_ASSET_ABI, "asset", [], field);
  const vault = await readEvmVault(chainId, asset, reader);
  if (!addrEq(vault, address)) throw new UnexpectedTargetError(field, `${address} is not an asset vault of the vault registry.`);
  return vault;
}

function addrEq(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** The name a vault creation gives the vault. The factory refuses any that is not the token's symbol. */
function vaultNameIn(data: Hex): string {
  try {
    return decodeFunctionData({ abi: VAULT_FACTORY_CREATE_VAULT_ABI, data }).args[1];
  } catch {
    throw new UnexpectedValueError("steps[0].data", "The call does not create a vault.");
  }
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
  if (prepared.expiresAt !== undefined) expiryOf(prepared.expiresAt);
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
    assertNotZero("receiver", intent.receiver);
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
  } else if (intent.action === "create-vault") {
    checkCreateVaultIntent(intent);
    if (steps.length !== 1) throw new UnexpectedCallCountError("steps", `Creating a vault is one call, but the API returned ${steps.length}.`);
    const { to, data } = steps[0]!;
    assertTarget(to, getEvmChainAddresses(chainId).vaultFactory, "create-vault");
    const assetId = vaultNameIn(data);
    assertCalldata({ data, abi: VAULT_FACTORY_CREATE_VAULT_ABI, functionName: "createVault", args: [intent.asset, assetId], label: "create-vault" });
    checks.push(`createVault(${intent.asset}, ${assetId}) on the pinned vault factory, which takes no other name than the token's own symbol`);
  } else if (intent.action === "swap") {
    checks.push(...(await verifyEvmSwap(prepared, intent, reader)));
  } else if (intent.action === "refund") {
    checks.push(...verifyTradeRefund(intent, steps));
  } else if (intent.action !== "commit") {
    throw new VerificationError("action", `${intent.action} has no EVM calls.`);
  } else {
    checkCommitIntent(intent);
    const groups = evmCommitmentGroups(intent);
    // With a Solana wallet to name, the LP's other vaults get a call that names it and changes nothing else.
    if (intent.solanaOwner === undefined ? steps.length !== groups.length : steps.length < groups.length) {
      throw new UnexpectedCallCountError("steps", `Set-commitments needs one call per asset vault (${groups.length}), but the API returned ${steps.length}.`);
    }
    const solanaOwner = intent.solanaOwner === undefined ? ZERO_BYTES32 : solanaKeyHex(intent.solanaOwner);
    const named = new Set<string>();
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
          solanaOwner,
          "0x",
        ],
        label,
      });
      checks.push(`setCommitments on ${vault} for ${group.asset} with ${group.updates.length} update(s), ${intent.solanaOwner === undefined ? "no Solana owner" : `Solana owner ${intent.solanaOwner}`}, no signed approval`);
      named.add(vault.toLowerCase());
    }
    for (const [i, step] of steps.entries()) {
      if (i < groups.length) continue;
      const label = `set-commitments[${i}]`;
      const vault = await readKnownVault(chainId, step.to, reader, label);
      if (named.has(vault.toLowerCase())) throw new UnexpectedTargetError(label, `The API names asset vault ${vault} twice.`);
      named.add(vault.toLowerCase());
      assertCalldata({ data: step.data, abi: ASSET_VAULT_SET_COMMITMENTS_ABI, functionName: "setCommitments", args: [intent.owner, [], solanaOwner, "0x"], label });
      checks.push(`names Solana owner ${intent.solanaOwner} on ${vault} and changes no commitment there`);
    }
  }
  return { kind: "evm", checks };
}
