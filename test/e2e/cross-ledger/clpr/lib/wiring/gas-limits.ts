import { withGasHeadroom } from "#shared/gas-headroom.js";

/**
 * The least gas a `createChannel` is sent with. A peer verifier's cost depends on the proof it checks
 * and on the chain's gas schedule, and a verifier that calls another contract is under-estimated by
 * `eth_estimateGas` (the 63/64 rule), so the limit is the estimate with headroom, never below this floor.
 */
export const CREATE_CHANNEL_MIN_GAS = 8_000_000n;

/** The gas limit for a `createChannel` whose node estimate is `estimate`. */
export function createChannelGasLimit(estimate: bigint): bigint {
  const withHeadroom = withGasHeadroom(estimate);
  return withHeadroom > CREATE_CHANNEL_MIN_GAS ? withHeadroom : CREATE_CHANNEL_MIN_GAS;
}
