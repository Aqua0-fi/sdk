// The one signature that commits on several chains: its entries, typed data and id, all built from your intent here.
import { hashTypedData, type Hex } from "viem";
import { SOLANA_ADDRESSES } from "../addresses/index.js";
import { isSolanaChain } from "../chains.js";
import { checkMultiChainCommitIntent, evmCommitmentGroups, solanaBackingChanges, solanaKeyHex, type EvmCommitmentUpdate } from "../client/mapping.js";
import type { EvmReader } from "../context.js";
import { InvalidInputError, PreparedExpiredError, VerificationError } from "../errors.js";
import type { EvmTypedData } from "../signers.js";
import type { MultiChainCommitIntent, PreparedMultiChainCommit, VerificationReport } from "../types.js";
import { readEvmVault } from "./evm.js";
import { isSafeAccount } from "./trade.js";

/** The vaults and the Solana program take no signature that lives longer than this. */
const MAX_LIFETIME_SECONDS = 3600n;
/** How far your clock and the API's may differ. */
const CLOCK_SKEW_SECONDS = 300n;
const ZERO_32 = `0x${"0".repeat(64)}` as Hex;
const DOMAIN = { name: "Aqua0", version: "1" };

const COMMIT_TYPES = {
  Approval: [
    { name: "evm", type: "EvmCommit[]" },
    { name: "solana", type: "SolanaCommit[]" },
  ],
  CommitmentUpdate: [
    { name: "strategyId", type: "uint256" },
    { name: "position", type: "uint8" },
    { name: "amount", type: "uint256" },
    { name: "tickLower", type: "int24" },
    { name: "tickUpper", type: "int24" },
  ],
  EvmCommit: [
    { name: "chainId", type: "uint256" },
    { name: "vault", type: "address" },
    { name: "lp", type: "address" },
    { name: "solanaOwner", type: "bytes32" },
    { name: "seq", type: "uint64" },
    { name: "deadline", type: "uint64" },
    { name: "updates", type: "CommitmentUpdate[]" },
  ],
  SolanaCommit: [
    { name: "program", type: "bytes32" },
    { name: "owner", type: "bytes32" },
    { name: "strategy", type: "bytes32" },
    { name: "index", type: "uint16" },
    { name: "amount0", type: "uint64" },
    { name: "amount1", type: "uint64" },
    { name: "tickLower", type: "int32" },
    { name: "tickUpper", type: "int32" },
    { name: "seq", type: "uint64" },
    { name: "deadline", type: "uint64" },
  ],
} as const;

const RETRY_TYPES = {
  ApprovalRetry: [
    { name: "approvalId", type: "bytes32" },
    { name: "chainId", type: "uint256" },
    { name: "issuedAt", type: "uint64" },
  ],
} as const;

