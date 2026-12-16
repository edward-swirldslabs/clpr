import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertHintsV2Checkout, deployHieroVerifierStack } from "./deploy-clpr-core.js";

const V2_CLI = "usage: cli.ts <mode> --rpc-url <url>  env: HINTS_VERIFIER, HIERO_VERIFIER";
const LEDGER_ID_CLI = "usage: cli.ts <mode> --rpc-url <url> [--ledger-id <0x...>] [--auto-enable]";
const PINNED_KEY_CLI = "usage: cli.ts <mode> --rpc-url <url> [--pinned-key-hash <0x...>] [--auto-enable]";

const tmp: string[] = [];
function checkoutWithCli(source: string | null): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "csc-"));
  tmp.push(root);
  if (source !== null) {
    fs.mkdirSync(path.join(root, "script", "deploy"), { recursive: true });
    fs.writeFileSync(path.join(root, "script", "deploy", "cli.ts"), source);
  }
  return root;
}
afterEach(() => {
  for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("assertHintsV2Checkout", () => {
  it("accepts a checkout whose deploy CLI deploys a HintsVerifier", () => {
    expect(() => assertHintsV2Checkout(checkoutWithCli(V2_CLI))).not.toThrow();
  });

  it.each([
    ["a ledger-id CLI", LEDGER_ID_CLI],
    ["a pinned-key CLI", PINNED_KEY_CLI],
    ["no CLI", null],
  ])("refuses a checkout with %s", (_what, cli) => {
    expect(() => assertHintsV2Checkout(checkoutWithCli(cli))).toThrow(/predates the v2 HieroVerifier/);
  });
});

describe("deployHieroVerifierStack", () => {
  it("refuses a checkout without the v2 stack before deploying anything", () => {
    expect(() =>
      deployHieroVerifierStack({
        repoRoot: checkoutWithCli(LEDGER_ID_CLI),
        // Nothing listens here, so reaching the deploy would fail with a different error.
        rpcUrl: "http://127.0.0.1:1",
        privateKey: "0x" + "11".repeat(32),
        owner: "0x" + "22".repeat(20),
        caip: "eip155:1",
        label: "besu1-test",
        clprService: "0x" + "33".repeat(20),
      }),
    ).toThrow(/predates the v2 HieroVerifier/);
  });
});
