/**
 * Stage 6's concurrent schedule: the planned test files grouped into tracks, and the tracks into
 * phases, from each suite's declared SuitePlacement.
 */

import type { SuiteCatalog, SuitePlacement, TestPhase } from "./types.js";

/** Both products' first phase: the pure-logic specs, alone. */
export const UNIT_PHASE: TestPhase = {
  id: "unit",
  reason:
    "timing-sensitive specs (wait-for-response.spec.ts asserts 20 ms windows) fail under the CPU load of " +
    "concurrent tracks; the specs take ~10 s",
};

/** Both products' `unit` suite. */
export const UNIT_SUITE_PLACEMENT: SuitePlacement = { phase: UNIT_PHASE.id, sender: "none" };

export type TrackSender = NonNullable<SuitePlacement["sender"]>;

export interface TestTrack {
  id: string;
  sender: TrackSender;
  /** In planner order. */
  files: string[];
}

export interface ScheduledPhase {
  id: string;
  tracks: TestTrack[];
}

export interface TestSchedule {
  /** In run order; only the phases with at least one planned file. */
  phases: ScheduledPhase[];
}

type PlacementCatalog = Pick<SuiteCatalog, "suiteFiles" | "testPhases" | "suitePlacement">;

/**
 * Every rule a product's placement catalog breaks, one line each: a suite without a placement (or a
 * placement without a suite), an unknown, duplicate or unexplained phase, a missing reason, a track
 * whose suites disagree on the sender, and a track split across phases.
 */
export function suitePlacementProblems({ suiteFiles, testPhases, suitePlacement }: PlacementCatalog): string[] {
  const problems: string[] = [];
  const phaseIds = new Set<string>();
  for (const phase of testPhases) {
    if (phaseIds.has(phase.id)) problems.push(`phase "${phase.id}": declared twice`);
    phaseIds.add(phase.id);
    if (!phase.reason.trim()) problems.push(`phase "${phase.id}": no reason`);
  }
  for (const id of Object.keys(suiteFiles)) {
    if (!Object.hasOwn(suitePlacement, id)) problems.push(`suite "${id}": no placement declared`);
  }
  const tracks = new Map<string, { sender: TrackSender; phase: string; id: string }>();
  for (const [id, p] of Object.entries(suitePlacement)) {
    if (!Object.hasOwn(suiteFiles, id)) problems.push(`suite "${id}": declares a placement but is not in SUITE_FILES`);
    if (!phaseIds.has(p.phase)) problems.push(`suite "${id}": unknown phase "${p.phase}"`);
    const sender = p.sender ?? "own";
    if ((p.track !== undefined || sender === "deployer") && !p.reason?.trim()) {
      problems.push(`suite "${id}": ${p.track !== undefined ? `track "${p.track}"` : 'sender "deployer"'} without a reason`);
    }
    const trackId = p.track ?? id;
    const first = tracks.get(trackId);
    if (!first) {
      tracks.set(trackId, { sender, phase: p.phase, id });
      continue;
    }
    if (first.sender !== sender) {
      problems.push(`track "${trackId}": suite "${first.id}" sends as "${first.sender}", suite "${id}" as "${sender}"`);
    }
    if (first.phase !== p.phase) {
      problems.push(`track "${trackId}": suite "${first.id}" is in phase "${first.phase}", suite "${id}" in "${p.phase}"`);
    }
  }
  return problems;
}

/**
 * Schedule `files` (vitest targets in planner order) by their suites' placement. Throws, naming every
 * offender, on a file no suite maps to or a catalog rule broken.
 */
export function scheduleSuites(files: string[], catalog: PlacementCatalog): TestSchedule {
  const { suiteFiles, testPhases, suitePlacement } = catalog;
  const problems = suitePlacementProblems(catalog);
  const idOf = new Map(Object.entries(suiteFiles).map(([id, file]) => [file, id]));
  for (const file of files) {
    if (!idOf.has(file)) problems.push(`file "${file}": not in SUITE_FILES`);
  }
  if (problems.length > 0) {
    throw new Error(`Cannot schedule the test suites:\n  ${problems.join("\n  ")}`);
  }

  const phases: ScheduledPhase[] = testPhases.map((phase) => ({ id: phase.id, tracks: [] }));
  for (const file of files) {
    const id = idOf.get(file)!;
    const placement = suitePlacement[id];
    const phase = phases.find((p) => p.id === placement.phase)!;
    const trackId = placement.track ?? id;
    const track = phase.tracks.find((t) => t.id === trackId);
    if (track) track.files.push(file);
    else phase.tracks.push({ id: trackId, sender: placement.sender ?? "own", files: [file] });
  }
  return { phases: phases.filter((phase) => phase.tracks.length > 0) };
}

/**
 * The schedule for the shell runner (test-tracks.sh), in run order: a `phase <id>` line, then one
 * `track <id> <sender> <file>...` line per track of that phase.
 */
export function formatSchedule(schedule: TestSchedule): string {
  return schedule.phases
    .flatMap((phase) => [
      `phase ${phase.id}`,
      ...phase.tracks.map((track) => `track ${track.id} ${track.sender} ${track.files.join(" ")}`),
    ])
    .map((line) => `${line}\n`)
    .join("");
}
