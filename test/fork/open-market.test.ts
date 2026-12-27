// Optional: creates an asset vault and pays the network fee of a market open on a local Anvil fork of Arbitrum One. The
// API is faked, so no market opens.
// Run with: bun run test:fork
import { afterAll, beforeAll, expect, it } from "vitest";
import { createWalletClient, encodeFunctionData, erc20Abi, http, zeroAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createAqua0Client } from "../../src/index.js";
import { getEvmChainAddresses } from "../../src/addresses/index.js";
import { VAULT_FACTORY_CREATE_VAULT_ABI, VAULT_REGISTRY_VAULT_FOR_ASSET_ABI } from "../../src/verify/abis.js";
import { evmMarketId } from "../../src/verify/market-id.js";
import { fakeFetch } from "../helpers.js";
import { ANVIL_DEV_KEY, startFork, USDC, type Fork } from "./anvil.js";

let fork: Fork;
beforeAll(async () => {
  fork = await startFork(21_545);
});
afterAll(() => fork?.stop());

it("sends the exact payment as a plain transfer, then names it to the API", async () => {
  const payee = "0x000000000000000000000000000000000000bEEF" as Hex;
  const pair: [string, string] = [USDC, "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9"];
  const strategyId = evmMarketId({ chainId: 42161, venue: "v4", pair, fee: 3000, range: null });
  const { fetch, requests } = fakeFetch({
    "GET /api/vaults/markets/open-quote": { status: 200, body: { chainId: 42161, venue: "v4", strategyId, nativeSymbol: "ETH", open: false, payer: "requester", costWei: "9", amountWei: "123456789", payment: { to: payee, value: "123456789" } } },
    "POST /api/vaults/markets/open": { status: 201, body: { strategyId, created: true } },
  });
  const account = privateKeyToAccount(ANVIL_DEV_KEY);
  const aqua0 = createAqua0Client({ wallet: createWalletClient({ account, transport: http(fork.url) }), fetch });
  const before = await fork.reader.getBalance({ address: payee });
  const result = await aqua0.execute(await aqua0.prepareOpenMarket({ chainId: 42161, venue: "v4", pair, fee: 3000, maxNetworkFee: 123_456_789n }));
  expect((await fork.reader.getBalance({ address: payee })) - before).toBe(123_456_789n);
  const sent = await fork.reader.getTransaction({ hash: result.steps[0]!.id as Hex });
  expect(sent).toMatchObject({ input: "0x", value: 123_456_789n });
  expect(requests.at(-1)!.body).toMatchObject({ payer: account.address, payments: [sent.hash] });
});

it("creates the vault of a token that has none from the caller's own wallet", async () => {
  const tokens = ["0x18c11FD286C5EC11c3b683Caa813B77f5163A122", "0x539bdE0d7Dbd336b79148AA742883198BBF60342", "0x3082CC23568eA640225c2467653dB90e9250AaA0", "0x0c880f6761F1af8d9Aa9C466984b80DAb9a8c9e8"] as Hex[];
  const { vaultFactory, vaultRegistry } = getEvmChainAddresses(42161);
  const vaultOf = (token: Hex) => fork.reader.readContract({ address: vaultRegistry as Hex, abi: VAULT_REGISTRY_VAULT_FOR_ASSET_ABI, functionName: "vaultForAsset", args: [token] });
  const vaults = await Promise.all(tokens.map(vaultOf));
  const token = tokens[vaults.indexOf(zeroAddress)]!;
  expect(token).toBeDefined();
  const symbol = await fork.reader.readContract({ address: token, abi: erc20Abi, functionName: "symbol" });
  const call = { to: vaultFactory, data: encodeFunctionData({ abi: VAULT_FACTORY_CREATE_VAULT_ABI, functionName: "createVault", args: [token, symbol] }), value: "0", description: "Create the vault" };
  const { fetch, requests } = fakeFetch({ "POST /api/vaults/create": [{ status: 200, body: { status: "prepared", chainId: 42161, token, assetId: symbol, call } }, { status: 201, body: { status: "created" } }] });
  const account = privateKeyToAccount(ANVIL_DEV_KEY);
  const aqua0 = createAqua0Client({ wallet: createWalletClient({ account, transport: http(fork.url) }), fetch });
  const result = await aqua0.execute(await aqua0.prepareCreateVault({ chainId: 42161, asset: token }));
  expect(await vaultOf(token)).not.toBe(zeroAddress);
  const { from, transactionHash } = await fork.reader.getTransactionReceipt({ hash: result.vault!.transaction as Hex });
  expect(from.toLowerCase()).toBe(account.address.toLowerCase());
  expect(requests.at(-1)!.body).toMatchObject({ txHash: transactionHash });
});
