import * as fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  yahcli: [] as { label: string; args: string[]; options: Record<string, unknown> }[],
  ensured: [] as string[],
  identities: [] as { privateKey: string; salt: string }[],
  derived: {} as { channelId?: string },
}));

vi.mock("#shared/yahcli.js", () => ({
  yahcli: (label: string, args: string[], options: Record<string, unknown> = {}) => {
    calls.yahcli.push({ label, args, options });
    if (args[1] === "generate-channel-identity") {
      fs.writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify(calls.derived));
    }
    return {};
  },
  createChannelDialect: () => ({ createChannel: "create-channel", channelIdFlag: "--channel-id" }),
}));
vi.mock("#shared/hiero-user-accounts.js", () => ({
  ensureHieroUserAccount: async (role: string) => {
    calls.ensured.push(role);
    return "1001";
  },
  hieroUserPayer: (role: string) => `payer-of-${role}`,
}));
vi.mock("#shared/connector-identity.js", () => ({
  writeConnectorIdentity: (privateKey: string, salt: string) => {
    calls.identities.push({ privateKey, salt });
    return "/identity.json";
  },
}));

import { createHieroChannel, createHieroConnector, yahcliChannelId } from "./hiero-channel.js";

const channelId = `0x${"11".repeat(32)}`;
const salt = `0x${"22".repeat(32)}`;

beforeEach(() => {
  calls.yahcli.length = 0;
  calls.ensured.length = 0;
  calls.identities.length = 0;
  calls.derived = {};
});

describe("createHieroChannel", () => {
  const channel = {
    logPrefix: "pair-",
    channelId,
    salt,
    peerVerifier: "0xpeer",
    verifierContract: "0.0.371",
    configProof: "0xconfig",
  };

  it("creates the channel as the channel operator, on the verifier contract and the peer's config proof", async () => {
    await createHieroChannel(channel);
    expect(calls.ensured).toEqual(["channel-operator"]);
    expect(calls.yahcli).toEqual([
      {
        label: "pair-create-channel",
        args: [
          "clpr", "create-channel",
          "--channel-id", channelId,
          "--salt", salt,
          "--peer-verifier", "0xpeer",
          "--verifier-contract", "0.0.371",
          "--config-proof-hex", "0xconfig",
        ],
        options: { payer: "payer-of-channel-operator" },
      },
    ]);
  });

  it("passes the peer's manifest proof after the config proof when there is one", async () => {
    await createHieroChannel({ ...channel, manifestProof: "0xmanifest" });
    expect(calls.yahcli[0].args.slice(-4)).toEqual(["--config-proof-hex", "0xconfig", "--endpoint-manifest-proof-hex", "0xmanifest"]);
  });
});

describe("createHieroConnector", () => {
  it("creates the connector as the connector operator, with the identity of its key and salt", async () => {
    await createHieroConnector({ logPrefix: "pair-", channelId, operatorKey: "0xkey", salt, connectorContract: "0.0.1234" });
    expect(calls.ensured).toEqual(["connector-operator"]);
    expect(calls.identities).toEqual([{ privateKey: "0xkey", salt }]);
    expect(calls.yahcli).toEqual([
      {
        label: "pair-create-connector",
        args: [
          "clpr", "create-connector",
          "--identity", "/identity.json",
          "--channel-id", channelId,
          "--connector-contract", "0.0.1234",
          "--locked-stake", "100000000",
        ],
        options: { payer: "payer-of-connector-operator" },
      },
    ]);
  });
});

describe("yahcliChannelId", () => {
  const identity = {
    local: { chainId: "eip155:298", serviceAddress: "0xlocal-service", verifier: "0xlocal-verifier" },
    peer: { chainId: "ledgerx:clpr-e2e", serviceAddress: "0xpeer-service", verifier: "0xpeer-verifier" },
    salt,
  };

  it("asks yahcli to derive the id from both sides and the salt, and returns the id it wrote", () => {
    calls.derived = { channelId };
    expect(yahcliChannelId("derive-id", identity)).toBe(channelId);
    expect(calls.yahcli).toHaveLength(1);
    const { label, args } = calls.yahcli[0];
    expect(label).toBe("derive-id");
    expect(args.slice(0, -2)).toEqual([
      "clpr", "generate-channel-identity",
      "--local-chain-id", "eip155:298",
      "--local-service", "0xlocal-service",
      "--local-verifier", "0xlocal-verifier",
      "--peer-chain-id", "ledgerx:clpr-e2e",
      "--peer-service", "0xpeer-service",
      "--peer-verifier", "0xpeer-verifier",
      "--salt", salt,
    ]);
    expect(args.at(-2)).toBe("--out");
  });

  it("fails when yahcli wrote no channel id", () => {
    expect(() => yahcliChannelId("derive-id", identity)).toThrow(/wrote no channelId/);
  });
});
