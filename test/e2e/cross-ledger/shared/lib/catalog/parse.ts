/**
 * The test catalog's parser.
 *
 * Each directory under docs/test-catalog/ holds one product's cases, in area files: markdown with
 * frontmatter (`area`, `owner`, `defaults`), then one `### <ID> — <title>` heading per case, each
 * followed by a fenced `yaml case` block. A case takes every pattern field it doesn't set from its
 * file's `defaults`; a field it does set replaces the default outright.
 *
 * Parsing validates each case on its own: the shape of every field, the spelling of every
 * capability against the registry, and that the case's pattern names only roles and route legs it
 * declares. Rules that span cases, such as unique IDs or references from one case to another, are
 * check.ts's.
 */

import * as fs from "fs";
import * as path from "path";
import YAML from "yaml";
import { z } from "zod";
import { CAPABILITIES, type Axis, type Level } from "#catalog/capabilities.js";
import { PROJECT_DIR } from "../paths.js";
import { levelOf, parseCapability } from "./facts.js";

/** Where the test catalog lives: one directory per product. */
export const TEST_CATALOG_DIR = path.join(PROJECT_DIR, "docs", "test-catalog");

/** A case ID: an uppercase letter, then letters, digits and hyphens. */
const ID = /^[A-Z][A-Za-z0-9-]*$/;
/** A role or route-leg name: a lowercase letter, then letters, digits and hyphens. */
const NAME = /^[a-z][A-Za-z0-9-]*$/;
/** The kind of behavior a case checks. Every live case carries exactly one `class:` tag. */
const CLASSES = ["happy", "failure-ack", "replay", "burst", "race", "reject-sync", "fault", "stress", "conformance"] as const;
/**
 * The tags a case may carry: its class, `probe`, `slow`, `known-issue`, and `usecase:<doc id>` per documented
 * use case it covers.
 */
const TAG = new RegExp(`^(class:(${CLASSES.join("|")})|probe|slow|known-issue|usecase:\\S+)$`);
const AXES = Object.keys(CAPABILITIES) as [Axis, ...Axis[]];

/** A string that must match `pattern`, reported as "<value> is not <what>". */
function matching(pattern: RegExp, what: string) {
  return z.string().superRefine((value, ctx) => {
    if (!pattern.test(value)) ctx.addIssue({ code: "custom", message: `${JSON.stringify(value)} is not ${what}` });
  });
}

const caseId = matching(ID, "a case ID");
/** A case ID, optionally qualified by its product as `<product>:<ID>`. */
const caseRef = matching(/^([a-z]+:)?[A-Z][A-Za-z0-9-]*$/, "a case ID");
const name = matching(NAME, "a role or route name");

/** A registered `axis:value`. The registry's error says how to register a new value. */
const capability = z.string().superRefine((ref, ctx) => {
  try {
    parseCapability(ref);
  } catch (e) {
    ctx.addIssue({ code: "custom", message: (e as Error).message });
  }
});

/**
 * A directed leg between two roles, and the edge values the edge it traverses must provide (`requires`). A case
 * covers a connection's edge only through its legs.
 */
const RouteSchema = z.strictObject({ name, from: z.string(), to: z.string(), requires: z.array(capability).optional() });

/** The fields that describe a case's pattern and what it is sensitive to. A file's `defaults` may set any of them. */
const PATTERN = {
  /**
   * Named slots a network fills, each with the node values it requires, and the node values it is held to
   * only for scheduling (`schedule`, see the case's).
   */
  roles: z.record(name, z.strictObject({ requires: z.array(capability), schedule: z.array(capability).optional() })),
  routes: z.array(RouteSchema),
  /** Groups of roles that must bind to different networks. */
  distinct: z.array(z.array(z.string()).min(2)),
  /** What the binding as a whole requires: scenario values, and node values that hold on the networks it uses. */
  requires: z.array(capability),
  /**
   * Requirements held only for scheduling, not because the case's code needs them: they keep a PR-type plan
   * short, and the nightly lifts them (`eligible.schedulingRequirements` in catalog/profiles.ts). They resolve
   * as `requires` does.
   */
  schedule: z.array(capability),
  /** The slots whose values change the code path: `<role>.<node axis>` or `<leg>.<edge axis>`. */
  varies: z.array(matching(/^[^.]+\.[^.]+$/, "a slot (<role>.<axis> or <leg>.<axis>)")),
  varyReason: z.string().min(1),
  /** The path depth at which an axis's values are compared, for a case that is sensitive only to its upper segments. */
  varyAt: z.partialRecord(z.enum(AXES), z.number().int().positive()),
};

