import { describe, expect, it } from "vitest";
import { getAddressEncoder, address } from "@solana/kit";
import { checkCommitIntent, evmCommitmentGroups, mintIsLower, solanaCommitBody, base58ToBytes } from "../src/client/mapping.js";
import { InvalidInputError } from "../src/errors.js";
import { SOLANA_CHAIN_ID } from "../src/chains.js";
import type { CommitIntent } from "../src/types.js";

const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MYRC = "myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv";
const OWNER_SOL = "HNERJztkgzssT4LfrTEQnjaPbSxFT8m64BdyDEnbxMrH";
const S1 = "2doUkP9hcAgiDJhpAXZrcWZQRhF1GS7rXXkFyjmUmFHH";
const S2 = "2azNKUt7vLEryzoqgh3EEtQP83h9R6xv9qdrmud998tv";

const evmIntent = (over: Partial<CommitIntent> = {}): CommitIntent => ({
  action: "commit",
  chainId: 8453,
  owner: "0x8D989f37C69BA69037a9f41DaE2366311090b7cB",
  pair: ["0x18bc5bcc660cf2b9ce3cd51a404afe1a0cbd3c22", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"],
  amounts: ["50000000", "40000000"],
  range: { tickLower: -6260, tickUpper: -5860 },
  strategies: [{ strategyId: "7851027818572978357995820302698177499932744383461863028783351837457544282432", position: 0 }],
  ...over,
});

describe("EVM groups", () => {
  it("makes one group per token in pair order, each strategy taking that side's amount", () => {
    const groups = evmCommitmentGroups(evmIntent({ strategies: [{ strategyId: "1", position: 0 }, { strategyId: "2", position: 3, amounts: ["7", "9"], range: null }] }));
    expect(groups.map((g) => g.asset)).toEqual(evmIntent().pair);
    expect(groups[0]!.updates).toEqual([
      { strategyId: "1", position: 0, amount: "50000000", tickLower: -6260, tickUpper: -5860 },
      { strategyId: "2", position: 3, amount: "7", tickLower: 0, tickUpper: 0 },
    ]);
    expect(groups[1]!.updates.map((u) => u.amount)).toEqual(["40000000", "9"]);
  });

  it("clears with amounts 0 and range (0, 0) whatever range was given", () => {
    const groups = evmCommitmentGroups(evmIntent({ amounts: ["0", "0"] }));
    expect(groups.every((g) => g.updates.every((u) => u.amount === "0" && u.tickLower === 0 && u.tickUpper === 0))).toBe(true);
  });
});

describe("intent checks", () => {
  const bad: [string, Partial<CommitIntent>][] = [
    ["one-sided", { amounts: ["1", "0"] }],
    ["same token twice", { pair: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"] }],
    ["inverted range", { range: { tickLower: 10, tickUpper: -10 } }],
    ["range beyond max tick", { range: { tickLower: -887273, tickUpper: 0 } }],
    ["position above 255", { strategies: [{ strategyId: "1", position: 256 }] }],
    ["duplicate strategy", { strategies: [{ strategyId: "1", position: 0 }, { strategyId: "01", position: 0 }] }],
    ["no strategies", { strategies: [] }],
    ["bad amount", { amounts: ["1.5", "1"] }],
    ["bad owner", { owner: "0x123" }],
  ];
  for (const [name, over] of bad) {
    it(`refuses ${name}`, () => expect(() => checkCommitIntent(evmIntent(over))).toThrow(InvalidInputError));
  }
  it("accepts an Aqua strategy with no range", () => expect(() => checkCommitIntent(evmIntent({ range: null }))).not.toThrow());
  it("refuses a Solana backing without a range", () => {
    const intent: CommitIntent = { ...evmIntent(), chainId: SOLANA_CHAIN_ID, owner: OWNER_SOL, pair: [USDC_SOL, MYRC], range: null, strategies: [{ strategyId: S1, position: 0 }] };
    expect(() => checkCommitIntent(intent)).toThrow(InvalidInputError);
  });
});

describe("Solana side order", () => {
  it("orders mints by key bytes, not by base58 text", () => {
    // As text "EPjF..." sorts before "myrc...". As 32-byte keys myrc comes first, which is the order strategies use.
    expect(USDC_SOL < MYRC).toBe(true);
    expect(mintIsLower(MYRC, USDC_SOL)).toBe(true);
    expect(mintIsLower(USDC_SOL, MYRC)).toBe(false);
  });

  it("decodes base58 to the same bytes as @solana/kit", () => {
    for (const a of [USDC_SOL, MYRC, OWNER_SOL, "11111111111111111111111111111111"]) {
      expect(Array.from(base58ToBytes(a))).toEqual(Array.from(getAddressEncoder().encode(address(a))));
    }
  });

  it("sends each backing's amounts in side order and the request amounts in pair order", () => {
    const intent: CommitIntent = {
      action: "commit",
      chainId: SOLANA_CHAIN_ID,
      owner: OWNER_SOL,
      pair: [USDC_SOL, MYRC],
      amounts: ["12000000", "50000000"],
      range: { tickLower: -15200, tickUpper: -13200 },
      strategies: [{ strategyId: S1, position: 0 }, { strategyId: S2, position: 1, amounts: ["0", "0"] }],
    };
    const body = solanaCommitBody(intent);
    expect(body.payer).toBe("owner");
    expect(body.tokens).toEqual([USDC_SOL, MYRC]);
    expect(body.amounts).toEqual(["12000000", "50000000"]);
    expect(body.backings[0]).toEqual({ strategy: S1, index: 0, amounts: ["50000000", "12000000"], tickLower: -15200, tickUpper: -13200 });
    expect(body.backings[1]).toEqual({ strategy: S2, index: 1, amounts: ["0", "0"] });
  });
});
