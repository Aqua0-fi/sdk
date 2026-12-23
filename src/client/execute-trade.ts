import {
  Aqua0ApiError,
  InvalidApiResponseError,
  isAqua0ApiError,
  MissingSignerError,
  NetworkError,
  PartialExecutionError,
  PreparedExpiredError,
  SafeTradeNotAllowedError,
  SignerMismatchError,
  TradeOutcomeUnknownError,
  TypedDataNotSupportedError,
  WrongChainError,
} from "../errors.js";
import { isSolanaChain } from "../chains.js";
import type { EvmReader } from "../context.js";
import type { EvmSigner, SolanaSigner } from "../signers.js";
import type { ExecutionResult, PreparedTrade, Trade } from "../types.js";
import { checkTradeSignature, isSafeAccount, tradeTypedData } from "../verify/trade.js";
import { executeEvm } from "./execute-evm.js";
import type { Aqua0Client } from "./index.js";
import { wait } from "./wait.js";

interface Options {
  evm?: EvmSigner;
  solana?: SolanaSigner;
  signal?: AbortSignal;
  pollIntervalMs: number;
}

/** Signs a checked trade and starts it: the approval if one is needed, the signatures, and the Solana payment. */
export async function executeTrade(prepared: PreparedTrade, client: Aqua0Client, reader: EvmReader | undefined, options: Options): Promise<ExecutionResult> {
  const { evm, solana, signal } = options;
  const { intent, tradeId } = prepared;
  const fromSolana = isSolanaChain(intent.srcChainId);
  if (!evm || evm.kind !== "evm") throw new MissingSignerError("evm");
  const account = await evm.getAddress();
  if (evm.isSafe) throw new SafeTradeNotAllowedError(account);
  if (account.toLowerCase() !== intent.trader.toLowerCase()) throw new SignerMismatchError(intent.trader, account);
  if (!evm.signTypedData) throw new TypedDataNotSupportedError();
  if (fromSolana) {
    if (!solana || solana.kind !== "solana") throw new MissingSignerError("solana");
    if (solana.address !== intent.solanaOwner) throw new SignerMismatchError(intent.solanaOwner!, solana.address);
  }

  let steps: ExecutionResult["steps"] = [];
  if (prepared.approval) {
    ({ steps } = await executeEvm({ chainId: intent.srcChainId, sender: intent.trader as `0x${string}`, steps: [prepared.approval] }, evm, signal));
  }
  const stop = (error: unknown): never => {
    if (steps.length === 0) throw error;
    throw new PartialExecutionError("The approval landed, but the swap was not started. The approval stays in place. Prepare the swap again.", 1, steps, { cause: error });
  };

  const typed = tradeTypedData(prepared);
  const signatures: { permitSignature?: `0x${string}`; orderSignature?: `0x${string}` } = {};
  try {
    if (typed.permit) {
      const chainId = await evm.getChainId(intent.srcChainId);
      if (chainId !== intent.srcChainId) throw new WrongChainError(intent.srcChainId, chainId);
      signatures.permitSignature = await checkTradeSignature(typed.permit, await evm.signTypedData(typed.permit), intent.trader, "permitSignature", intent.srcChainId, reader);
    }
    // The Solana program takes only a plain key's signature, so no contract wallet is asked there.
    if (typed.order) signatures.orderSignature = await checkTradeSignature(typed.order, await evm.signTypedData(typed.order), intent.trader, "orderSignature", fromSolana ? undefined : intent.srcChainId, reader);
    if (Date.now() >= Date.parse(prepared.expiresAt)) throw new PreparedExpiredError(tradeId, prepared.expiresAt);
  } catch (error) {
    return stop(error);
  }
  const context = { client, tradeId, expiresAt: prepared.expiresAt, options };
  let trade: Trade;
  try {
    trade = await startOnce(context, () => client.advanced.submitTradeSignatures(tradeId, signatures, signal), () => true);
  } catch (error) {
    return error instanceof TradeOutcomeUnknownError ? Promise.reject(error) : stop(error);
  }
  if (!fromSolana) return { kind: "trade", status: "started", steps, trade };

  const step = await client.advanced.prepareTradePayment(prepared, signatures.orderSignature!, signal);
  const { signSolanaStep, solanaTransactionId } = await import("./execute-solana.js");
  const signed = await signSolanaStep(step, intent.solanaOwner!, solana!);
  if (Date.now() >= Date.parse(step.expiresAt)) throw new PreparedExpiredError(tradeId, step.expiresAt);
  trade = await startOnce({ ...context, expiresAt: step.expiresAt }, () => client.advanced.submitTradePayment(tradeId, signed, signal), (t) => t.status !== "signing");
  return { kind: "trade", status: "started", steps: [{ index: 0, id: solanaTransactionId(signed) }], trade };
}

