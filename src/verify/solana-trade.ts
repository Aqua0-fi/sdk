// The two Solana transactions of a trade paid from Solana: the one that puts the input into the asset vault under the
// signed order, and the one that refunds it after the refund time.
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getI64Decoder,
  getU64Decoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { SOLANA_ADDRESSES, SOLANA_SEEDS } from "../addresses/index.js";
import { SOLANA_CHAIN_ID } from "../chains.js";
import type { SolanaRpcLike } from "../context.js";
import { MissingSolanaRpcError, RefundNotAvailableError } from "../errors.js";
import type { PreparedTrade, TradeOrder } from "../types.js";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  assertComputeBudget,
  assertOwnerPays,
  associatedTokenAccount,
  bytesEqual,
  COMPUTE_BUDGET_PROGRAM,
  costOf,
  readRent,
  decodeWire,
  DEFAULT_MAIN_CAP,
  DISCRIMINATOR_BYTES,
  ED25519_PROGRAM,
  fail,
  getU32At,
  INSTRUCTIONS_SYSVAR,
  PROGRAM,
  programPda,
  resolveAccounts,
  solanaVaultAccounts,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAMS,
  type Funded,
  type Rent,
} from "./solana.js";
import { solanaKeyName } from "./trade.js";

const OPEN = SOLANA_ADDRESSES.instructions.lock_open;
const SETTLE = SOLANA_ADDRESSES.instructions.lock_settle;
const CLOCK = address("SysvarC1ock11111111111111111111111111111111");
const TRADER_SIDE = 1;
/** The record of an order's input is this kind of operation in its address. */
const RECORD_KIND = 2;
const MAX_LEGS = 16;
const LEG_BYTES = 44;

/** The record account of an order's input, and the fields read from it. */
const RECORD = { size: 296, discriminator: [154, 131, 132, 204, 10, 24, 173, 178], vault: 8, id: 40, party: 176, amount: 208, refundAfter: 224, kind: 232, state: 233, side: 234, open: 1 } as const;
/** The asset vault account, and the fields read from it. */
const VAULT = { size: 168, discriminator: [92, 211, 222, 126, 48, 200, 162, 29], mint: 8, tokenProgram: 40, tokenAccount: 72, ledger: 104 } as const;
/** The program's config account, where its fee recipient sits. */
const CONFIG = { discriminator: [83, 216, 95, 203, 150, 68, 126, 58], feeRecipient: 170 } as const;
const CLOCK_UNIX_TIME = 32;

const keyAt = (data: ReadonlyUint8Array, at: number) => getAddressDecoder().decode(data.subarray(at, at + 32));
function hexBytes(hex: string, length: number, field: string): Uint8Array {
  if (!new RegExp(`^0x[0-9a-fA-F]{${length * 2}}$`).test(hex)) return fail(field, "The signed trade names a value of the wrong size.");
  return Uint8Array.from(hex.slice(2).match(/../g)!, (b) => parseInt(b, 16));
}
const word = (n: string) => hexBytes(`0x${BigInt(n).toString(16).padStart(64, "0")}`, 32, "order");

interface AccountBytes {
  owner: string;
  data: ReadonlyUint8Array;
}

async function readAccounts(rpc: SolanaRpcLike | undefined, keys: Address[], why: string): Promise<(AccountBytes | null)[]> {
  if (!rpc) throw new MissingSolanaRpcError(why);
  const { value } = await rpc.getMultipleAccounts(keys as never, { encoding: "base64" }).send();
  return value.map((a) => (a ? { owner: a.owner, data: getBase64Encoder().encode(a.data[0]) } : null));
}

/** `["op", vault, [2], trade id]`: the record that holds a trade's input. */
export async function tradeRecordAddress(mint: string, tradeId: string): Promise<Address> {
  const { vault } = await solanaVaultAccounts(mint);
  return programPda([SOLANA_SEEDS.record, getAddressEncoder().encode(vault), new Uint8Array([RECORD_KIND]), hexBytes(tradeId, 32, "tradeId")]);
}

async function feeRecipient(rpc: SolanaRpcLike | undefined): Promise<Address | null> {
  const [config] = await readAccounts(rpc, [address(SOLANA_ADDRESSES.config)], "This Solana transaction creates the fee account of a token, which is checked through your own RPC.");
  if (!config || config.owner !== PROGRAM || !bytesEqual(config.data.subarray(0, DISCRIMINATOR_BYTES), CONFIG.discriminator)) return null;
  const key = keyAt(config.data, CONFIG.feeRecipient);
  return key === SYSTEM_PROGRAM ? null : key;
}

/**
 * The transaction that pays a trade's input: compute budget, the program's own signature check, the one instruction that
 * holds the input under exactly the order you signed, then at most the payout account and the fee account it needs.
 * The paying wallet is the only signer. Returns the lamport cost, the record's rent included.
 */
