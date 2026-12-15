/**
 * The source rules for test files bound to the catalog, read without running vitest. A test file is
 * migrated once it imports `bindCases` from the binding runtime (runtime.ts). A migrated file:
 *
 *   - registers its tests only through `b.case`, never with `it` or `test`, so every test it runs is
 *     one the plan chose;
 *   - reaches a handle's facet only through `b.facet(role, interface)`, never as a property or by
 *     destructuring, so each facet a case uses shows here;
 *   - names the role and interface of each `b.facet` literally, inside the `b.case` that uses it (or
 *     in a hook of the `bindCases` body, where every case of the body with that role uses it), so
 *     `catalog:check` can check that the case requires that interface on that role.
 */

import * as fs from "fs";
import * as path from "path";
import ts from "typescript";
import { CAPABILITIES } from "#catalog/capabilities.js";

/** The functions that register a test. */
const TEST_FUNCTIONS = new Set(["it", "test"]);
/** The members that return a registering function rather than registering one: `it.skipIf(cond)(title, fn)`. */
const FACTORIES = new Set(["skipIf", "runIf", "each", "for"]);

/** The names along a callee: `it.skipIf(c)` → [it, skipIf]. Undefined unless it starts with an identifier. */
function chain(expr: ts.Expression): string[] | undefined {
  if (ts.isIdentifier(expr)) return [expr.text];
  if (ts.isPropertyAccessExpression(expr)) {
    const head = chain(expr.expression);
    return head && [...head, expr.name.text];
  }
  if (ts.isCallExpression(expr)) {
    const head = chain(expr.expression);
    return head && FACTORIES.has(head.at(-1) as string) ? head : undefined;
  }
  return undefined;
}

/** The names a call registers a test through (`it`, `it.skip`, …), or undefined when it doesn't register one. */
function registration(call: ts.CallExpression): string[] | undefined {
  const names = chain(call.expression);
  if (!names || !TEST_FUNCTIONS.has(names[0])) return undefined;
  // `it.skipIf(cond)` makes the function that registers; the call of what it returns registers.
  if (ts.isPropertyAccessExpression(call.expression) && FACTORIES.has(call.expression.name.text)) return undefined;
  return names;
}

/** The runtime's module, repo-relative and as its `#shared` alias names it. */
const RUNTIME = "shared/lib/catalog/runtime";
const RUNTIME_ALIAS = "#shared/catalog/runtime";

/** A facet is named by the interface it reaches. */
const FACETS: readonly string[] = Object.keys(CAPABILITIES.interface.values);

/** One `b.facet(role, interface)`, with the cases that use it. */
export interface FacetCall {
  line: number;
  /** The case IDs of the enclosing `b.case`, or of every `b.case` in its `bindCases` body when it sits in a hook. */
  ids: string[];
  /** Inside a `b.case`. Outside one, the call is for the cases of the body that have its role: a binding without the role never reaches it. */
  inCase: boolean;
  role: string;
  iface: string;
}

export interface BindingScan {
  /** Repo-relative. */
  file: string;
  migrated: boolean;
  /** The areas its `bindCases` calls bind. */
  areas: string[];
  /** `facets`: how a facet is reached; `bindings`: how tests are registered. */
  problems: { line: number; rule: "bindings" | "facets"; message: string }[];
  facets: FacetCall[];
}

const literal = (node: ts.Node | undefined): string | undefined => (node && ts.isStringLiteralLike(node) ? node.text : undefined);

/** Whether a module specifier in `file` names the binding runtime. */
function namesRuntime(file: string, specifier: string): boolean {
  const bare = specifier.replace(/\.(js|ts)$/, "");
  if (bare === RUNTIME_ALIAS) return true;
  if (!specifier.startsWith(".")) return false;
  return path.posix.join(path.posix.dirname(file), bare) === RUNTIME;
}

/** The local names `bindCases` is imported under from the runtime. */
function bindCasesNames(file: string, sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !namesRuntime(file, literal(statement.moduleSpecifier) ?? "")) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === "bindCases") names.add(element.name.text);
    }
  }
  return names;
}

