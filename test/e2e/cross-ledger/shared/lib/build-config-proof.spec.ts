import { describe, expect, it } from "vitest";

import {
  adaptClprThrottlesForWireLayout,
  detectClprThrottleFieldLayout,
} from "./build-config-proof.js";

const throttles = {
  max_messages_per_bundle: 100,
  max_message_payload_bytes: 16_384,
  max_gas_per_message: 5_000_000,
  max_queue_depth: 1_024,
  max_sync_bytes: 1_000_000,
};

describe("CLPR throttle protobuf compatibility", () => {
  it("detects preserved and compact field numbering", () => {
    expect(detectClprThrottleFieldLayout(`
      uint32 max_message_payload_bytes = 3;
      uint64 max_sync_bytes = 6;
    `)).toBe("preserved");
    expect(detectClprThrottleFieldLayout(`
      uint32 max_message_payload_bytes = 2;
      uint64 max_sync_bytes = 5;
    `)).toBe("compact");
  });

  it("maps compact fields through the preserved helper without changing values", () => {
    expect(adaptClprThrottlesForWireLayout(throttles, "compact", "preserved")).toEqual({
      max_messages_per_bundle: 100,
      max_syncs_per_sec: 16_384,
      max_message_payload_bytes: 5_000_000,
      max_gas_per_message: 1_024,
      max_queue_depth: 1_000_000,
      max_sync_bytes: 0,
    });
  });

  it("leaves matching layouts unchanged", () => {
    expect(adaptClprThrottlesForWireLayout(throttles, "preserved", "preserved")).toEqual(throttles);
  });

  it("defaults existing callers to the checked-out helper layout", () => {
    expect(adaptClprThrottlesForWireLayout(throttles, undefined, "compact")).toEqual(throttles);
  });
});
