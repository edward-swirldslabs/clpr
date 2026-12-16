/**
 * Resolves the per-repo refs and per-job env overrides the workflow should
 * use, then writes them to the GitHub Actions $GITHUB_OUTPUT and $GITHUB_ENV
 * files for downstream steps to consume.
 *
 * Precedence (lowest → highest):
 *   1. e2e-refs.json defaults (always applied)
 *   2. INPUT_REFS — a JSON object of per-repo ref overrides, e.g.
 *      {"hiero-consensus-node":"my-branch"}; a non-empty value wins
 *   3. INPUT_SOURCE_REPO + INPUT_SOURCE_SHA (a sibling-triggered run)
 *   4. INPUT_ENV_OVERRIDES JSON (env vars, not refs)
 *
 * Each sibling's GitHub repository is its default owner's, unless a `$repositories`
 * object (repo → owner/name) names another: e2e-refs.json's, with INPUT_REFS' own
 * `$repositories` merged over it.
 *
 * Inputs are read from env vars (the workflow exports them as INPUT_*).
 * INPUT_PRODUCT (clpr) selects which siblings the run checks out.
 * Outputs written:
 *   $GITHUB_OUTPUT:
 *     <repo_with_underscores>=<ref> for each repo (hiero_consensus_node, …)
 *     siblings=<JSON array of {repo, ref, key, repository}> for INPUT_PRODUCT's
 *       repos, in REPOS order — the workflow checks out, validates and records
 *       exactly these, so none of those steps name a repo or its owner
 *     sibling_count=<length of siblings>
 *     source=<defaults|dispatch-inputs>
 *     test_suites=<comma-separated resolved suite list>
 *   $GITHUB_ENV:
 *     <KEY>=<VAL> for each entry in the merged env_overrides map
 *     (multi-line values are emitted using GH's heredoc form so newlines
 *      in values can't inject extra env vars)
 *
 * Security posture:
 *   - Ref values (from dispatch inputs) are rejected if they contain CR/LF —
 *     prevents $GITHUB_OUTPUT line injection.
 *   - env_overrides keys must match /^[A-Z_][A-Z0-9_]*$/ and values are
 *     emitted via $GITHUB_ENV's heredoc form, blocking the
 *     `value\nGH_TOKEN=evil` line-injection vector.
 */
import { readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

// Every external sibling repo a run can use. Each must have a key in shared/e2e-refs.json. The
// smart contracts and the endpoint are directories of this mono-repo, built in place, so they
// are no siblings here.
const REPOS = ["hiero-consensus-node"] as const;
type Repo = (typeof REPOS)[number];

// The GitHub repository a sibling comes from when no `$repositories` entry names one:
// hiero-ledger/<repo>. Keep in step with e2e_repo_slug in shared/scripts/helpers/helpers.sh.
const defaultRepositoryOf = (repo: Repo) => "hiero-ledger/" + repo;

// The key, in e2e-refs.json and in INPUT_REFS, of the repo → owner/name map. Its `$`
// prefix keeps it out of every loop over the refs file's repos.
const REPOSITORIES_KEY = "$repositories";
const REPOSITORY_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

// Parses a `$repositories` object. An unknown repo or a malformed owner/name exits, so a
// typo can't quietly build the default repository.
function parseRepositories(label: string, raw: unknown): Partial<Record<Repo, string>> {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    console.error(`resolve-refs: ${label} must be a JSON object of repo → owner/name, e.g. {"hiero-consensus-node":"my-org/hiero-consensus-node"}`);
    process.exit(1);
  }
  const repositories: Partial<Record<Repo, string>> = {};
  for (const [repo, value] of Object.entries(raw)) {
    if (!(REPOS as readonly string[]).includes(repo)) {
      console.error(`resolve-refs: ${label} names unknown repo '${repo}' (known: ${REPOS.join(", ")})`);
      process.exit(1);
    }
    if (typeof value !== "string" || !REPOSITORY_RE.test(value.trim())) {
      console.error(`resolve-refs: ${label}['${repo}'] must be a GitHub owner/name, got ${JSON.stringify(value)}`);
      process.exit(1);
    }
    repositories[repo as Repo] = value.trim();
  }
  return repositories;
}

