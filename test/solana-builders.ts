// Builds Solana transactions locally from the program's instruction layouts, the way the API builds them, so the
// guards can be tested with real wire bytes. Nothing here talks to a network.
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getI32Encoder,
  getU16Encoder,
  getU32Encoder,
  getU64Encoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
} from "@solana/kit";
import { SOLANA_ADDRESSES, SOLANA_SEEDS } from "../src/addresses/index.js";
import type { SolanaRpcLike } from "../src/context.js";
import type { PreparedTrade } from "../src/types.js";
import { tradeRecordAddress } from "../src/verify/solana-trade.js";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  COMPUTE_BUDGET_PROGRAM,
  ED25519_PROGRAM,
  INSTRUCTIONS_SYSVAR,
  LOOKUP_TABLE_PROGRAM,
  SPL_TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  associatedTokenAccount,
  backingPositionAddress,
  solanaVaultAccounts,
} from "../src/verify/solana.js";
import { getProgramDerivedAddress, getAddressEncoder } from "@solana/kit";

export const PROGRAM = address(SOLANA_ADDRESSES.programId);
export const CONFIG = address(SOLANA_ADDRESSES.config);
const L = SOLANA_ADDRESSES.instructions;
const BLOCKHASH = blockhash("4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM");

export const randomAddress = (): Address => getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));
const concat = (...parts: ArrayLike<number>[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const u16 = (n: number) => getU16Encoder().encode(n);
const u32 = (n: number) => getU32Encoder().encode(n);
const u64 = (n: bigint) => getU64Encoder().encode(n);
const i32 = (n: number) => getI32Encoder().encode(n);
const w = (a: Address) => ({ address: a, role: AccountRole.WRITABLE });
const r = (a: Address) => ({ address: a, role: AccountRole.READONLY });
const ws = (a: Address) => ({ address: a, role: AccountRole.WRITABLE_SIGNER });
const rs = (a: Address) => ({ address: a, role: AccountRole.READONLY_SIGNER });

export const EVENT_AUTHORITY = (async () => (await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: [new TextEncoder().encode("__event_authority")] }))[0])();

/** One transaction, unsigned, as base64 wire bytes. */
export function build(instructions: Instruction[], feePayer: Address): string {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: BLOCKHASH, lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

export const computeLimit = (units = 200_000): Instruction => ({ programAddress: COMPUTE_BUDGET_PROGRAM, data: concat([2], u32(units)) });
export const computePrice = (microLamports = 1_000n): Instruction => ({ programAddress: COMPUTE_BUDGET_PROGRAM, data: concat([3], u64(microLamports)) });

export async function vaultIx(action: "deposit" | "withdraw", owner: Address, mint: Address, amount: bigint, opts: { slot?: number; ledger?: Address; tokenProgram?: Address; vault?: Address; userAccount?: Address } = {}): Promise<Instruction> {
  const tokenProgram = opts.tokenProgram ?? SPL_TOKEN_PROGRAM;
  const { vault, tokenAccount } = await solanaVaultAccounts(mint);
  const user = opts.userAccount ?? (await associatedTokenAccount(owner, tokenProgram, mint));
  const ledger = opts.ledger ?? LEDGER;
  const byName: Record<string, { address: Address; role: AccountRole }> = {
    lp: ws(owner),
    owner: ws(owner),
    config: r(CONFIG),
    vault: w(opts.vault ?? vault),
    mint: r(mint),
    ledger: w(ledger),
    lp_token_account: w(user),
    receiver_token_account: w(user),
    vault_token_account: w(tokenAccount),
    token_program: r(tokenProgram),
    event_authority: r(await EVENT_AUTHORITY),
    program: r(PROGRAM),
  };
  const layout = L[action];
  return { programAddress: PROGRAM, accounts: layout.accounts.map((n) => byName[n]!), data: concat(layout.discriminator, u64(amount), u32(opts.slot ?? 0)) };
}

export const LEDGER = randomAddress();

export async function ataCreate(payer: Address, owner: Address, mint: Address, tokenProgram: Address = SPL_TOKEN_PROGRAM): Promise<Instruction> {
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    accounts: [ws(payer), w(await associatedTokenAccount(owner, tokenProgram, mint)), r(owner), r(mint), r(SYSTEM_PROGRAM), r(tokenProgram)],
    data: new Uint8Array([1]),
  };
}

