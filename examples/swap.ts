// Quotes a swap on one chain, sets its own limit, swaps, and says what each main error means.
//
// Run on Base:   EVM_PRIVATE_KEY=0x... RPC_8453=https://... bun examples/swap.ts
// Run on Solana: CHAIN_ID=1151111081099710 SOLANA_SECRET_KEY='[...]' SOLANA_RPC=https://... bun examples/swap.ts
// It prints the plan and sends nothing. Add DRY_RUN=0 to swap.
import { parseUnits } from "viem";
import { ExecutionError, isAqua0ApiError, NetworkError, NoSwapRouteError, PartialExecutionError, PreparedExpiredError, PriceMovedError, SOLANA_CHAIN_ID, SolanaTransactionFailedError, TransactionReplacedError, TransactionRevertedError, VerificationError } from "../src/index.js";
import { aqua0, DRY_RUN, needEnv, show, token, walletEnv } from "./setup.js";

const CHAIN_ID = Number(process.env.CHAIN_ID ?? 8453);
const DEFAULTS =
  CHAIN_ID === SOLANA_CHAIN_ID
    ? ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv"] // USDC, MYRC
    : ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x0000006238e3C7797Ae71827da303560bae1B125"]; // USDC, BRS on Base
needEnv(...walletEnv(CHAIN_ID));
const sell = await token(CHAIN_ID, process.env.TOKEN_IN ?? DEFAULTS[0]!);
const buy = await token(CHAIN_ID, process.env.TOKEN_OUT ?? DEFAULTS[1]!);
const amountIn = parseUnits(process.env.AMOUNT_IN ?? "5", sell.decimals);
const SLIPPAGE_BPS = BigInt(process.env.SLIPPAGE_BPS ?? 50); // 0.5%
const pair = { srcChainId: CHAIN_ID, dstChainId: CHAIN_ID, tokenIn: sell.address, tokenOut: buy.address, amountIn };

try {
  // 1. Quote. Routes that can fill come first, best first. Nothing is signed or held.
  const quote = await aqua0.swapQuote(pair);
  const best = quote.kind === "instant" ? quote.data.routes[0] : undefined;
  if (best?.status !== "ok") {
    const reason = best?.error ?? (quote.kind === "instant" ? quote.data.refusal : undefined);
    console.log(`No market can fill this now. Try a smaller amount or another pair.${reason ? ` ${reason.code}: ${reason.message}` : ""}`);
    const waiting = quote.kind === "instant" ? quote.data.waiting : undefined;
    if (waiting?.status === "ok") console.log(`A swap that waits for liquidity from other chains pays ${show(waiting.amountOut, buy)} in about ${waiting.etaSeconds} seconds. To take it, prepare with allowWaiting: true.`);
    process.exit(1);
  }
  console.log(`${show(amountIn, sell)} buys ${show(best.amountOut, buy)} on ${best.route.venue}`);

  // 2. Set your own limit. This one is the quote less your slippage. If you have your own price source, set MIN_AMOUNT_OUT from it.
  const minAmountOut = process.env.MIN_AMOUNT_OUT ? parseUnits(process.env.MIN_AMOUNT_OUT, buy.decimals) : (BigInt(best.amountOut) * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  console.log(`You take no less than ${show(minAmountOut, buy)}`);

  // 3. Prepare and execute right away. A swap is good for a minute at most.
  const swap = await aqua0.prepareSwap({ ...pair, minAmountOut });
  for (const check of (await aqua0.verify(swap)).checks) console.log(`  ok: ${check}`);
  if (DRY_RUN) console.log("dry run, nothing sent");
  else {
    const result = await aqua0.execute(swap);
    console.log(`Swapped in ${result.steps.at(-1)?.id}`);
  }
} catch (error) {
  console.log(advice(error));
  process.exitCode = 1;
}

/** What went wrong, and what to do about it. */
function advice(error: unknown): string {
  if (error instanceof NoSwapRouteError) {
    const reasons = error.reasons.map((r) => `${r.code} ${r.message}`).join("\n  ");
    return `No market can fill this now.${error.shortOfLiquidity ? " A smaller amount may fill." : ""}${error.waiting?.status === "ok" ? " A swap that waits can fill it: prepare with allowWaiting: true." : ""}\n  ${reasons}`;
  }
  if (error instanceof PriceMovedError || isAqua0ApiError(error, "PRICE_MOVED")) return "The price moved past your limit. Quote again and set a new limit.";
  if (isAqua0ApiError(error, "BOUND_TOO_LOOSE")) return "Your limit is too far below the quote. Set a closer one, or raise slippageBps.";
  if (isAqua0ApiError(error, "PRICE_IMPACT_ABOVE_MAX")) return "The swap would move the price too much. Swap less, or raise maxPriceImpactBps if you accept it.";
  if (error instanceof PreparedExpiredError) return "Too much time passed since preparing. Prepare again and execute at once. Nothing was swapped.";
  if (error instanceof ExecutionError && error.outcomeUnknown) return `It may have been sent${error.sent ? ` as ${error.sent}` : ""}. Look at your wallet's activity before you swap again, so you never swap twice.`;
  if (error instanceof PartialExecutionError) return `The approval landed but the swap did not. Your tokens are still yours. Look at the cause, then prepare again.\n  ${String(error.cause)}`;
  if (error instanceof TransactionReplacedError) return `Your wallet cancelled the transaction or replaced it with ${error.replacedBy}, so nothing was swapped.`;
  if (error instanceof TransactionRevertedError) return `The swap reverted in ${error.hash}. Your tokens are still yours. Quote again.`;
  if (error instanceof SolanaTransactionFailedError) return `The swap ${error.status}, and your tokens are still yours. Quote again.\n  ${error.reason ?? ""}`;
  if (error instanceof VerificationError) return `What was prepared is not what you asked for, so nothing was signed. Do not retry blindly: ${error.message}`;
  if (error instanceof NetworkError) return `No answer from the API. Read swapStatus or your balance before you swap again.\n  ${error.message}`;
  if (isAqua0ApiError(error)) return `Refused with ${error.code}: ${error.message}`;
  throw error;
}
