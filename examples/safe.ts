// Deposits from a Safe. Its owners sign one Safe transaction that holds every step, and any funded account sends it.
//
// Run: SAFE=0x... EVM_PRIVATE_KEY=0x... RPC_8453=https://... bun examples/safe.ts
// EVM_PRIVATE_KEY sends the transaction and pays the network fee. SAFE_OWNER_KEYS holds the owners' keys, split by commas,
// and is only needed when the sender alone cannot sign. It prints the plan and sends nothing. Add DRY_RUN=0 to deposit.
import { createWalletClient, http, parseUnits, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildSafeTransaction, evmReader, safeWallet } from "../src/evm/index.js";
import { createAqua0Client } from "../src/index.js";
import { DRY_RUN, needEnv, show, token, wallet, walletEnv } from "./setup.js";

const CHAIN_ID = Number(process.env.CHAIN_ID ?? 8453); // Base
needEnv("SAFE", ...walletEnv(CHAIN_ID));
const transport = http(process.env[`RPC_${CHAIN_ID}`]);
const owners = process.env.SAFE_OWNER_KEYS?.split(",").map((key) => createWalletClient({ account: privateKeyToAccount(key.trim() as Hex), transport }));

// 1. The Safe is the wallet of this client, so it owns the deposit. When your owners sign in another system, pass
// `collectSignatures` instead of `owners`. It gets the typed data to sign and returns the signatures.
const safe = safeWallet({ safe: process.env.SAFE!, sender: wallet[CHAIN_ID]!, ...(owners ? { owners } : {}) });
const aqua0 = createAqua0Client({ wallet: safe });

// 2. Prepare for the Safe, like for any wallet.
const usdc = await token(CHAIN_ID, process.env.ASSET ?? "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
const amount = parseUnits(process.env.AMOUNT ?? "25", usdc.decimals);
const deposit = await aqua0.prepareDeposit({ chainId: CHAIN_ID, asset: usdc.address, amount });
console.log(`Deposit ${show(amount, usdc)} from ${process.env.SAFE}`);
for (const check of (await aqua0.verify(deposit)).checks) console.log(`  ok: ${check}`);

if (DRY_RUN && deposit.kind === "evm") {
  // This is what the owners will sign. `execute` builds it again at the Safe's next nonce.
  const calls = deposit.steps.map((s) => ({ to: s.to, data: s.data, value: BigInt(s.value) }));
  const tx = await buildSafeTransaction(CHAIN_ID, process.env.SAFE!, calls, evmReader({ [CHAIN_ID]: transport }));
  console.log(`  ${calls.length} calls in one Safe transaction, nonce ${tx.nonce}, hash ${tx.hash}`);
  console.log(`  needs ${tx.threshold} of ${tx.owners.length} owners\ndry run, nothing sent`);
} else {
  // 3. Collect the signatures and send. All calls land together or none do. A Safe cannot start a cross-chain swap.
  const result = await aqua0.execute(deposit);
  console.log(`Deposited in ${result.steps[0]?.id}`);
}
