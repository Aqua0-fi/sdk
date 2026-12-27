// Runs at the end of the build. The ESM and CommonJS builds share one copy of the API types, so the package holds them once.
import { readFileSync, writeFileSync } from "node:fs";
import { URL } from "node:url";

const [esm, cjs] = ["esm", "cjs"].map((format) => new URL(`../lib/${format}/generated/api.d.ts`, import.meta.url));

// The sample answers go too. They sit on the content type, which no exported type shows. Every field keeps its comment.
const sampleAnswer = /^ *\/\*\*(?:(?!\*\/)[^])*\*\/\n(?= *"application\/json":)/gm;
writeFileSync(cjs, readFileSync(cjs, "utf8").replace(sampleAnswer, ""));
writeFileSync(esm, 'export type { components, operations, paths } from "../../cjs/generated/api.js";\n');
