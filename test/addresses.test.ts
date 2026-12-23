import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVM_CHAIN_IDS, SOLANA_ADDRESSES, getEvmChainAddresses } from "../src/addresses/index.js";
import { ChainNotSupportedError } from "../src/errors.js";
import { solanaVaultAccounts } from "../src/verify/solana.js";
import { readEvmVault } from "../src/verify/evm.js";
import { fixture, recordedReader } from "./helpers.js";
import { ADDRESS_SNAPSHOT } from "../src/addresses/snapshot.generated.js";

describe("pinned roots", () => {
  it("has the root contracts for every EVM chain and no per-asset list", () => {
    for (const id of EVM_CHAIN_IDS) {
      const roots = getEvmChainAddresses(id);
      expect(roots.vaultRegistry).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(roots.vaultFactory).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(roots.composer).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(roots.permit2).toBe("0x000000000022D473030F116dDEE9F6B43aC78BA3");
      expect(Object.keys(roots)).not.toContain("vaults");
    }
    expect(() => getEvmChainAddresses(1)).toThrow(ChainNotSupportedError);
  });

  it("copies only allowlisted public fields from the registry", () => {
    const allowedEvm = ["name", "vaultRegistry", "vaultFactory", "composer", "aquaAdapter", "v4Adapter", "permit2", "aquaRouter", "universalRouter", "v4SwapLayout"];
    for (const chain of Object.values(ADDRESS_SNAPSHOT.evm)) for (const key of Object.keys(chain)) expect(allowedEvm).toContain(key);
    expect(Object.keys(ADDRESS_SNAPSHOT.solana).sort()).toEqual(["chainId", "config", "instructions", "programId"]);
    const text = readFileSync(join(import.meta.dirname, "..", "src", "addresses", "snapshot.generated.ts"), "utf8").toLowerCase();
    for (const word of ["role", "timelock", "admin", "guardian", "deployer", "pauser", "multisig"]) expect(text).not.toContain(word);
  });

  it("reads an EVM asset vault from the pinned registry", async () => {
    const vaults = fixture<Record<string, Record<string, string>>>("chain-vaults")["8453"]!;
    const [asset, vault] = Object.entries(vaults)[0]!;
    await expect(readEvmVault(8453, asset, recordedReader())).resolves.toBe(vault);
  });

  it("derives each Solana vault the API lists from the program id and its mint", async () => {
    const positions = fixture<{ body: { positions: { asset: string; vault: string }[] } }>("positions-solana").body.positions;
    expect(positions.length).toBeGreaterThan(3);
    for (const p of positions) expect((await solanaVaultAccounts(p.asset)).vault).toBe(p.vault);
    expect(SOLANA_ADDRESSES.programId).toBe("Aquao1H7N4jsz2LUAMPGpADRwD8peEYB2BudQbfyDTkv");
  });
});
