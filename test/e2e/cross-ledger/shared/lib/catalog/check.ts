/**
 * The catalog's checks across cases and against the code, for `npm run catalog:check`: what parsing
 * one case at a time can't see. Each finding names the guide section that says how to fix it.
 * Errors fail the check; warnings are reported and pass.
 */

import { CAPABILITIES, IMPLEMENTATIONS, type Axis, type AxisDef, type Owner } from "#catalog/capabilities.js";
import { parseCapability, valueSatisfies } from "./facts.js";
import { consumes, defaultSlots, indexCatalog, potentialEdges, productOf, providersOf, registeredValues, type CatalogInput } from "./inventory.js";
import type { TestCase } from "./parse.js";

export type CheckId =
  | "schema"
  | "vocabulary"
  | "orphans"
  | "ids"
  | "route-inheritance"
  | "requires-override"
  | "sensitivity"
  | "builds-on"
  | "boundary"
  | "spec-to-code"
  | "code-to-spec"
  | "bindings"
  | "facets"
  | "collect"
  | "suites"
  | "plan"
  | "plan-diff"
  | "environments";

export interface Finding {
  level: "error" | "warning";
  check: CheckId;
  /** Repo-relative, when the finding has a place. */
  file?: string;
  line?: number;
  message: string;
  /** The guide section to read, as a repo-relative link. */
  guide?: string;
}

const TEST_CATALOG = "docs/test-catalog/README.md";
/** The guide sections findings point to. */
export const GUIDES = {
  caseFields: `${TEST_CATALOG}#case-fields`,
  addEntry: `${TEST_CATALOG}#3-add-the-catalog-entry`,
  writeTest: `${TEST_CATALOG}#4a-a-case-in-an-existing-file`,
  newTestFile: `${TEST_CATALOG}#4b-a-new-test-file`,
  idRules: `${TEST_CATALOG}#id-rules`,
  statuses: `${TEST_CATALOG}#statuses`,
  capability: "catalog/README.md#adding-a-capability-value",
  checks: "catalog/README.md#checks-and-the-gap-report",
  plan: "catalog/README.md#the-plan-time-check",
  planDiff: "catalog/README.md#the-plan-diff",
} as const;

/** Where each owner registers its values. */
const OWNER_FILES: Record<Owner, string> = {
  "clpr-core": "catalog/capabilities/clpr.ts",
  harness: "catalog/capabilities/harness.ts",
};
const registeredIn = (ref: string) => OWNER_FILES[CAPABILITIES[ref.slice(0, ref.indexOf(":")) as Axis].owner];

export interface CheckInput extends CatalogInput {
  /** The import chains that bring product code into the engine (boundary.ts productImports). */
  productImports: string[][];
  /** Today, YYYY-MM-DD: provisional values expire against it. */
  today: string;
}

/** Each provisional value whose `expires` is before `today`. */
export function expiredValues(capabilities: Record<string, Pick<AxisDef, "values">>, today: string): { ref: string; expires: string }[] {
  return Object.entries(capabilities).flatMap(([axis, def]) =>
    Object.entries(def.values)
      .filter(([, v]) => v.status === "provisional" && v.expires !== undefined && v.expires < today)
      .map(([value, v]) => ({ ref: `${axis}:${value}`, expires: v.expires as string })),
  );
}

/** A reference to a case, `<ID>` or `<product>:<ID>`, as the product and ID it names. */
function target(ref: string, product: string): [string, string] {
  const colon = ref.indexOf(":");
  return colon < 0 ? [product, ref] : [ref.slice(0, colon), ref.slice(colon + 1)];
}