export interface BackingSpec {
  strategy: Address;
  index: number;
  action: "commit" | "uncommit";
  amounts: [bigint, bigint];
  tickLower: number;
  tickUpper: number;
}

export async function backingIx(owner: Address, b: BackingSpec, opts: { payer?: Address; approval?: number; backing?: Address } = {}): Promise<Instruction> {
  const backing = opts.backing ?? (await backingPositionAddress(b.strategy, owner, b.index));
  const [link] = await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: [new TextEncoder().encode(SOLANA_SEEDS.link), getAddressEncoder().encode(owner)] });
  const byName: Record<string, { address: Address; role: AccountRole }> = {
    lp: ws(owner),
    signer: ws(owner),
    payer: ws(opts.payer ?? owner),
    rent_payer: w(owner),
    config: r(CONFIG),
    strategy: w(b.strategy),
    vault_0: w(VAULT_0),
    ledger_0: w(LEDGER_0),
    vault_1: w(VAULT_1),
    ledger_1: w(LEDGER_1),
    backing: w(backing),
    system_program: r(SYSTEM_PROGRAM),
    link: r(link),
    event_authority: r(await EVENT_AUTHORITY),
    program: r(PROGRAM),
  };
  const layout = L[b.action];
  const data =
    b.action === "commit"
      ? concat(layout.discriminator, u16(b.index), u64(b.amounts[0]), u64(b.amounts[1]), i32(b.tickLower), i32(b.tickUpper), u32(0), u32(0), [opts.approval ?? 0])
      : concat(layout.discriminator, [opts.approval ?? 0]);
  return { programAddress: PROGRAM, accounts: layout.accounts.map((n) => byName[n]!), data };
}
const VAULT_0 = randomAddress();
const VAULT_1 = randomAddress();
const LEDGER_0 = randomAddress();
const LEDGER_1 = randomAddress();

export function tablePlace(table: Address, authority: Address, payer: Address, entries: Address[]): Instruction {
  const enc = getAddressEncoder();
  return {
    programAddress: LOOKUP_TABLE_PROGRAM,
    accounts: [w(table), rs(authority), ws(payer), r(SYSTEM_PROGRAM)],
    data: concat(u32(2), u64(BigInt(entries.length)), ...entries.map((e) => enc.encode(e))),
  };
}

export async function orcaTickArray(pool: Address, payer: Address): Promise<Instruction> {
  const { ORCA_WHIRLPOOL_PROGRAM } = await import("../src/verify/solana.js");
  return {
    programAddress: ORCA_WHIRLPOOL_PROGRAM,
    accounts: [r(pool), ws(payer), w(randomAddress()), r(SYSTEM_PROGRAM)],
    data: concat([41, 33, 165, 200, 120, 231, 142, 50], i32(-88), [1]),
  };
}

export async function strategyOf(pool: Address): Promise<Address> {
  return (await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: [new TextEncoder().encode(SOLANA_SEEDS.strategy), getAddressEncoder().encode(pool)] }))[0];
}

const bytes32 = (n: number) => new Uint8Array(32).fill(n);
const u128 = (n: bigint) => concat(u64(n & 0xffffffffffffffffn), u64(n >> 64n));
const i64 = (n: bigint) => u64(BigInt.asUintN(64, n));

/** The signature check that sits right before a fill. Its message is opaque to the SDK. */
export const quoteCheckIx = (): Instruction => ({ programAddress: ED25519_PROGRAM, data: concat([1, 0], bytes32(7), bytes32(8), bytes32(9), bytes32(10)) });

export interface FillSpec {
  owner: Address;
  mintIn: Address;
  mintOut: Address;
  pool: Address;
  amountIn: bigint;
  minAmountOut: bigint;
  exactOut?: boolean | null;
  venue?: "swap_orca" | "swap_raydium";
  direction?: number;
  backers?: number;
  tokenProgramOut?: Address;
  accounts?: Record<string, Address>;
}

