// Solana checks for prepared deposits, withdrawals, swaps, backings and their setup transactions. Ported from the web app's
// lib/solana/transaction-guard.ts, narrowed to transactions the owner pays for: the fee payer is always the owner.
// Every account the checks need is derived here from the pinned program id and the caller's intent. The vault ledgers
// and token program are not derived: the program refuses any but the vault's own.
import {
  address,
  decompileTransactionConfig,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getI32Decoder,
  getProgramDerivedAddress,
  getTransactionDecoder,
  getU16Decoder,
  getU64Decoder,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { SOLANA_ADDRESSES, SOLANA_SEEDS, type SolanaInstructionLayout } from "../addresses/index.js";
import type { SolanaCostCaps, SolanaRpcLike } from "../context.js";
import {
  InvalidInputError,
  MissingSolanaRpcError,
  SolanaCostAboveCapError,
  UnexpectedCallCountError,
  UnexpectedInstructionError,
  VerificationError,
} from "../errors.js";
import { checkCommitIntent, checkSwapIntent, mintIsLower, solanaBackingChanges, swapBounds, type SolanaBackingChange } from "../client/mapping.js";
import type { PreparedSolana, SolanaStep, SwapIntent, VerificationReport } from "../types.js";

export const SPL_TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const COMPUTE_BUDGET_PROGRAM = address("ComputeBudget111111111111111111111111111111");
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const NATIVE_MINT = address("So11111111111111111111111111111111111111112");
export const MEMO_PROGRAM = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const LOOKUP_TABLE_PROGRAM = address("AddressLookupTab1e1111111111111111111111111");
export const ORCA_WHIRLPOOL_PROGRAM = address("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
export const RAYDIUM_CLMM_PROGRAM = address("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");
export const ED25519_PROGRAM = address("Ed25519SigVerify111111111111111111111111111");
export const INSTRUCTIONS_SYSVAR = address("Sysvar1nstructions1111111111111111111111111");
const SIGNATURE_PRECOMPILES = new Set<string>([
  ED25519_PROGRAM,
  "KeccakSecp256k11111111111111111111111111111",
  "Secp256r1SigVerify1111111111111111111111111",
]);
export const TOKEN_PROGRAMS = new Set<string>([SPL_TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);

export const PROGRAM = address(SOLANA_ADDRESSES.programId);
const LAYOUTS = SOLANA_ADDRESSES.instructions;
export const DISCRIMINATOR_BYTES = 8;
const U64_BYTES = 8;
const LAMPORTS_PER_SIGNATURE = 5_000n;
const DEFAULT_UNITS_PER_INSTRUCTION = 200_000n;
const MAX_UNITS = 1_400_000n;
/** Rent per byte at the highest rate the cluster has charged (3,480 lamports a byte-year, two years). An upper bound. */
const RENT_PER_BYTE = 6_960n;
const ACCOUNT_OVERHEAD = 128n;
const BACKING_POSITION_SIZE = 144;
const LEDGER_SLOT_SIZE = 56;
const TOKEN_CLOSE_ACCOUNT = 9;
const TOKEN_SYNC_NATIVE = 17;
const LOOKUP_TABLE_EXTEND = 2;
const TABLE_ADDRESS_SIZE = 32;
const LOOKUP_TABLE_HEADER = 56;
const MAX_BACKINGS_PER_TRANSACTION = 4;
export const DEFAULT_MAIN_CAP = 50_000_000n;
export const DEFAULT_SETUP_CAP = 1_000_000_000n;

const SETUP_DISCRIMINATORS = {
  orcaInitializePoolV2: [207, 45, 87, 242, 27, 63, 204, 67],
  orcaInitializeDynamicTickArray: [41, 33, 165, 200, 120, 231, 142, 50],
  raydiumCreatePool: [233, 146, 209, 142, 207, 104, 64, 188],
  raydiumOpenPosition: [77, 255, 174, 82, 125, 29, 201, 46],
  raydiumClosePosition: [123, 134, 81, 0, 49, 68, 98, 98],
} as const;
const ORCA_DYNAMIC_TICK_ARRAY_LAMPORTS = 1_920_960n;
const SETUP_SIZES = { whirlpool: 653, raydiumPool: 1_544, raydiumObservation: 4_483, raydiumBitmap: 1_832, raydiumTickArray: 10_240, strategy: 312, poolGuard: 42 };

/** Backers sit after direction, two amounts, the price limit, two ticks, liquidity, start price, tolerance, nonce and deadline. */
const FILL_BACKERS_OFFSET = DISCRIMINATOR_BYTES + 91;
/** A classic token account's rent. The program's own prefund of a wrapped SOL account never holds more than this on top. */
const WRAPPED_SOL_RENT = 2_039_280n;

export const fail = (field: string, message: string): never => {
  throw new UnexpectedInstructionError(field, message);
};

/** An account the owner funds: bytes of a new account, a token account, a fixed amount, or bytes added to one. */
export type Funded = number | { tokenProgram: Address } | { lamports: bigint } | { growth: number };

interface CompiledInstruction {
  programAddressIndex: number;
  accountIndices?: readonly number[];
  data?: ReadonlyUint8Array;
}

export interface DecodedMessage {
  version: "legacy" | 0 | 1;
  header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number };
  staticAccounts: readonly Address[];
  instructions: readonly CompiledInstruction[];
  addressTableLookups: readonly { lookupTableAddress: Address; writableIndexes: readonly number[]; readonlyIndexes: readonly number[] }[];
  config?: { computeUnitLimit?: number; priorityFeeLamports?: bigint; heapSize?: number; loadedAccountsDataSizeLimit?: number };
}

/** Decodes a legacy, v0 or v1 message into one shape. */
export function decodeMessage(bytes: ReadonlyUint8Array): DecodedMessage {
  const m = getCompiledTransactionMessageDecoder().decode(bytes) as unknown as Record<string, unknown> & { version: "legacy" | 0 | 1 };
  const base = { header: m.header as DecodedMessage["header"], staticAccounts: m.staticAccounts as Address[] };
  if (m.version === "legacy") return { ...base, version: "legacy", instructions: m.instructions as CompiledInstruction[], addressTableLookups: [] };
  if (m.version === 0) {
    return {
      ...base,
      version: 0,
      instructions: m.instructions as CompiledInstruction[],
      addressTableLookups: (m.addressTableLookups as DecodedMessage["addressTableLookups"]) ?? [],
    };
  }
  if (m.version === 1) {
    const headers = m.instructionHeaders as { programAccountIndex: number }[];
    const payloads = m.instructionPayloads as { instructionAccountIndices: number[]; instructionData: ReadonlyUint8Array }[];
    if (headers.length !== payloads.length) throw new Error("v1 message instruction count mismatch");
    return {
      ...base,
      version: 1,
      instructions: headers.map((h, i) => ({
        programAddressIndex: h.programAccountIndex,
        accountIndices: payloads[i]!.instructionAccountIndices,
        data: payloads[i]!.instructionData,
      })),
      addressTableLookups: [],
      config: decompileTransactionConfig(m.configMask as never, m.configValues as never) as DecodedMessage["config"],
    };
  }
  throw new Error("Unknown Solana message version");
}

/** Decodes a base64 transaction from the API. */
export function decodeWire(transaction: string): {
  messageBytes: ReadonlyUint8Array;
  signatures: Readonly<Record<string, ReadonlyUint8Array | null>>;
  message: DecodedMessage;
} {
  let decoded;
  try {
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(transaction));
    decoded = { messageBytes: tx.messageBytes, signatures: tx.signatures as Record<string, ReadonlyUint8Array | null>, message: decodeMessage(tx.messageBytes) };
  } catch {
    return fail("transaction", "The Solana transaction from the API could not be decoded.");
  }
  if (decoded.message.version === 1) {
    if (decoded.message.instructions.some((ix) => decoded.message.staticAccounts[ix.programAddressIndex] === COMPUTE_BUDGET_PROGRAM)) {
      fail("program", "A v1 Solana transaction carries a compute budget instruction.");
    }
    if (decoded.message.config?.heapSize !== undefined) fail("program", "Unexpected compute budget setting.");
  }
  return decoded;
}

export const getU32At = (data: ReadonlyUint8Array, offset: number) =>
  (data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16)) + data[offset + 3]! * 0x1000000;
