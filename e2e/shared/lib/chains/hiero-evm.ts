import type { ethers } from "ethers";
import { HIERO_EVM_NATIVE_DECIMALS, HIERO_GAS_LIMITS, WEIBAR_PER_TINYBAR, type GasFamily } from "./hiero.js";
import { EvmClient } from "./evm.js";

/**
 * Hiero's smart-contract service over its JSON-RPC relay. The Hiero EVM quirks live here and in hiero.ts:
 *   - every write goes out at a fixed gas limit for its family, never at an estimate;
 *   - so `attempt` sends a write that may revert, and a revert comes back as the mined status, with no
 *     data (estimating would revert without data anyway);
 *   - the relay carries value in weibars and the EVM reads tinybars.
 *
 * A fresh EVM address receives here as anywhere: native value creates its account, and that account
 * takes HTS tokens through automatic association.
 */
export class HieroEvmClient extends EvmClient {
  override readonly nativeDecimals: number = HIERO_EVM_NATIVE_DECIMALS;

  override gasOverrides(family: GasFamily): ethers.Overrides {
    return { gasLimit: HIERO_GAS_LIMITS[family] };
  }

  override toRpcValue(amount: bigint): bigint {
    return amount * WEIBAR_PER_TINYBAR;
  }

  /** The relay reports whole tinybars, so this is exact. */
  override fromRpcValue(value: bigint): bigint {
    return value / WEIBAR_PER_TINYBAR;
  }
}
