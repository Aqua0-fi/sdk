import { VerificationError } from "./errors.js";

/** A full ISO time with its zone, so every machine reads the same moment. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** An ISO time in milliseconds, or NaN when it is not one. */
export const timeOf = (iso: unknown): number => (typeof iso === "string" && ISO_TIME.test(iso) ? Date.parse(iso) : NaN);

/** An expiry in milliseconds. One that cannot be read throws, because it would never pass. */
export function expiryOf(expiresAt: unknown): number {
  const at = timeOf(expiresAt);
  if (Number.isNaN(at)) throw new VerificationError("expiresAt", `The expiry ${JSON.stringify(expiresAt)} is not a time.`);
  return at;
}

export const isPast = (expiresAt: unknown, now = Date.now()): boolean => now >= expiryOf(expiresAt);