const utf8 = (s: string) => new TextEncoder().encode(s);
export const bytesEqual = (a: ArrayLike<number>, b: ArrayLike<number>) => a.length === b.length && Array.prototype.every.call(a, (v: number, i: number) => v === b[i]);
const startsWithBytes = (data: ReadonlyUint8Array, prefix: readonly number[]) => data.length >= prefix.length && prefix.every((b, i) => data[i] === b);
const isLayout = (data: ReadonlyUint8Array, layout: SolanaInstructionLayout) =>
  data.length >= DISCRIMINATOR_BYTES && bytesEqual(data.subarray(0, DISCRIMINATOR_BYTES), layout.discriminator);
const tokenAccountSize = (tokenProgram: Address | undefined) => (tokenProgram === SPL_TOKEN_PROGRAM ? 165 : 300);

/** The rent-exempt minimum of an account of `size` bytes, at the highest rate the cluster has charged. */
export function rentFor(size: number): bigint {
  return (ACCOUNT_OVERHEAD + BigInt(size)) * RENT_PER_BYTE;
}

export async function programPda(seeds: (string | ReadonlyUint8Array)[]): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: seeds.map((s) => (typeof s === "string" ? utf8(s) : s)) });
  return pda;
}

export async function associatedTokenAccount(owner: Address, tokenProgram: Address, mint: Address): Promise<Address> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({ programAddress: ASSOCIATED_TOKEN_PROGRAM, seeds: [enc.encode(owner), enc.encode(tokenProgram), enc.encode(mint)] });
  return pda;
}

/** `["vault", mint]` and `["vault_ta", mint]` under the program id: a mint's asset vault and its token account. */
export async function solanaVaultAccounts(mint: string): Promise<{ vault: Address; tokenAccount: Address }> {
  const m = getAddressEncoder().encode(address(mint));
  return { vault: await programPda([SOLANA_SEEDS.vault, m]), tokenAccount: await programPda([SOLANA_SEEDS.vaultTokenAccount, m]) };
}

/** `["backing", strategy, owner, index]`: the owner's position `index` on `strategy`. */
export async function backingPositionAddress(strategy: string, owner: string, index: number): Promise<Address> {
  const enc = getAddressEncoder();
  return programPda([SOLANA_SEEDS.backing, enc.encode(address(strategy)), enc.encode(address(owner)), new Uint8Array([index & 0xff, (index >> 8) & 0xff])]);
}

/** The fee the chain charges: every signature, those a precompile verifies, and the priority fee rounded up. */
function feeOf(message: DecodedMessage): bigint {
  const accounts = message.staticAccounts;
  if (message.config) {
    const verified = message.instructions.reduce((n, ix) => (SIGNATURE_PRECOMPILES.has(accounts[ix.programAddressIndex]!) ? n + BigInt(ix.data?.[0] ?? 0) : n), 0n);
    return (BigInt(message.header.numSignerAccounts) + verified) * LAMPORTS_PER_SIGNATURE + (message.config.priorityFeeLamports ?? 0n);
  }
  let limit: bigint | undefined;
  let price = 0n;
  let others = 0n;
  let verified = 0n;
  for (const ix of message.instructions) {
    const data = ix.data ?? new Uint8Array();
    const program = accounts[ix.programAddressIndex];
    if (program && SIGNATURE_PRECOMPILES.has(program)) verified += BigInt(data[0] ?? 0);
    if (program !== COMPUTE_BUDGET_PROGRAM) others++;
    else if (data[0] === 2 && data.length === 5) limit = BigInt(getU32At(data, 1));
    else if (data[0] === 3 && data.length === 9) price = getU64Decoder().decode(data, 1);
  }
  const units = limit ?? (others * DEFAULT_UNITS_PER_INSTRUCTION < MAX_UNITS ? others * DEFAULT_UNITS_PER_INSTRUCTION : MAX_UNITS);
  return (BigInt(message.header.numSignerAccounts) + verified) * LAMPORTS_PER_SIGNATURE + (price * units + 999_999n) / 1_000_000n;
}

/** What the owner pays: the fee, since it is the fee payer, and every account it funds. Throws above `cap`. */
export function costOf(message: DecodedMessage, funded: readonly Funded[], cap: bigint): bigint {
  let cost = feeOf(message);
  for (const f of funded) {
    if (typeof f === "number") cost += rentFor(f);
    else if ("lamports" in f) cost += f.lamports;
    else if ("growth" in f) cost += rentFor(f.growth) - rentFor(0);
    else cost += rentFor(tokenAccountSize(f.tokenProgram));
  }
  if (cost > cap) throw new SolanaCostAboveCapError(cost, cap);
  return cost;
}

/** The owner pays: it is the fee payer and so the first signer. */
export function assertOwnerPays(message: DecodedMessage, owner: Address): void {
  if (message.header.numSignerAccounts < 1 || message.staticAccounts[0] !== owner) {
    fail("feePayer", "The Solana transaction must be paid by your wallet. Requests made outside the Aqua0 app always are.");
  }
}

export function assertComputeBudget(accounts: readonly Address[], data: ReadonlyUint8Array): void {
  if (accounts.length > 0) fail("program", "A compute budget instruction carries accounts.");
  const lengths: Record<number, number> = { 2: 5, 3: 9, 4: 5 };
  if (lengths[data[0] ?? -1] !== data.length) fail("program", "Unexpected compute budget instruction.");
}

/** An idempotent create of the owner's own token account, paid by the owner. */
export async function isOwnAccountCreate(accounts: readonly Address[], data: ReadonlyUint8Array, owner: Address, mint: Address): Promise<boolean> {
  const [payer, created, walletOwner, createMint, system, tokenProgram] = accounts;
  if (!(data.length === 1 && data[0] === 1 && accounts.length === 6)) return false;
  if (payer !== owner || walletOwner !== owner || system !== SYSTEM_PROGRAM || createMint !== mint) return false;
  if (!tokenProgram || !TOKEN_PROGRAMS.has(tokenProgram)) return false;
  return created === (await associatedTokenAccount(owner, tokenProgram, createMint));
}

