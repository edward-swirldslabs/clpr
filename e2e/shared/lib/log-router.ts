import * as fs from "fs";
import * as path from "path";
import * as util from "util";
import { resolveRunLogsDir, type Product } from "./paths.js";

const PATCH_FLAG = "__CLPR_E2E_LOG_ROUTER_PATCHED__";

const TOKEN_ALIASES: Array<{ pattern: RegExp; scope: string }> = [
  { pattern: /\bbesu1\b/i, scope: "besu1" },
  { pattern: /\bbesu2\b/i, scope: "besu2" },
  { pattern: /\bhiero1\b/i, scope: "hiero1" },
  { pattern: /\bhiero\b/i, scope: "hiero" },
  { pattern: /\bclpr\b/i, scope: "clpr" },
];

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";

function currentProduct(): Product {
  return "clpr";
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

function appendLine(filePath: string, line: string): void {
  fs.appendFileSync(filePath, line, "utf8");
}

function lineFor(level: string, message: string): string {
  return `${new Date().toISOString()} [${level}] ${message}\n`;
}

export function initScriptLogging(stage: string, scriptName: string, product?: Product): void {
  const globalAny = globalThis as unknown as Record<string, unknown>;
  if (globalAny[PATCH_FLAG]) return;

  const resolvedProduct = product ?? currentProduct();
  const logsDir = path.join(resolveRunLogsDir(resolvedProduct), stage);
  fs.mkdirSync(logsDir, { recursive: true });

  const baseName = sanitizeName(scriptName);
  const mainLogPath = path.join(logsDir, `${baseName}.router.log`);

  const scopeLogPaths = new Map<string, string>();
  for (const { scope } of TOKEN_ALIASES) {
    if (!scopeLogPaths.has(scope)) {
      scopeLogPaths.set(scope, path.join(logsDir, `${baseName}.${scope}.log`));
    }
  }

  const patch = (method: ConsoleMethod): void => {
    const original = console[method].bind(console);
    console[method] = ((...args: unknown[]) => {
      const message = util.format(...args);
      const line = lineFor(method.toUpperCase(), message);
      appendLine(mainLogPath, line);

      for (const { pattern, scope } of TOKEN_ALIASES) {
        if (pattern.test(message)) {
          const scopePath = scopeLogPaths.get(scope);
          if (scopePath) appendLine(scopePath, line);
        }
      }

      original(...args);
    }) as typeof console[typeof method];
  };

  patch("log");
  patch("info");
  patch("warn");
  patch("error");
  patch("debug");

  globalAny[PATCH_FLAG] = true;

  console.log(`[log-router] main: ${mainLogPath}`);
  console.log(`[log-router] per-scope files in: ${logsDir}`);
}
