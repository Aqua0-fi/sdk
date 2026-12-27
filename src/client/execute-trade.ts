import { isPast } from "../expiry.js";
import {
  AbortedError,
  isAqua0ApiError,
  MissingSignerError,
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
import type { Report } from "./progress.js";
import type { Aqua0Client } from "./index.js";
import { follow, submitOnce } from "./submit.js";

interface Options {
  evm?: EvmSigner;
  solana?: SolanaSigner;
  signal?: AbortSignal;
  pollIntervalMs: number;
  report: Report;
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
    ({ steps } = await executeEvm({ chainId: intent.srcChainId, sender: intent.trader as `0x${string}`, steps: [prepared.approval] }, evm, options.report, signal));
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
      options.report({ kind: "signing", chainId, description: "Sign the payment" });
      signatures.permitSignature = await checkTradeSignature(typed.permit, await evm.signTypedData(typed.permit), intent.trader, "permitSignature", intent.srcChainId, reader);
    }
    // The Solana program takes only a plain key's signature, so no contract wallet is asked there.
    if (typed.order) {
      options.report({ kind: "signing", chainId: intent.srcChainId, description: "Sign the order" });
      signatures.orderSignature = await checkTradeSignature(typed.order, await evm.signTypedData(typed.order), intent.trader, "orderSignature", fromSolana ? undefined : intent.srcChainId, reader);
    }
    if (isPast(prepared.expiresAt)) throw new PreparedExpiredError(tradeId, prepared.expiresAt);
  } catch (error) {
    return stop(error);
  }
  const context = { client, tradeId, expiresAt: prepared.expiresAt, options };
  let trade: Trade;
  try {
    trade = await startOnce(context, () => client.advanced.submitTradeSignatures(tradeId, signatures, signal), () => true);
  } catch (error) {
    // The signatures may have arrived, so neither of these says that the swap was not started.
    if (error instanceof TradeOutcomeUnknownError || error instanceof AbortedError) throw error;
    return stop(error);
  }
  if (!fromSolana) return { kind: "trade", status: "started", steps, trade };

  const step = await client.advanced.prepareTradePayment(prepared, signatures.orderSignature!, signal);
  const { signSolanaStep, solanaTransactionId } = await import("./execute-solana.js");
  options.report({ kind: "signing", chainId: intent.srcChainId, description: "Pay for the swap" });
  const signed = await signSolanaStep(step, intent.solanaOwner!, solana!);
  if (isPast(step.expiresAt)) throw new PreparedExpiredError(tradeId, step.expiresAt);
  trade = await startOnce({ ...context, expiresAt: step.expiresAt }, () => client.advanced.submitTradePayment(tradeId, signed, signal), (t) => t.status !== "signing");
  const paid = { chainId: intent.srcChainId, index: 0, id: solanaTransactionId(signed) };
  options.report({ kind: "sent", ...paid });
  return { kind: "trade", status: "started", steps: [paid], trade };
}

/** One submit of a trade's signatures or payment. */
function startOnce(
  context: { client: Aqua0Client; tradeId: string; expiresAt: string; options: Options },
  submit: () => Promise<Trade>,
  started: (trade: Trade) => boolean,
): Promise<Trade> {
  const { client, tradeId, expiresAt, options } = context;
  return submitOnce({
    submit,
    read: () => client.swapStatus({ tradeId }, options.signal),
    started,
    notFound: "CROSSCHAIN_TRADE_NOT_FOUND",
    refused: (error) => (isAqua0ApiError(error, "CROSSCHAIN_TRADE_EXPIRED") ? new PreparedExpiredError(tradeId, expiresAt) : isAqua0ApiError(error, "CROSSCHAIN_TRADE_SIGNED") ? "taken" : undefined),
    unknown: (cause) => new TradeOutcomeUnknownError(tradeId, { cause }),
    expiresAt,
    signal: options.signal,
    pollIntervalMs: options.pollIntervalMs,
  });
}

/** How long after its refund time an automatic refund may take before waiting ends. */
const LATE_REFUND_SECONDS = 15 * 60;
const ENDED = new Set<Trade["status"]>(["paid", "refunded", "expired"]);

/** Reads a started swap until it is paid, refunded or expired, or its refund is late. */
export async function waitForPayout(started: ExecutionResult, refundAfter: number, client: Aqua0Client, options: { signal?: AbortSignal; pollIntervalMs: number; report: Report }): Promise<ExecutionResult> {
  const trade = await follow(started.trade!, {
    read: (signal) => client.swapStatus({ tradeId: started.trade!.tradeId }, signal),
    done: (t) => ENDED.has(t.status) || Date.now() / 1000 > refundAfter + LATE_REFUND_SECONDS,
    unknown: (cause) => new TradeOutcomeUnknownError(started.trade!.tradeId, { cause }),
    onStatus: (t) => options.report({ kind: "trade", trade: t }),
    signal: options.signal,
    pollIntervalMs: options.pollIntervalMs,
  });
  const { status } = trade;
  return { ...started, ...(status === "paid" ? { status: "completed" } : status === "refunded" || status === "expired" ? { status } : {}), trade };
}

/** True when the paying account is a Safe, asked before a trade is prepared for it. */
export async function refuseSafe(chainId: number, trader: string, reader: EvmReader): Promise<void> {
  if (await isSafeAccount(chainId, trader, reader)) throw new SafeTradeNotAllowedError(trader);
}