/** A call `<binding>.<method>(…)`. */
function bindingCall(node: ts.Node, binding: string, method: string): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === binding &&
    node.expression.name.text === method
  );
}

/** Scan one test file's source (see the file comment). */
export function scanBindingSource(file: string, text: string): BindingScan {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const names = bindCasesNames(file, sf);
  const scan: BindingScan = { file, migrated: names.size > 0, areas: [], problems: [], facets: [] };
  if (!scan.migrated) return scan;
  const problem = (node: ts.Node, message: string, rule: "bindings" | "facets" = "bindings") =>
    scan.problems.push({ line: lineOf(node), rule, message });
  const facetProblem = (node: ts.Node, iface: string) =>
    problem(node, `reaches a handle's ${iface} facet directly: a migrated test reaches it only through b.facet(role, "${iface}")`, "facets");

  /** The `b.facet` calls in one `bindCases` body, and the cases its `b.case` calls register. */
  const bindBody = (fn: ts.ArrowFunction | ts.FunctionExpression) => {
    const param = fn.parameters[0];
    if (!param || !ts.isIdentifier(param.name)) {
      problem(fn, "the bindCases body takes the binding as a plain parameter, (b) => …");
      return;
    }
    const binding = param.name.text;
    const bodyIds: string[] = [];
    const pending: { call: ts.CallExpression; ids?: string[] }[] = [];
    const visit = (node: ts.Node, ids: string[] | undefined): void => {
      if (bindingCall(node, binding, "case")) {
        const raw = literal(node.arguments[0]);
        const caseIds = raw?.split("+");
        if (caseIds) bodyIds.push(...caseIds);
        node.arguments.forEach((arg, i) => visit(arg, i === 1 ? (caseIds ?? []) : ids));
        if (raw === undefined && node.arguments[1] && containsFacet(node.arguments[1], binding)) {
          problem(node, "b.case takes its IDs as a string literal when its body calls b.facet, so catalog:check can read them", "facets");
        }
        return;
      }
      if (bindingCall(node, binding, "facet")) pending.push({ call: node, ids });
      ts.forEachChild(node, (child) => visit(child, ids));
    };
    visit(fn.body, undefined);
    for (const { call, ids } of pending) {
      const [role, iface] = [literal(call.arguments[0]), literal(call.arguments[1])];
      if (role === undefined || iface === undefined) {
        problem(call, "b.facet takes its role and interface as string literals, so catalog:check can check them", "facets");
        continue;
      }
      scan.facets.push({ line: lineOf(call), ids: ids ?? [...new Set(bodyIds)], inCase: ids !== undefined, role, iface });
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const via = registration(node);
      if (via) problem(node, `registers a test with ${via.join(".")}: a migrated file registers its tests only through b.case`);
      if (ts.isIdentifier(node.expression) && names.has(node.expression.text)) {
        const area = literal(node.arguments[0]);
        if (area) scan.areas.push(area);
        const fn = node.arguments[1];
        if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) bindBody(fn);
      }
    }
    if (ts.isPropertyAccessExpression(node) && FACETS.includes(node.name.text)) facetProblem(node.name, node.name.text);
    if (ts.isElementAccessExpression(node)) {
      const key = literal(node.argumentExpression);
      if (key && FACETS.includes(key)) facetProblem(node, key);
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) && FACETS.includes(key.text)) facetProblem(node, key.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  scan.problems.sort((a, b) => a.line - b.line);
  return scan;
}

function containsFacet(node: ts.Node, binding: string): boolean {
  if (bindingCall(node, binding, "facet")) return true;
  return ts.forEachChild(node, (child) => containsFacet(child, binding) || undefined) ?? false;
}

/** Scan each repo-relative test file (see the file comment). */
export function scanBindings(root: string, files: readonly string[]): BindingScan[] {
  return files.map((file) => scanBindingSource(file, fs.readFileSync(path.join(root, file), "utf8")));
}