/**
 * One submit. When the answer is lost the trade is read instead of sending again. Only a read that shows the API never
 * took it leads to another submit, of the same signed bytes, so a trade can never start twice.
 */
async function startOnce(
  context: { client: Aqua0Client; tradeId: string; expiresAt: string; options: Options },
  submit: () => Promise<Trade>,
  started: (trade: Trade) => boolean,
): Promise<Trade> {
  const { client, tradeId, expiresAt, options } = context;
  for (;;) {
    let lost: unknown;
    try {
      return await submit();
    } catch (error) {
      if (isAqua0ApiError(error, "CROSSCHAIN_TRADE_EXPIRED")) throw new PreparedExpiredError(tradeId, expiresAt);
      const taken = isAqua0ApiError(error, "CROSSCHAIN_TRADE_SIGNED");
      const unanswered = error instanceof NetworkError || error instanceof InvalidApiResponseError || (error instanceof Aqua0ApiError && [502, 503, 504].includes(error.status));
      if (!taken && !unanswered) throw error;
      lost = error;
    }
    await wait(options.pollIntervalMs, options.signal);
    try {
      const trade = await client.swapStatus({ tradeId }, options.signal);
      if (started(trade)) return trade;
    } catch (error) {
      if (!isAqua0ApiError(error, "CROSSCHAIN_TRADE_NOT_FOUND")) throw new TradeOutcomeUnknownError(tradeId, { cause: error });
    }
    if (Date.now() >= Date.parse(expiresAt)) throw new TradeOutcomeUnknownError(tradeId, { cause: lost });
  }
}

/** How long after its refund time an automatic refund may take before waiting ends. */
const LATE_REFUND_SECONDS = 15 * 60;
/** One status read, retries included, ends after this long, so an API that is down cannot hold the wait past the refund time. */
const READ_LIMIT_MS = 60_000;
/** Reads that may fail in a row while a swap runs. */
const FAILED_READS = 10;

/** Reads a started swap until it is paid, refunded or expired, or its refund is late. */
export async function waitForPayout(started: ExecutionResult, refundAfter: number, client: Aqua0Client, options: { signal?: AbortSignal; pollIntervalMs: number; onStatus?: (trade: Trade) => void }): Promise<ExecutionResult> {
  let trade = started.trade!;
  let failed = 0;
  for (;;) {
    if (failed === 0) options.onStatus?.(trade);
    if (trade.status === "paid") return { ...started, status: "completed", trade };
    if (trade.status === "refunded" || trade.status === "expired") return { ...started, status: trade.status, trade };
    if (Date.now() / 1000 > refundAfter + LATE_REFUND_SECONDS) return { ...started, trade };
    await wait(options.pollIntervalMs, options.signal);
    try {
      const limit = AbortSignal.timeout(READ_LIMIT_MS);
      trade = await client.swapStatus({ tradeId: trade.tradeId }, options.signal ? AbortSignal.any([options.signal, limit]) : limit);
      failed = 0;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      // It is running, so failed reads must not look like a failed swap.
      if (++failed === FAILED_READS) throw new TradeOutcomeUnknownError(trade.tradeId, { cause: error });
    }
  }
}

/** True when the paying account is a Safe, asked before a trade is prepared for it. */
export async function refuseSafe(chainId: number, trader: string, reader: EvmReader): Promise<void> {
  if (await isSafeAccount(chainId, trader, reader)) throw new SafeTradeNotAllowedError(trader);
}
