// Optional: runs a real commit on a local Anvil fork of Arbitrum One. Only Anvil's local chain receives transactions.
// The API checks a commit against the live chain, so it needs an address with live deposits.
// This one is a smart account, and Anvil sends as it without its signature, so this test covers the vault calls, not its signing.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, http, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createAqua0Client, isAqua0ApiError, type PreparedTransactions } from "../../src/index.js";
import { startFork, USDC, type Fork } from "./anvil.js";

const LP = "0xfcA63c50066Acfe952785d36C591a113294D9E53";
const VAULT_ABI = parseAbi(["function commitments(uint256 strategyId, address lp, uint8 position) view returns (uint208 amount, int24 tickLower, int24 tickUpper)"]);
let fork: Fork;
beforeAll(async () => {
  fork = await startFork(23_545);
});
afterAll(() => fork?.stop());

describe("a commit on an Arbitrum fork", () => {
  it("clears a market, then commits new amounts of both tokens to it", async () => {
    await fork.test.setBalance({ address: LP, value: 10n ** 18n });
    await fork.test.impersonateAccount({ address: LP });
    const client = createAqua0Client({ wallet: createWalletClient({ account: LP, transport: http(fork.url) }) });

    // Prices and balances move, so take the first of its 1inch Aqua markets that the API accepts a new amount for.
    const { positions } = await client.commitments(LP, 42161);
    const sides = positions.flatMap((p) => (p.venue === "aqua" && p.asset && BigInt(p.amount) > 0n ? [{ ...p, asset: p.asset }] : []));
    let found: { a: (typeof sides)[number]; b: (typeof sides)[number]; amounts: [bigint, bigint]; commit: PreparedTransactions } | undefined;
    for (const a of sides) {
      const b = sides.find((p) => p.strategyId === a.strategyId && p.position === a.position && p.asset > a.asset);
      if (!b) continue;
      const amounts: [bigint, bigint] = [(BigInt(a.amount) * 99n) / 100n, (BigInt(b.amount) * 99n) / 100n];
      const commit = await client.prepareCommit({ chainId: 42161, pair: [a.asset, b.asset], amounts, range: null, strategies: [{ strategyId: a.strategyId, position: a.position }] }).catch((e: unknown) => {
        if (!isAqua0ApiError(e, "BACKING_BELOW_MINIMUM")) throw e;
      });
      if (commit) found = { a, b, amounts, commit };
      if (commit) break;
    }
    if (!found) throw new Error("the API accepts no commit from this LP now");
    const { a, b, amounts, commit } = found;
    const committed = () => Promise.all([a, b].map(async (p) => (await fork.reader.readContract({ address: p.vault as Hex, abi: VAULT_ABI, functionName: "commitments", args: [BigInt(p.strategyId), LP, p.position] }))[0]));

    await client.execute(await client.prepareCommit({ chainId: 42161, pair: [a.asset, b.asset], amounts: [0n, 0n], range: null, strategies: [{ strategyId: a.strategyId, position: a.position }] }));
    expect(await committed()).toEqual([0n, 0n]);

    const before = await Promise.all([a, b].map((p) => fork.balance(p.asset, p.vault)));
    const result = await client.execute(commit);
    expect(result.steps).toHaveLength(2);
    expect(await committed()).toEqual(amounts);
    // A commit moves no tokens.
    expect(await Promise.all([a, b].map((p) => fork.balance(p.asset, p.vault)))).toEqual(before);
  });

  it("is refused by the API for a wallet whose deposit is only on the fork", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    await fork.giveUsdc(account.address, 100_000_000n);
    const client = createAqua0Client({ wallet: createWalletClient({ account, transport: http(fork.url) }) });
    await client.execute(await client.prepareDeposit({ chainId: 42161, asset: USDC, amount: 50_000_000n }));
    const { positions } = await client.commitments(LP, 42161);
    const market = positions.find((p) => p.venue === "aqua" && p.asset?.toLowerCase() === USDC.toLowerCase())!;
    const other = positions.find((p) => p.strategyId === market.strategyId && p.asset !== market.asset)!;
    const commit = client.prepareCommit({ chainId: 42161, pair: [USDC, other.asset!], amounts: [50_000_000n, BigInt(other.amount)], range: null, strategies: [{ strategyId: market.strategyId }] });
    await expect(commit).rejects.toMatchObject({ name: "Aqua0ApiError", code: "NO_PRINCIPAL" });
  });
});
