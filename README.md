# Aqua0 SDK

[![npm](https://img.shields.io/npm/v/@aqua0/sdk.svg)](https://www.npmjs.com/package/@aqua0/sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

TypeScript SDK for liquidity and swaps on Aqua0, on eight EVM chains and Solana.

- **Read** markets, vaults, fee yield, positions and swap quotes. No API key.
- **Deposit, withdraw and commit** liquidity to a price range.
- **Open a market** for a pair that has none yet.
- **Swap** on one chain or across chains.
- **Bring your wallet:** any viem wallet, a browser wallet, Privy, a Safe or a Solana wallet.
- **Checked before you sign.** Every transaction is compared with what you asked for. A mismatch throws and nothing is signed.

## Install

```sh
npm install @aqua0/sdk viem          # EVM
npm install @aqua0/sdk @solana/kit   # Solana
```

Bun, pnpm and Yarn work too.

## Networks

| Network | Chain id | Venues |
|---|---|---|
| Base | 8453 | Uniswap V4, 1inch Aqua |
| Arbitrum | 42161 | Uniswap V4, 1inch Aqua |
| Avalanche | 43114 | Uniswap V4, 1inch Aqua |
| Celo | 42220 | Uniswap V4 |
| Polygon | 137 | Uniswap V4, 1inch Aqua |
| Monad | 143 | Uniswap V4, 1inch Aqua |
| Robinhood | 4663 | Uniswap V4, 1inch Aqua |
| Arc | 5042 | Uniswap V4, 1inch Aqua |
| Solana | 1151111081099710 | Orca, Raydium |

Solana has no chain id of its own, so the SDK uses this number. It is exported as `SOLANA_CHAIN_ID`.

## Read

```ts
import { createAqua0Client, SOLANA_CHAIN_ID } from "@aqua0/sdk";

const aqua0 = createAqua0Client();
const base = await aqua0.markets(8453); // Base
const solana = await aqua0.markets(SOLANA_CHAIN_ID); // Solana
```

| To read | Functions |
|---|---|
| Chains, tokens and vaults | `chains`, `tokens`, `vaults`, `launchPrice` |
| Markets | `markets`, `market`, `strategies`, `pools`, `marketLiquidity`, `lanes` |
| Market history | `marketTrades`, `marketWaitingTrades`, `volumeHistory`, `priceHistory`, `priceChanges`, `feeYield` |
| A wallet's liquidity | `positions`, `commitments`, `solanaLinks`, `commitStatus`, `lpRanges`, `lpEarnings`, `lpRangeFills`, `lpMarketHistory`, `lpActivity` |
| Before a deposit | `depositEligibility`, `solanaBalances` |
| Before you open a market on Solana | `marketOptions`, the Orca and Raydium fees a pair can use |
| What Solana costs your wallet | `solanaNetworkCosts`, `vaultCreationCost`, `marketSetupCost`, `commitSetupCost` |
| Swaps | `swapQuote`, `swapCapacity`, `minTradeSize`, `swapStatus`, `swapHistory`, `crossChainHistory` |

`markets` leaves out 1inch Aqua ranges with too little liquidity to be live. `strategies` and `feeYield` include them, so those lists are longer. A market in the list can still be too thin for your swap, so read a quote first.

## Write

Every write works the same way on every chain: prepare, then execute.

| Function | What it does |
|---|---|
| `prepareCreateVault` | Create the vault of a token that has none |
| `prepareDeposit` | Add liquidity |
| `prepareOpenMarket` | Open a new market for a pair |
| `prepareCommit` | Put it to work in a market, at the range you choose. On one chain your wallet sends it and pays the fee. On several chains you sign once, Aqua0 pays the fees, and it also fills cross-chain swaps |
| `prepareLinkSolana` | Link your Solana wallet, so its deposits count together with your EVM ones |
| `prepareWithdraw` | Take it out |
| `prepareSwap` | Swap on one chain or across chains |
| `prepareRefund` | Claim back the input of a cross-chain or waiting swap that was not paid in time |
| `execute` | Sign, send and wait for the result |
| `retryCommit` | Send one failed chain of a commit again |

## Follow an action

`onStatus` reports every action the same way, on every chain:

```ts
await aqua0.execute(prepared, {
  onStatus: (s) => {
    if (s.kind === "signing") console.log(`Confirm in your wallet: ${s.description}`);
    if (s.kind === "sent") console.log(`Sent ${s.id} on chain ${s.chainId}`);
    if (s.kind === "landed") console.log(`Landed ${s.id}`);
    if (s.kind === "waiting") console.log(s.description); // Aqua0 is finishing it, such as opening the market
    if (s.kind === "trade") console.log(s.trade.status); // A cross-chain or waiting swap
    if (s.kind === "commit") console.log(s.commit.chains); // A commit on several chains
  },
});
```

If your app closes before it ends, look it up again:

| Action | Keep | Read |
|---|---|---|
| Same-chain swap | The `sent` update's `chainId` and `id` | `swapStatus({ chainId, transaction: id })`, with the amounts once it settles |
| Cross-chain or waiting swap | `prepared.tradeId` | `swapStatus({ tradeId })` |
| Commit on several chains | `prepared.approvalId` | `commitStatus(approvalId)` |
| Anything else | The `sent` update's `chainId` and `id` | The transaction, on that chain |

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

Swap on one chain. Read a price first, then set your own limit:

```ts
const pair = {
  srcChainId: 8453, // Base
  dstChainId: 8453,
  tokenIn: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC
  tokenOut: "0xb755506531786C8aC63B756BaB1ac387bACB0C04", // ZARP
  amountIn: 10_000_000n, // 10 USDC
};
const quote = await aqua0.swapQuote(pair);
const route = quote.kind === "instant" ? quote.data.routes.find((r) => r.status === "ok") : undefined;
if (!route) throw new Error("No market can fill this right now"); // The quote's `best` is null
const minAmountOut = (BigInt(route.amountOut) * 9_950n) / 10_000n; // 0.5% below the quote
await aqua0.execute(await aqua0.prepareSwap({ ...pair, minAmountOut }));
```

When this chain is short of liquidity, the same quote also shows a swap that waits for more from other chains. It works the same on EVM chains and Solana:

```ts
const waiting = quote.kind === "instant" ? quote.data.waiting : undefined;
if (waiting?.status === "ok") {
  console.log(`Pays ${waiting.amountOut} in about ${waiting.etaSeconds} seconds, or refunds you after ${waiting.refundAfterSeconds}`);
  // Your input is held until the swap is paid or refunded, so it takes your yes
  const least = (BigInt(waiting.amountOut) * 9_950n) / 10_000n; // 0.5% below the quote
  const patient = await aqua0.prepareSwap({ ...pair, minAmountOut: least, allowWaiting: true });
  await aqua0.execute(patient);
} else if (waiting) console.log(waiting.error.message); // Why no swap can wait either
```

Swap across chains:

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

Swaps fill from live liquidity, which changes. When none can fill yours, `prepareSwap` throws `NoSwapRouteError` and nothing is sent. Its message says when a swap that waits is possible, and its `waiting` holds that quote.

Open a market:

```ts
const market = await aqua0.prepareOpenMarket({
  chainId: 8453,
  venue: "v4", // Uniswap V4, or "aqua" for 1inch Aqua
  pair: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42"], // USDC, EURC
  fee: 3000, // 0.3%
  maxNetworkFee: 1_000_000_000_000_000n, // The most you pay, here 0.001 ETH
});
const { market: opened } = await aqua0.execute(market);
// Commit liquidity to opened.strategyId
```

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

Open a market:

```ts
const pair: [string, string] = ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "myrcAs6bpP2g5oGHZ3qpgrfZQAFkbo9KUHdqYDXMjGv"]; // USDC, MYRC
const { options } = await aqua0.marketOptions(pair); // Orca and Raydium
const pool = options.find((o) => o.venue === "orca" && o.tickSpacing === 8 && o.usable)!;
const market = await aqua0.prepareOpenMarket({
  chainId: SOLANA_CHAIN_ID,
  pair,
  pool,
  range: { tickLower: -15200, tickUpper: -13200 }, // The range you will commit
});
console.log(market.market?.startSqrtPrice); // The start price of a new pool. Check it first.
await aqua0.execute(market); // Your wallet pays for the new accounts
```

A swap on Solana needs live liquidity too, so quote it first as on EVM. To pay on Solana and receive on an EVM chain, see [Across chains](https://docs.aqua0.xyz/developers/sdk-swaps#across-chains).

## Retries

Reads retry until the API answers, so a short outage does not stop your app. To give up sooner, set a limit:

```ts
const aqua0 = createAqua0Client({ wallet, retry: { maxAttempts: 8 } }); // Or pass a `signal` to stop every request
```

Sending never retries by itself.

## Learn more

- [Quickstart](https://docs.aqua0.xyz/developers/sdk): deposit, commit to a market and withdraw
- [Swaps](https://docs.aqua0.xyz/developers/sdk-swaps): your price limit, waiting and refunds
- [Wallets](https://docs.aqua0.xyz/developers/sdk-wallets): keys, browser wallets, Privy, Safe, custody and Solana
- [Errors and safety](https://docs.aqua0.xyz/developers/sdk-errors): what is checked before you sign, and how to handle each error
- [Examples](./examples/README.md): a runnable file for each task, from reading markets to a market maker's loop
- [Changelog](./CHANGELOG.md): what is new, changed, fixed and breaking in each version
- [Security](./SECURITY.md): how to report a problem privately

## Terms

The SDK code is open source under the MIT license. Using Aqua0 through it is covered by the Aqua0 Terms of Use at [aqua0.xyz/terms](https://aqua0.xyz/terms), the same terms the app asks every user to sign.

By using the SDK with the Aqua0 contracts, you confirm that you are not a US person, you are not in the United States or any other restricted place, and you are not a restricted person. The contracts have not been audited by an independent security firm. You use them at your own risk and are responsible for any loss of funds.

## License

[MIT](./LICENSE)