// The siblings each product's run checks out and records in run-meta.json, in REPOS order.
const PRODUCT_REPOS: Record<string, readonly Repo[]> = {
  clpr: REPOS,
};

// Suite names are lowercase, may contain `:` namespace separators (e.g.
// `clpr:happy`) and `-`.
const TEST_SUITE_RE = /^[a-z][a-z0-9:-]*$/;

// Test suites are NOT hardcoded here — they are derived from package.json's
// `scripts`, the single source of truth the workflow actually invokes via
// `npm run test:<suite>`. Every `test:<suite>` script is a selectable suite
// (e.g. `test:clpr`, `test:clpr:happy`, `test:unit`), and the
// default-of-all set follows the project's own `test` script (what `npm test`
// runs). Add or rename a suite by editing package.json alone; this resolver
// and the workflows pick it up with no code change.
function loadTestSuites(dir: string): { known: Set<string>; defaults: string[] } {
  let scripts: Record<string, string> = {};
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    scripts = pkg.scripts ?? {};
  } catch (err) {
    console.error(`resolve-refs: failed to read package.json from ${dir}: ${(err as Error).message}`);
    process.exit(1);
  }
  const known = new Set<string>();
  for (const name of Object.keys(scripts)) {
    const m = /^test:(.+)$/.exec(name);
    if (m) known.add(m[1]);
  }
  // In the scenario-driven model the workflow selects work via `--scenarios`
  // (scenario ids from the catalog), not package.json `test:<suite>` scripts.
  // An empty `known`/`defaults` here means "no package-script suite set"; the
  // per-product orchestrator applies the catalog's default scenario set when no
  // `--scenarios` is passed. So this no longer hard-fails.
  const defaults: string[] = [];
  for (const m of (scripts["test"] ?? "").matchAll(/\btest:([a-z0-9:-]+)/g)) {
    if (known.has(m[1])) defaults.push(m[1]);
  }
  return { known, defaults: Array.from(new Set(defaults)) };
}

const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const REF_FORBIDDEN_RE = /[\r\n]/;

const projectDir = process.env.PROJECT_DIR ?? process.cwd();

// Derived from package.json (see loadTestSuites) — never hardcoded here.
const { known: knownTestSuites, defaults: packageDefaultSuites } = loadTestSuites(projectDir);

const githubOutput = process.env.GITHUB_OUTPUT;
const githubEnv = process.env.GITHUB_ENV;
if (!githubOutput || !githubEnv) {
  console.error("resolve-refs: GITHUB_OUTPUT and GITHUB_ENV must be set");
  process.exit(2);
}

// Inputs (workflow exports as INPUT_<NAME_UPPER>)
const envOverridesJson = (process.env.INPUT_ENV_OVERRIDES ?? "").trim();
const testSuitesInput = (process.env.INPUT_TEST_SUITES ?? "").trim();
const defaultTestSuitesInput = (process.env.INPUT_DEFAULT_TEST_SUITES ?? "").trim();

const product = (process.env.INPUT_PRODUCT ?? "").trim();
const productRepos = PRODUCT_REPOS[product];
if (!productRepos) {
  console.error(`resolve-refs: INPUT_PRODUCT must be one of ${Object.keys(PRODUCT_REPOS).join(", ")} (got '${product}')`);
  process.exit(1);
}

// 1. Load e2e-refs.json defaults.
const defaultsRaw = JSON.parse(readFileSync(join(projectDir, "shared", "e2e-refs.json"), "utf8"));
const defaults = {} as Record<Repo, string>;
for (const repo of REPOS) {
  const v = defaultsRaw?.[repo];
  if (typeof v !== "string" || v.length === 0) {
    console.error(`resolve-refs: e2e-refs.json is missing or has non-string entry for '${repo}'`);
    process.exit(1);
  }
  defaults[repo] = v;
}
const fileRepositories = parseRepositories(`e2e-refs.json's ${REPOSITORIES_KEY}`, defaultsRaw?.[REPOSITORIES_KEY]);