export type CommitEntries = PreparedMultiChainCommit["entries"];
/** What the API sets: when the signature was made, the Solana wallet's own counter, and when it ends. */
export interface CommitTimes {
  seq?: string;
  solanaSeq?: string;
  deadline: string;
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The entries your intent stands for, one per asset vault and one per Solana position, with each vault read from the pinned registry. */
export async function commitEntries(intent: MultiChainCommitIntent, times: CommitTimes, reader: EvmReader | undefined): Promise<CommitEntries> {
  checkMultiChainCommitIntent(intent);
  const solanaOwner = intent.solanaOwner === undefined ? ZERO_32 : solanaKeyHex(intent.solanaOwner);
  const byAsset = new Map<string, { chainId: number; asset: string; updates: EvmCommitmentUpdate[] }>();
  const solana: CommitEntries["solana"] = [];
  for (const c of intent.commitments) {
    if (isSolanaChain(c.chainId)) {
      for (const b of solanaBackingChanges({ ...c, action: "commit", owner: intent.solanaOwner! })) {
        const range = b.action === "commit" ? { tickLower: b.tickLower, tickUpper: b.tickUpper } : { tickLower: 0, tickUpper: 0 };
        solana.push({ program: solanaKeyHex(SOLANA_ADDRESSES.programId), owner: solanaOwner, strategy: solanaKeyHex(b.strategy), index: b.index, amount0: b.amounts[0].toString(), amount1: b.amounts[1].toString(), ...range, seq: times.solanaSeq ?? "0", deadline: times.deadline });
      }
      continue;
    }
    for (const { asset, updates } of evmCommitmentGroups({ ...c, action: "commit", owner: intent.owner })) {
      const key = `${c.chainId}:${asset.toLowerCase()}`;
      const group = byAsset.get(key) ?? { chainId: c.chainId, asset, updates: [] };
      group.updates.push(...updates);
      byAsset.set(key, group);
    }
  }
  const evm = await Promise.all(
    [...byAsset.values()].map(async ({ chainId, asset, updates }) => ({
      chainId: String(chainId),
      vault: await readEvmVault(chainId, asset, reader),
      lp: intent.owner as Hex,
      solanaOwner,
      seq: times.seq ?? "0",
      deadline: times.deadline,
      updates,
    })),
  );
  return { evm, solana };
}

/** The typed data to sign, which names every chain and so has no chain id of its own. */
export function commitTypedData({ evm, solana }: CommitEntries): EvmTypedData {
  const message = {
    evm: evm.map((e) => ({ ...e, chainId: BigInt(e.chainId), seq: BigInt(e.seq), deadline: BigInt(e.deadline), updates: e.updates.map((u) => ({ ...u, strategyId: BigInt(u.strategyId), amount: BigInt(u.amount) })) })),
    solana: solana.map((s) => ({ ...s, amount0: BigInt(s.amount0), amount1: BigInt(s.amount1), seq: BigInt(s.seq), deadline: BigInt(s.deadline) })),
  };
  return { domain: DOMAIN, types: COMMIT_TYPES, primaryType: "Approval", message };
}

/** The hash that is signed, which names the commit everywhere. */
export function commitIdOf(entries: CommitEntries): Hex {
  try {
    return hashTypedData(commitTypedData(entries) as never);
  } catch {
    throw new VerificationError("entries", "The commit's entries cannot be read.");
  }
}

/** Asks for one failed chain to be sent again. */
export function commitRetryTypedData(approvalId: Hex, chainId: number, issuedAt: number): EvmTypedData {
  return { domain: DOMAIN, types: RETRY_TYPES, primaryType: "ApprovalRetry", message: { approvalId, chainId: BigInt(chainId), issuedAt: BigInt(issuedAt) } };
}

/** Checks a commit across chains against its own request: every entry, its lifetime and its id. */
export async function verifyMultiChainCommit(prepared: PreparedMultiChainCommit, reader: EvmReader | undefined): Promise<VerificationReport> {
  if (prepared.kind !== "multi-chain-commit" || prepared.version !== 1) throw new VerificationError("kind", "Not a version 1 commit across chains.");
  const { intent, entries, approvalId } = prepared;
  const id = commitIdOf(entries);
  if (!eq(id, approvalId)) throw new VerificationError("approvalId", "The id is not the hash of the commit.");
  const first = entries.evm[0];
  const deadline = (first ?? entries.solana[0])?.deadline;
  if (deadline === undefined) throw new VerificationError("entries", "The commit has no entries.");
  // One id covers every field, so this holds each vault, market, amount, range and time to what you asked for.
  const expected = await commitEntries(intent, { seq: first?.seq, solanaSeq: entries.solana[0]?.seq, deadline }, reader);
  if (!eq(commitIdOf(expected), id)) throw new VerificationError("entries", "The commit is not the one you asked for.");

  const now = BigInt(Math.floor(Date.now() / 1000));
  const ends = BigInt(deadline);
  if (ends > now + MAX_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS) throw new VerificationError("deadline", "The signature would stay valid too long.");
  if (first && (BigInt(first.seq) > now + CLOCK_SKEW_SECONDS || ends > BigInt(first.seq) + MAX_LIFETIME_SECONDS)) throw new VerificationError("seq", "The commit's signing time is not now.");
  const expiresAt = new Date(Number(ends) * 1000).toISOString();
  if (prepared.expiresAt !== expiresAt) throw new VerificationError("expiresAt", `The commit ends at ${expiresAt}, not ${prepared.expiresAt}.`);
  if (ends <= now) throw new PreparedExpiredError(approvalId, expiresAt);

  const evmChains = [...new Set(entries.evm.map((e) => Number(e.chainId)))];
  const safes = reader ? await Promise.all(evmChains.map((chainId) => isSafeAccount(chainId, intent.owner, reader))) : [];
  if (safes.includes(true)) throw safeCannotSign();
  const checks = [
    `one signature by ${intent.owner} commits on ${[...evmChains.map((c) => `chain ${c}`), ...(entries.solana.length > 0 ? ["Solana"] : [])].join(", ")}, valid until ${expiresAt}`,
    ...entries.evm.map((e) => `chain ${e.chainId}: ${e.updates.length} update(s) on asset vault ${e.vault}, read from the vault registry`),
    ...(entries.solana.length > 0 ? [`Solana: ${entries.solana.length} position(s) of ${intent.solanaOwner} in the Aqua0 program`] : []),
    intent.solanaOwner === undefined ? "names no Solana wallet" : `names Solana wallet ${intent.solanaOwner}`,
    "your wallet sends nothing and pays no network fee",
  ];
  return { kind: "multi-chain-commit", checks };
}

export const safeCannotSign = () => new InvalidInputError("owner", "is a Safe, which cannot sign one commit for every chain. Use prepareCommit on each chain, with solanaOwner when you linked a Solana wallet.");
