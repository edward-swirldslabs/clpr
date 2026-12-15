import { describe, expect, it } from "vitest";
import { endpointMap, networkForYahcli, networkOfResource, reachedByCommand } from "./network-endpoints.js";

describe("network endpoints", () => {
  it("maps the endpoint of each interface a network exposes, with Mirror Node as hiero1's", () => {
    const endpoints = endpointMap({});
    expect(Object.fromEntries(endpoints)).toMatchObject({
      "localhost:8545": "besu1",
      "localhost:37546": "hiero1",
      "localhost:50211": "hiero1",
      "localhost:5551": "hiero1",
      "localhost:5052": "eth1",
    });
  });

  it("follows the environment's endpoints, and fails on one claimed by two networks", () => {
    expect(endpointMap({ BESU_RPC_URL: "http://127.0.0.1:9000" }).get("localhost:9000")).toBe("besu1");
    expect(() => endpointMap({ BESU2_RPC_URL: "http://localhost:8545" })).toThrow("localhost:8545 is an endpoint of both besu1 and besu2");
  });

  it("names the network each yahcli name reaches", () => {
    expect(networkForYahcli("localhost")).toBe("hiero1");
    expect(networkForYahcli("somewhere")).toBe("somewhere");
  });

  it("maps a network's pods and services by its release, and Solo's names to hiero1", () => {
    expect(networkOfResource("besu-0")).toBe("besu1");
    expect(networkOfResource("pod/besu2-0")).toBe("besu2");
    expect(networkOfResource("network-node1-0")).toBe("hiero1");
    expect(networkOfResource("svc/haproxy-node1-svc")).toBe("hiero1");
    expect(networkOfResource("deployment/mirror-1-rest")).toBe("hiero1");
    expect(networkOfResource("clpr-relay-besu-clpr-evm-endpoint-89f5cbff5-wds64")).toBeUndefined();
  });

  it("maps a kubectl command by the resources it names before --, and anything else outside any network", () => {
    expect(reachedByCommand("kubectl", ["-n", "default", "exec", "-i", "network-node1-0", "--", "cat", "besu-0"])).toEqual([{ network: "hiero1" }]);
    expect(reachedByCommand("/usr/bin/kubectl", ["port-forward", "pod/besu2-0", ":8545"])).toEqual([{ network: "besu2" }]);
    expect(reachedByCommand("kubectl", ["scale", "deployment/clpr-relay-besu", "--replicas=0"])).toEqual([
      { outside: "kubectl scale deployment/clpr-relay-besu --replicas=0", via: "kubectl" },
    ]);
  });

  it("maps a yahcli command by its -n, and ignores other commands", () => {
    expect(reachedByCommand("/x/yahcli/yahcli", ["-c", "/x/yahcli-config.yml", "-n", "localhost", "accounts"])).toEqual([{ network: "hiero1" }]);
    expect(reachedByCommand("java", ["-jar", "/x/yahcli.jar", "-n", "localhost"])).toEqual([{ network: "hiero1" }]);
    expect(reachedByCommand("/x/yahcli", ["-n", "nowhere"])).toEqual([{ outside: "yahcli -n nowhere", via: "yahcli" }]);
    expect(reachedByCommand("/x/yahcli", ["accounts"])).toEqual([{ outside: "yahcli without -n", via: "yahcli" }]);
    expect(reachedByCommand("tar", ["xf", "-"])).toEqual([]);
  });
});