/** v0 account order: static keys, then each table's writable entries, then each table's read-only entries. */
export async function resolveAccounts(message: DecodedMessage, rpc: SolanaRpcLike | undefined): Promise<Address[]> {
  const tables = message.addressTableLookups;
  if (tables.length === 0) return [...message.staticAccounts];
  if (!rpc) throw new MissingSolanaRpcError();
  let value: readonly ({ owner: string; data: readonly [string, string] } | null)[];
  try {
    ({ value } = await rpc.getMultipleAccounts(tables.map((t) => t.lookupTableAddress) as never, { encoding: "base64" }).send());
  } catch {
    return fail("addressTableLookups", "A lookup table in the Solana transaction could not be read.");
  }
  const writable: Address[] = [];
  const readonly: Address[] = [];
  tables.forEach((table, i) => {
    const account = value[i];
    if (!account || account.owner !== LOOKUP_TABLE_PROGRAM) fail("addressTableLookups", "A lookup table in the Solana transaction is not a lookup table account.");
    const bytes = getBase64Encoder().encode(account!.data[0]);
    const entries: Address[] = [];
    for (let at = LOOKUP_TABLE_HEADER; at + TABLE_ADDRESS_SIZE <= bytes.length; at += TABLE_ADDRESS_SIZE) {
      entries.push(getAddressDecoder().decode(bytes.subarray(at, at + TABLE_ADDRESS_SIZE)));
    }
    const pick = (n: number) => entries[n] ?? fail("addressTableLookups", "The Solana transaction names a lookup table entry that does not exist.");
    writable.push(...table.writableIndexes.map(pick));
    readonly.push(...table.readonlyIndexes.map(pick));
  });
  return [...message.staticAccounts, ...writable, ...readonly];
}

/** Token account creates, wraps and fees a swap may hold before its fill. */
const MAX_SWAP_CREATES = 2;

/**
 * A swap: compute budget, creates of the owner's own output or wrapped SOL account, a wrap of at most the input for
 * SOL, the quote signature check, then the one pool fill, and for SOL a close of the wrapped account to the owner.
 * The owner is the only signer and pays. Returns the lamport cost.
 */
export async function assertSolanaSwapTransaction(transaction: string, intent: SwapIntent, cap: bigint, rpc: SolanaRpcLike | undefined): Promise<bigint> {
  const { message } = decodeWire(transaction);
  const owner = address(intent.owner);
  const mintIn = address(intent.tokenIn);
  const mintOut = address(intent.tokenOut);
  const route = intent.route as { poolId: string; strategyId: string };
  const { maxIn, minOut } = swapBounds(intent);
  const exactIn = intent.tradeType === "exactIn";
  assertOwnerPays(message, owner);
  if (message.header.numSignerAccounts !== 1) fail("signers", "A Solana swap must need only your wallet's signature.");
  if (message.addressTableLookups.length > 2) fail("addressTableLookups", "The Solana swap uses too many lookup tables.");
  const accounts = await resolveAccounts(message, rpc);
  const instructions = message.instructions.map((ix) => ({
    program: message.staticAccounts[ix.programAddressIndex],
    accounts: (ix.accountIndices ?? []).map((i) => accounts[i] ?? fail("instruction", "A Solana instruction names an account that does not exist.")),
    data: ix.data ?? new Uint8Array(),
  }));
  const last = instructions[instructions.length - 1];
  const closes = last?.program === SPL_TOKEN_PROGRAM && last.data.length === 1 && last.data[0] === TOKEN_CLOSE_ACCOUNT;
  const fillAt = instructions.length - (closes ? 2 : 1);
  const fill = instructions[fillAt];
  const layout = [LAYOUTS.swap_orca, LAYOUTS.swap_raydium].find((l) => fill && isLayout(fill.data, l));
  if (!fill || fill.program !== PROGRAM || !layout) return fail("instruction", "The Solana swap does not end with one Aqua0 pool fill.");
  // The last byte says which side is exact. A build may leave it out for an exact input.
  const { data } = fill;
  if (data.length !== layout.dataLength && data.length !== layout.dataLength - 1) fail("instruction", "The Solana swap data has the wrong length.");
  const mode = data.length === layout.dataLength ? data[layout.dataLength - 1] : 0;
  if (mode !== (exactIn ? 0 : 1)) fail("tradeType", "The Solana swap fixes the other side of the trade.");
  if (fill.accounts.length < layout.accounts.length) fail("instruction", "The Solana swap has too few accounts.");
  const at = (name: string) => fill.accounts[layout.accounts.indexOf(name)]!;

  if (at("trader") !== owner) fail("owner", "The Solana swap is not traded by your wallet.");
  if (at("funder") !== owner) fail("payer", "The Solana swap is funded by another wallet.");
  if (at("pool") !== route.poolId) fail("pool", "The Solana swap uses another pool than the route you chose.");
  if (at("strategy") !== route.strategyId || route.strategyId !== (await programPda([SOLANA_SEEDS.strategy, getAddressEncoder().encode(address(route.poolId))]))) {
    fail("strategy", "The Solana swap is filled by another strategy than the pool's own.");
  }
  if (at("mint_in") !== mintIn) fail("tokenIn", "The Solana swap sells another token.");
  if (at("mint_out") !== mintOut) fail("tokenOut", "The Solana swap pays out another token.");
  if (data[DISCRIMINATOR_BYTES] !== (mintIsLower(intent.tokenIn, intent.tokenOut) ? 0 : 1)) fail("direction", "The Solana swap goes the other way.");
  const amountIn = getU64Decoder().decode(data, DISCRIMINATOR_BYTES + 1);
  if (exactIn ? amountIn !== maxIn : amountIn > maxIn) fail("amountIn", "The Solana swap takes another amount than you agreed to.");
  const amountOut = getU64Decoder().decode(data, DISCRIMINATOR_BYTES + 1 + U64_BYTES);
  if (exactIn ? amountOut < minOut : amountOut !== minOut) fail("minAmountOut", "The Solana swap can pay out less than you agreed to.");
  if (data[FILL_BACKERS_OFFSET] === 0) fail("liquidity", "The Solana swap names no liquidity to fill from.");
  const [sideIn, sideOut] = await Promise.all([solanaVaultAccounts(mintIn), solanaVaultAccounts(mintOut)]);
  if (at("vault_in") !== sideIn.vault || at("vault_ta_in") !== sideIn.tokenAccount || at("vault_out") !== sideOut.vault || at("vault_ta_out") !== sideOut.tokenAccount) {
    fail("vault", "The Solana swap does not settle with the asset vaults of its tokens.");
  }
  if (at("config") !== SOLANA_ADDRESSES.config || at("instructions") !== INSTRUCTIONS_SYSVAR || at("program") !== PROGRAM || at("event_authority") !== (await programPda([SOLANA_SEEDS.eventAuthority]))) {
    fail("config", "The Solana swap does not use the program's own accounts.");
  }
  for (const side of ["in", "out"] as const) {
    const tokenProgram = at(`token_program_${side}`);
    if (!TOKEN_PROGRAMS.has(tokenProgram)) fail("tokenProgram", "The Solana swap names an unknown token program.");
    if (at(`trader_ta_${side}`) !== (await associatedTokenAccount(owner, tokenProgram, side === "in" ? mintIn : mintOut))) {
      fail("userTokenAccount", "The Solana swap moves funds through an account your wallet does not own.");
    }
  }
  const quote = instructions[fillAt - 1];
  if (!quote || quote.program !== ED25519_PROGRAM || quote.accounts.length > 0) fail("quote", "The Solana swap does not check its quote right before the fill.");

  const native = mintIn === NATIVE_MINT || mintOut === NATIVE_MINT;
  const wrapped = await associatedTokenAccount(owner, SPL_TOKEN_PROGRAM, NATIVE_MINT);
  if (closes && !(native && last!.accounts.length === 3 && last!.accounts[0] === wrapped && last!.accounts[1] === owner && last!.accounts[2] === owner)) {
    fail("unwrap", "The Solana swap closes an account other than your own wrapped SOL account.");
  }
  const funded: Funded[] = [];
  const isWrappedCreate = (ix: { program: Address | undefined; accounts: readonly Address[]; data: ReadonlyUint8Array } | undefined) =>
    ix?.program === ASSOCIATED_TOKEN_PROGRAM && ix.accounts[1] === wrapped && isOwnAccountCreate(ix.accounts, ix.data, owner, NATIVE_MINT);
  let moved = false;
  for (let i = 0; i < fillAt - 1; i++) {
    const ix = instructions[i]!;
    if (ix.program === COMPUTE_BUDGET_PROGRAM) {
      if (moved || funded.length > 0) fail("instruction", "The Solana swap sets its compute budget late.");
      assertComputeBudget(ix.accounts, ix.data);
    } else if (ix.program === ASSOCIATED_TOKEN_PROGRAM) {
      const output = ix.accounts[5] === at("token_program_out") && (await isOwnAccountCreate(ix.accounts, ix.data, owner, mintOut));
      if (!output && !(native && (await isWrappedCreate(ix)))) fail("program", "The Solana swap creates an account other than your own.");
      funded.push({ tokenProgram: ix.accounts[5]! });
      if (funded.length > MAX_SWAP_CREATES) fail("instruction", "The Solana swap creates too many accounts.");
    } else if (ix.program === SYSTEM_PROGRAM) {
      if (moved || mintIn !== NATIVE_MINT) fail("wrap", "The Solana swap moves SOL it does not sell.");
      if (ix.data.length !== 12 || getU32At(ix.data, 0) !== 2 || ix.accounts.length !== 2 || ix.accounts[0] !== owner || ix.accounts[1] !== wrapped) {
        fail("wrap", "The Solana swap moves SOL anywhere but from your wallet into its wrapped SOL account.");
      }
      moved = true;
      const lamports = getU64Decoder().decode(ix.data, 4);
      const next = instructions[i + 1];
      if (await isWrappedCreate(next)) {
        if (lamports > maxIn + WRAPPED_SOL_RENT) fail("wrap", "The Solana swap wraps more SOL than you agreed to.");
        continue;
      }
      if (lamports > maxIn) fail("wrap", "The Solana swap wraps more SOL than you agreed to.");
      if (next?.program !== SPL_TOKEN_PROGRAM || next.data.length !== 1 || next.data[0] !== TOKEN_SYNC_NATIVE || next.accounts.length !== 1 || next.accounts[0] !== wrapped) {
        fail("wrap", "The Solana swap wraps SOL without syncing it.");
      }
      i++;
    } else {
      fail("program", `The Solana swap calls an unexpected program ${ix.program}.`);
    }
  }
  return costOf(message, funded, cap);
}