/** One pool fill as the API builds it, with any account replaceable by name. */
export async function fillIx(f: FillSpec): Promise<Instruction> {
  const name = f.venue ?? "swap_orca";
  const layout = L[name];
  const tokenOut = f.tokenProgramOut ?? SPL_TOKEN_PROGRAM;
  const [sideIn, sideOut] = await Promise.all([solanaVaultAccounts(f.mintIn), solanaVaultAccounts(f.mintOut)]);
  const known: Record<string, Address> = {
    trader: f.owner,
    funder: f.owner,
    config: CONFIG,
    strategy: await strategyOf(f.pool),
    pool: f.pool,
    vault_in: sideIn.vault,
    vault_out: sideOut.vault,
    vault_ta_in: sideIn.tokenAccount,
    vault_ta_out: sideOut.tokenAccount,
    mint_in: f.mintIn,
    mint_out: f.mintOut,
    trader_ta_in: await associatedTokenAccount(f.owner, SPL_TOKEN_PROGRAM, f.mintIn),
    trader_ta_out: await associatedTokenAccount(f.owner, tokenOut, f.mintOut),
    token_program_in: SPL_TOKEN_PROGRAM,
    token_program_out: tokenOut,
    instructions: INSTRUCTIONS_SYSVAR,
    event_authority: await EVENT_AUTHORITY,
    program: PROGRAM,
    ...f.accounts,
  };
  // A fill touches 40 accounts, so the ones the SDK does not read share one address, which keeps the wire short.
  const accounts = layout.accounts.map((n) => (n === "trader" || n === "funder" ? ws(known[n]!) : (/_ta_/.test(n) ? w : r)(known[n] ?? FILLER)));
  const lower = Buffer.compare(Buffer.from(getAddressEncoder().encode(f.mintIn)), Buffer.from(getAddressEncoder().encode(f.mintOut))) < 0;
  const data = concat(
    layout.discriminator,
    [f.direction ?? (lower ? 0 : 1)],
    u64(f.amountIn),
    u64(f.minAmountOut),
    u128(0n),
    i32(-10),
    i32(10),
    u128(5n),
    u128(1n << 64n),
    u16(50),
    u64(77n),
    i64(1_800_000_000n),
    [f.backers ?? 1],
    name === "swap_raydium" ? [2] : [],
    f.exactOut === null ? [] : [f.exactOut ? 1 : 0],
  );
  return { programAddress: PROGRAM, accounts, data };
}
export const FILLER = randomAddress();

export const transferSolIx = (from: Address, to: Address, lamports: bigint): Instruction => ({ programAddress: SYSTEM_PROGRAM, accounts: [ws(from), w(to)], data: concat(u32(2), u64(lamports)) });
export const syncNativeIx = (account: Address): Instruction => ({ programAddress: SPL_TOKEN_PROGRAM, accounts: [w(account)], data: new Uint8Array([17]) });
export const closeIx = (account: Address, to: Address, owner: Address): Instruction => ({ programAddress: SPL_TOKEN_PROGRAM, accounts: [w(account), w(to), rs(owner)], data: new Uint8Array([9]) });

const hex = (value: string) => Uint8Array.from(value.slice(2).match(/../g) ?? [], (b) => parseInt(b, 16));
const word = (n: string) => hex(`0x${BigInt(n).toString(16).padStart(64, "0")}`);

