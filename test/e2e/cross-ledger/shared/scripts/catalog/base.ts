/**
 * The base commit a change is compared with: its network catalog, for the probe slices, and its
 * plans, for the plan diff. Both are read from the base's own code, since a change to the catalog or to
 * the planner moves a plan.
 *
 *   readBaseNetworks  the base's catalog/networks.ts, imported from a copy. It imports only types, so a
 *                     copy imports standalone.
 *   planBase          the base checked out in a temporary git worktree, with this checkout's
 *                     node_modules, and each product's profile planned there by the base's own
 *                     <product>/scripts/plan.ts with planArgs's flags. The worktree is removed
 *                     afterwards, whatever happens.
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { IMPACT } from "#catalog/impact.js";
import { PROJECT_DIR } from "#shared/paths.js";

const git = (args: readonly string[]) =>
  execFileSync("git", args, { cwd: PROJECT_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

const failure = (e: unknown) => {
  const err = e as { stderr?: string; message?: string };
  return (err.stderr?.trim() || err.message || String(e)).split("\n")[0];
};

/** `ref` as a full commit SHA. Throws when it names no commit. */
export function resolveCommit(ref: string): string {
  try {
    return git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim();
  } catch {
    throw new Error(`the base "${ref}" names no commit here: fetch it first`);
  }
}

/** The base's network catalog (catalog/networks.ts, NETWORKS). Throws, saying why, when it can't be read. */
export async function readBaseNetworks(ref: string): Promise<Record<string, unknown>> {
  const sha = resolveCommit(ref);
  let source: string;
  try {
    source = git(["show", `${sha}:catalog/networks.ts`]);
  } catch (e) {
    throw new Error(`the base ${sha.slice(0, 12)} has no catalog/networks.ts: ${failure(e)}`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "base-networks-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), '{ "type": "module" }\n');
    const file = path.join(dir, "networks.ts");
    fs.writeFileSync(file, source);
    const { NETWORKS } = (await import(pathToFileURL(file).href)) as { NETWORKS?: Record<string, unknown> };
    if (!NETWORKS || typeof NETWORKS !== "object") throw new Error("it exports no NETWORKS");
    return NETWORKS;
  } catch (e) {
    throw new Error(`couldn't read the base ${sha.slice(0, 12)}'s catalog/networks.ts: ${(e as Error).message}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** One profile's plan of one product at the base: its plan file's JSON, or why there is none. */
export interface BasePlan {
  product: string;
  profile: string;
  plan?: unknown;
  error?: string;
}

/** The base's plans, and its commit. */
export interface BasePlans {
  sha: string;
  plans: BasePlan[];
}

/** Runs `tasks`, at most `limit` at once, and resolves with their results in order. */
async function pool<T>(tasks: readonly (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

/** The last lines of a failed run's output: its error. */
const tail = (output: string) =>
  output
    .trim()
    .split("\n")
    .filter((line) => line.trim())
    .slice(-3)
    .join(" / ");

/**
 * The flags the base's planner plans `profile` with, writing the plan file to `out`. The head plans each
 * profile with no inputs, so the base does too. `cross-repo` is the exception: its CLI needs a repo, and this
 * repo's adds no focus, which leaves the `pr` baseline the head plans.
 */
export function planArgs(profile: string, out: string): string[] {
  return ["--profile", profile, ...(profile === "cross-repo" ? ["--repo", IMPACT.repo] : []), "--out", out];
}

/** The base's own planner, for one product and profile, in the base's worktree. */
function planOne(worktree: string, out: string, product: string, profile: string): Promise<BasePlan> {
  const file = path.join(out, `${product}-${profile}.json`);
  const env = { ...process.env };
  // The base's planner answers to this run only through its plan file: no annotations, no job summary.
  delete env.GITHUB_ACTIONS;
  delete env.GITHUB_STEP_SUMMARY;
  return new Promise((resolve) => {
    const child = spawn(path.join(worktree, "node_modules", ".bin", "tsx"), [`${product}/scripts/plan.ts`, ...planArgs(profile, file)], {
      cwd: worktree,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (e) => resolve({ product, profile, error: e.message }));
    // The planner exits 1 on a plan-time check gap after writing the file, so the file decides.
    child.on("close", () => {
      if (!fs.existsSync(file)) return resolve({ product, profile, error: tail(output) || "it wrote no plan file" });
      try {
        resolve({ product, profile, plan: JSON.parse(fs.readFileSync(file, "utf8")) });
      } catch (e) {
        resolve({ product, profile, error: `its plan file isn't JSON: ${(e as Error).message}` });
      }
    });
  });
}

/**
 * Each of `products`' `profiles` planned at `ref` by the base's own planner. Throws when the base can't
 * be checked out; a profile the base can't plan has an `error` instead of a `plan`.
 */
export async function planBase(ref: string, products: readonly string[], profiles: readonly string[], { limit = 5 } = {}): Promise<BasePlans> {
  const sha = resolveCommit(ref);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-base-"));
  const worktree = path.join(dir, "base");
  const out = path.join(dir, "plans");
  const modules = path.join(worktree, "node_modules");
  fs.mkdirSync(out);
  try {
    try {
      git(["worktree", "add", "--detach", "--quiet", worktree, sha]);
    } catch (e) {
      throw new Error(`couldn't check out the base ${sha.slice(0, 12)}: ${failure(e)}`);
    }
    fs.symlinkSync(path.join(PROJECT_DIR, "node_modules"), modules, "dir");
    const tasks = products.flatMap((product) => profiles.map((profile) => () => planOne(worktree, out, product, profile)));
    return { sha, plans: await pool(tasks, limit) };
  } finally {
    // The symlink first, so nothing removing the worktree can reach this checkout's node_modules.
    try {
      if (fs.lstatSync(modules).isSymbolicLink()) fs.unlinkSync(modules);
    } catch {
      // Never made: the worktree couldn't be checked out.
    }
    try {
      git(["worktree", "remove", "--force", worktree]);
    } catch {
      // Not registered, or already gone: prune below forgets it either way.
    }
    fs.rmSync(dir, { recursive: true, force: true });
    try {
      git(["worktree", "prune"]);
    } catch {
      // Nothing to prune.
    }
  }
}