const DefaultsSchema = z.strictObject(PATTERN).partial();

const FrontmatterSchema = z.strictObject({
  area: matching(/^[a-z]+(\/[a-z0-9-]+)+$/, "an area ID (<product>/<area>)"),
  owner: z.string().min(1),
  defaults: DefaultsSchema.default({}),
});

const StatusSchema = z.strictObject({
  lifecycle: z.enum(["proposed", "ready", "implemented"]),
  /** Where an implemented case asserts less than its title, and the case that would close each gap. */
  gaps: z.array(z.strictObject({ summary: z.string().min(1), followUp: caseRef.optional() })).optional(),
  /** Decisions the case waits for. A missing capability is a requirement instead, never a blocker. */
  blockedBy: z.array(matching(/^B-[A-Z0-9-]+$/, "a blocker ID (B-<NAME>)")).optional(),
  /** The suite elsewhere that covers the mechanics, and what this case still checks. */
  upstream: z.strictObject({ coveredBy: z.string().min(1), scope: z.string().min(1) }).optional(),
  deferred: z.string().min(1).optional(),
  /** The issue tracking the defect that the case's test is expected to fail on. */
  pin: z.strictObject({ issue: z.url() }).optional(),
});

const CaseBlockSchema = z.strictObject({
  id: caseId,
  /** The test title after `<ID> — `. `{role}` placeholders are filled from a binding; `${…}` ones by the test. */
  title: z.string().min(1),
  ...DefaultsSchema.shape,
  tags: z.array(matching(TAG, `a tag (class:<${CLASSES.join("|")}>, probe, slow, known-issue or usecase:<doc id>)`)).optional(),
  status: StatusSchema,
  priority: z.enum(["P1", "P2", "P3"]).optional(),
  star: z.boolean().optional(),
  refs: z.array(z.string().min(1)).optional(),
  /** Cases whose execution covers this one, fully or in part. */
  coveredBy: z.array(z.strictObject({ case: caseRef, kind: z.enum(["full", "partial"]), note: z.string().min(1) })).optional(),
  /**
   * Earlier cases of its area whose state the case uses: on each binding it runs on, those of them that bind there
   * run before it, and at least one must (check.ts holds the rules across cases, planner.ts and plan.ts the planning).
   */
  buildsOn: z
    .array(caseId)
    .min(1)
    .refine((ids) => new Set(ids).size === ids.length, "names a case twice")
    .optional(),
});

type Frontmatter = z.infer<typeof FrontmatterSchema>;
type CaseBlock = z.infer<typeof CaseBlockSchema>;

/** The pattern fields a file's `defaults` may set, and a case may set in their place. */
export type Pattern = z.infer<typeof DefaultsSchema>;
export type PatternField = keyof Pattern;
export type Route = z.infer<typeof RouteSchema>;
export type CaseStatus = z.infer<typeof StatusSchema>;

/** One case, with its file's defaults merged in. */
export type TestCase = Omit<CaseBlock, PatternField | "tags"> &
  Required<Pick<Pattern, "roles" | "routes" | "distinct" | "requires">> &
  Pick<Pattern, "schedule" | "varies" | "varyReason" | "varyAt"> & {
    tags: string[];
    product: string;
    area: string;
    /** The pattern fields the case's own block sets. It takes every other one from its file's defaults. */
    overrides: PatternField[];
    /** The area file, and the line of the case's `yaml case` fence in it. */
    file: string;
    line: number;
  };

/** What matching needs from a case: its roles, the legs between them, and what it requires. */
export type CasePattern = Pick<TestCase, "roles" | "routes" | "distinct" | "requires">;

