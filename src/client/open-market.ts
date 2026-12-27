// Opening markets, and waiting until a new asset vault is listed.
import { isPast } from "../expiry.js";
import { Aqua0ApiError, ExecutionError, InvalidApiResponseError, isAqua0ApiError, MarketNotOpenedError, NetworkError, PartialExecutionError, PreparedExpiredError, VerificationError } from "../errors.js";
import type { EvmSigner, SolanaSigner } from "../signers.js";
import type { CreateVaultIntent, EvmOpenMarketIntent, ExecutedStep, ExecutionResult, Hex, OpenMarketQuote, PreparedRequest, PreparedSolana } from "../types.js";
import type { Aqua0Client } from "./index.js";
import type { Report } from "./progress.js";
import { wait } from "./wait.js";

const OPEN = "/api/vaults/markets/open";
const CREATE = "/api/vaults/create";
/** How long an open or creation whose answer was lost is looked for. */
const LOST_ANSWER_WAIT_MS = 120_000;
const LATER_ROUND_WAIT_MS = 60_000;
/** A pool, its tick arrays, its lookup table and its strategy take four rounds. */
const MAX_SOLANA_ROUNDS = 8;

export const marketQuery = (intent: EvmOpenMarketIntent) => ({
  chainId: intent.chainId,
  venue: intent.venue,
  tokenA: intent.pair[0],
  tokenB: intent.pair[1],
  fee: intent.fee,
  ...(intent.range ?? {}),
  ...(intent.launchPriceUsd === undefined ? {} : { launchPriceUsd: intent.launchPriceUsd }),
});

const lostAnswer = (error: unknown) => error instanceof NetworkError || (error instanceof Aqua0ApiError && [502, 503, 504].includes(error.status));

interface Options {
  signal?: AbortSignal;
  pollIntervalMs: number;
  report: Report;
}

/** Pays the network fee, then has Aqua0 open the market. */
export async function executeOpenMarket(prepared: PreparedRequest, intent: EvmOpenMarketIntent, client: Aqua0Client, signer: () => Promise<EvmSigner | undefined>, options: Options): Promise<ExecutionResult> {
  const { strategyId } = prepared;
  const steps: ExecutionResult["steps"] = [];
  const done = (created: boolean): ExecutionResult => ({ kind: "request", status: "completed", steps, market: { strategyId, created } });
  if (prepared.open) return done(false);
  const payments = [...(prepared.payments ?? [])];
  if (prepared.payment) {
    const { to, value } = prepared.payment;
    if (prepared.expiresAt !== undefined && isPast(prepared.expiresAt)) throw new PreparedExpiredError("payment", prepared.expiresAt);
    const { executeEvm } = await import("./execute-evm.js");
    const call = { to, data: "0x" as Hex, value, description: "Pay the network fee" };
    try {
      const paid = await executeEvm({ chainId: prepared.chainId, sender: intent.owner as Hex, steps: [call] }, await signer(), options.report, options.signal);
      steps.push(...paid.steps);
      payments.push(paid.steps[0]!.id as Hex);
    } catch (error) {
      if (error instanceof ExecutionError && error.outcomeUnknown) throw new MarketNotOpenedError(strategyId, error.sent ? [...payments, error.sent as Hex] : payments, { cause: error });
      throw error;
    }
  }
  const body = { ...marketQuery(intent), payer: intent.owner, ...(payments.length > 0 ? { payments } : {}) };
  options.report({ kind: "waiting", chainId: intent.chainId, description: "Opening the market" });
  try {
    const { data } = await client.raw.post<{ strategyId?: string; created?: boolean }>(OPEN, body, "submit", options.signal);
    if (data.strategyId !== strategyId) throw new InvalidApiResponseError(OPEN, `it names market ${data.strategyId}, not ${strategyId}`);
    return done(data.created === true);
  } catch (error) {
    // The open may still have gone through, so its state decides. Every way out keeps the payments.
    if (lostAnswer(error) && (await opensInTime(intent, client, options))) return done(true);
    throw new MarketNotOpenedError(strategyId, payments, { cause: error });
  }
}

async function opensInTime(intent: EvmOpenMarketIntent, client: Aqua0Client, options: Options): Promise<boolean> {
  const limit = AbortSignal.any([AbortSignal.timeout(LOST_ANSWER_WAIT_MS), ...(options.signal ? [options.signal] : [])]);
  try {
    for (;;) {
      await wait(options.pollIntervalMs, limit);
      if ((await client.raw.get<OpenMarketQuote>("/api/vaults/markets/open-quote", marketQuery(intent), limit)).data.open) return true;
    }
  } catch {
    return false;
  }
}

