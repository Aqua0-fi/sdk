# Examples

Each file does one job. Run them from the root of this repo with [Bun](https://bun.sh), after `bun install`.

By default an example only prints what it would do. It prepares each transaction, checks it and sends nothing. Add `DRY_RUN=0` to send for real. Swaps, deposits and commits then use your own funds.

| Example | What it does | Env vars | Command |
|---|---|---|---|
| [read-markets.ts](./read-markets.ts) | Lists the markets of Base and Solana with their fee yield | None. `CHAIN_ID` for one chain | `bun examples/read-markets.ts` |
| [portfolio.ts](./portfolio.ts) | Reads every deposit, commitment, fee and swap of a wallet | `EVM_ADDRESS`, `SOLANA_ADDRESS`, or both | `bun examples/portfolio.ts` |
| [provide-liquidity.ts](./provide-liquidity.ts) | Deposits a pair, commits it to a market, reads the position and withdraws | `EVM_PRIVATE_KEY`, `RPC_8453` | `bun examples/provide-liquidity.ts` |
| [provide-liquidity-solana.ts](./provide-liquidity-solana.ts) | The same on Solana, with the cost in SOL first | `SOLANA_SECRET_KEY`, `SOLANA_RPC` | `bun examples/provide-liquidity-solana.ts` |
| [multi-chain-liquidity.ts](./multi-chain-liquidity.ts) | Commits one balance on several chains with one signature, Solana included | `EVM_PRIVATE_KEY`, one `RPC_<chain id>` per chain. For Solana also `SOLANA_SECRET_KEY`, `SOLANA_RPC` | `CHAINS=8453,42161 bun examples/multi-chain-liquidity.ts` |
| [swap.ts](./swap.ts) | Quotes and swaps on one chain, with your own limit and what each error means | `EVM_PRIVATE_KEY`, `RPC_8453`. On Solana `SOLANA_SECRET_KEY`, `SOLANA_RPC` | `bun examples/swap.ts` or `CHAIN_ID=1151111081099710 bun examples/swap.ts` |
| [cross-chain-swap.ts](./cross-chain-swap.ts) | Pays on one chain, receives on another, follows it until paid, and claims a refund if it is not | `EVM_PRIVATE_KEY`, `RPC_8453`. For the Solana routes also `SOLANA_SECRET_KEY`, `SOLANA_RPC` | `ROUTE=base-arbitrum bun examples/cross-chain-swap.ts`, or `base-solana` or `solana-base` |
| [open-market.ts](./open-market.ts) | Opens a Uniswap V4 market for a pair and commits to it | `EVM_PRIVATE_KEY`, `RPC_8453` | `bun examples/open-market.ts` |
| [open-market-solana.ts](./open-market-solana.ts) | Opens an Orca or Raydium market for a pair and commits to it | `SOLANA_SECRET_KEY`, `SOLANA_RPC` | `bun examples/open-market-solana.ts` |
| [safe.ts](./safe.ts) | Deposits from a Safe in one transaction | `SAFE`, `EVM_PRIVATE_KEY`, `RPC_8453`, and `SAFE_OWNER_KEYS` for a Safe with more owners | `bun examples/safe.ts` |
| [browser-wallet.html](./browser-wallet.html) | A web page that deposits with an injected wallet or Privy. The code is in [browser-wallet.ts](./browser-wallet.ts) | None | `bun examples/browser-wallet.html` |
| [market-maker-loop.ts](./market-maker-loop.ts) | Moves each of your ranges to sit around the current price | `EVM_PRIVATE_KEY`, one `RPC_<chain id>` per chain, `SOLANA_SECRET_KEY`, `SOLANA_RPC` | `bun examples/market-maker-loop.ts` |

- `RPC_8453` is your RPC for Base. For another chain, set `CHAIN_ID` and its own `RPC_<chain id>`.
- `SOLANA_SECRET_KEY` is the JSON array of 64 numbers that the Solana CLI writes.
- `TOKEN_A`, `TOKEN_B`, `USD_PER_SIDE`, `TOKEN_IN`, `TOKEN_OUT`, `AMOUNT_IN` and the other options are at the top of each file.
- When a chain is short of liquidity, `swapQuote` shows a swap that can wait for more in `waiting`, on EVM chains and Solana. `prepareSwap` builds it only with `allowWaiting: true`. A swap that waits has no price impact limit unless you set `maxPriceImpactBps`, and its bridge fee counts. Read `priceImpactBps` on the waiting quote first. Your own `minAmountOut` or `maxAmountIn` always holds.
- `open-market.ts` with `DRY_RUN=0` opens a real market. Your wallet pays the network fee, up to `MAX_NETWORK_FEE`. Without it, the example prints the cost and stops.

[setup.ts](./setup.ts) holds what they share. Its `step` prepares a transaction and, with `DRY_RUN=0`, passes it to `aqua0.execute`. In your own code, import from `@aqua0/sdk` instead of `../src/index.js`.
