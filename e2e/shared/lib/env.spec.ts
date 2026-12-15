import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyDevKeyDefaults, DEV_KEY_DEFAULTS } from "./env.js";
import { PROJECT_DIR } from "./paths.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("DEV_KEY_DEFAULTS", () => {
  it("holds the defaults set-env-vars.sh exports, so a vitest run signs with the keys setup used", () => {
    const script = fs.readFileSync(path.join(PROJECT_DIR, "shared/scripts/helpers/set-env-vars.sh"), "utf8");
    for (const [key, value] of Object.entries(DEV_KEY_DEFAULTS)) {
      const line = new RegExp(`^export ${key}="\\$\\{${key}:-([^}]*)\\}"$`, "m").exec(script);
      expect(line?.[1], `set-env-vars.sh's default for ${key}`).toBe(value);
    }
  });
});

describe("applyDevKeyDefaults", () => {
  it("fills a deployer key that is unset or blank", () => {
    vi.stubEnv("DEPLOYER_PRIVATE_KEY", undefined);
    applyDevKeyDefaults();
    expect(process.env.DEPLOYER_PRIVATE_KEY).toBe(DEV_KEY_DEFAULTS.DEPLOYER_PRIVATE_KEY);
    vi.stubEnv("DEPLOYER_PRIVATE_KEY", "");
    applyDevKeyDefaults();
    expect(process.env.DEPLOYER_PRIVATE_KEY).toBe(DEV_KEY_DEFAULTS.DEPLOYER_PRIVATE_KEY);
  });

  it("keeps a key the shell, .env or the store set", () => {
    vi.stubEnv("DEPLOYER_PRIVATE_KEY", "0x01");
    applyDevKeyDefaults();
    expect(process.env.DEPLOYER_PRIVATE_KEY).toBe("0x01");
  });
});
