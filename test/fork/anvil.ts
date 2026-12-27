// A local Anvil fork of Arbitrum One or Base. Only this local chain ever receives a transaction.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createTestClient, encodeAbiParameters, erc20Abi, http, keccak256, type Hex, type PublicClient, type TestClient } from "viem";

const FORK_RPC = { 42161: "https://arb1.arbitrum.io/rpc", 8453: "https://base-rpc.publicnode.com" } as const;
/** Where USDC keeps its balances, on both chains. */
const USDC_BALANCE_SLOT = 9n;
const pidDir = join(import.meta.dirname, "..", "..", ".anvil");
export const USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** Anvil's well-known default dev account 0. It holds value only on local dev chains. */
export const ANVIL_DEV_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

export interface Fork {
  url: string;
  reader: PublicClient;
  test: TestClient<"anvil">;
  balance(token: string, owner: string): Promise<bigint>;
  giveUsdc(owner: string, amount: bigint): Promise<void>;
  stop(): void;
}

export async function startFork(portBase: number, chainId: keyof typeof FORK_RPC = 42161): Promise<Fork> {
  const port = portBase + Math.floor(Math.random() * 1_000);
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn("anvil", ["--fork-url", FORK_RPC[chainId], "--port", String(port), "--chain-id", String(chainId), "--compute-units-per-second", "150", "--retries", "10", "--silent"], { stdio: "ignore" });
  mkdirSync(pidDir, { recursive: true });
  writeFileSync(join(pidDir, `pid-${port}`), String(anvil.pid));
  const stop = () => {
    if (anvil.pid) process.kill(anvil.pid, "SIGTERM");
    rmSync(join(pidDir, `pid-${port}`), { force: true });
  };
  const reader: PublicClient = createPublicClient({ transport: http(url) });
  const test: TestClient<"anvil"> = createTestClient({ mode: "anvil", transport: http(url) });
  const balance = (token: string, owner: string) => reader.readContract({ address: token as Hex, abi: erc20Abi, functionName: "balanceOf", args: [owner as Hex] });
  const giveUsdc = async (owner: string, amount: bigint) => {
    await test.setBalance({ address: owner as Hex, value: 10n ** 18n });
    const index = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [owner as Hex, USDC_BALANCE_SLOT]));
    await test.setStorageAt({ address: chainId === 8453 ? BASE_USDC : USDC, index, value: encodeAbiParameters([{ type: "uint256" }], [amount]) });
  };
  for (let i = 0; i < 120; i++) {
    try {
      if ((await reader.getChainId()) === chainId) return { url, reader, test, balance, giveUsdc, stop };
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  stop();
  throw new Error("anvil did not start");
}