export async function assertSolanaTradeTransaction(transaction: string, prepared: PreparedTrade, orderSignature: string, cap: bigint = DEFAULT_MAIN_CAP, rpc?: SolanaRpcLike): Promise<bigint> {
  const { intent, order } = prepared;
  const owner = address(intent.solanaOwner!);
  const mint = address(intent.tokenIn);
  const { message } = decodeWire(transaction);
  assertOwnerPays(message, owner);
  if (message.header.numSignerAccounts !== 1) fail("signers", "The Solana trade must need only your wallet's signature.");
  if (message.addressTableLookups.length > 2) fail("addressTableLookups", "The Solana trade uses too many lookup tables.");
  const accounts = await resolveAccounts(message, rpc);
  const instructions = message.instructions.map((ix) => ({
    program: message.staticAccounts[ix.programAddressIndex],
    accounts: (ix.accountIndices ?? []).map((i) => accounts[i] ?? fail("instruction", "A Solana instruction names an account that does not exist.")),
    data: ix.data ?? new Uint8Array(),
  }));
  const funded: Funded[] = [RECORD.size];
  const created = new Set<"payout" | "fee">();
  let tokenProgram: Address | undefined;
  for (const [i, ix] of instructions.entries()) {
    if (ix.program === COMPUTE_BUDGET_PROGRAM) {
      if (tokenProgram) fail("instruction", "The Solana trade sets its compute budget late.");
      assertComputeBudget(ix.accounts, ix.data);
    } else if (ix.program === ED25519_PROGRAM) {
      if (tokenProgram || ix.accounts.length > 0 || instructions[i + 1]?.program !== PROGRAM) fail("quote", "The Solana trade's signature check must sit right before its payment.");
    } else if (ix.program === PROGRAM) {
      if (tokenProgram || instructions[i - 1]?.program !== ED25519_PROGRAM) fail("instruction", "The Solana trade must pay its input once, right after its signature check.");
      tokenProgram = await assertInput(ix.accounts, ix.data, owner, mint, prepared.tradeId, order, orderSignature);
    } else if (ix.program === ASSOCIATED_TOKEN_PROGRAM) {
      if (!tokenProgram) fail("instruction", "The Solana trade creates an account before its payment.");
      const kind = await createdAccount(ix.accounts, ix.data, owner, mint, tokenProgram!, order, rpc);
      if (!kind || created.has(kind)) return fail("program", "The Solana trade creates an account other than the payout's or the fee's.");
      created.add(kind);
      funded.push({ tokenProgram: ix.accounts[5]! });
    } else {
      fail("program", `The Solana trade calls an unexpected program ${ix.program}.`);
    }
  }
  if (!tokenProgram) fail("instruction", "The Solana trade does not pay its input.");
  return costOf(message, funded, cap, await readRent(rpc));
}

async function createdAccount(accounts: readonly Address[], data: ReadonlyUint8Array, payer: Address, mint: Address, tokenProgram: Address, order: TradeOrder, rpc: SolanaRpcLike | undefined): Promise<"payout" | "fee" | null> {
  const [paidBy, account, holder, accountMint, system, program] = accounts;
  if (data.length !== 1 || data[0] !== 1 || accounts.length !== 6 || paidBy !== payer || system !== SYSTEM_PROGRAM || !holder || !accountMint || !program || !TOKEN_PROGRAMS.has(program)) return null;
  if (account !== (await associatedTokenAccount(holder, program, accountMint))) return null;
  const named = (key: Address, name: string) => solanaKeyName(key).toLowerCase() === name.toLowerCase();
  if (order.dstChain === String(SOLANA_CHAIN_ID) && named(holder, order.payout.recipient) && named(accountMint, order.payout.token)) return "payout";
  if (accountMint !== mint || program !== tokenProgram) return null;
  return holder === (await feeRecipient(rpc)) ? "fee" : null;
}

