import { describe, expect, it } from "vitest";
import {
  ADMIN_PAYER,
  assertAdminPayerAllowed,
  detectClprDialect,
  detectEndpointManifestSupport,
} from "./yahcli.js";

/**
 * The dialect probe decides which commit-reveal command names a yahcli build
 * carries by reading its `clpr help` output (see clprDialect). These cases pin
 * the decision logic, including the one that motivated line-anchoring: prose
 * inside a command description that names a command must not flip detection.
 */
describe("detectClprDialect", () => {
  const channelHelp = [
    "Usage: yahcli clpr [COMMAND]",
    "Commands:",
    "  help                Display help information",
    "  register-channel    Registers a channel commitment",
    "  complete-channel    Completes (reveals) a channel",
  ].join("\n");

  const connectionHelp = [
    "Usage: yahcli clpr [COMMAND]",
    "Commands:",
    "  help                 Display help information",
    "  register-connection  Registers a connection commitment",
    "  complete-connection  Completes (reveals) a connection",
  ].join("\n");

  it("picks the channel commands from a help listing", () => {
    expect(detectClprDialect(channelHelp)).toMatchObject({
      registerChannel: "register-channel",
      completeChannel: "complete-channel",
      channelIdFlag: "--channel-id",
    });
  });

  it("picks create-channel from a hiero-consensus-node listing", () => {
    const createHelp = [
      "Usage: yahcli clpr [COMMAND]",
      "Commands:",
      "  help                Display help information",
      "  create-channel      Creates a channel",
    ].join("\n");
    expect(detectClprDialect(createHelp)).toMatchObject({ createChannel: "create-channel", channelIdFlag: "--channel-id" });
  });

  it("knows no other command set, so a connection-only listing fails detection", () => {
    expect(detectClprDialect(connectionHelp)).toBeNull();
  });

  it("ignores a command name inside description prose", () => {
    const prose = connectionHelp + "\n  gen-identity         Builds the identity for register-channel";
    expect(detectClprDialect(prose)).toBeNull();
  });

  it("returns null when no command set is listed", () => {
    expect(detectClprDialect("Usage: yahcli accounts [COMMAND]")).toBeNull();
  });
});

/**
 * The manifest probe decides whether a yahcli build requires (and can supply)
 * complete-channel's endpoint-manifest proof — see clprSupportsEndpointManifest.
 */
describe("detectEndpointManifestSupport", () => {
  const preManifestHelp = [
    "Usage: yahcli clpr [COMMAND]",
    "Commands:",
    "  help                      Display help information",
    "  complete-channel          Completes (reveals) a channel",
    "  get-ledger-configuration  Submits a ClprGetLedgerConfiguration query",
  ].join("\n");

  it("detects a build that lists get-endpoint-manifest", () => {
    const help =
      preManifestHelp + "\n  get-endpoint-manifest     Submits a ClprGetEndpointManifest query";
    expect(detectEndpointManifestSupport(help)).toBe(true);
  });

  it("rejects a pre-manifest build", () => {
    expect(detectEndpointManifestSupport(preManifestHelp)).toBe(false);
  });

  it("ignores the command name inside description prose", () => {
    const prose =
      preManifestHelp + "\n  gen-identity              Pairs with get-endpoint-manifest once available";
    expect(detectEndpointManifestSupport(prose)).toBe(false);
  });
});

describe("assertAdminPayerAllowed", () => {
  it("allows the admin payer for update-ledger-configuration and closing a channel", () => {
    for (const sub of ["update-ledger-configuration", "close-channel"]) {
      expect(() => assertAdminPayerAllowed(["clpr", sub], ADMIN_PAYER, "localhost")).not.toThrow();
    }
  });

  it("rejects the admin payer for any other clpr call on the Hiero node", () => {
    for (const sub of ["create-channel", "create-connector", "delete-connector", "get-endpoint-manifest"]) {
      expect(() => assertAdminPayerAllowed(["clpr", sub], ADMIN_PAYER, "localhost")).toThrow(/must not use the system payer/);
    }
  });

  it("rejects the admin payer for reads", () => {
    expect(() => assertAdminPayerAllowed(["clpr", "get-ledger-configuration"], ADMIN_PAYER, "localhost")).toThrow(/system payer/);
    expect(() => assertAdminPayerAllowed(["accounts", "balance"], ADMIN_PAYER, "localhost")).toThrow(/system payer/);
  });

  it("allows the admin payer to create, fund and probe accounts (network setup)", () => {
    for (const sub of ["create", "send", "info"]) {
      expect(() => assertAdminPayerAllowed(["accounts", sub], ADMIN_PAYER, "localhost")).not.toThrow();
    }
  });

  it("treats every id up to 0.0.1000 as a system payer and lets user payers through", () => {
    expect(() => assertAdminPayerAllowed(["clpr", "register-channel"], "1001", "localhost")).not.toThrow();
    expect(() => assertAdminPayerAllowed(["accounts", "balance"], "1001", "localhost")).not.toThrow();
    expect(() => assertAdminPayerAllowed(["clpr", "register-channel"], "1000", "localhost")).toThrow(/system payer/);
    expect(() => assertAdminPayerAllowed(["clpr", "register-channel"], "50", "localhost")).toThrow(/system payer/);
  });
});