// INPUT_REFS: one JSON object of per-repo overrides, keyed by repo name. It replaces the
// one-input-per-repo dispatch form, so adding a sibling needs no new workflow input. An
// unknown key is rejected rather than ignored, so a typo can't silently test the default.
// Its `$repositories` entry, the same shape as e2e-refs.json's, changes where a repo
// comes from for this run only.
const refOverrides: Partial<Record<Repo, string>> = {};
let inputRepositories: Partial<Record<Repo, string>> = {};
const refsJson = (process.env.INPUT_REFS ?? "").trim();
if (refsJson) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(refsJson);
  } catch (err) {
    console.error(`resolve-refs: refs is not valid JSON: ${(err as Error).message}`);
    process.exit(1);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.error(`resolve-refs: refs must be a JSON object of repo → ref, e.g. {"hiero-consensus-node":"my-branch"}`);
    process.exit(1);
  }
  for (const [repo, ref] of Object.entries(parsed)) {
    if (repo === REPOSITORIES_KEY) {
      inputRepositories = parseRepositories(`refs' ${REPOSITORIES_KEY}`, ref);
      continue;
    }
    if (!(REPOS as readonly string[]).includes(repo)) {
      console.error(`resolve-refs: refs names unknown repo '${repo}' (known: ${REPOS.join(", ")})`);
      process.exit(1);
    }
    if (typeof ref !== "string") {
      console.error(`resolve-refs: refs['${repo}'] must be a string, got ${typeof ref}`);
      process.exit(1);
    }
    if (ref.trim()) refOverrides[repo as Repo] = ref.trim();
  }
}

// A source repo's trigger workflow dispatches with a generic
// (source_repo, source_sha) pair rather than a repo-specific ref, so one trigger
// workflow can be shared verbatim across every source repo. The triggering PR's
// head SHA (source_sha) doubles as the ref to test: route it onto the matching
// repo's ref override here, keyed on source_repo. Pinning by SHA (not branch)
// means the suite tests exactly the commit the result status is later posted to
// — no branch-moved race.

console.log("pre-refOverrides", refOverrides);

const sourceRepo = (process.env.INPUT_SOURCE_REPO ?? "").trim();
const sourceSha = (process.env.INPUT_SOURCE_SHA ?? "").trim();

console.log("source_repo", sourceRepo);
console.log("source_sha", sourceSha);

if (sourceRepo && sourceSha) {
  // A run triggered from a repo the harness doesn't build would test the defaults and post
  // its result to a commit it never ran.
  if (!(REPOS as readonly string[]).includes(sourceRepo)) {
    console.error(`resolve-refs: source_repo '${sourceRepo}' is not a sibling this harness builds (known: ${REPOS.join(", ")})`);
    process.exit(1);
  }
  refOverrides[sourceRepo as Repo] = sourceSha;
}

console.log("post-refOverrides", refOverrides);

// Reject any ref containing CR/LF early — they would corrupt $GITHUB_OUTPUT.
// (Runs after the source_ref injection above so it's validated too.)
for (const [repo, ref] of Object.entries(refOverrides)) {
  if (ref && REF_FORBIDDEN_RE.test(ref)) {
    console.error(`resolve-refs: ref for ${repo} contains a newline/CR; rejecting`);
    process.exit(1);
  }
}

// 2. Parse env-override JSON (must be a flat string→string map)
let inlineEnv: Record<string, string> = {};
if (envOverridesJson) {
  try {
    const parsed = JSON.parse(envOverridesJson);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("env_overrides must be a JSON object");
    }
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v !== "string") throw new Error(`env_overrides[${k}] must be a string, got ${typeof v}`);
      inlineEnv[k] = v;
    }
  } catch (err) {
    console.error(`resolve-refs: invalid env_overrides JSON: ${(err as Error).message}`);
    process.exit(1);
  }
}

// 3. Compose final refs (defaults < individual overrides)
const finalRefs: Record<Repo, string> = { ...defaults };
for (const repo of REPOS) {
  const override = refOverrides[repo];
  if (override) finalRefs[repo] = override;
}
const repositories: Partial<Record<Repo, string>> = { ...fileRepositories, ...inputRepositories };
const repositoryOf = (repo: Repo) => repositories[repo] ?? defaultRepositoryOf(repo);