export interface SolanaVaultCheck {
  action: "deposit" | "withdraw";
  owner: string;
  asset: string;
  amount: bigint;
}

/**
 * A deposit or withdrawal: compute budget, at most one create of the owner's own token account (exits, or the wrapped
 * SOL account of a SOL deposit), for SOL a wrap of at most the amount, an optional ledger slot before a deposit, then
 * the vault instructions, and for SOL a close of the wrapped account back to the owner. Returns the lamport cost.
 */
export async function assertSolanaVaultTransaction(transaction: string, intent: SolanaVaultCheck, cap: bigint): Promise<bigint> {
  const { message } = decodeWire(transaction);
  const owner = address(intent.owner);
  const mint = address(intent.asset);
  const accounts = message.staticAccounts;
  if (message.addressTableLookups.length > 0) fail("addressTableLookups", "A Solana vault transaction must name every account inline.");
  assertOwnerPays(message, owner);
  if (message.header.numSignerAccounts !== 1) fail("signers", "A Solana vault transaction your wallet pays for must need only your wallet's signature.");
  const funded: Funded[] = [];
  const layout = LAYOUTS[intent.action];
  const extend = LAYOUTS.extend_ledger;
  const { vault, tokenAccount } = await solanaVaultAccounts(mint);
  const config = await programPda([SOLANA_SEEDS.config]);
  const native = mint === NATIVE_MINT;
  const wrapped = native ? await associatedTokenAccount(owner, SPL_TOKEN_PROGRAM, mint) : undefined;
  const slots = new Set<number>();
  let total = 0n;
  let vaultCalls = 0;
  let transferAt = -1;
  let syncAt = -1;
  let closed = false;
  let extendedLedger: Address | undefined;
  let tokenProgram: Address | undefined;
  let ledger: Address | undefined;

  for (const [index, ix] of message.instructions.entries()) {
    const program = accounts[ix.programAddressIndex];
    const ixAccounts = (ix.accountIndices ?? []).map((i) => accounts[i]!);
    const data = ix.data ?? new Uint8Array();
    if (closed) fail("unwrap", "The Solana vault transaction does something after closing the wrapped SOL account.");

    if (program === COMPUTE_BUDGET_PROGRAM) {
      if (vaultCalls > 0) fail("instruction", "The Solana vault transaction has an instruction after the vault call.");
      assertComputeBudget(ixAccounts, data);
      continue;
    }
    if (program === ASSOCIATED_TOKEN_PROGRAM) {
      const allowed = (native || intent.action !== "deposit") && (await isOwnAccountCreate(ixAccounts, data, owner, mint));
      if (vaultCalls > 0 || !allowed) fail("program", "The Solana vault transaction creates an account other than your own token account.");
      if (native && ixAccounts[1] !== wrapped) fail("wrap", "The Solana vault transaction creates a wrapped SOL account that is not your own.");
      funded.push({ tokenProgram: ixAccounts[5]! });
      continue;
    }
    if (program === SYSTEM_PROGRAM) {
      if (vaultCalls > 0) fail("instruction", "The Solana vault transaction moves SOL after the vault call.");
      if (!native || intent.action !== "deposit") fail("wrap", "The Solana vault transaction moves SOL outside a SOL deposit.");
      if (transferAt >= 0) fail("wrap", "The Solana vault transaction wraps SOL twice.");
      if (data.length !== 12 || getU32At(data, 0) !== 2) fail("wrap", "The Solana vault transaction holds a System instruction that is not a transfer.");
      if (ixAccounts.length !== 2 || ixAccounts[0] !== owner || ixAccounts[1] !== wrapped) {
        fail("wrap", "The Solana vault transaction moves SOL anywhere but from your wallet into its wrapped SOL account.");
      }
      if (getU64Decoder().decode(data, 4) > intent.amount) fail("wrap", "The Solana vault transaction wraps more SOL than you asked for.");
      transferAt = index;
      continue;
    }
    if (program === SPL_TOKEN_PROGRAM && data.length === 1 && data[0] === TOKEN_SYNC_NATIVE) {
      if (!native || transferAt !== index - 1 || ixAccounts.length !== 1 || ixAccounts[0] !== wrapped) {
        fail("wrap", "The Solana vault transaction syncs an account other than the wrapped SOL it just funded.");
      }
      syncAt = index;
      continue;
    }
    if (program === SPL_TOKEN_PROGRAM && data.length === 1 && data[0] === TOKEN_CLOSE_ACCOUNT) {
      if (!native || vaultCalls === 0 || ixAccounts.length !== 3 || ixAccounts[0] !== wrapped || ixAccounts[1] !== owner || ixAccounts[2] !== owner) {
        fail("unwrap", "The Solana vault transaction closes an account other than your own wrapped SOL account.");
      }
      closed = true;
      continue;
    }
    if (program !== PROGRAM) fail("program", `The Solana vault transaction calls an unexpected program ${program}.`);

    if (data.length === extend.dataLength && isLayout(data, extend)) {
      if (intent.action !== "deposit") fail("ledgerSlot", "The Solana vault transaction adds a ledger slot outside a deposit.");
      if (extendedLedger || vaultCalls > 0) fail("ledgerSlot", "The Solana vault transaction may add one ledger slot, only before its deposit.");
      if (ixAccounts.length !== extend.accounts.length) fail("ledgerSlot", "The Solana ledger slot instruction has the wrong number of accounts.");
      const at = (name: string) => ixAccounts[extend.accounts.indexOf(name)];
      if (at("authority") !== owner) fail("ledgerSlot", "A Solana ledger slot must be signed and paid by your wallet.");
      if (at("system_program") !== SYSTEM_PROGRAM) fail("program", "The Solana ledger slot instruction names another system program.");
      if (getU32At(data, DISCRIMINATOR_BYTES) !== 1) fail("ledgerSlot", "The Solana vault transaction adds more than one ledger slot.");
      extendedLedger = at("ledger");
      funded.push({ growth: LEDGER_SLOT_SIZE });
      continue;
    }
    if (transferAt >= 0 && syncAt < 0) fail("wrap", "The Solana vault transaction wraps SOL without syncing it.");
    vaultCalls++;
    if (data.length !== layout.dataLength || !isLayout(data, layout)) fail("instruction", `The Solana vault transaction is not a ${intent.action} instruction.`);
    if (ixAccounts.length !== layout.accounts.length) fail("instruction", "The Solana vault instruction has the wrong number of accounts.");
    total += getU64Decoder().decode(data, DISCRIMINATOR_BYTES);
    const slot = getU32At(data, DISCRIMINATOR_BYTES + U64_BYTES);
    if (slots.has(slot)) fail("instruction", "The Solana vault transaction names a ledger slot twice.");
    slots.add(slot);
    const byName = (name: string) => ixAccounts[layout.accounts.indexOf(name)]!;
    const signerName = intent.action === "deposit" ? "lp" : "owner";
    const userAccountName = intent.action === "deposit" ? "lp_token_account" : "receiver_token_account";
    if (byName(signerName) !== owner) fail("owner", "The Solana vault instruction is not signed by your wallet.");
    if (byName("mint") !== mint) fail("mint", `The Solana vault instruction is not for ${mint}.`);
    if (!TOKEN_PROGRAMS.has(byName("token_program"))) fail("tokenProgram", "The Solana vault instruction names an unknown token program.");
    if (tokenProgram && byName("token_program") !== tokenProgram) fail("tokenProgram", "The Solana vault instructions name two token programs.");
    tokenProgram = byName("token_program");
    if (byName("config") !== config) fail("config", "The Solana vault instruction does not use the program config.");
    if (byName("vault") !== vault) fail("vault", `The Solana vault instruction does not target the asset vault of ${mint}.`);
    if (byName("vault_token_account") !== tokenAccount) fail("vaultTokenAccount", "The Solana vault instruction does not use the asset vault's token account.");
    if (ledger && byName("ledger") !== ledger) fail("ledger", "The Solana vault instructions name two ledgers.");
    ledger = byName("ledger");
    if (extendedLedger && ledger !== extendedLedger) fail("ledgerSlot", "The Solana ledger slot is added to another ledger than the deposit's.");
    if (byName(userAccountName) !== (await associatedTokenAccount(owner, tokenProgram, mint))) {
      fail("userTokenAccount", "The Solana vault instruction moves funds through an account your wallet does not own.");
    }
  }
  if (vaultCalls === 0 || (intent.action === "deposit" && vaultCalls !== 1)) {
    fail("instruction", `The Solana vault transaction must hold ${intent.action === "deposit" ? "exactly one deposit" : "a withdraw"} instruction.`);
  }
  if (total !== intent.amount) fail("amount", "The Solana vault transaction amount does not match what you asked for.");
  return costOf(message, funded, cap);
}