/** Whether the case, or one of its roles, holds a requirement only for scheduling. */
export function hasSchedule(c: Pick<TestCase, "roles" | "schedule">): boolean {
  return (c.schedule?.length ?? 0) > 0 || Object.values(c.roles).some((role) => (role.schedule?.length ?? 0) > 0);
}

/** The case's pattern with its scheduling requirements applied: each `schedule` joins the `requires` beside it. */
export function withSchedule(c: CasePattern & Pick<TestCase, "schedule">): CasePattern {
  const roles = Object.fromEntries(Object.entries(c.roles).map(([role, r]) => [role, { requires: [...r.requires, ...(r.schedule ?? [])] }]));
  return { roles, routes: c.routes, distinct: c.distinct, requires: [...c.requires, ...(c.schedule ?? [])] };
}

export interface AreaFile {
  file: string;
  product: string;
  area: string;
  owner: string;
  defaults: Pattern;
  cases: TestCase[];
}

/** One thing wrong in the catalog: the file, the line, and what. */
export interface CatalogProblem {
  file: string;
  line: number;
  message: string;
}

/** One thing wrong with a case: where (a dotted field path) and what. */
interface Problem {
  path: string;
  message: string;
}

/** Why a value of each level other than node can't stand where a role's requirements go. */
const NOT_A_ROLE_VALUE: Record<Exclude<Level, "node">, string> = {
  edge: "edges are derived per route leg, so require it on the leg (routes[].requires)",
  scenario: "a role requires node values; put scenario values in the case's requires",
};

/** Why a value of each level other than edge can't stand where a route leg's requirements go. */
const NOT_A_LEG_VALUE: Record<Exclude<Level, "edge">, string> = {
  node: "a route leg requires edge values; put node values in a role's requires",
  scenario: "a route leg requires edge values; put scenario values in the case's requires",
};

/** The rules that relate one field of a merged case to another. Each field's own shape is the schema's job. */
function checkPattern(c: TestCase): Problem[] {
  const problems: Problem[] = [];
  const roles = Object.keys(c.roles);
  const legs = c.routes.map((r) => r.name);
  const isRole = (r: string) => roles.includes(r);
  const notARole = (r: string) => `"${r}" is not a role of this case`;

  // Each value at a level that can provide it; a scheduling requirement as a real one beside it.
  for (const [role, r] of Object.entries(c.roles)) {
    for (const field of ["requires", "schedule"] as const) {
      r[field]?.forEach((ref, i) => {
        const level = levelOf(ref);
        if (level !== "node") problems.push({ path: `roles.${role}.${field}.${i}`, message: `${ref} is ${level}-level: ${NOT_A_ROLE_VALUE[level]}` });
      });
    }
  }
  for (const field of ["requires", "schedule"] as const) {
    c[field]?.forEach((ref, i) => {
      if (levelOf(ref) === "edge") problems.push({ path: `${field}.${i}`, message: `${ref} is edge-level: ${NOT_A_ROLE_VALUE.edge}` });
    });
  }

  // Routes, distinct groups and title placeholders name declared roles.
  c.routes.forEach((route, i) => {
    if (legs.indexOf(route.name) !== i) problems.push({ path: `routes.${i}.name`, message: `route "${route.name}" is declared twice` });
    if (!isRole(route.from)) problems.push({ path: `routes.${i}.from`, message: notARole(route.from) });
    if (!isRole(route.to)) problems.push({ path: `routes.${i}.to`, message: notARole(route.to) });
    if (route.from === route.to) problems.push({ path: `routes.${i}`, message: "a route leg joins two different roles" });
    route.requires?.forEach((ref, j) => {
      const level = levelOf(ref);
      if (level !== "edge") problems.push({ path: `routes.${i}.requires.${j}`, message: `${ref} is ${level}-level: ${NOT_A_LEG_VALUE[level]}` });
    });
  });
  c.distinct.forEach((group, i) => {
    group.forEach((role, j) => {
      if (!isRole(role)) problems.push({ path: `distinct.${i}.${j}`, message: notARole(role) });
    });
  });
  // `${…}` is the test's own parameter, not a role.
  for (const [, placeholder] of c.title.matchAll(/(?<!\$)\{([^{}]*)\}/g)) {
    if (!isRole(placeholder)) problems.push({ path: "title", message: `{${placeholder}} is not a role of this case` });
  }

  // A slot pairs a role with a node axis, or a leg with an edge axis.
  c.varies?.forEach((slot, i) => {
    const [owner, axis] = slot.split(".");
    if (!Object.hasOwn(CAPABILITIES, axis)) {
      problems.push({ path: `varies.${i}`, message: `"${axis}" in "${slot}" is not a registered axis` });
      return;
    }
    const level = CAPABILITIES[axis as Axis].level;
    if (isRole(owner)) {
      if (level !== "node") problems.push({ path: `varies.${i}`, message: `"${slot}": a role slot takes a node axis, and ${axis} is ${level}-level` });
    } else if (legs.includes(owner)) {
      if (level !== "edge") problems.push({ path: `varies.${i}`, message: `"${slot}": a leg slot takes an edge axis, and ${axis} is ${level}-level` });
    } else {
      problems.push({ path: `varies.${i}`, message: `"${owner}" in "${slot}" is neither a role nor a route of this case` });
    }
  });

  // One class per case.
  const classes = c.tags.filter((tag) => tag.startsWith("class:"));
  if (classes.length !== 1) problems.push({ path: "tags", message: `needs exactly one class: tag, has ${classes.length}` });
  return problems;
}

