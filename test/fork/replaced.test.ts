// Optional: replaces a pending transaction on a local Anvil fork of Arbitrum One, the way a wallet speeds up or cancels.
// Only Anvil's local chain receives transactions.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, custom, http, type Hex, type WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createAqua0Client, TransactionReplacedError } from "../../src/index.js";
import { startFork, USDC, type Fork } from "./anvil.js";

let fork: Fork;
beforeAll(async () => {
  fork = await startFork(25_545);
});
afterAll(() => fork?.stop());

type Tx = { to: Hex; input: Hex; value: Hex; nonce: Hex; maxFeePerGas: Hex; maxPriorityFeePerGas: Hex };

/** The wallet's own transport. Once viem has read the first pending transaction, `replace` takes its nonce at twice the fee. */
async function replacing(replace: (tx: Tx, owner: Hex) => { to: Hex; data: Hex }) {
  const account = privateKeyToAccount(generatePrivateKey());
  await fork.giveUsdc(account.address, 100_000_000n);
  const plain: WalletClient = createWalletClient({ account, transport: http(fork.url) });
  let first = true;
  const request = async (args: { method: string; params?: unknown }) => {
    const answer = await plain.request(args as never);
    if (args.method === "eth_getTransactionByHash" && answer && first) {
      first = false;
      const tx = answer as Tx;
      await plain.sendTransaction({ account, chain: null, ...replace(tx, account.address), value: BigInt(tx.value), nonce: Number(tx.nonce), gas: 500_000n, maxFeePerGas: BigInt(tx.maxFeePerGas) * 2n, maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas) * 2n + 1n });
      await fork.test.mine({ blocks: 1 });
      await fork.test.setAutomine(true);
    }
    return answer;
  };
  const wallet = createWalletClient({ account, transport: custom({ request }), pollingInterval: 200 });
  const aqua0 = createAqua0Client({ wallet });
  const deposit = await aqua0.prepareDeposit({ chainId: 42161, asset: USDC, amount: 25_000_000n });
  await fork.test.setAutomine(false);
  return { owner: account.address, run: aqua0.execute(deposit) };
}

describe("a pending transaction replaced on an Arbitrum fork", () => {
  it("lands under its new hash when sped up, and the deposit goes through", async () => {
    const { owner, run } = await replacing((tx) => ({ to: tx.to, data: tx.input }));
    const { steps } = await run;
    expect(steps).toHaveLength(2);
    for (const s of steps) expect((await fork.reader.getTransactionReceipt({ hash: s.id as Hex })).status).toBe("success");
    expect(await fork.balance(USDC, owner)).toBe(75_000_000n);
  });
  it("is not landed when cancelled, and nothing is deposited", async () => {
    const { owner, run } = await replacing((_tx, self) => ({ to: self, data: "0x" }));
    const error = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransactionReplacedError);
    const { hash, replacedBy } = error as TransactionReplacedError;
    expect((await fork.reader.getTransactionReceipt({ hash: replacedBy as Hex })).status).toBe("success");
    await expect(fork.reader.getTransactionReceipt({ hash: hash as Hex })).rejects.toThrow();
    expect(await fork.balance(USDC, owner)).toBe(100_000_000n);
  });
});