/**
 * Backing changes: compute budget, then one commit or uncommit per change, each bound to exactly one change, then
 * optional lookup table extensions that add only the positions these commits open. The owner pays. A table extension's
 * authority co-signs as a read-only signer named nowhere else. Returns the lamport cost.
 */
export async function assertSolanaCommitTransaction(
  transaction: string,
  owner: string,
  changes: readonly SolanaBackingChange[],
  cap: bigint,
  rpc: SolanaRpcLike | undefined,
): Promise<bigint> {
  if (changes.length === 0 || changes.length > MAX_BACKINGS_PER_TRANSACTION) fail("instruction", "The Solana transaction changes more backings than one transaction holds.");
  const ownerAddress = address(owner);
  const keys = changes.map((c) => `${c.strategy}:${c.index}`);
  if (new Set(keys).size !== keys.length) fail("position", "The Solana transaction names the same backing twice.");
  const { message } = decodeWire(transaction);
  assertOwnerPays(message, ownerAddress);
  const accounts = await resolveAccounts(message, rpc);
  const signerCount = message.header.numSignerAccounts;
  if (signerCount > 2) fail("signers", "The Solana backing transaction asks for more signers than your wallet and one table authority.");
  const coSigner = signerCount === 2 ? message.staticAccounts[1]! : undefined;
  if (coSigner && 1 < signerCount - message.header.numReadonlySignerAccounts) fail("signers", "The second signer of a Solana backing transaction must be read-only.");
  const pdas = await Promise.all(changes.map((c) => backingPositionAddress(c.strategy, owner, c.index)));
  const config = await programPda([SOLANA_SEEDS.config]);
  const link = await programPda([SOLANA_SEEDS.link, getAddressEncoder().encode(ownerAddress)]);
  const used = new Set<number>();
  const funded: Funded[] = [];
  const placed: Address[] = [];
  let calls = 0;
  let extensions = 0;

  for (const ix of message.instructions) {
    const program = accounts[ix.programAddressIndex];
    const ixAccounts = (ix.accountIndices ?? []).map((i) => accounts[i]!);
    const data = ix.data ?? new Uint8Array();
    if (program === COMPUTE_BUDGET_PROGRAM) {
      if (calls > 0 || extensions > 0) fail("instruction", "The Solana transaction has an instruction after the backing call.");
      assertComputeBudget(ixAccounts, data);
      continue;
    }
    if (program === LOOKUP_TABLE_PROGRAM) {
      if (calls === 0) fail("instruction", "The Solana transaction adds a table place before its backing call.");
      if (data.length < 12 || getU32At(data, 0) !== LOOKUP_TABLE_EXTEND || ixAccounts.length !== 4) fail("instruction", "The Solana transaction may only extend a lookup table.");
      if (!coSigner || ixAccounts[1] !== coSigner) fail("authority", "A Solana table place must be under the transaction's read-only co-signer.");
      if (ixAccounts[2] !== ownerAddress) fail("payer", "A Solana table place must be paid by your wallet.");
      if (ixAccounts[3] !== SYSTEM_PROGRAM) fail("program", "A Solana table place names another system program.");
      const count = Number(getU64Decoder().decode(data, 4));
      if (count <= 0 || data.length !== 12 + count * TABLE_ADDRESS_SIZE) fail("instruction", "A Solana table place does not decode.");
      for (let i = 0; i < count; i++) placed.push(getAddressDecoder().decode(data.subarray(12 + i * TABLE_ADDRESS_SIZE, 12 + (i + 1) * TABLE_ADDRESS_SIZE)));
      funded.push({ growth: count * TABLE_ADDRESS_SIZE });
      extensions++;
      continue;
    }
    if (program !== PROGRAM) fail("program", `The Solana transaction calls an unexpected program ${program}.`);
    if (extensions > 0) fail("instruction", "The Solana transaction has a backing call after its table place.");
    if (coSigner && ixAccounts.includes(coSigner)) fail("authority", "A Solana backing instruction names the table authority.");
    calls++;
    const named = pdas.findIndex((pda, i) => !used.has(i) && ixAccounts.includes(pda));
    if (named < 0) fail("position", "A Solana backing instruction targets a position you did not choose.");
    used.add(named);
    const change = changes[named]!;
    const layout = LAYOUTS[change.action];
    if (data.length !== layout.dataLength || !isLayout(data, layout)) fail("instruction", `The Solana backing instruction is not the ${change.action} you chose.`);
    if (ixAccounts.length !== layout.accounts.length) fail("instruction", "The Solana backing instruction has the wrong number of accounts.");
    const byName = (name: string) => ixAccounts[layout.accounts.indexOf(name)];
    if (byName(change.action === "commit" ? "lp" : "signer") !== ownerAddress) fail("owner", "The Solana backing instruction is not for your wallet.");
    if (byName("config") !== config) fail("config", "The Solana backing instruction does not use the program config.");
    if (byName("strategy") !== change.strategy) fail("strategy", "The Solana backing instruction targets another strategy.");
    if (byName("backing") !== pdas[named]) fail("position", "The Solana backing instruction targets another position.");
    if (byName("link") !== link) fail("link", "The Solana backing instruction names another wallet's link.");
    if (data[layout.dataLength - 1] !== 0) fail("approval", "The Solana backing instruction carries a signed approval.");
    // The program returns an uncommit's rent only to the payer it stored, so that account needs no check here.
    if (change.action === "uncommit") continue;
    if (byName("payer") !== ownerAddress) fail("payer", "A Solana backing's rent must be paid by your wallet.");
    funded.push(BACKING_POSITION_SIZE);
    if (byName("system_program") !== SYSTEM_PROGRAM) fail("program", "The Solana backing instruction names another system program.");
    if (getU16Decoder().decode(data, DISCRIMINATOR_BYTES) !== change.index) fail("position", "The Solana backing instruction names another position index.");
    const amount0 = getU64Decoder().decode(data, DISCRIMINATOR_BYTES + 2);
    const amount1 = getU64Decoder().decode(data, DISCRIMINATOR_BYTES + 2 + U64_BYTES);
    if (amount0 !== change.amounts[0] || amount1 !== change.amounts[1]) fail("amount", "The Solana backing amounts do not match what you asked for.");
    const tickLower = getI32Decoder().decode(data, DISCRIMINATOR_BYTES + 2 + 2 * U64_BYTES);
    const tickUpper = getI32Decoder().decode(data, DISCRIMINATOR_BYTES + 2 + 2 * U64_BYTES + 4);
    if (tickLower !== change.tickLower || tickUpper !== change.tickUpper) fail("range", "The Solana backing range does not match what you asked for.");
  }
  if (used.size !== changes.length) fail("instruction", "The Solana transaction must change exactly the backings you chose.");
  const opened = new Set<string>(changes.flatMap((c, i) => (c.action === "commit" ? [pdas[i]!] : [])));
  if (new Set(placed).size !== placed.length || placed.some((a) => !opened.has(a))) fail("tablePlace", "A Solana table place adds an address other than a position you open here.");
  if ((coSigner !== undefined) !== extensions > 0) fail("signers", "A Solana backing transaction has a co-signer only to add a table place.");
  return costOf(message, funded, cap);
}

