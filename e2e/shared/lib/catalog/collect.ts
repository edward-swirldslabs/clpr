/**
 * The test titles of the files the scenarios run, as vitest collects them. Under the enumeration
 * (E2E_PLAN=enumerate) `bindCases` registers each case a file binds once, on a placeholder binding, so
 * `vitest list` names every case the file registers, runs nothing and needs no environment. vitest lists
 * neither a skipped test nor a todo, so a test counts only when it would run: a `describe` gated on the
 * environment opens under the enumeration (`enumerating()`, runtime.ts) for its tests to be listed.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ENUMERATE, PLAN_ENV, SHARD_ENV } from "./plan.js";

/** One test, as vitest lists it. */
export interface TestTitle {
  /** The file the test runs in (repo-relative): a test file, or a unit spec. */
  file: string;
  /** Where in `file` the test is registered. */
  line: number;
  /** The catalog IDs the title carries: none when it doesn't start with one. */
  ids: string[];
  /** An e2e test (`*.test.ts`), or a unit spec. */
  kind: "e2e" | "unit";
}

/** The leading `<ID> — ` or `<ID>+<ID> — ` of a title. */
const TITLE_IDS = /^([A-Z][A-Za-z0-9-]*(?:\+[A-Z][A-Za-z0-9-]*)*) — /;

/** The catalog IDs a title starts with: none unless it starts `<ID> — ` or `<ID>+<ID> — `. */
export const idsOf = (text: string): string[] => text.match(TITLE_IDS)?.[1].split("+") ?? [];

/** The `[<area>] {role=network …} > ` label bindCases puts before every test it registers. */
const BINDING_LABEL = /^\[[^\]]+\] \{[^}]*\} > /;

/** One entry of `vitest list --json`. */
interface Listed {
  name: string;
  file: string;
  location?: { line: number };
}

/**
 * `vitest list --json --includeTaskLocation` output as test titles. A test's name is its suites' and
 * its own title joined by " > ", and the IDs are read from the first part that starts with them.
 */
export function listedTitles(listed: unknown, root: string): TestTitle[] {
  if (!Array.isArray(listed)) throw new Error("vitest list --json: not a list of tests");
  return (listed as Listed[]).map((entry) => {
    const file = path.relative(root, entry.file).split(path.sep).join("/");
    const parts = entry.name.replace(BINDING_LABEL, "").split(" > ");
    let ids: string[] = [];
    for (let i = 0; i < parts.length && ids.length === 0; i++) ids = idsOf(parts.slice(i).join(" > "));
    return { file, line: entry.location?.line ?? 0, ids, kind: file.endsWith(".test.ts") ? "e2e" : "unit" };
  });
}

export interface Collected {
  titles: TestTitle[];
  /** Why collecting failed: vitest's exit and the end of its output. */
  failure?: string;
}

const stripColor = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

/** vitest's account of a failed collection: its first error and where in a test file it was raised, else its last lines. */
export function failureOf(output: string): string {
  const lines = stripColor(output).split("\n").map((line) => line.trim());
  const error = lines.find((line) => /^\w*Error\b/.test(line));
  if (!error) return lines.filter(Boolean).slice(-15).join("\n");
  const at = lines.find((line) => /^❯ .*\.(test|spec)\.ts:\d+/.test(line));
  return at ? `${error} (${at.slice(2)})` : error;
}

/** Run `command`, resolving with its exit and its output once it ends. */
function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; signal: NodeJS.Signals | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, output }));
  });
}

/** Collect the titles of `files` (repo-relative) with `vitest list` under `config`, under the enumeration. */
export async function collectTitles(root: string, config: string, files: readonly string[]): Promise<Collected> {
  if (files.length === 0) return { titles: [] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-list-"));
  // vitest writes the list to a file: what the tests print goes to stdout. Collecting needs no
  // parallelism, and one worker leaves the CPU to whatever runs alongside (the unit suite, say).
  const out = path.join(dir, "list.json");
  try {
    const result = await run(
      path.join(root, "node_modules", ".bin", "vitest"),
      ["list", `--json=${out}`, "--includeTaskLocation", "--maxWorkers=1", "-c", config, ...files],
      root,
      { ...process.env, [PLAN_ENV]: ENUMERATE, [SHARD_ENV]: "" },
    );
    if (result.status !== 0 || !fs.existsSync(out)) {
      return { titles: [], failure: `vitest list exited ${result.status ?? result.signal}: ${failureOf(result.output)}` };
    }
    return { titles: listedTitles(JSON.parse(fs.readFileSync(out, "utf8")), root) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
