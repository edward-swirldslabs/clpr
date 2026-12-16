import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "user-account-run-"));
  vi.stubEnv("YAHCLI_DIR", dir);
  vi.stubEnv("YAHCLI_LOG_DIR", path.join(dir, "logs"));
  vi.stubEnv("GENERATED_STATE_FILE", path.join(dir, "generated.json"));
  vi.stubEnv("PRODUCT", "clpr");
  vi.stubEnv("HIERO_USER_ACCOUNT_CHANNEL_OPERATOR", "");
  vi.resetModules();
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function fakeCreator(network: string, id: string): void {
  const launcher = path.join(dir, "yahcli");
  fs.writeFileSync(launcher, `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> '${dir}/calls'
mkdir -p '${dir}/${network}/keys'
touch '${dir}/${network}/keys/account${id}.pem' '${dir}/${network}/keys/account${id}.pass'
echo 'SUCCESS - account num=${id} has been created'
`, { mode: 0o755 });
  vi.stubEnv("YAHCLI_LAUNCHER", launcher);
}

describe("ordinary user account provisioning", () => {
  it("creates a funded account with payer 2, and reuses it", async () => {
    fakeCreator("localhost", "1001");
    const { ensureHieroUserAccount, hieroUserPayer, FUNDING_HBAR } = await import("./hiero-user-accounts.js");
    expect(await ensureHieroUserAccount("channel-operator")).toBe("1001");
    expect(await ensureHieroUserAccount("channel-operator")).toBe("1001");
    expect(hieroUserPayer("channel-operator")).toBe("1001");
    const calls = fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("-n localhost -p 2 accounts create");
    expect(calls[0]).toContain(`--amount ${FUNDING_HBAR} --denomination hbar --memo clpr-e2e user:`);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "generated.json"), "utf8")).values.HIERO_USER_ACCOUNT_CHANNEL_OPERATOR).toBe("1001");
  });

  it("rejects a recorded system account even when its key files exist", async () => {
    fakeCreator("localhost", "1001");
    fs.mkdirSync(path.join(dir, "localhost/keys"), { recursive: true });
    for (const ext of ["pem", "pass"]) fs.writeFileSync(path.join(dir, `localhost/keys/account2.${ext}`), "fixture");
    vi.stubEnv("HIERO_USER_ACCOUNT_CHANNEL_OPERATOR", "2");
    const { ensureHieroUserAccount } = await import("./hiero-user-accounts.js");
    await expect(ensureHieroUserAccount("channel-operator")).rejects.toThrow(/not a user account/);
    expect(fs.existsSync(path.join(dir, "calls"))).toBe(false);
  });
});