/**
 * One setup transaction before a backing: compute budget, an optional memo your wallet alone signs, and the
 * instructions of its one step, every account paid by your wallet. A pool any of them names must be the pool of one of
 * `strategies`. Returns the lamport cost.
 */
export async function assertSolanaSetupTransaction(
  transaction: string,
  owner: string,
  step: NonNullable<SolanaStep["setupStep"]>,
  strategies: readonly string[],
  cap: bigint,
): Promise<bigint> {
  const { message } = decodeWire(transaction);
  const ownerAddress = address(owner);
  const accounts = message.staticAccounts;
  if (message.addressTableLookups.length > 0) fail("addressTableLookups", "A Solana setup transaction must name every account inline.");
  assertOwnerPays(message, ownerAddress);
  const signers = accounts.slice(0, message.header.numSignerAccounts);
  const allowed = new Set<string>(strategies.map((s) => address(s)));
  const poolOf = async (pool: Address | undefined) => {
    if (!pool || !allowed.has(await programPda([SOLANA_SEEDS.strategy, getAddressEncoder().encode(pool)]))) fail("pool", "The Solana setup transaction is for another pool.");
  };
  const paidByOwner = (payer: Address | undefined, what: string) => {
    if (payer !== ownerAddress) fail("payer", `A Solana ${what} must be paid by your wallet.`);
  };
  const made = new Set<Address>([ownerAddress]);
  const funded: Funded[] = [];
  let steps = 0;
  for (const ix of message.instructions) {
    const program = accounts[ix.programAddressIndex];
    const ixAccounts = (ix.accountIndices ?? []).map((i) => accounts[i]!);
    const data = ix.data ?? new Uint8Array();
    if (program === COMPUTE_BUDGET_PROGRAM) {
      assertComputeBudget(ixAccounts, data);
      continue;
    }
    if (program === MEMO_PROGRAM) {
      if (ixAccounts.length !== 1 || ixAccounts[0] !== ownerAddress || data.length > 64) fail("instruction", "A Solana setup memo must be signed by your wallet alone.");
      continue;
    }
    steps++;
    if (step === "pool" && program === ORCA_WHIRLPOOL_PROGRAM && startsWithBytes(data, SETUP_DISCRIMINATORS.orcaInitializePoolV2)) {
      paidByOwner(ixAccounts[5], "pool");
      await poolOf(ixAccounts[6]);
      made.add(ixAccounts[7]!);
      made.add(ixAccounts[8]!);
      funded.push(SETUP_SIZES.whirlpool, tokenAccountSize(ixAccounts[10]), tokenAccountSize(ixAccounts[11]));
    } else if (step === "pool" && program === RAYDIUM_CLMM_PROGRAM && startsWithBytes(data, SETUP_DISCRIMINATORS.raydiumCreatePool)) {
      paidByOwner(ixAccounts[0], "pool");
      await poolOf(ixAccounts[2]);
      funded.push(SETUP_SIZES.raydiumPool, SETUP_SIZES.raydiumObservation, SETUP_SIZES.raydiumBitmap, tokenAccountSize(ixAccounts[9]), tokenAccountSize(ixAccounts[10]));
    } else if (step === "tick-arrays" && program === ORCA_WHIRLPOOL_PROGRAM && startsWithBytes(data, SETUP_DISCRIMINATORS.orcaInitializeDynamicTickArray)) {
      if (data.length !== 13 || data[12] !== 1) fail("instruction", "A Solana tick array must be created idempotently.");
      paidByOwner(ixAccounts[1], "tick array");
      await poolOf(ixAccounts[0]);
      funded.push({ lamports: ORCA_DYNAMIC_TICK_ARRAY_LAMPORTS });
    } else if (step === "tick-arrays" && program === RAYDIUM_CLMM_PROGRAM && startsWithBytes(data, SETUP_DISCRIMINATORS.raydiumOpenPosition)) {
      paidByOwner(ixAccounts[0], "tick array position");
      if (ixAccounts[1] !== ixAccounts[0]) fail("payer", "A Solana tick array position must be owned by your wallet.");
      if (data.length < 56 || Array.prototype.some.call(data.subarray(24, 40), (b: number) => b !== 0)) fail("instruction", "A Solana tick array position must hold no liquidity.");
      await poolOf(ixAccounts[4]);
      const closes = message.instructions.some((c) => {
        const cAccounts = (c.accountIndices ?? []).map((i) => accounts[i]);
        return (
          accounts[c.programAddressIndex] === RAYDIUM_CLMM_PROGRAM &&
          startsWithBytes(c.data ?? new Uint8Array(), SETUP_DISCRIMINATORS.raydiumClosePosition) &&
          cAccounts[0] === ixAccounts[0] &&
          cAccounts[3] === ixAccounts[8]
        );
      });
      if (!closes) fail("instruction", "A Solana tick array position must be closed in the same transaction.");
      made.add(ixAccounts[2]!);
      const starts = new Set([getI32Decoder().decode(data, 16), getI32Decoder().decode(data, 20)]);
      for (let i = 0; i < starts.size; i++) funded.push(SETUP_SIZES.raydiumTickArray);
    } else if (step === "tick-arrays" && program === RAYDIUM_CLMM_PROGRAM && startsWithBytes(data, SETUP_DISCRIMINATORS.raydiumClosePosition)) {
      paidByOwner(ixAccounts[0], "tick array position");
    } else if (step === "token-accounts" && program === ASSOCIATED_TOKEN_PROGRAM) {
      const [payer, created, ataOwner, mint, system, tokenProgram] = ixAccounts;
      if (!(data.length === 1 && data[0] === 1 && ixAccounts.length === 6 && system === SYSTEM_PROGRAM)) fail("instruction", "A Solana setup may create token accounts only idempotently.");
      paidByOwner(payer, "token account");
      if (!tokenProgram || !TOKEN_PROGRAMS.has(tokenProgram)) fail("instruction", "A Solana setup token account names an unknown token program.");
      if (created !== (await associatedTokenAccount(ataOwner!, tokenProgram!, mint!))) fail("instruction", "A Solana setup creates a token account at an address that is not its own.");
      funded.push({ tokenProgram: tokenProgram! });
    } else if (step === "lookup-table" && program === LOOKUP_TABLE_PROGRAM && data.length === 13 && getU32At(data, 0) === 0) {
      const authority = ixAccounts[1]!;
      if (authority === ownerAddress) fail("authority", "A Solana setup lookup table may not be under your wallet.");
      paidByOwner(ixAccounts[2], "lookup table");
      const [table, bump] = await getProgramDerivedAddress({ programAddress: LOOKUP_TABLE_PROGRAM, seeds: [getAddressEncoder().encode(authority), data.subarray(4, 12)] });
      if (ixAccounts[0] !== table || data[12] !== bump) fail("instruction", "The Solana lookup table is not at its own address under its authority.");
      funded.push(LOOKUP_TABLE_HEADER);
    } else if (step === "lookup-table" && program === LOOKUP_TABLE_PROGRAM) {
      if (data.length < 12 || getU32At(data, 0) !== LOOKUP_TABLE_EXTEND) fail("instruction", "A Solana setup may only create or extend a lookup table.");
      if (ixAccounts[1] === ownerAddress) fail("authority", "A Solana lookup table extension may not be under your wallet.");
      paidByOwner(ixAccounts[2], "lookup table extension");
      const count = Number(getU64Decoder().decode(data, 4));
      if (data.length !== 12 + count * TABLE_ADDRESS_SIZE) fail("instruction", "The Solana lookup table extension does not decode.");
      made.add(ixAccounts[1]!);
      funded.push({ growth: count * TABLE_ADDRESS_SIZE });
    } else if (step === "strategy" && program === PROGRAM && isLayout(data, LAYOUTS.create_strategy)) {
      paidByOwner(ixAccounts[0], "strategy");
      if (ixAccounts[1] !== (await programPda([SOLANA_SEEDS.config]))) fail("config", "The Solana strategy does not use the program config.");
      await poolOf(ixAccounts[4]);
      if (!allowed.has(ixAccounts[6]!)) fail("strategy", "The Solana setup creates another strategy.");
      funded.push(SETUP_SIZES.strategy, SETUP_SIZES.poolGuard);
    } else {
      fail("program", `The Solana setup transaction (${step}) calls an unexpected instruction of ${program}.`);
    }
  }
  if (steps === 0) fail("instruction", "The Solana setup transaction sets nothing up.");
  if (signers.some((s) => !made.has(s))) fail("signers", "The Solana setup transaction asks for a signer it creates no account with.");
  return costOf(message, funded, cap);
}

