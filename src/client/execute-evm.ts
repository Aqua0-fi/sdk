import { isPast } from "../expiry.js";
import { AbortedError, ExecutionError, MissingSignerError, PartialExecutionError, PreparedExpiredError, SignerMismatchError, TransactionReplacedError, TransactionRevertedError, WrongChainError } from "../errors.js";
import { nothingWasSent } from "../send-outcome.js";
import type { ExecutedStep, ExecutionResult, PreparedEvm } from "../types.js";
import type { EvmSigner } from "../signers.js";
import type { Report } from "./progress.js";

/**
 * Sends each call in order from the prepared sender and waits for its receipt. Stops at the first failure. A signer that
 * can batch sends them all as one transaction instead.
 */
export async function executeEvm(prepared: Pick<PreparedEvm, "chainId" | "sender" | "steps" | "expiresAt">, signer: EvmSigner | undefined, report: Report = () => undefined, signal?: AbortSignal): Promise<ExecutionResult> {
  if (!signer || signer.kind !== "evm") throw new MissingSignerError("evm");
  const account = await signer.getAddress();
  if (account.toLowerCase() !== prepared.sender.toLowerCase()) throw new SignerMismatchError(prepared.sender, account);
  const completed: ExecutedStep[] = [];
  const calls = prepared.steps.map((s) => ({ to: s.to, data: s.data, value: BigInt(s.value) }));
  const count = signer.sendBatch ? calls.length : 1;
  for (let index = 0; index < calls.length; index += count) {
    if (signal?.aborted) throw new AbortedError({ cause: signal.reason });
    const chainId = await signer.getChainId(prepared.chainId);
    if (chainId !== prepared.chainId) {
      if (completed.length === 0) throw new WrongChainError(prepared.chainId, chainId);
      throw new PartialExecutionError(`Step ${index} was not sent: the wallet moved to chain ${chainId}.`, index, completed, { cause: new WrongChainError(prepared.chainId, chainId) });
    }
    if (prepared.expiresAt !== undefined && index + count === calls.length && isPast(prepared.expiresAt)) {
      const expired = new PreparedExpiredError("swap", prepared.expiresAt);
      if (completed.length === 0) throw expired;
      throw new PartialExecutionError("The approvals landed, but the swap's deadline passed. Prepare the swap again. The approvals stay in place.", index, completed, { cause: expired });
    }
    const { chainId: on } = prepared;
    report({ kind: "signing", chainId: on, description: prepared.steps[index + count - 1]!.description || "Send the transaction" });
    let hash: `0x${string}`;
    try {
      hash = signer.sendBatch ? await signer.sendBatch(prepared.chainId, calls, { expiresAt: prepared.expiresAt }) : await signer.sendTransaction(prepared.chainId, calls[index]!);
    } catch (error) {
      if (!nothingWasSent(error)) {
        throw new ExecutionError(
          `No answer came back for step ${index}, so it may have been sent. Its outcome is unknown. Look at your wallet's activity before preparing again.`,
          index,
          completed,
          { cause: error, outcomeUnknown: true },
        );
      }
      if (completed.length === 0) throw error;
      throw new PartialExecutionError(`Step ${index} was not sent. Steps before it landed.`, index, completed, { cause: error });
    }
    report({ kind: "sent", chainId: on, index, id: hash });
    let status: "success" | "reverted";
    try {
      status = await signer.waitForReceipt(prepared.chainId, hash, (landed) => {
        hash = landed;
        report({ kind: "sent", chainId: on, index, id: hash });
      });
    } catch (error) {
      if (error instanceof TransactionReplacedError) {
        const replaced = new TransactionReplacedError(error.hash, error.replacedBy, index, completed);
        if (completed.length === 0) throw replaced;
        throw new PartialExecutionError(`${replaced.message} Steps before it landed.`, index, completed, { cause: replaced });
      }
      throw new ExecutionError(
        `Step ${index} was sent as ${hash} but its receipt could not be read. Its outcome is unknown. Check the hash before preparing again.`,
        index,
        completed,
        { cause: error, sent: hash, outcomeUnknown: true },
      );
    }
    if (status !== "success") {
      const reverted = new TransactionRevertedError(hash, index, completed);
      if (completed.length === 0) throw reverted;
      throw new PartialExecutionError(`Step ${index} reverted (${hash}). Steps before it landed.`, index, completed, { cause: reverted });
    }
    for (let i = index; i < index + count; i++) completed.push({ chainId: on, index: i, id: hash });
    report({ kind: "landed", chainId: on, index, id: hash });
  }
  return { kind: "evm", status: "completed", steps: completed };
}
