/**
 * Map a consensus or block timestamp to the part of the run that produced it.
 *
 * The test runners write one `windows.jsonl` record per test file. Files run
 * one at a time, so windows don't overlap; the tolerance absorbs clock skew
 * between the runner and the node and the relay's delivery lag. Anything
 * before the first window is setup, anything after the last is `post`
 * (relays still delivering, the collector itself).
 */
import * as fs from "fs";
import type { Phase } from "./model.js";

export interface TestWindow {
  file: string;
  startMs: number;
  endMs: number;
  exit: number;
}

export interface Attribution {
  phase: Phase;
  suite?: string;
}

export const BETWEEN_FILES = "(between files)";
export const AMBIGUOUS = "(ambiguous)";

export function readWindows(file: string): TestWindow[] {
  if (!fs.existsSync(file)) return [];
  const out: TestWindow[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as { file?: string; start_ms?: number; end_ms?: number; exit?: number };
      if (typeof r.file === "string" && typeof r.start_ms === "number" && typeof r.end_ms === "number") {
        out.push({ file: r.file, startMs: r.start_ms, endMs: r.end_ms, exit: r.exit ?? 0 });
      }
    } catch {
      // A torn last line from a killed runner; the rest still counts.
    }
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

export class Attributor {
  constructor(
    private readonly windows: readonly TestWindow[],
    private readonly toleranceMs = 2000,
  ) {}

  get hasWindows(): boolean {
    return this.windows.length > 0;
  }

  attribute(ms: number | undefined): Attribution {
    if (ms === undefined || !this.windows.length) return { phase: "unknown" };
    const first = this.windows[0];
    const last = this.windows[this.windows.length - 1];
    if (ms < first.startMs - this.toleranceMs) return { phase: "setup" };
    if (ms > last.endMs + this.toleranceMs) return { phase: "post" };
    const matches = this.windows.filter((w) => ms >= w.startMs - this.toleranceMs && ms <= w.endMs + this.toleranceMs);
    if (matches.length === 1) return { phase: "tests", suite: matches[0].file };
    if (matches.length > 1) {
      // Inside one window proper beats being in another's tolerance band.
      const strict = matches.filter((w) => ms >= w.startMs && ms <= w.endMs);
      return { phase: "tests", suite: strict.length === 1 ? strict[0].file : AMBIGUOUS };
    }
    return { phase: "tests", suite: BETWEEN_FILES };
  }
}
