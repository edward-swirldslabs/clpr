import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parseProfileArgs, readChanged } from "./profile-plan.js";

describe("the profile planner's flags", () => {
  it("reads the profile and the run's inputs", () => {
    expect(parseProfileArgs(["--profile", "manual", "--explain", "--out", "plan.json", "--cases", "R1, TH*", "--bind", "source=eth1,host=hiero1"])).toEqual({
      profile: "manual",
      explain: true,
      out: "plan.json",
      cases: ["R1", "TH*"],
      bind: { source: "eth1", host: "hiero1" },
      check: "fail",
    });
    expect(parseProfileArgs(["--profile", "pr"])).toEqual({ profile: "pr", explain: false, check: "fail" });
  });

  it("reads what CI gives it: the presets, the change and its base, where the summary goes, and how a gap fails", () => {
    expect(
      parseProfileArgs(["--profile", "pr", "--scenarios", "clpr-a, clpr-b clpr-c", "--changed", "changed.txt", "--base", "abc123", "--summary", "s.md", "--check", "warn"]),
    ).toEqual({ profile: "pr", explain: false, scenarios: ["clpr-a", "clpr-b", "clpr-c"], changed: "changed.txt", base: "abc123", summary: "s.md", check: "warn" });
  });

  it("reads a sibling's change: its repo, and the values a run focuses on", () => {
    expect(parseProfileArgs(["--profile", "pr", "--repo", "clpr-smart-contracts", "--changed", "c.txt", "--focus", "prover:qbft, proof:hiero"])).toEqual({
      profile: "pr",
      explain: false,
      repo: "clpr-smart-contracts",
      changed: "c.txt",
      focus: ["prover:qbft", "proof:hiero"],
      check: "fail",
    });
  });

  it("refuses a missing or unknown profile, an unknown flag, a flag without its value, and a bad --bind or --check", () => {
    expect(() => parseProfileArgs(["--explain"])).toThrow("--profile <id> is required");
    expect(() => parseProfileArgs(["--profile", "hourly"])).toThrow('unknown profile "hourly": use pr | push | nightly | manual');
    expect(() => parseProfileArgs(["--profile", "pr", "--shard", "x"])).toThrow('unknown flag "--shard"');
    expect(() => parseProfileArgs(["--profile", "pr", "--cases", "--explain"])).toThrow("--cases needs a value");
    expect(() => parseProfileArgs(["--profile", "pr", "--changed"])).toThrow("--changed needs a value");
    expect(() => parseProfileArgs(["--profile", "pr", "--base"])).toThrow("--base needs a value");
    expect(() => parseProfileArgs(["--profile", "pr", "--repo"])).toThrow("--repo needs a value");
    expect(() => parseProfileArgs(["--profile", "cross-repo"])).toThrow("--profile cross-repo plans a sibling's change: give its --repo <repo>");
    expect(() => parseProfileArgs(["--profile", "pr", "--focus", "--explain"])).toThrow("--focus needs a value");
    expect(() => parseProfileArgs(["--profile", "pr", "--bind", "source"])).toThrow('--bind takes role=network pairs (got "source")');
    expect(() => parseProfileArgs(["--profile", "pr", "--check", "soft"])).toThrow('--check takes fail or warn (got "soft")');
  });

  it("reads one changed path per line", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "changed-")), "changed.txt");
    fs.writeFileSync(file, "clpr/test/a.test.ts\n\n  other/x.ts \n");
    expect(readChanged(file)).toEqual(["clpr/test/a.test.ts", "other/x.ts"]);
    fs.writeFileSync(file, "");
    expect(readChanged(file)).toEqual([]);
  });
});
