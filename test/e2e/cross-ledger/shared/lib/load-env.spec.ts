import { afterEach, describe, expect, it, vi } from "vitest";

// load-env.ts is a side-effect module: each case imports a fresh copy.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("load-env (the stage scripts' .env loader)", () => {
  it("refuses an external environment outside the test runners, before it loads anything", async () => {
    vi.stubEnv("E2E_ENV", "staging");
    vi.stubEnv("E2E_ENV_RUNNER", "");
    await expect(import("./load-env.js")).rejects.toThrow(/only the test runners run against.*Unset E2E_ENV/);
  });

  it("loads on a local run", async () => {
    vi.stubEnv("E2E_ENV", "");
    await expect(import("./load-env.js")).resolves.toBeDefined();
  });
});
