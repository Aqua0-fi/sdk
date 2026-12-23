# Aqua0 SDK

[![npm](https://img.shields.io/npm/v/@aqua0/sdk.svg)](https://www.npmjs.com/package/@aqua0/sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

TypeScript SDK for liquidity and swaps on Aqua0, on eight EVM chains and Solana.

- **Read** markets, vaults, fee yield, positions and swap quotes. No API key.
- **Deposit, withdraw and commit** liquidity to a price range.
- **Swap** on one chain or across chains.
- **Bring your wallet:** any viem wallet, a browser wallet, Privy, a Safe or a Solana wallet.
- **Checked before you sign.** Every transaction is compared with what you asked for. A mismatch throws and nothing is signed.

## Install

```sh
npm install @aqua0/sdk viem          # EVM
npm install @aqua0/sdk @solana/kit   # Solana
```

## Read

```ts
import { createAqua0Client, SOLANA_CHAIN_ID } from "@aqua0/sdk";

const aqua0 = createAqua0Client();
const base = await aqua0.markets(8453); // Base
const solana = await aqua0.markets(SOLANA_CHAIN_ID); // Solana
```

## Write

Every write works the same way on every chain: prepare, then execute.

| Function | What it does |
|---|---|
| `prepareDeposit` | Add liquidity |
| `prepareCommit` | Put it to work in a market, at the range you choose |
| `prepareWithdraw` | Take it out |
| `prepareSwap` | Swap on one chain or across chains |
| `execute` | Sign, send and wait for the result |

## EVM

Deposit:

```ts
import { createAqua0Client } from "@aqua0/sdk";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

const wallet = createWalletClient({
  account: privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`),
  chain: base,
  transport: http(process.env.BASE_RPC),
});
const aqua0 = createAqua0Client({ wallet });

const deposit = await aqua0.prepareDeposit({
  chainId: 8453,
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC
  amount: 50_000_000n, // 50 USDC
});
await aqua0.execute(deposit);
```

Swap:

```ts
const swap = await aqua0.prepareSwap({
  srcChainId: 8453, // Base
  dstChainId: 42161, // Arbitrum
  tokenIn: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC
  tokenOut: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", // USDT0
  amountIn: 10_000_000n, // 10 USDC
  minAmountOut: 9_950_000n, // Your own limit
});
const { status } = await aqua0.execute(swap); // "completed", or "refunded" if it could not be paid
```

For a same-chain swap, give both chain ids the same value.

## Solana

Deposit:

```ts
import { createAqua0Client, SOLANA_CHAIN_ID } from "@aqua0/sdk";
import { createKeyPairSignerFromBytes, createSolanaRpc } from "@solana/kit";

const secret = Uint8Array.from(JSON.parse(process.env.SOLANA_SECRET_KEY!));
const aqua0 = createAqua0Client({
  solanaWallet: await createKeyPairSignerFromBytes(secret),
  solanaRpc: createSolanaRpc(process.env.SOLANA_RPC!),
});

const deposit = await aqua0.prepareDeposit({
  chainId: SOLANA_CHAIN_ID,
  asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  amount: 50_000_000n, // 50 USDC
});
await aqua0.execute(deposit);
```

Swap:

```ts
const swap = await aqua0.prepareSwap({
  srcChainId: SOLANA_CHAIN_ID,
  dstChainId: SOLANA_CHAIN_ID,
  tokenIn: "So11111111111111111111111111111111111111112", // SOL
  tokenOut: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  amountIn: 200_000_000n, // 0.2 SOL
  minAmountOut: 11_700_000n, // Your own limit
});
await aqua0.execute(swap);
```

To pay on Solana and receive on an EVM chain, see [Across chains](https://docs.aqua0.xyz/docs/developers/sdk-swaps#across-chains).

## Learn more

- [Quickstart](https://docs.aqua0.xyz/docs/developers/sdk): deposit, commit to a market and withdraw
- [Swaps](https://docs.aqua0.xyz/docs/developers/sdk-swaps): your price limit, waiting and refunds
- [Wallets](https://docs.aqua0.xyz/docs/developers/sdk-wallets): keys, browser wallets, Privy, Safe, custody and Solana
- [Errors and safety](https://docs.aqua0.xyz/docs/developers/sdk-errors): what is checked before you sign, and how to handle each error
- [Example](./examples/market-maker-loop.ts): a market maker's loop

## Terms

The SDK code is open source under the MIT license. Using Aqua0 through it is covered by the Aqua0 Terms of Use at [aqua0.xyz/terms](https://aqua0.xyz/terms), the same terms the app asks every user to sign.

By using the SDK with the Aqua0 contracts, you confirm that you are not a US person, you are not in the United States or any other restricted place, and you are not a restricted person. The contracts have not been audited by an independent security firm. You use them at your own risk and are responsible for any loss of funds.

## License

[MIT](./LICENSE)