// 4. Auto-emit the per-repo *_REF env vars (SETUP_REF_ENV_KEY) so setup.sh pins each sibling repo via its
// `checkout_ref` path instead of falling through to a branch guard or an
// unpinned fast-forward. actions/checkout leaves a SHA/tag checkout in detached
// HEAD, which guarded repos (hiero-consensus-node) reject with
// "is on 'HEAD', expected '<branch>'".
// Emitting CLPR_<COMPONENT>_REF=<resolved ref> makes setup.sh check out exactly
// what we resolved, sidestepping both.
//
// We emit when:
//   - a dispatch input explicitly overrode the ref (honor exactly what the
//     operator typed — branch, tag, or SHA: an explicit pin is never the
//     *accidental* stale checkout the guards exist to catch; it's the "pin a
//     specific ref" escape hatch the guard messages point operators at); or
//   - the resolved ref is itself SHA-shaped (e.g. an e2e-refs.json default pin
//     to an in-flight PR HEAD). Branch/tag defaults are left alone so their
//     guards still apply on scheduled runs.
const SETUP_REF_ENV_KEY: Partial<Record<Repo, string>> = {
  "hiero-consensus-node":   "HIERO_REF",
};
// A "pin" is a full 40-hex commit SHA. Anything shorter (7–39 hex) or
// non-hex is treated as a branch/tag to resolve/track, not a pin — an
// abbreviated SHA can't be `git fetch`ed or `ls-remote`d directly, and a
// short all-hex string is ambiguous with a branch name. This 40-hex rule is
// the single classification shared by resolve-refs.ts and checkout_ref.
const SHA_RE = /^[0-9a-f]{40}$/i;
const autoEnv: Record<string, string> = {};
for (const repo of REPOS) {
  const key = SETUP_REF_ENV_KEY[repo];
  if (!key) continue;
  // Priority: explicit dispatch override → SHA-shaped resolved ref (default
  // pin). Both are CRLF-safe: refOverrides was validated above, and a
  // SHA_RE match is pure hex.
  const override = refOverrides[repo];
  let value: string | undefined;
  if (override) value = override;
  else if (SHA_RE.test(finalRefs[repo])) value = finalRefs[repo];
  if (!value) continue;
  autoEnv[key] = value;
}

// 5. Compose final env (auto < inline) — validate keys
const finalEnv: Record<string, string> = {
  ...autoEnv,
  ...inlineEnv,
};
for (const key of Object.keys(finalEnv)) {
  if (!ENV_KEY_RE.test(key)) {
    console.error(`resolve-refs: env_overrides key '${key}' must match /^[A-Z_][A-Z0-9_]*$/`);
    process.exit(1);
  }
}

// 6. Tag where the values came from (for the run report).
let source = "defaults";
if (Object.values(refOverrides).some((v) => v) || Object.keys(inputRepositories).length > 0) source = "dispatch-inputs";

// 7. Resolve test_suites (input < default).
//
// Precedence (low → high):
//   1. INPUT_DEFAULT_TEST_SUITES (per-workflow fallback) or, when unset, the
//      package.json-derived default suite set (what `npm test` runs)
//   2. INPUT_TEST_SUITES — dispatch-time override, comma- or whitespace-
//      separated (e.g. "happy,relay" or "happy relay unit").
//
// Reject any unknown / malformed suite name early so a typo in the dispatch
// input doesn't silently fall back to the default and surprise the operator.
function parseSuitesList(label: string, raw: string | string[]): string[] {
  const items = Array.isArray(raw)
    ? raw
    : raw.split(/[,\s]+/).map((s) => s.trim()).filter((s) => s.length > 0);
  for (const s of items) {
    if (!TEST_SUITE_RE.test(s)) {
      console.error(`resolve-refs: ${label} contains malformed suite name '${s}'`);
      process.exit(1);
    }
    // Suites are scenario ids (from clpr/scenarios.ts),
    // NOT package.json test:<suite> scripts. They are validated against the
    // scenario catalog downstream by the planner (which errors clearly on an
    // unknown id), so no package-script membership check here.
  }
  void knownTestSuites; // retained for the format contract; membership no longer gated
  // Deduplicate while preserving order so callers can express a meaningful
  // suite sequence (e.g. fast suites first).
  return Array.from(new Set(items));
}

