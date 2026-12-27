import type { ExecuteOptions } from "./index.js";
import type { ExecutionStatus } from "../types.js";

export type Report = (status: ExecutionStatus) => void;

/** Calls `onStatus` with each step. An error it throws is dropped, so your own code cannot stop a transaction that was sent. */
export const reporter = (onStatus: ExecuteOptions["onStatus"]): Report => (status) => {
  try {
    void Promise.resolve(onStatus?.(status)).catch(() => undefined);
  } catch {
    // Dropped for the same reason.
  }
};
