// The id of an EVM market, worked out from what you asked for and the pinned adapters, never taken from the API.
import { encodeAbiParameters, keccak256, parseAbiParameters, type Hex } from "viem";
import { getEvmChainAddresses } from "../addresses/index.js";
import { InvalidInputError } from "../errors.js";
import type { EvmOpenMarketIntent } from "../types.js";

/** Uniswap V4 fee tiers, in hundredths of a basis point, and their tick spacing. */
const V4_TICK_SPACING: Record<number, number> = { 100: 1, 500: 10, 3000: 60, 10000: 200 };

// Uniswap's TickMath.getSqrtPriceAtTick, bit for bit.
const TICK_MULTIPLIERS: readonly bigint[] = [
  0xfff97272373d413259a46990580e213an,
  0xfff2e50f5f656932ef12357cf3c7fdccn,
  0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n,
  0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n,
  0xfe5dee046a99a2a811c461f1969c3053n,
  0xfcbe86c7900a88aedcffc83b479aa3a4n,
  0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n,
  0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n,
  0xa9f746462d870fdf8a65dc1f90e061e5n,
  0x70d869a156d2a1b890bb3df62baf32f7n,
  0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n,
  0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n,
  0x48a170391f7dc42444e8fa2n,
];

function sqrtPriceX96AtTick(tick: number): bigint {
  const abs = Math.abs(tick);
  let ratio = abs & 1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 1n << 128n;
  TICK_MULTIPLIERS.forEach((multiplier, i) => {
    if (abs & (2 << i)) ratio = (ratio * multiplier) >> 128n;
  });
  if (tick > 0) ratio = ((1n << 256n) - 1n) / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

const sqrtPriceE18AtTick = (tick: number) => (sqrtPriceX96AtTick(tick) * 10n ** 18n) >> 96n;

/** The strategy id of the market an intent opens, as a decimal string, which is what `prepareCommit` takes. */
export function evmMarketId(intent: Pick<EvmOpenMarketIntent, "chainId" | "venue" | "pair" | "fee" | "range">): string {
  const { chainId, venue, fee, range } = intent;
  const { v4Adapter, aquaAdapter, name } = getEvmChainAddresses(chainId);
  const [token0, token1] = intent.pair.map((t) => t.toLowerCase() as Hex).sort() as [Hex, Hex];
  const adapter = (venue === "v4" ? v4Adapter : aquaAdapter)?.toLowerCase() as Hex | undefined;
  if (!adapter) throw new InvalidInputError("venue", `${venue} is not on ${name}.`);
  if (venue === "v4") {
    const spacing = V4_TICK_SPACING[fee];
    if (spacing === undefined) throw new InvalidInputError("fee", `must be ${Object.keys(V4_TICK_SPACING).join(", ")} on Uniswap V4.`);
    return BigInt(keccak256(encodeAbiParameters(parseAbiParameters("address, address, uint24, int24, address"), [token0, token1, fee, spacing, adapter]))).toString();
  }
  const { tickLower, tickUpper } = range!;
  return BigInt(
    keccak256(
      encodeAbiParameters(parseAbiParameters("address, address, address, uint32, uint256, uint256"), [
        adapter,
        token0,
        token1,
        fee * 1000,
        sqrtPriceE18AtTick(tickLower),
        sqrtPriceE18AtTick(tickUpper),
      ]),
    ),
  ).toString();
}