let resolvedSuites = defaultTestSuitesInput
  ? parseSuitesList("INPUT_DEFAULT_TEST_SUITES", defaultTestSuitesInput)
  : packageDefaultSuites.slice();
if (testSuitesInput) {
  resolvedSuites = parseSuitesList("INPUT_TEST_SUITES", testSuitesInput);
}

// 8. Emit refs/siblings/source/test_suites to $GITHUB_OUTPUT (refs already CRLF-validated above)
const outputLines: string[] = [];
// Step-output names can't contain `-`, so each repo's is its name with `_`.
const keyFor = (repo: Repo) => repo.replace(/-/g, "_");
for (const repo of REPOS) {
  outputLines.push(`${keyFor(repo)}=${finalRefs[repo]}`);
}
const siblings = productRepos.map((repo) => ({ repo, ref: finalRefs[repo], key: keyFor(repo), repository: repositoryOf(repo) }));
outputLines.push(`siblings=${JSON.stringify(siblings)}`);
outputLines.push(`sibling_count=${siblings.length}`);
outputLines.push(`source=${source}`);
outputLines.push(`test_suites=${resolvedSuites.join(",")}`);
console.log(`test suites resolved to: ${resolvedSuites.join(",")}`);
appendFileSync(githubOutput, outputLines.join("\n") + "\n");

// 8b. Also emit the resolved refs as shared/e2e-refs.local.json — the overlay
// the setup scripts read via load_e2e_refs/resolve_ref (helpers.sh). This is
// the file-based half of the single-source-of-truth path: local runs and CI
// both resolve each sibling from e2e-refs.json (+ this overlay) through the
// same shell code. The $GITHUB_ENV *_REF emission below is kept in
// parallel during migration; once the setup scripts read only this file,
// that emission is removed. The merged `$repositories` goes with them, so e2e_repo_slug
// in the same job names the repository this run checked out.
const resolvedOverlay: Record<string, unknown> = {
  $comment: `Written by resolve-refs.ts (source: ${source}). Gitignored — do not commit.`,
};
if (Object.keys(repositories).length > 0) resolvedOverlay[REPOSITORIES_KEY] = repositories;
for (const repo of REPOS) {
  resolvedOverlay[repo] = finalRefs[repo];
}
writeFileSync(
  join(projectDir, "shared", "e2e-refs.local.json"),
  JSON.stringify(resolvedOverlay, null, 2) + "\n",
);

// 9. Emit env vars to $GITHUB_ENV using the heredoc form so newlines in
// values cannot inject additional KEY=VAL lines (no token clobbering).
// Format:  KEY<<DELIM\nVAL\nDELIM\n  — DELIM is a random 32-byte hex so it
// cannot appear inside any conceivable value.
const envChunks: string[] = [];
for (const [k, v] of Object.entries(finalEnv)) {
  const delim = `EOF_${randomBytes(16).toString("hex")}`;
  if (v.includes(delim)) {
    // Astronomically unlikely with 128 bits of entropy, but bail rather than risk it.
    console.error(`resolve-refs: failed to allocate a unique heredoc delimiter for env key '${k}'`);
    process.exit(1);
  }
  envChunks.push(`${k}<<${delim}\n${v}\n${delim}`);
}
if (envChunks.length > 0) appendFileSync(githubEnv, envChunks.join("\n") + "\n");

// 10. Human-readable summary to the job log
console.log(`source: ${source}`);
console.log(`${product} checks out: ${siblings.map((s) => s.repo).join(", ")}`);
console.log("refs:");
for (const repo of REPOS) {
  const from = repositories[repo] ? `  (from ${repositories[repo]})` : "";
  console.log(`  ${repo.padEnd(22)} ${finalRefs[repo]}${from}`);
}
if (Object.keys(finalEnv).length > 0) {
  console.log("env_overrides:");
  for (const [k, v] of Object.entries(finalEnv)) console.log(`  ${k}=${v.includes("\n") ? "(multi-line)" : v}`);
}
