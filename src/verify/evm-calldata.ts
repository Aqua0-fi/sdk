// Ported from the web app's lib/calldata-guard.ts. Decode against the one intended function, compare every argument
// with what the caller asked for, then re-encode and require the same bytes, so nothing rides along.
import { decodeFunctionData, encodeFunctionData, type Abi, type Hex } from "viem";
import { CalldataMismatchError, UnexpectedTargetError } from "../errors.js";

interface AbiParamLike {
  readonly name?: string;
  readonly type: string;
  readonly components?: readonly AbiParamLike[];
}

interface AbiFunctionLike {
  readonly type?: string;
  readonly name?: string;
  readonly inputs?: readonly AbiParamLike[];
}

function show(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return value;
  if (typeof value === "boolean" || value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return `[${value.map(show).join(", ")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${k}: ${show(v)}`)
      .join(", ")}}`;
  }
  return String(value);
}

function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return Number.isInteger(value) ? BigInt(value) : null;
  if (typeof value === "string" && value.trim() !== "") {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  return null;
}

function splitArrayType(type: string): { element: string; fixedLength: number | null } | null {
  const match = /^(.*)\[(\d*)\]$/.exec(type);
  if (!match) return null;
  return { element: match[1]!, fixedLength: match[2] === "" ? null : Number(match[2]) };
}

function assertArgEquals(actual: unknown, expected: unknown, param: AbiParamLike, path: string, label: string): void {
  const fail = (detail: string): never => {
    throw new CalldataMismatchError(
      `${label}.${path}`,
      `${label}: the API returned ${path} = ${show(actual)} but you asked for ${show(expected)}${detail ? ` (${detail})` : ""}.`,
    );
  };
  const type = param.type;
  const array = splitArrayType(type);
  if (array) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) return fail("expected an array on both sides");
    if (array.fixedLength !== null && actual.length !== array.fixedLength) return fail(`${type} needs exactly ${array.fixedLength} items`);
    if (actual.length !== expected.length) return fail(`length ${actual.length} vs ${expected.length}`);
    const elementParam: AbiParamLike = { type: array.element, ...(param.components ? { components: param.components } : {}) };
    actual.forEach((element, index) => assertArgEquals(element, expected[index], elementParam, `${path}[${index}]`, label));
    return;
  }
  if (type.startsWith("tuple")) {
    const components = param.components;
    if (!components || components.length === 0) {
      throw new CalldataMismatchError(`${label}.${path}`, `${label}: the ABI gives ${path} no components, so it cannot be checked.`);
    }
    if (typeof actual !== "object" || actual === null || typeof expected !== "object" || expected === null) {
      return fail("expected a struct on both sides");
    }
    components.forEach((component, index) => {
      const key = component.name;
      const read = (source: object): unknown =>
        Array.isArray(source) ? source[index] : key ? (source as Record<string, unknown>)[key] : undefined;
      assertArgEquals(read(actual), read(expected), component, `${path}.${key ?? index}`, label);
    });
    return;
  }
  if (type === "address") {
    if (typeof actual !== "string" || typeof expected !== "string") return fail("expected an address on both sides");
    if (actual.toLowerCase() !== expected.toLowerCase()) return fail("");
    return;
  }
  if (type === "bool") {
    if (typeof actual !== "boolean" || typeof expected !== "boolean") return fail("expected a boolean on both sides");
    if (actual !== expected) return fail("");
    return;
  }
  if (/^u?int(\d+)?$/.test(type)) {
    const a = toBigInt(actual);
    const e = toBigInt(expected);
    if (a === null || e === null) return fail(`expected an integer on both sides for ${type}`);
    if (a !== e) return fail("");
    return;
  }
  if (type === "bytes" || /^bytes(\d+)$/.test(type)) {
    if (typeof actual !== "string" || typeof expected !== "string") return fail("expected hex bytes on both sides");
    if (actual.toLowerCase() !== expected.toLowerCase()) return fail("");
    return;
  }
  if (type === "string") {
    if (typeof actual !== "string" || typeof expected !== "string") return fail("expected a string on both sides");
    if (actual !== expected) return fail("");
    return;
  }
  throw new CalldataMismatchError(`${label}.${path}`, `${label}: argument ${path} has ABI type "${type}", which this check does not compare.`);
}

export interface CalldataExpectation {
  data: string | undefined;
  abi: Abi | readonly unknown[];
  functionName: string;
  args: readonly unknown[];
  label: string;
}

/** Throws unless `data` is exactly `functionName(...args)` with nothing appended. */
export function assertCalldata(expectation: CalldataExpectation): void {
  const { data, abi, functionName, args, label } = expectation;
  if (typeof data !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(data) || data.length < 10) {
    throw new CalldataMismatchError(`${label}.data`, `${label}: the API returned unusable calldata where a ${functionName}() call was expected.`);
  }
  const candidates = (abi as readonly AbiFunctionLike[]).filter((item) => item?.type === "function" && item.name === functionName);
  const abiFunction = candidates.length === 1 ? candidates[0] : candidates.find((item) => (item.inputs?.length ?? 0) === args.length);
  if (!abiFunction) {
    throw new CalldataMismatchError(`${label}.abi`, `${label}: the pinned ABI has no ${functionName}() with ${args.length} arguments.`);
  }
  let decoded: { functionName: string; args?: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi: abi as Abi, data: data as Hex }) as typeof decoded;
  } catch {
    throw new CalldataMismatchError(`${label}.data`, `${label}: the calldata does not decode as ${functionName}().`);
  }
  if (decoded.functionName !== functionName) {
    throw new CalldataMismatchError(`${label}.functionName`, `${label}: the calldata calls ${decoded.functionName}() but you asked for ${functionName}().`);
  }
  const decodedArgs = decoded.args ?? [];
  const inputs = abiFunction.inputs ?? [];
  if (decodedArgs.length !== inputs.length || inputs.length !== args.length) {
    throw new CalldataMismatchError(`${label}.args`, `${label}: the calldata carries ${decodedArgs.length} arguments for ${functionName}() but ${args.length} were expected.`);
  }
  inputs.forEach((input, index) => assertArgEquals(decodedArgs[index], args[index], input, input.name || `arg${index}`, label));
  let canonical: Hex;
  try {
    canonical = encodeFunctionData({ abi: abi as Abi, functionName, args: decodedArgs as unknown[] });
  } catch {
    throw new CalldataMismatchError(`${label}.data`, `${label}: the calldata cannot be encoded again from its own arguments.`);
  }
  if (canonical.toLowerCase() !== data.toLowerCase()) {
    throw new CalldataMismatchError(`${label}.data`, `${label}: the calldata carries bytes beyond its arguments.`);
  }
}

/** Throws unless `actual` is `expected`, compared as addresses. */
export function assertTarget(actual: string | undefined, expected: string, label: string): void {
  if (typeof actual !== "string" || actual.toLowerCase() !== expected.toLowerCase()) {
    throw new UnexpectedTargetError(`${label}.to`, `${label}: the call goes to ${actual ?? "(none)"} but the expected contract is ${expected}.`);
  }
}