/** Checks every step of a prepared Solana value against its intent. */
export async function verifySolanaPrepared(prepared: PreparedSolana, rpc: SolanaRpcLike | undefined, caps: SolanaCostCaps = {}): Promise<VerificationReport> {
  const mainCap = caps.main ?? DEFAULT_MAIN_CAP;
  const setupCap = caps.setup ?? DEFAULT_SETUP_CAP;
  const { intent, steps, owner } = prepared;
  if (prepared.kind !== "solana" || prepared.version !== 1) throw new VerificationError("kind", "Not a version 1 Solana prepared value.");
  if (prepared.chainId !== SOLANA_ADDRESSES.chainId || intent.chainId !== prepared.chainId) throw new VerificationError("chainId", "The prepared value is not for Solana.");
  if (owner !== intent.owner) throw new VerificationError("owner", `The transactions must be signed by ${intent.owner}, not ${owner}.`);
  if (!Array.isArray(steps) || steps.length === 0) throw new UnexpectedCallCountError("steps", "The prepared value has no transactions.");
  const checks: string[] = [`owner is ${owner} and pays every fee`];
  const lamports: string[] = [];

  if (intent.action === "deposit" || intent.action === "withdraw") {
    if (intent.action === "withdraw" && intent.receiver !== owner) throw new InvalidInputError("receiver", "A Solana withdrawal pays the owner only.");
    if (steps.length !== 1 || steps[0]!.role !== "main") {
      throw new UnexpectedCallCountError("steps", `A Solana ${intent.action} is one transaction, but the API returned ${steps.length}.`);
    }
    const cost = await assertSolanaVaultTransaction(steps[0]!.transaction, { action: intent.action, owner, asset: intent.asset, amount: BigInt(intent.amount) }, mainCap);
    lamports.push(cost.toString());
    const { vault } = await solanaVaultAccounts(intent.asset);
    checks.push(`${intent.action} of ${intent.amount} through asset vault ${vault}, derived from the program id`, `costs your wallet at most ${cost} lamports`);
    return { kind: "solana", checks, lamports };
  }

  if (intent.action === "swap") {
    checkSwapIntent(intent);
    if (steps.length !== 1 || steps[0]!.role !== "main") throw new UnexpectedCallCountError("steps", `A Solana swap is one transaction, but the API returned ${steps.length}.`);
    const cost = await assertSolanaSwapTransaction(steps[0]!.transaction, intent, mainCap, rpc);
    const { maxIn, minOut } = swapBounds(intent);
    lamports.push(cost.toString());
    checks.push(
      `${intent.tradeType === "exactIn" ? "pays exactly" : "pays at most"} ${maxIn} of ${intent.tokenIn}, sends ${intent.tradeType === "exactIn" ? "at least" : "exactly"} ${minOut} of ${intent.tokenOut} to your own token account`,
      `costs your wallet at most ${cost} lamports`,
    );
    return { kind: "solana", checks, lamports };
  }

  if (intent.action === "refund") {
    if (steps.length !== 1) throw new UnexpectedCallCountError("steps", `A refund is one transaction, not ${steps.length}.`);
    const { assertSolanaRefund } = await import("./solana-trade.js");
    const cost = await assertSolanaRefund(steps[0]!.transaction, intent.owner, intent.tokenIn, intent.tradeId, mainCap, rpc);
    checks.push(`refunds trade ${intent.tradeId} to your own token account`, `costs your wallet at most ${cost} lamports`);
    return { kind: "solana", checks, lamports: [cost.toString()] };
  }

  checkCommitIntent(intent);
  const expected = solanaBackingChanges(intent);
  const byKey = new Map(expected.map((c) => [`${c.strategy}:${c.index}`, c]));
  const covered = new Set<string>();
  let setupTotal = 0n;
  let pendingSetup: SolanaStep[] = [];
  for (const [i, step] of steps.entries()) {
    if (step.role === "setup") {
      pendingSetup.push(step);
      continue;
    }
    if (step.role !== "main") throw new UnexpectedInstructionError(`steps[${i}].role`, "A Solana step is neither setup nor main.");
    const refs = step.backings ?? [];
    if (refs.length === 0) throw new UnexpectedCallCountError(`steps[${i}].backings`, "A Solana backing transaction names no backing.");
    const changes = refs.map((ref) => {
      const key = `${ref.strategy}:${ref.index}`;
      const change = byKey.get(key);
      if (!change) throw new UnexpectedInstructionError(`steps[${i}].backings`, `The API added backing ${key}, which you did not ask for.`);
      if (covered.has(key)) throw new UnexpectedInstructionError(`steps[${i}].backings`, `The API changes backing ${key} twice.`);
      if (ref.action !== change.action) {
        throw new UnexpectedInstructionError(`steps[${i}].backings`, `The API labels backing ${key} as ${ref.action}, but you asked to ${change.action}.`);
      }
      covered.add(key);
      return change;
    });
    for (const setup of pendingSetup) {
      if (!setup.setupStep) throw new UnexpectedInstructionError(`steps[${i}].setup`, "A Solana setup transaction does not say what it sets up.");
      const strategies = changes.map((c) => c.strategy);
      const cost = await assertSolanaSetupTransaction(setup.transaction, owner, setup.setupStep, strategies, setupCap);
      setupTotal += cost;
      // The setup cap holds for every setup step together, so a long list of cheap steps cannot add up past it.
      if (setupTotal > setupCap) throw new SolanaCostAboveCapError(setupTotal, setupCap);
      lamports.push(cost.toString());
      checks.push(`setup (${setup.setupStep}) for ${strategies.join(", ")} costs your wallet at most ${cost} lamports`);
    }
    pendingSetup = [];
    const cost = await assertSolanaCommitTransaction(step.transaction, owner, changes, mainCap, rpc);
    lamports.push(cost.toString());
    checks.push(`${changes.map((c) => `${c.action} ${c.strategy} index ${c.index}`).join(", ")} match your amounts and range, cost at most ${cost} lamports`);
  }
  if (pendingSetup.length > 0) throw new UnexpectedCallCountError("steps", "A Solana setup transaction comes after the last backing transaction.");
  if (covered.size !== expected.length) {
    const missing = expected.filter((c) => !covered.has(`${c.strategy}:${c.index}`)).map((c) => `${c.strategy}:${c.index}`);
    throw new UnexpectedCallCountError("steps", `The API left out backing ${missing.join(", ")}.`);
  }
  return { kind: "solana", checks, lamports };
}
