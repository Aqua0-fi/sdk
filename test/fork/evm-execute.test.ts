// Optional: runs a real prepared deposit and withdrawal on a local Anvil fork of Arbitrum One.
// Only Anvil's local chain receives transactions. The API is called for prepare only, for a random throwaway address.
// Run with: bun run test:fork
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createAqua0Client, SignerMismatchError } from "../../src/index.js";
import { ANVIL_DEV_KEY, startFork, USDC, type Fork } from "./anvil.js";

let fork: Fork;
beforeAll(async () => {
  fork = await startFork(18_545);
});
afterAll(() => fork?.stop());

describe("EVM execute on an Arbitrum fork", () => {
  it("deposits and withdraws through the vault the registry holds, and refuses another signer", async () => {
    const owner = privateKeyToAccount(generatePrivateKey()).address;
    await fork.giveUsdc(owner, 100_000_000n);
    expect(await fork.balance(USDC, owner)).toBe(100_000_000n);
    await fork.test.impersonateAccount({ address: owner });

    const client = createAqua0Client({ wallet: createWalletClient({ account: owner, transport: http(fork.url) }) });
    const deposit = await client.prepareDeposit({ chainId: 42161, asset: USDC, amount: 25_000_000n });

    const other = createAqua0Client({ wallet: { 42161: createWalletClient({ account: privateKeyToAccount(ANVIL_DEV_KEY), transport: http(fork.url) }) } });
    await expect(other.execute(deposit)).rejects.toBeInstanceOf(SignerMismatchError);

    const sent = await client.execute(deposit);
    expect(sent.steps.length).toBe(deposit.steps.length);
    expect(await fork.balance(USDC, owner)).toBe(75_000_000n);

    const withdraw = await client.prepareWithdraw({ chainId: 42161, asset: USDC, amount: 25_000_000n });
    await client.execute(withdraw);
    expect(await fork.balance(USDC, owner)).toBe(100_000_000n);
  });

  it("deposits and withdraws with a private key (Anvil's default dev account)", async () => {
    const account = privateKeyToAccount(ANVIL_DEV_KEY);
    await fork.giveUsdc(account.address, 100_000_000n);
    const client = createAqua0Client({ wallet: createWalletClient({ account, transport: http(fork.url) }) });
    const balance = () => fork.balance(USDC, account.address);

    await client.execute(await client.prepareDeposit({ chainId: 42161, asset: USDC, amount: 30_000_000n }));
    expect(await balance()).toBe(70_000_000n);
    await client.execute(await client.prepareWithdraw({ chainId: 42161, asset: USDC, amount: 30_000_000n }));
    expect(await balance()).toBe(100_000_000n);
  });
});
