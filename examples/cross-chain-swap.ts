// Pays on one chain and receives on another, follows the swap until it is paid, and claims the refund if it is not.
//
// Run: EVM_PRIVATE_KEY=0x... RPC_8453=https://... bun examples/cross-chain-swap.ts
// ROUTE is base-arbitrum (the default), base-solana or solana-base. Both Solana routes need SOLANA_SECRET_KEY and
// SOLANA_RPC too. It prints the plan and sends nothing. Add DRY_RUN=0 to swap.
// To claim a refund later: DRY_RUN=0 TRADE_ID=0x... and the same env vars.
import { parseUnits } from "viem";
import { type ExecutionResult, NoSwapRouteError, PriceMovedError, RefundNotAvailableError, SOLANA_CHAIN_ID, isAqua0ApiError, TradeOutcomeUnknownError } from "../src/index.js";
import { aqua0, DRY_RUN, needEnv, show, step, token, walletEnv } from "./setup.js";

const BASE = 8453;
const ARBITRUM = 42161;
const USDC_ON_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const MYRC_ON_SOLANA = "myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv";
const ROUTES = {
  "base-arbitrum": { srcChainId: BASE, dstChainId: ARBITRUM, tokenIn: USDC_ON_BASE, tokenOut: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", amount: "5" }, // USDC to USDT0
  "base-solana": { srcChainId: BASE, dstChainId: SOLANA_CHAIN_ID, tokenIn: USDC_ON_BASE, tokenOut: MYRC_ON_SOLANA, amount: "5" },
  // The Solana wallet pays and the EVM account signs the order, so this route needs both keys.
  "solana-base": { srcChainId: SOLANA_CHAIN_ID, dstChainId: BASE, tokenIn: MYRC_ON_SOLANA, tokenOut: USDC_ON_BASE, amount: "20" },
};
const name = (process.env.ROUTE ?? "base-arbitrum") as keyof typeof ROUTES;
const route = ROUTES[name];
if (!route) throw new Error(`ROUTE must be one of ${Object.keys(ROUTES).join(", ")}.`);
const { srcChainId, dstChainId } = route;
needEnv(...walletEnv(srcChainId), ...(srcChainId === SOLANA_CHAIN_ID ? ["EVM_PRIVATE_KEY", `RPC_${BASE}`] : []), ...(dstChainId === SOLANA_CHAIN_ID ? walletEnv(dstChainId) : []));

if (process.env.TRADE_ID) await refundLater(process.env.TRADE_ID);
else await swap();

async function swap(): Promise<void> {
  const [sell, buy] = [await token(srcChainId, route.tokenIn), await token(dstChainId, route.tokenOut)];
  const amountIn = parseUnits(process.env.AMOUNT_IN ?? route.amount, sell.decimals);
  const pair = { srcChainId, dstChainId, tokenIn: route.tokenIn, tokenOut: route.tokenOut, amountIn };

  // 1. Quote, then set your own limit. This one is the quote less 0.5%.
  const quote = await aqua0.swapQuote(pair);
  if (quote.kind !== "trade") throw new Error("Expected a cross-chain quote.");
  const { amountOut, etaSeconds, refundAfterSeconds } = quote.data;
  const minAmountOut = (BigInt(amountOut) * 9950n) / 10_000n;
  console.log(`${show(amountIn, sell)} pays ${show(amountOut, buy)} in about ${etaSeconds} s. You take no less than ${show(minAmountOut, buy)}`);
  console.log(`If it is not paid, a refund opens after ${refundAfterSeconds} s`);

  // 2. Prepare. Your input is held on the chain you pay on until the swap is paid or refunded.
  const prepared = await aqua0.prepareSwap({ ...pair, minAmountOut }).catch((error: unknown) => {
    if (error instanceof PriceMovedError) console.log("The price moved past your limit. Quote again.");
    else if (error instanceof NoSwapRouteError || isAqua0ApiError(error)) console.log(`Refused: ${error.message}`);
    else throw error;
  });
  if (prepared?.kind !== "trade") return;
  for (const check of (await aqua0.verify(prepared)).checks) console.log(`  ok: ${check}`);
  if (DRY_RUN) return console.log("dry run, nothing sent");

  // 3. Execute, and print each status until it ends. Keep the trade id, or `prepared` as JSON, until then.
  console.log(`Trade id ${prepared.tradeId}`);
  let result: ExecutionResult;
  try {
    result = await aqua0.execute(prepared, { onStatus: (s) => console.log(`  ${new Date().toISOString()} ${s.kind === "trade" ? s.trade.status : s.kind}`) });
  } catch (error) {
    // It may be running. Read its status before you swap again, so you never pay twice.
    if (error instanceof TradeOutcomeUnknownError) return console.log(`The outcome could not be read. Look up ${error.tradeId} with swapStatus before you swap again.`);
    throw error;
  }

  // 4. A refund is a normal end, not an error, so always read the status.
  if (result.status === "completed") console.log(`Paid ${show(prepared.amountOut, buy)}`);
  if (result.status === "refunded") console.log("It could not be paid, and your input was returned");
  if (result.status === "expired") console.log("It never started, and your input was not taken");
  if (result.status === "started") await refund({ prepared }); // The automatic refund is late, so claim it yourself.
}

/** Reads where an earlier swap stands, and claims its refund if its input is still held. */
async function refundLater(tradeId: string): Promise<void> {
  try {
    const { status } = await aqua0.swapStatus({ tradeId });
    console.log(`Swap ${tradeId} is ${status}`);
    // An expired swap never took your input, so it has nothing to refund either.
    if (status !== "paid" && status !== "refunded" && status !== "expired") await refund({ tradeId });
  } catch (error) {
    if (!isAqua0ApiError(error, "CROSSCHAIN_TRADE_NOT_FOUND")) throw error;
    console.log("No swap has this trade id");
  }
}

/** Claims a refund. With `prepared` it needs only your RPC. With a trade id it asks the API for the order. */
async function refund(of: Parameters<typeof aqua0.prepareRefund>[0]): Promise<void> {
  try {
    await step("Claim the refund", () => aqua0.prepareRefund(of));
  } catch (error) {
    if (!(error instanceof RefundNotAvailableError)) throw error;
    if (error.reason === "too-early") console.log(`Too early. The refund opens at ${new Date(error.refundAfter! * 1000).toISOString()}`);
    if (error.reason === "settled") console.log("Nothing to refund. The swap was paid or refunded already");
    if (error.reason === "not-found") console.log("Nothing to refund. The chain holds none of your tokens for this swap");
  }
}