/** Numbers a round's transactions after the ones before it. */
const from = (before: number, report: Report): Report => (s) => report(s.kind === "sent" || s.kind === "landed" ? { ...s, index: before + s.index } : s);

/** Signs each round of an open and asks for the next one, until the market is set up. All rounds share one lamport cap. */
export async function executeSolanaOpen(
  first: PreparedSolana,
  signer: SolanaSigner | undefined,
  client: Aqua0Client,
  rounds: { next: () => Promise<PreparedSolana>; /** Checks a round against what is left of the cap, and returns its cost. */ check: (round: PreparedSolana, spent: bigint) => Promise<bigint> },
  options: Options,
): Promise<ExecutionResult> {
  const { executeSolana } = await import("./execute-solana.js");
  const strategyId = first.market!.strategyId;
  const completed: ExecutedStep[] = [];
  let spent = 0n;
  let created = false;
  try {
    for (let i = 0; i < MAX_SOLANA_ROUNDS; i++) {
      if (i > 0) options.report({ kind: "waiting", chainId: first.chainId, description: "Preparing the next step" });
      const round = i === 0 ? first : await laterRound(rounds.next, options);
      if (round.steps.length > 0) {
        spent += await rounds.check(round, spent);
        const { steps } = await executeSolana(round, signer, client, { ...options, report: from(completed.length, options.report) });
        for (const s of steps) completed.push({ ...s, index: completed.length });
        created ||= round.steps.some((s) => s.setupStep === "strategy");
      }
      if (!round.market!.more) return { kind: "solana", status: "completed", steps: completed, market: { strategyId, created } };
    }
  } catch (error) {
    if (error instanceof ExecutionError) for (const s of error.completed) completed.push({ ...s, index: completed.length });
    if (error instanceof ExecutionError && error.outcomeUnknown) {
      throw new ExecutionError(`Market ${strategyId} may be only partly set up. ${error.message}`, completed.length, completed, { cause: error, sent: error.sent, outcomeUnknown: true });
    }
    if (completed.length === 0) throw error;
    throw new PartialExecutionError(`Market ${strategyId} is only partly set up. ${RESUME}`, completed.length, completed, { cause: error });
  }
  throw new PartialExecutionError(`Market ${strategyId} still needs more setup. ${RESUME}`, completed.length, completed);
}

/**
 * The next round. You saw the start price of a new pool in the first round, so a later one never creates a pool. The API
 * may still ask for it while it has not seen the first round land, so it is asked again for a while.
 */
async function laterRound(next: () => Promise<PreparedSolana>, options: Options): Promise<PreparedSolana> {
  const until = Date.now() + LATER_ROUND_WAIT_MS;
  for (;;) {
    const round = await next();
    if (round.market!.startSqrtPrice === undefined) return round;
    if (Date.now() >= until) throw new VerificationError("pool", "The API still asks to create the pool, which the first round did or which was there before.");
    await wait(options.pollIntervalMs, options.signal);
  }
}

const RESUME = "Prepare it again to go on from there. What is already set up is not paid twice.";

/** Asks the API to list the vault that `sent` created, until it does. `sentAs` names that transaction as the API knows it. */
export async function waitForVault(intent: CreateVaultIntent, sent: ExecutionResult, sentAs: { txHash: string } | { owner: string; requestId: string }, client: Aqua0Client, options: Options): Promise<ExecutionResult> {
  const { chainId, asset } = intent;
  const body = { chainId, token: asset, ...sentAs };
  const limit = AbortSignal.any([AbortSignal.timeout(LOST_ANSWER_WAIT_MS), ...(options.signal ? [options.signal] : [])]);
  const done: ExecutionResult = { ...sent, vault: { asset, transaction: sent.steps[0]!.id } };
  options.report({ kind: "waiting", chainId, description: "Listing the vault" });
  for (;;) {
    try {
      await client.raw.post(CREATE, body, "prepare", limit);
      return done;
    } catch (error) {
      if (isAqua0ApiError(error, "VAULT_EXISTS")) return done;
      if (limit.aborted) throw new PartialExecutionError(`The vault's transaction landed, but the API does not list the vault yet. Read tokens(${chainId}) again in a while.`, 1, sent.steps, { cause: error });
      if (!isAqua0ApiError(error, "VAULT_CREATE_PENDING")) throw new PartialExecutionError("The transaction landed, but the API did not confirm the vault. The cause says why.", 1, sent.steps, { cause: error });
    }
    await wait(options.pollIntervalMs, limit).catch(() => undefined);
  }
}
