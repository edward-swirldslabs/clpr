import { describe, expect, it } from "vitest";
import { ENVIRONMENTS, environmentVariables } from "#catalog/environments.js";
import { coreKeys } from "#clpr/wiring/networks.js";
import { FIXTURE_ENVIRONMENTS } from "#shared/catalog/environments.fixture.js";
import { channelKeys } from "./channels.js";

// The registry lists the variables an external environment's `.env` must hold. For CLPR, the code that names the
// keys is the source of truth: channelKeys (clpr/lib/wiring/pairs.ts) for a channel, coreKeys for an EVM network's
// ClprService. A key the code renames must reach the registry, or a run would fail on a value its template never
// asked for and its preflight never named. The spec fixtures stand in while the registry holds none.
describe.each([...Object.values(ENVIRONMENTS), ...Object.values(FIXTURE_ENVIRONMENTS)])("environment $id", (env) => {
  const declared = new Set(environmentVariables(env, "clpr"));

  it("declares the keys of the besu1↔hiero1 main channel", () => {
    const { channelIdKey, connectorIdKey } = channelKeys("besu1", "hiero1");
    expect([channelIdKey, connectorIdKey].filter((key) => !declared.has(key))).toEqual([]);
  });

  it("declares besu1's ClprService and CAIP-2 id, as its core keys name them", () => {
    const { clprService, caipChainId } = coreKeys("besu1");
    expect([clprService, caipChainId].filter((key) => !declared.has(key))).toEqual([]);
  });

  it("asks for no ping-pong address: the tests deploy their own applications", () => {
    expect([...declared].filter((key) => key.startsWith("PING_PONG_"))).toEqual([]);
  });
});
