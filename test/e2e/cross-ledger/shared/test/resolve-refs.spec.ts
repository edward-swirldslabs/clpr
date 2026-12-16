/**
 * Runs .github/scripts/resolve-refs.ts as a subprocess, the way the e2e workflow
 * does, against a temp PROJECT_DIR holding this repo's real shared/e2e-refs.json
 * with hiero-consensus-node on a branch (REFS), or another variant.
 *
 * The workflow checks out, validates and records exactly the `siblings` this
 * emits, so these pin down: which repos each product gets, in what order, how
 * the `refs` JSON input and source_repo/source_sha override them, and that a bad
 * `refs` input or a source_repo the harness doesn't build fails the run instead
 * of quietly testing the defaults, and which GitHub repository a `$repositories`
 * entry makes a sibling come from.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const SCRIPT = path.join(REPO_ROOT, ".github/scripts/resolve-refs.ts");
const COMMITTED_REFS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "shared/e2e-refs.json"), "utf8")) as Record<string, string>;
// The committed file with hiero-consensus-node on a branch, whatever it is pinned to there.
const REFS: Record<string, string> = { ...COMMITTED_REFS, "hiero-consensus-node": "main" };
const SHA = "a".repeat(40);

const CLPR_REPOS = ["hiero-consensus-node"];
const repositoryOf = (repo: string) => `hiero-ledger/${repo}`;


let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});

type Result = { status: number | null; stderr: string; outputs: Record<string, string>; env: string; overlay?: Record<string, unknown> };

function resolve(inputs: Record<string, string>, refs: Record<string, unknown> = REFS): Result {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resolve-refs-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "shared"));
  fs.writeFileSync(path.join(dir, "shared/e2e-refs.json"), JSON.stringify(refs));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: {} }));
  const out = path.join(dir, "github-output");
  const env = path.join(dir, "github-env");
  fs.writeFileSync(out, "");
  fs.writeFileSync(env, "");
  const r = spawnSync("npx", ["tsx", SCRIPT], {
    env: { ...process.env, PROJECT_DIR: dir, GITHUB_OUTPUT: out, GITHUB_ENV: env, ...inputs },
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const outputs: Record<string, string> = {};
  for (const line of fs.readFileSync(out, "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) outputs[line.slice(0, i)] = line.slice(i + 1);
  }
  const overlayFile = path.join(dir, "shared/e2e-refs.local.json");
  const overlay = fs.existsSync(overlayFile) ? JSON.parse(fs.readFileSync(overlayFile, "utf8")) : undefined;
  return { status: r.status, stderr: r.stderr ?? "", outputs, env: fs.readFileSync(env, "utf8"), overlay };
}

const siblings = (r: Result) =>
  JSON.parse(r.outputs.siblings) as { repo: string; ref: string; key: string; repository: string }[];

describe("resolve-refs.ts siblings", () => {
  it("gives CLPR its own repos, in order, at their e2e-refs.json refs", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr" });
    expect(r.status).toBe(0);
    expect(siblings(r)).toEqual(
      CLPR_REPOS.map((repo) => ({ repo, ref: REFS[repo], key: repo.replace(/-/g, "_"), repository: repositoryOf(repo) })),
    );
    expect(r.outputs.sibling_count).toBe(String(CLPR_REPOS.length));
    expect(r.outputs.source).toBe("defaults");
  });

  it("applies a `refs` override to the siblings, the per-repo output and the setup env", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr", INPUT_REFS: '{"hiero-consensus-node":"my-branch"}' });
    expect(r.status).toBe(0);
    expect(siblings(r).find((s) => s.repo === "hiero-consensus-node")?.ref).toBe("my-branch");
    expect(r.outputs.hiero_consensus_node).toBe("my-branch");
    expect(r.outputs.source).toBe("dispatch-inputs");
    expect(r.env).toMatch(/^HIERO_REF<<EOF_[0-9a-f]+\nmy-branch\n/m);
  });

  it("takes a blank `refs` value as no override, not an empty ref", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr", INPUT_REFS: '{"hiero-consensus-node":""}' });
    expect(r.status).toBe(0);
    expect(siblings(r).find((s) => s.repo === "hiero-consensus-node")?.ref).toBe(REFS["hiero-consensus-node"]);
  });

  it("lets a sibling-triggered run's source_sha win over a `refs` entry for the same repo", () => {
    const r = resolve({
      INPUT_PRODUCT: "clpr",
      INPUT_REFS: '{"hiero-consensus-node":"my-branch"}',
      INPUT_SOURCE_REPO: "hiero-consensus-node",
      INPUT_SOURCE_SHA: SHA,
    });
    expect(r.status).toBe(0);
    expect(siblings(r).find((s) => s.repo === "hiero-consensus-node")?.ref).toBe(SHA);
  });

  it("rejects a `refs` key that isn't a known repo, naming it", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr", INPUT_REFS: '{"clpr-heiro":"typo"}' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/unknown repo 'clpr-heiro'/);
  });

  it.each([
    ["not JSON", "hiero-consensus-node=main", /not valid JSON/],
    ["an array", '["hiero-consensus-node"]', /must be a JSON object/],
    ["a non-string ref", '{"hiero-consensus-node":1}', /must be a string/],
    ["a ref with a newline", '{"hiero-consensus-node":"a\\nb"}', /newline/],
  ])("rejects `refs` that is %s", (_label, refs, message) => {
    const r = resolve({ INPUT_PRODUCT: "clpr", INPUT_REFS: refs });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
  });

  it("requires a known product", () => {
    expect(resolve({}).status).toBe(1);
    expect(resolve({ INPUT_PRODUCT: "nope" }).stderr).toMatch(/INPUT_PRODUCT must be one of clpr \(got 'nope'\)/);
  });
});

describe("resolve-refs.ts e2e-refs.json", () => {
  it("resolves the committed e2e-refs.json", () => {
    expect(resolve({ INPUT_PRODUCT: "clpr" }, COMMITTED_REFS).status).toBe(0);
  });

  it("writes every sibling to the overlay", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr" });
    expect(r.status).toBe(0);
    expect(r.overlay).toHaveProperty("hiero-consensus-node", REFS["hiero-consensus-node"]);
  });

  it("rejects an e2e-refs.json that misses a sibling, naming it", () => {
    const { "hiero-consensus-node": _hcn, ...withoutHcn } = REFS;
    const r = resolve({ INPUT_PRODUCT: "clpr" }, withoutHcn);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/missing or has non-string entry for 'hiero-consensus-node'/);
  });

  it("rejects a sibling-triggered run from a repo the harness doesn't build, naming it", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr", INPUT_SOURCE_REPO: "clpr-besu", INPUT_SOURCE_SHA: SHA });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/source_repo 'clpr-besu' is not a sibling this harness builds/);
  });
});

describe("resolve-refs.ts $repositories", () => {
  const PRIVATE = "my-org/hiero-consensus-node-fork";
  const hcn = (r: Result) => siblings(r).find((s) => s.repo === "hiero-consensus-node");

  it("checks a repo out from the repository e2e-refs.json's $repositories names, and the rest from their defaults", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr" }, { ...REFS, $repositories: { "hiero-consensus-node": PRIVATE } });
    expect(r.status).toBe(0);
    expect(hcn(r)).toMatchObject({ ref: REFS["hiero-consensus-node"], repository: PRIVATE });
    for (const s of siblings(r).filter((s) => s.repo !== "hiero-consensus-node")) {
      expect(s.repository).toBe(repositoryOf(s.repo));
    }
    expect(r.outputs.source).toBe("defaults");
    expect(r.overlay).toHaveProperty("$repositories", { "hiero-consensus-node": PRIVATE });
  });

  it("lets the dispatch's $repositories override the file's, for this run", () => {
    const r = resolve(
      { INPUT_PRODUCT: "clpr", INPUT_REFS: JSON.stringify({ $repositories: { "hiero-consensus-node": PRIVATE }, "hiero-consensus-node": "v0.80.0-rc.4" }) },
      { ...REFS, $repositories: { "hiero-consensus-node": "someone/hiero-consensus-node" } },
    );
    expect(r.status).toBe(0);
    expect(hcn(r)).toMatchObject({ ref: "v0.80.0-rc.4", repository: PRIVATE });
    expect(r.outputs.source).toBe("dispatch-inputs");
    expect(r.overlay).toHaveProperty("$repositories", { "hiero-consensus-node": PRIVATE });
  });

  it("marks a run whose dispatch names only a repository as dispatched", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr", INPUT_REFS: JSON.stringify({ $repositories: { "hiero-consensus-node": PRIVATE } }) });
    expect(r.status).toBe(0);
    expect(hcn(r)).toMatchObject({ ref: REFS["hiero-consensus-node"], repository: PRIVATE });
    expect(r.outputs.source).toBe("dispatch-inputs");
  });

  it("writes no $repositories to the overlay when nothing names one", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr" });
    expect(r.status).toBe(0);
    expect(r.overlay).not.toHaveProperty("$repositories");
  });

  it.each([
    ["an unknown repo", { "clpr-heiro": PRIVATE }, /names unknown repo 'clpr-heiro'/],
    ["a name with no owner", { "hiero-consensus-node": "hiero-consensus-node-fork" }, /must be a GitHub owner\/name/],
    ["a non-string name", { "hiero-consensus-node": 1 }, /must be a GitHub owner\/name/],
    ["an array", [PRIVATE], /must be a JSON object of repo → owner\/name/],
  ])("rejects an e2e-refs.json $repositories with %s", (_label, repositories, message) => {
    const r = resolve({ INPUT_PRODUCT: "clpr" }, { ...REFS, $repositories: repositories });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
  });

  it("rejects a dispatch $repositories with an unknown repo, naming it", () => {
    const r = resolve({ INPUT_PRODUCT: "clpr", INPUT_REFS: JSON.stringify({ $repositories: { "clpr-heiro": PRIVATE } }) });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/refs' \$repositories names unknown repo 'clpr-heiro'/);
  });
});