function zodProblems(error: z.ZodError): Problem[] {
  return error.issues.map((issue) => ({ path: issue.path.join(".") || "(top level)", message: issue.message }));
}


/** A YAML document's syntax errors, located in the file: `offset` is the file line just before the document. */
function yamlProblems(doc: YAML.Document, offset: number, where: string, file: string): CatalogProblem[] {
  return doc.errors.map((err) => ({ file, line: offset + (err.linePos?.[0].line ?? 1), message: `${where}: ${err.message.split("\n")[0]}` }));
}

/** The frontmatter between a first line `---` and the next `---`, and the index of that closing line. */
function parseFrontmatter(lines: string[], file: string): { frontmatter?: Frontmatter; end: number; problems: CatalogProblem[] } {
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (end < 0) return { end, problems: [{ file, line: 1, message: "frontmatter: an area file starts with --- frontmatter ---" }] };
  const doc = YAML.parseDocument(lines.slice(1, end).join("\n"));
  if (doc.errors.length > 0) return { end, problems: yamlProblems(doc, 1, "frontmatter", file) };
  const parsed = FrontmatterSchema.safeParse(doc.toJS());
  if (!parsed.success) {
    return { end, problems: zodProblems(parsed.error).map((p) => ({ file, line: 1, message: `frontmatter: ${p.path}: ${p.message}` })) };
  }
  return { frontmatter: parsed.data, end, problems: [] };
}

/** A `yaml case` block: the line of its fence, the ID of the heading above it, and its YAML (undefined if never closed). */
interface Block {
  line: number;
  heading?: string;
  source?: string;
}