async function assertInput(accounts: readonly Address[], data: ReadonlyUint8Array, owner: Address, mint: Address, tradeId: string, order: TradeOrder, orderSignature: string): Promise<Address> {
  if (!bytesEqual(data.subarray(0, DISCRIMINATOR_BYTES), OPEN.discriminator)) fail("instruction", "The Solana trade calls another Aqua0 instruction than its payment.");
  if (accounts.length !== OPEN.accounts.length) fail("instruction", "The Solana trade has the wrong number of accounts.");
  const at = (name: string) => accounts[OPEN.accounts.indexOf(name)]!;
  const { vault, tokenAccount } = await solanaVaultAccounts(mint);
  const tokenProgram = at("token_program");
  if (at("payer") !== owner) fail("owner", "The Solana trade is not paid from your wallet.");
  if (at("mint") !== mint) fail("tokenIn", "The Solana trade takes another token.");
  if (at("config") !== SOLANA_ADDRESSES.config || at("vault") !== vault || at("vault_token_account") !== tokenAccount) fail("vault", "The Solana trade does not pay into the asset vault of its token.");
  if (!TOKEN_PROGRAMS.has(tokenProgram)) fail("tokenProgram", "The Solana trade names an unknown token program.");
  if (at("party") !== (await associatedTokenAccount(owner, tokenProgram, mint))) fail("userTokenAccount", "The Solana trade draws from an account your wallet does not own.");
  if (at("record") !== (await tradeRecordAddress(mint, tradeId))) fail("record", "The Solana trade is recorded under another trade.");
  if (at("instructions") !== INSTRUCTIONS_SYSVAR || at("system_program") !== SYSTEM_PROGRAM || at("paying") !== PROGRAM || at("program") !== PROGRAM || at("event_authority") !== (await programPda([SOLANA_SEEDS.eventAuthority]))) {
    fail("instruction", "The Solana trade does not use the program's own accounts.");
  }

  let offset = DISCRIMINATOR_BYTES;
  const take = (n: number) => {
    if (offset + n > data.length) fail("instruction", "The Solana trade data is too short.");
    offset += n;
    return data.subarray(offset - n, offset);
  };
  const same = (field: string, got: ReadonlyUint8Array, want: ArrayLike<number>) => {
    if (!bytesEqual(got, want)) fail(field, "The Solana trade carries another order than the one you signed.");
  };
  const u64 = (field: string, want: string) => {
    if (getU64Decoder().decode(take(8)) !== BigInt(want)) fail(field, "The Solana trade carries another order than the one you signed.");
  };
  const { payout } = order;
  same("tradeId", take(32), hexBytes(tradeId, 32, "tradeId"));
  same("hashlock", take(32), hexBytes(order.hashlock, 32, "hashlock"));
  same("side", take(1), [TRADER_SIDE]);
  u64("amount", order.amount);
  u64("claimBy", order.claimBy);
  u64("refundAfter", order.refundAfter);
  // The time the program's own signature check runs out. It cannot change what is paid.
  take(8);
  const legs = getU32At(take(4), 0);
  if (legs === 0 || legs > MAX_LEGS) fail("legs", "The Solana trade names no liquidity, or too much.");
  take(legs * LEG_BYTES);
  same("order", take(1), [1]);
  same("trader", take(20), hexBytes(order.trader, 20, "trader"));
  same("strategyId", take(32), word(order.strategyId));
  u64("dstChain", order.dstChain);
  same("recipient", take(20), hexBytes(payout.recipient, 20, "recipient"));
  same("tokenOut", take(20), hexBytes(payout.token, 20, "tokenOut"));
  same("minAmount", take(32), word(payout.minAmount));
  u64("payout.claimBy", payout.claimBy);
  u64("payout.refundAfter", payout.refundAfter);
  same("orderSignature", take(65), hexBytes(orderSignature, 65, "orderSignature"));
  same("instruction", take(1), [0]);
  if (offset !== data.length) fail("instruction", "The Solana trade carries extra data.");
  return tokenProgram;
}

/** Everything a refund on Solana needs, read from the chain. */
interface RefundAccounts {
  vault: Address;
  tokenAccount: Address;
  tokenProgram: Address;
  ledger: Address;
  record: Address;
  party: Address;
}

const REFUND_RPC = "A refund on Solana is read and sent through your own RPC.";

