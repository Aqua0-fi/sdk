import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EVM_CHAIN_IDS, getEvmChainAddresses, SOLANA_ADDRESSES } from "../src/addresses/index.js";
import { SDK_VERSION } from "../src/version.js";

const root = join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

describe("the published package", () => {
  it("ships the README, the changelog and the licence", () => {
    const packed = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" });
    const files = (JSON.parse(packed) as { files: { path: string }[] }[])[0]!.files.map((f) => f.path);
    expect(files).toEqual(expect.arrayContaining(["README.md", "CHANGELOG.md", "LICENSE"]));
    expect(read("README.md")).toContain("npm install @aqua0/sdk");
  });

  // Needs a build, which CI makes before the tests.
  it.skipIf(!existsSync(join(root, "lib")))("holds the API types once, with the comment of each field", () => {
    expect(read("lib/esm/generated/api.d.ts")).toBe('export type { components, operations, paths } from "../../cjs/generated/api.js";\n');
    const shipped = read("lib/cjs/generated/api.d.ts");
    expect(shipped).not.toMatch(/\*\/\s*"application\/json":/);
    const descriptions = (text: string) => text.match(/@description/g)!.length;
    expect(descriptions(shipped)).toBe(descriptions(read("src/generated/api.ts")));
  });
});

describe("the README", () => {
  it("lists the networks and venues of the pinned addresses", () => {
    const capital = (name: string) => name[0]!.toUpperCase() + name.slice(1);
    const evm = EVM_CHAIN_IDS.map((id) => {
      const { name, v4Adapter, aquaAdapter } = getEvmChainAddresses(id);
      return `| ${capital(name)} | ${id} | ${[v4Adapter && "Uniswap V4", aquaAdapter && "1inch Aqua"].filter(Boolean).join(", ")} |`;
    });
    const venues = Object.keys(SOLANA_ADDRESSES.instructions).flatMap((name) => (name.startsWith("swap_") ? [capital(name.slice(5))] : []));
    const solana = `| Solana | ${SOLANA_ADDRESSES.chainId} | ${venues.join(", ")} |`;
    const section = read("README.md").split("\n## Networks\n")[1]!.split("\n## ")[0]!;
    const rows = section.split("\n").filter((line) => line.startsWith("|"));
    expect(rows.slice(0, 2)).toEqual(["| Network | Chain id | Venues |", "|---|---|---|"]);
    expect(rows.slice(2).sort()).toEqual([...evm, solana].sort());
  });
});

describe("the changelog", () => {
  const entries = read("CHANGELOG.md").split("\n## ").slice(1);

  it("starts with this version, which a test version shares", () => {
    const { version } = JSON.parse(read("package.json")) as { version: string };
    expect(SDK_VERSION).toBe(version);
    expect(entries[0]).toMatch(`[${version.split("-")[0]}]`);
  });

  it("groups each version as New, Changed, Fixed and Breaking, in that order", () => {
    const order = ["New", "Changed", "Fixed", "Breaking"];
    for (const entry of entries) {
      const [, version, linked] = /^\[(.+)\]\(https:\/\/github\.com\/Aqua0-fi\/sdk\/releases\/tag\/v(.+)\)\n/.exec(entry)!;
      expect(linked).toBe(version);
      const groups = [...entry.matchAll(/^\*\*(.+)\*\*$/gm)].map((m) => m[1]!);
      expect(groups.length).toBeGreaterThan(0);
      expect(groups).toEqual(order.filter((group) => groups.includes(group)));
    }
  });
});