/** Every `yaml case` block from line index `start` on. */
function* caseBlocks(lines: string[], start: number): Generator<Block> {
  let heading: string | undefined;
  for (let i = start; i < lines.length; i++) {
    heading = lines[i].match(/^### (\S+) — /)?.[1] ?? heading;
    if (lines[i].trimEnd() !== "```yaml case") continue;
    const close = lines.findIndex((l, j) => j > i && l.startsWith("```"));
    yield { line: i + 1, heading, source: close < 0 ? undefined : lines.slice(i + 1, close).join("\n") };
    if (close < 0) return;
    i = close;
  }
}

const PATTERN_FIELDS = Object.keys(PATTERN) as PatternField[];

/** Parse one block into a case, with the file's defaults merged in. */
function parseCase(
  block: Block,
  defaults: Pattern,
  at: Pick<TestCase, "file" | "product" | "area">,
): { testCase?: TestCase; problems: CatalogProblem[] } {
  const located = (message: string): CatalogProblem => ({ file: at.file, line: block.line, message });
  if (block.source === undefined) return { problems: [located("yaml case: the block is never closed")] };
  const doc = YAML.parseDocument(block.source);
  if (doc.errors.length > 0) return { problems: yamlProblems(doc, block.line, "yaml case", at.file) };

  const raw = doc.toJS() as { id?: unknown } | null;
  const label = typeof raw?.id === "string" ? raw.id : "(no id)";
  const format = (p: Problem) => located(`${label}: ${p.path}: ${p.message}`);
  const parsed = CaseBlockSchema.safeParse(raw);
  if (!parsed.success) return { problems: zodProblems(parsed.error).map(format) };

  const testCase: TestCase = {
    roles: {},
    routes: [],
    distinct: [],
    requires: [],
    ...defaults,
    ...parsed.data,
    tags: parsed.data.tags ?? [],
    overrides: PATTERN_FIELDS.filter((field) => parsed.data[field] !== undefined),
    ...at,
    line: block.line,
  };
  const problems = checkPattern(testCase);
  if (parsed.data.id !== block.heading) {
    problems.unshift({ path: "id", message: `the block's id differs from its heading's (${block.heading ?? "no ### <ID> — heading"})` });
  }
  return { testCase, problems: problems.map(format) };
}

/** Parse one area file, collecting every problem in it rather than stopping at the first. Its cases are those without one. */
function parseArea(text: string, file: string, product: string): { area?: AreaFile; problems: CatalogProblem[] } {
  const lines = text.split("\n");
  const { frontmatter, end, problems } = parseFrontmatter(lines, file);
  if (!frontmatter) return { problems };

  const { area, owner, defaults } = frontmatter;
  if (!area.startsWith(`${product}/`)) {
    problems.push({ file, line: 1, message: `frontmatter: area: "${area}" is not under the file's product, ${product}/` });
  }
  const cases: TestCase[] = [];
  for (const block of caseBlocks(lines, end + 1)) {
    const parsed = parseCase(block, defaults, { file, product, area });
    problems.push(...parsed.problems);
    if (parsed.testCase && parsed.problems.length === 0) cases.push(parsed.testCase);
  }
  return { area: { file, product, area, owner, defaults, cases }, problems };
}

/** A problem as one line: `<file>:<line> <message>`. */
export function formatProblem(p: CatalogProblem): string {
  return `${p.file}:${p.line} ${p.message}`;
}

function fail(problems: CatalogProblem[]): never {
  throw new Error(`${problems.length} problem(s) in the test catalog:\n  ${problems.map(formatProblem).join("\n  ")}`);
}

/** Parse one area file of `product`'s catalog. Throws one error listing every problem in the file. */
export function parseAreaFile(text: string, file: string, product: string): AreaFile {
  const { area, problems } = parseArea(text, file, product);
  if (problems.length > 0 || !area) fail(problems);
  return area;
}

function markdownFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

/**
 * Every area file in the catalog under `dir`, and every problem in them, without throwing: each
 * directory in `dir` is one product's catalog, and every `.md` file below that is an area file. An
 * area file whose frontmatter doesn't parse is left out, and so is each case with a problem.
 */
export function readCatalog(dir: string = TEST_CATALOG_DIR): { areas: AreaFile[]; problems: CatalogProblem[] } {
  const areas: AreaFile[] = [];
  const problems: CatalogProblem[] = [];
  const products = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const product of products) {
    for (const file of markdownFiles(path.join(dir, product))) {
      const parsed = parseArea(fs.readFileSync(file, "utf8"), path.relative(PROJECT_DIR, file), product);
      problems.push(...parsed.problems);
      if (parsed.area) areas.push(parsed.area);
    }
  }
  return { areas, problems };
}

/** Every case in the catalog under `dir` (see readCatalog). Throws one error listing every problem in every file. */
export function loadCatalog(dir: string = TEST_CATALOG_DIR): TestCase[] {
  const { areas, problems } = readCatalog(dir);
  if (problems.length > 0) fail(problems);
  return areas.flatMap((area) => area.cases);
}
