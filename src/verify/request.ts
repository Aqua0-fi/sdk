// Checks a request for Aqua0 to open a market on an EVM chain.
import { expiryOf } from "../expiry.js";
import { isAddress, zeroAddress } from "viem";
import { getEvmChainAddresses } from "../addresses/index.js";
import { checkEvmOpenMarketIntent } from "../client/mapping.js";
import { UnexpectedValueError, VerificationError } from "../errors.js";
import type { PreparedRequest, VerificationReport } from "../types.js";
import { evmMarketId } from "./market-id.js";

export function verifyRequest(prepared: PreparedRequest): VerificationReport {
  const { intent, chainId, payment } = prepared;
  if (prepared.kind !== "request" || prepared.version !== 1) throw new VerificationError("kind", "Not a version 1 request.");
  if (intent.chainId !== chainId) throw new VerificationError("chainId", "The prepared chain differs from the intent's chain.");
  getEvmChainAddresses(chainId);
  checkEvmOpenMarketIntent(intent);
  const id = evmMarketId(intent);
  if (prepared.strategyId !== id) throw new VerificationError("strategyId", `The market you asked for is ${id}, not ${prepared.strategyId}.`);
  const checks = [`market ${id} is worked out from your pair, fee${intent.range ? ", range" : ""} and the pinned ${intent.venue} contract`];
  if (payment) {
    expiryOf(prepared.expiresAt);
    if (!isAddress(payment.to) || payment.to === zeroAddress) throw new VerificationError("payment.to", "The payment names no account.");
    if (!/^[1-9][0-9]{0,77}$/.test(payment.value)) throw new UnexpectedValueError("payment.value", "The payment is not an amount.");
    if (BigInt(payment.value) > BigInt(intent.maxNetworkFee)) {
      throw new UnexpectedValueError("payment.value", `The payment of ${payment.value} is above your maxNetworkFee of ${intent.maxNetworkFee}.`);
    }
    checks.push(`pays ${payment.value} of the native token to ${payment.to}, an account the API names, within your maxNetworkFee`);
  } else checks.push("takes no payment");
  return { kind: "request", checks };
}
