# Changelog

Every version on npm, newest first. Each one lists what is **New**, **Changed**, **Fixed** and **Breaking**, where it applies. Breaking means you may have to change your code when you update. From 0.4.3 on, the GitHub release has the same text.

## [0.5.0](https://github.com/Aqua0-fi/sdk/releases/tag/v0.5.0)

A quote no market can fill now shows the swap that can wait.

**New**

- `swapQuote` answers `waiting` beside a null `best` when this chain is short of liquidity, on EVM chains and Solana, without being asked. It holds the quote of a swap that waits for liquidity from other chains, with its amount, typical wait, bridge fee and refund time, or the reason there is none. Its type is `WaitingOption`.
- `NoSwapRouteError` has `waiting` too.

**Changed**

- `prepareSwap` says in `NoSwapRouteError` when a swap that waits is possible, and no longer suggests `allowWaiting` when the API says none is.
- `swapQuote` with `allowWaiting: true` answers as before, with one request instead of two when the quote already holds the waiting swap.
- A same-chain quote that no market can fill takes a few seconds longer, because the API prices the waiting swap too.

Nothing starts by itself. `prepareSwap` still builds a swap that waits only with `allowWaiting: true`, because your input is held until it is paid or refunded.

## [0.4.3](https://github.com/Aqua0-fi/sdk/releases/tag/v0.4.3)

**New**

- The README lists every network with its chain id and venues.
- This changelog, which also ships in the package.
- Test versions. `npm install @aqua0/sdk@next` installs the newest one, once there is one. `npm install @aqua0/sdk` never does.
- A security page says how to report a problem privately and which versions get fixes.

**Changed**

- The package is smaller, because the API types ship once instead of twice. Every type and field comment is still there.

No function changed.

## [0.4.2](https://github.com/Aqua0-fi/sdk/releases/tag/v0.4.2)

**Fixed**

- The SDK works in a browser. In 0.4.1 and earlier every request failed in a browser. Node was not affected.
- The README example that opens a market now sets `maxNetworkFee`, which EVM needs.

No function changed.

## [0.4.1](https://github.com/Aqua0-fi/sdk/releases/tag/v0.4.1)

**New**

- Issue forms to report a bug, a docs problem or an idea. Security problems are reported privately from the Security tab.

**Changed**

- Docs links use the shorter addresses, like docs.aqua0.xyz/developers/sdk. The old ones still work.
- Releases are built and published by GitHub, so npm shows which commit each one came from.

No function changed.

## [0.4.0](https://github.com/Aqua0-fi/sdk/releases/tag/v0.4.0)

Clearer names, and a one-chain list that works like any other commit.

**New**

- `marketOptions(pair)` lists the options for opening a market on Solana. It replaces `solanaPools`.

**Changed**

These have new names. The old ones still work for now, and your editor marks them as deprecated.

| Before | Now |
|---|---|
| `solanaPools(pair)` | `marketOptions(pair)` |
| Type `SolanaPoolsResponse` | `MarketOptionsResponse` |
| Type `EvmPoolsResponse` | `PoolsResponse` |
| Type `EvmStrategiesResponse` | `StrategiesResponse` |
| Type `AllEvmStrategiesResponse` | `AllStrategiesResponse` |

**Breaking**

- `prepareCommit` with a `commitments` list of one chain is now a normal commit: your wallet sends it and pays the network fee. On several chains, one signature still covers them all and you pay nothing. Update if you pass a list of one chain, because the API no longer accepts it from older versions.
- Several items on one chain are refused before you sign. Pass each one to `prepareCommit` by itself.

## [0.3.0](https://github.com/Aqua0-fi/sdk/releases/tag/v0.3.0)

One way to commit, and one way to follow every action.

**New**

- `prepareCommit` covers one chain or many. Pass `commitments`, a list, to commit on several chains with one signature.
- `onStatus` reports every action the same way: `signing`, `sent`, `landed` and `waiting`, plus `trade` and `commit` for the longer ones.
- Every step in a result names its `chainId`.

**Fixed**

- A prepared value whose expiry cannot be read is refused before you sign.
- The zero address is refused as owner, recipient and withdrawal receiver, and the error names the right field.
- The `slippageBps` comment gives the real limits: 5000 on an EVM chain, 500 on Solana.
- The README shows how to read a price before a swap, and what to do when no market can fill it.

**Breaking**

| Before | Now |
|---|---|
| `prepareMultiChainCommit(input)` | `prepareCommit(input)` with the same `commitments` list |
| `retryMultiChainCommit` | `retryCommit`, which throws `CommitIncompleteError` if that chain fails again |
| `multiChainCommitStatus` | `commitStatus` |
| `onCommitStatus` | `onStatus`, when `kind` is `commit` |
| `onStatus` got the trade itself | It gets `{ kind, ... }`. Read `s.trade.status` when `kind` is `trade` |
| `advanced.submitMultiChainCommit`, `advanced.submitMultiChainCommitRetry` | `advanced.submitCommit`, `advanced.submitCommitRetry` |
| Type `MultiChainCommitStatus` | `CommitStatus` |

In a commit on several chains, `steps` lists only the chains that sent a transaction.

## [0.2.0](https://github.com/Aqua0-fi/sdk/releases/tag/v0.2.0)

More to build with, on eight EVM chains and Solana.

**New**

- Open a market for a pair that has none, and create the vault of a token that has none.
- Put one balance to work on several chains with one signature, and send a failed chain again.
- Link a Solana wallet, so its deposits count together with your EVM ones.
- Read any wallet's positions, earnings, ranges and fills, plus market history and setup costs, for EVM and Solana.
- Set a price impact limit on cross-chain swaps too.
- Thirteen examples, from reading markets to a market maker loop.

**Changed**

- Your wallet pays the network fee of everything you send, including a new market or vault.

**Breaking**

- A transaction your wallet replaced or cancelled now throws `TransactionReplacedError`.
- An EVM transaction lost on its first send throws `ExecutionError`, with the reason in `cause`.
- A Solana `swapQuote` with no route now returns an answer with no route, and no longer throws.
- `maxDepositable` can be `null` and `report.lamports` can be missing, so check before you use them.

## [0.1.0](https://github.com/Aqua0-fi/sdk/releases/tag/v0.1.0)

First public release.

**New**

- Deposit, commit to a price range and withdraw, on eight EVM chains and Solana.
- Swap on one chain or across chains, including swaps that wait for liquidity.
- Works with any viem wallet, a browser wallet, Privy, a Safe or a Solana wallet.
- Every transaction is checked against your request before you sign.