/** Reads a trade's record and refuses unless its input is still there, is this wallet's, and the refund time passed. */
export async function readTradeRefund(owner: string, mint: string, tradeId: string, rpc: SolanaRpcLike | undefined): Promise<RefundAccounts> {
  const { vault, tokenAccount } = await solanaVaultAccounts(mint);
  const record = await tradeRecordAddress(mint, tradeId);
  const [clock, vaultAccount, recordAccount] = await readAccounts(rpc, [CLOCK, vault, record], REFUND_RPC);
  if (!recordAccount) throw new RefundNotAvailableError(tradeId, "not-found");
  const d = recordAccount.data;
  const v = vaultAccount?.data;
  if (recordAccount.owner !== PROGRAM || d.length < RECORD.size || !bytesEqual(d.subarray(0, 8), RECORD.discriminator) || d[RECORD.kind] !== RECORD_KIND || d[RECORD.side] !== TRADER_SIDE) {
    fail("record", "The trade's record is not one that holds a trader's input.");
  }
  if (keyAt(d, RECORD.vault) !== vault || !bytesEqual(d.subarray(RECORD.id, RECORD.id + 32), hexBytes(tradeId, 32, "tradeId"))) fail("record", "The record is another trade's.");
  if (!v || vaultAccount.owner !== PROGRAM || v.length < VAULT.size || !bytesEqual(v.subarray(0, 8), VAULT.discriminator) || keyAt(v, VAULT.mint) !== mint || keyAt(v, VAULT.tokenAccount) !== tokenAccount) {
    return fail("vault", "The token's asset vault cannot be read.");
  }
  if (d[RECORD.state] !== RECORD.open) throw new RefundNotAvailableError(tradeId, "settled");
  const tokenProgram = keyAt(v, VAULT.tokenProgram);
  const party = keyAt(d, RECORD.party);
  if (!TOKEN_PROGRAMS.has(tokenProgram)) fail("tokenProgram", "The asset vault names an unknown token program.");
  if (party !== (await associatedTokenAccount(address(owner), tokenProgram, address(mint)))) fail("owner", "The refund would go to another wallet.");
  const refundAfter = getI64Decoder().decode(d, RECORD.refundAfter);
  const chainTime = clock ? getI64Decoder().decode(clock.data, CLOCK_UNIX_TIME) : 0n;
  if (chainTime < refundAfter) throw new RefundNotAvailableError(tradeId, "too-early", Number(refundAfter));
  return { vault, tokenAccount, tokenProgram, ledger: keyAt(v, VAULT.ledger), record, party };
}

/** The refund's two instructions: the owner's token account again in case it was closed, then the refund. */
async function refundInstructions(owner: Address, mint: Address, a: RefundAccounts): Promise<Instruction[]> {
  const byName: Record<string, Address> = {
    vault: a.vault,
    mint,
    ledger: a.ledger,
    record: a.record,
    vault_token_account: a.tokenAccount,
    party: a.party,
    token_program: a.tokenProgram,
    paying: PROGRAM,
    paying_rent_to: PROGRAM,
    event_authority: await programPda([SOLANA_SEEDS.eventAuthority]),
    program: PROGRAM,
  };
  const readonly = (key: Address) => ({ address: key, role: AccountRole.READONLY });
  return [
    {
      programAddress: ASSOCIATED_TOKEN_PROGRAM,
      accounts: [{ address: owner, role: AccountRole.WRITABLE_SIGNER }, { address: a.party, role: AccountRole.WRITABLE }, readonly(owner), readonly(mint), readonly(SYSTEM_PROGRAM), readonly(a.tokenProgram)],
      data: new Uint8Array([1]),
    },
    {
      programAddress: PROGRAM,
      accounts: SETTLE.accounts.map((name) => ({ address: byName[name]!, role: SETTLE.writable!.includes(name) ? AccountRole.WRITABLE : AccountRole.READONLY })),
      // No secret, no legs, and a real refund.
      data: new Uint8Array([...SETTLE.discriminator, 0, 0, 0, 0, 0, 0]),
    },
  ];
}

/** Builds the refund as an unsigned base64 transaction, paid by the owner. */
export async function buildSolanaRefund(owner: string, mint: string, tradeId: string, rpc: SolanaRpcLike | undefined): Promise<string> {
  const accounts = await readTradeRefund(owner, mint, tradeId, rpc);
  if (!rpc?.getLatestBlockhash) throw new MissingSolanaRpcError(REFUND_RPC);
  const { value } = await rpc.getLatestBlockhash().send();
  const instructions = await refundInstructions(address(owner), address(mint), accounts);
  return getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(address(owner), m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(value as never, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      ),
    ),
  );
}

/** Checks a refund transaction instruction by instruction against the one built from the chain. */
export async function assertSolanaRefund(transaction: string, owner: string, mint: string, tradeId: string, cap: bigint, rpc: SolanaRpcLike | undefined, rent: Rent): Promise<bigint> {
  const { message } = decodeWire(transaction);
  assertOwnerPays(message, address(owner));
  if (message.header.numSignerAccounts !== 1 || message.addressTableLookups.length > 0) fail("signers", "The refund must need only your wallet, and no lookup table.");
  const found = await readTradeRefund(owner, mint, tradeId, rpc);
  const expected = await refundInstructions(address(owner), address(mint), found);
  const same =
    message.instructions.length === expected.length &&
    expected.every((want, i) => {
      const got = message.instructions[i]!;
      const accounts = (got.accountIndices ?? []).map((n) => message.staticAccounts[n]);
      return message.staticAccounts[got.programAddressIndex] === want.programAddress && accounts.length === want.accounts!.length && accounts.every((a, n) => a === want.accounts![n]!.address) && bytesEqual(got.data ?? [], want.data!);
    });
  if (!same) fail("instruction", "The refund transaction is not the refund of this trade.");
  return costOf(message, [{ tokenProgram: found.tokenProgram }], cap, rent);
}