/** The instruction that pays a trade's input, as the API builds it, with any account replaceable by name. */
export async function tradePaymentIx(p: PreparedTrade, signature: string, over: { accounts?: Record<string, Address>; legs?: number } = {}): Promise<Instruction> {
  const { order, intent } = p;
  const owner = address(intent.solanaOwner!);
  const mint = address(intent.tokenIn);
  const { vault, tokenAccount } = await solanaVaultAccounts(mint);
  const known: Record<string, Address> = {
    payer: owner,
    config: CONFIG,
    vault,
    mint,
    ledger: LEDGER,
    vault_token_account: tokenAccount,
    party: await associatedTokenAccount(owner, SPL_TOKEN_PROGRAM, mint),
    token_program: SPL_TOKEN_PROGRAM,
    record: await tradeRecordAddress(mint, p.tradeId),
    instructions: INSTRUCTIONS_SYSVAR,
    system_program: SYSTEM_PROGRAM,
    paying: PROGRAM,
    event_authority: await EVENT_AUTHORITY,
    program: PROGRAM,
    ...over.accounts,
  };
  const writable = new Set(["vault", "ledger", "vault_token_account", "party", "record"]);
  const legs = over.legs ?? 1;
  const u = (n: string) => u64(BigInt(n));
  return {
    programAddress: PROGRAM,
    accounts: L.lock_open.accounts.map((n) => (n === "payer" ? ws : writable.has(n) ? w : r)(known[n]!)),
    data: concat(
      L.lock_open.discriminator, hex(p.tradeId), hex(order.hashlock), [1], u(order.amount), u(order.claimBy), u(order.refundAfter), u64(1_800_000_060n),
      u32(legs), new Uint8Array(44 * legs).fill(3), [1], hex(order.trader), word(order.strategyId), u(order.dstChain), hex(order.payout.recipient), hex(order.payout.token),
      word(order.payout.minAmount), u(order.payout.claimBy), u(order.payout.refundAfter), hex(signature), [0],
    ),
  };
}

const key = (a: Address) => getAddressEncoder().encode(a);
const b64 = (bytes: Uint8Array) => ({ owner: PROGRAM as string, data: [Buffer.from(bytes).toString("base64"), "base64"] as [string, string] });
const put = (size: number, parts: Record<number, ArrayLike<number>>) => {
  const out = new Uint8Array(size);
  for (const [at, bytes] of Object.entries(parts)) out.set(bytes as ArrayLike<number>, Number(at));
  return b64(out);
};

/** The accounts a refund reads, in the program's own layouts. */
export async function refundAccounts(p: PreparedTrade, state: { time?: bigint; state?: number; side?: number; party?: Address; id?: string } = {}) {
  const mint = address(p.intent.tokenIn);
  const { vault, tokenAccount } = await solanaVaultAccounts(mint);
  const party = state.party ?? (await associatedTokenAccount(address(p.intent.solanaOwner!), SPL_TOKEN_PROGRAM, mint));
  return {
    SysvarC1ock11111111111111111111111111111111: put(40, { 32: u64(state.time ?? BigInt(p.order.refundAfter)) }),
    [vault]: put(168, { 0: [92, 211, 222, 126, 48, 200, 162, 29], 8: key(mint), 40: key(SPL_TOKEN_PROGRAM), 72: key(tokenAccount), 104: key(LEDGER) }),
    [await tradeRecordAddress(mint, p.tradeId)]: put(296, {
      0: [154, 131, 132, 204, 10, 24, 173, 178], 8: key(vault), 40: hex(state.id ?? p.tradeId), 176: key(party), 208: u64(BigInt(p.order.amount)), 224: u64(BigInt(p.order.refundAfter)), 232: [2], 233: [state.state ?? 1], 234: [state.side ?? 1],
    }),
  } as Record<string, ReturnType<typeof b64>>;
}

/** The program's config account, naming a fee recipient. */
export const configAccount = (feeRecipient?: Address) => put(400, { 0: [83, 216, 95, 203, 150, 68, 126, 58], 170: feeRecipient ? key(feeRecipient) : [] });

/** A Solana RPC that answers from a map of accounts, and records what is sent. */
export function fakeSolanaRpc(accounts: Record<string, ReturnType<typeof b64>>, options: { sendFails?: boolean; status?: { confirmationStatus: string | null; err: unknown } | null } = {}) {
  const sent: string[] = [];
  return {
    sent,
    getMultipleAccounts: (keys: string[]) => ({ send: async () => ({ value: keys.map((k) => accounts[k] ?? null) }) }),
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: BLOCKHASH as string, lastValidBlockHeight: 1n } }) }),
    sendTransaction: (tx: string) => ({
      send: async () => {
        sent.push(tx);
        if (options.sendFails) throw new Error("fetch failed");
        return "sig";
      },
    }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [options.status === undefined ? { confirmationStatus: "confirmed", err: null } : options.status] }) }),
  } as unknown as SolanaRpcLike & { sent: string[] };
}