export function checkCatalog(input: CheckInput): Finding[] {
  const findings: Finding[] = [];
  const at = (c: Pick<TestCase, "file" | "line">) => ({ file: c.file, line: c.line });
  const index = indexCatalog(input);
  const cases = input.areas.flatMap((area) => area.cases);

  // Schema: what parsing found. A capability problem already names its guide.
  for (const p of input.problems) {
    const named = p.message.includes("→ see ");
    findings.push({ level: "error", check: "schema", file: p.file, line: p.line, message: p.message, guide: named ? undefined : GUIDES.caseFields });
  }

  // Vocabulary: spelling is parsing's; expiry is checked here.
  for (const { ref, expires } of expiredValues(CAPABILITIES, input.today)) {
    findings.push({
      level: "error",
      check: "vocabulary",
      file: registeredIn(ref),
      message: `provisional value ${ref} expired on ${expires}: provide it, extend it, or remove it`,
      guide: GUIDES.capability,
    });
  }

  // Orphans: a value nothing provides and nothing uses.
  const edges = potentialEdges(input.scenarios);
  for (const ref of registeredValues()) {
    const { axis } = parseCapability(ref);
    const providers = providersOf(ref, input.scenarios, edges);
    // A prover or verifier value has an IMPLEMENTATIONS entry; any other edge value is provided where an edge derives it.
    const implemented = Object.hasOwn(IMPLEMENTATIONS, axis);
    const provided = implemented || providers.edges.length > 0 || providers.networks.length > 0 || providers.scenarios.length > 0;
    if (!provided && !cases.some((c) => consumes(c, parseCapability(ref)))) {
      findings.push({
        level: "warning",
        check: "orphans",
        file: registeredIn(ref),
        message: `${ref}: no network, scenario or case refers to it`,
        guide: GUIDES.capability,
      });
    }
  }

  // IDs: unique per product, and every reference to a case resolves.
  const seen = new Map<string, TestCase>();
  for (const c of cases) {
    const key = `${c.product}:${c.id}`;
    const first = seen.get(key);
    if (first) {
      findings.push({ level: "error", check: "ids", ...at(c), message: `${c.id} is also the ID of the case at ${first.file}:${first.line}`, guide: GUIDES.idRules });
    } else {
      seen.set(key, c);
    }
  }
  for (const c of cases) {
    const refs = [
      ...(c.coveredBy ?? []).map((cb) => ({ field: "coveredBy", ref: cb.case })),
      ...(c.status.gaps ?? []).flatMap((g) => (g.followUp ? [{ field: "status.gaps.followUp", ref: g.followUp }] : [])),
    ];
    for (const { field, ref } of refs) {
      const [product, id] = target(ref, c.product);
      if (!index.cases.get(product)?.has(id)) {
        findings.push({ level: "error", check: "ids", ...at(c), message: `${c.id}: ${field} names ${ref}, which is not a case`, guide: GUIDES.statuses });
      }
    }
  }

  // Route inheritance, the requires override and sensitivity: what a case takes from its file's defaults.
  for (const area of input.areas) {
    for (const c of area.cases) {
      if (c.tags.includes("class:reject-sync") && !c.overrides.includes("routes") && c.routes.length > 0) {
        findings.push({
          level: "error",
          check: "route-inheritance",
          ...at(c),
          message: `${c.id} is class:reject-sync but inherits the route legs ${c.routes.map((r) => r.name).join(", ")} from its file's defaults: set routes: [] if it never leaves the source chain, or its own legs`,
          guide: GUIDES.caseFields,
        });
      }
      if (c.overrides.includes("requires")) {
        const kept = (d: string) => {
          const want = parseCapability(d);
          return c.requires.some((r) => {
            const have = parseCapability(r);
            return have.axis === want.axis && valueSatisfies(have.value, want.value);
          });
        };
        const dropped = (area.defaults.requires ?? []).filter((d) => !kept(d));
        if (dropped.length > 0) {
          findings.push({
            level: "warning",
            check: "requires-override",
            ...at(c),
            message: `${c.id}'s requires leaves out ${dropped.join(", ")} from its file's defaults: a case's requires replaces the defaults, so repeat each one the case still needs`,
            guide: GUIDES.addEntry,
          });
        }
      }
      const narrowed = (c.varies !== undefined && defaultSlots(c).some((slot) => !c.varies!.includes(slot))) || c.varyAt !== undefined;
      if (narrowed && c.varyReason === undefined) {
        findings.push({
          level: "error",
          check: "sensitivity",
          ...at(c),
          message: `${c.id} narrows its sensitivity (varies or varyAt) below the default without a varyReason`,
          guide: GUIDES.caseFields,
        });
      }
      // The cases it builds on share its test file's binding groups (same roles) and run before it (earlier).
      const roles = (x: TestCase) => Object.keys(x.roles).sort().join(", ");
      for (const id of c.buildsOn ?? []) {
        const earlier = area.cases.find((x) => x.id === id);
        const problem = !earlier
          ? `names ${id}, which is not a case of ${area.area}`
          : earlier.line >= c.line
            ? `names ${id}, which comes after it in ${area.area}: a case builds only on an earlier one`
            : roles(earlier) !== roles(c)
              ? `names ${id}, whose roles (${roles(earlier)}) differ from its own (${roles(c)}): they must share each binding`
              : c.status.lifecycle === "implemented" && earlier.status.lifecycle !== "implemented"
                ? `names ${id}, which is ${earlier.status.lifecycle}: an implemented case builds only on implemented ones`
                : undefined;
        if (problem) findings.push({ level: "error", check: "builds-on", ...at(c), message: `${c.id}: buildsOn ${problem}`, guide: GUIDES.caseFields });
      }
    }
  }

  // The engine boundary.
  for (const chain of input.productImports) {
    findings.push({ level: "error", check: "boundary", file: chain[0], message: `the catalog engine reaches product code: ${chain.join(" → ")}`, guide: GUIDES.checks });
  }

  // Bound files: tests only through b.case, facets only through b.facet, and each b.facet's case
  // requires the facet's interface on its role.
  const products = [...index.cases.keys()];
  for (const scan of input.bindings ?? []) {
    for (const p of scan.problems) {
      findings.push({ level: "error", check: p.rule, file: scan.file, line: p.line, message: p.message, guide: GUIDES.writeTest });
    }
    const product = productOf(scan.file, products);
    for (const call of scan.facets) {
      for (const id of call.ids) {
        const c = product ? index.cases.get(product)?.get(id) : undefined;
        if (!c) continue; // collecting the file fails on an ID its area doesn't have
        const at = { level: "error" as const, check: "facets" as const, file: scan.file, line: call.line, guide: GUIDES.writeTest };
        const role = c.roles[call.role];
        if (!role) {
          if (!call.inCase) continue; // a hook's call is for the cases with its role
          findings.push({ ...at, message: `${id} calls b.facet("${call.role}", "${call.iface}"), but ${call.role} is not one of its roles` });
          continue;
        }
        const required = role.requires.some((ref) => {
          const { axis, value } = parseCapability(ref);
          return axis === "interface" && valueSatisfies(call.iface, value);
        });
        if (!required) {
          findings.push({
            ...at,
            message: `${id} calls b.facet("${call.role}", "${call.iface}"), but doesn't require interface:${call.iface} on ${call.role}: add it to the role's requires`,
          });
        }
      }
    }
  }
  for (const failure of input.collectFailures ?? []) {
    findings.push({ level: "error", check: "collect", file: failure.file, message: failure.message, guide: GUIDES.writeTest });
  }

  // Spec → code: an implemented case has a test that carries its ID.
  for (const c of cases) {
    if (c.status.lifecycle !== "implemented" || (c.coveredBy?.length ?? 0) > 0) continue;
    if ((index.titles.get(c.product)?.get(c.id) ?? []).length === 0) {
      findings.push({ level: "error", check: "spec-to-code", ...at(c), message: `${c.id} is implemented, but no test title carries its ID`, guide: GUIDES.statuses });
    }
  }

  // Code → spec: every e2e title carries an ID, and every ID names a case. A test
  // registered at one place for several bindings or rows is reported once.
  const reported = new Set<string>();
  for (const title of input.titles) {
    const { file } = title;
    const where = `${file}:${title.line}`;
    if (reported.has(where)) continue;
    reported.add(where);
    if (title.ids.length === 0) {
      if (title.kind === "e2e") {
        findings.push({ level: "error", check: "code-to-spec", file, line: title.line, message: "the test title carries no catalog ID", guide: GUIDES.idRules });
      }
      continue;
    }
    const owner = productOf(title.file, products);
    for (const id of title.ids) {
      const inProducts = owner ? [owner] : products;
      if (!inProducts.some((p) => index.cases.get(p)?.has(id))) {
        const catalog = owner ? `the ${owner} catalog` : "either product's catalog";
        findings.push({ level: "error", check: "code-to-spec", file, line: title.line, message: `the test title carries ${id}, which is not in ${catalog}`, guide: GUIDES.idRules });
      }
    }
  }

  return findings;
}

/** A finding as one line: `<level> [<check>] <file>:<line> <message> → see <guide>`. */
export function formatFinding(f: Finding): string {
  const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""} ` : "";
  const guide = f.guide ? ` → see ${f.guide}` : "";
  return `${f.level} [${f.check}] ${where}${f.message}${guide}`;
}
