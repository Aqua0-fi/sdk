import { describe, expect, it } from "vitest";
import { VerificationError } from "../src/index.js";
import { expiryOf, isPast } from "../src/expiry.js";

/** Values `Date.parse` cannot read, or reads differently from one machine to the next. */
export const UNREADABLE = ["", "not a date", "2999", "2999-01-01", "2999-01-01T00:00:00", "Jan 1 2999", "2999-13-01T00:00:00Z", 32503680000, null, undefined];

describe("an expiry", () => {
  it("is read only from a full time with its zone", () => {
    expect(isPast("2999-01-01T00:00:00.000Z")).toBe(false);
    expect(isPast("2020-01-01T00:00:00Z")).toBe(true);
    expect(isPast("2027-01-01T08:00:00+08:00", Date.UTC(2027, 0, 1))).toBe(true);
    expect(isPast("2027-01-01T08:00:01+08:00", Date.UTC(2027, 0, 1))).toBe(false);
  });
  it.each(UNREADABLE)("refuses %j instead of treating it as still good", (value) => {
    expect(() => expiryOf(value)).toThrow(VerificationError);
    expect(() => isPast(value)).toThrow(VerificationError);
  });
});
