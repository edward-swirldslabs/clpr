/**
 * The engine boundary: the catalog engine never depends on product code, directly or through
 * another module, so the engine and the products can each change without touching the other.
 * Products give the engine data; the engine never imports them.
 */

import * as fs from "fs";
import * as path from "path";
import ts from "typescript";

/** package.json `imports`: subpath aliases such as `#name/*` → `./dir/*`. */
type ImportMap = Record<string, unknown>;

/**
 * The file a specifier names, or undefined for a package or a builtin. A file that doesn't exist
 * resolves to its path as written, so an import of a product path still counts before the file does.
 */
function resolveSpecifier(specifier: string, from: string, root: string, imports: ImportMap): string | undefined {
  let base: string;
  if (specifier.startsWith(".")) {
    base = path.resolve(path.dirname(from), specifier);
  } else if (specifier.startsWith("#")) {
    const key = Object.keys(imports).find((k) => (k.endsWith("/*") ? specifier.startsWith(k.slice(0, -1)) : specifier === k));
    if (key === undefined) return undefined;
    const target = imports[key];
    if (typeof target !== "string") return undefined;
    base = path.resolve(root, key.endsWith("/*") ? target.replace("*", specifier.slice(key.length - 1)) : target);
  } else {
    return undefined;
  }
  // TypeScript sources are imported by their emitted name (`x.js`), or without an extension.
  const candidates = [base.replace(/\.js$/, ".ts"), base, `${base}.ts`, path.join(base, "index.ts")];
  return candidates.find((file) => fs.existsSync(file) && fs.statSync(file).isFile()) ?? base;
}

function typeScriptFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

/**
 * Every import that brings product code into `dir`, directly or through the modules `dir`
 * imports. Each is reported as a chain of repo-relative paths, from a file under `dir` to the
 * product file. Imports, re-exports, type-only and dynamic imports all count, and `#…` aliases
 * resolve through package.json `imports`.
 *
 * @param products the top-level directories that hold product code
 */
export function productImports(root: string, products: readonly string[], dir = "shared/lib/catalog"): string[][] {
  const imports = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).imports ?? {}) as ImportMap;
  const rel = (file: string) => path.relative(root, file).split(path.sep).join("/");
  const isProduct = (file: string) => products.some((product) => rel(file).startsWith(`${product}/`));

  // A breadth-first walk from every file under `dir`, remembering who first imported each file.
  const entries = typeScriptFiles(path.join(root, dir));
  const importedBy = new Map<string, string | undefined>(entries.map((file) => [file, undefined]));
  const chainTo = (file: string) => {
    const chain: string[] = [];
    for (let f: string | undefined = file; f !== undefined; f = importedBy.get(f)) chain.unshift(rel(f));
    return chain;
  };

  const violations: string[][] = [];
  const queue = [...entries];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    const { importedFiles } = ts.preProcessFile(fs.readFileSync(file, "utf8"), true, true);
    for (const { fileName } of importedFiles) {
      const target = resolveSpecifier(fileName, file, root, imports);
      if (target === undefined) continue;
      if (isProduct(target)) {
        violations.push([...chainTo(file), rel(target)]);
      } else if (!importedBy.has(target) && target.endsWith(".ts") && fs.existsSync(target)) {
        importedBy.set(target, file);
        queue.push(target);
      }
    }
  }
  return violations;
}
