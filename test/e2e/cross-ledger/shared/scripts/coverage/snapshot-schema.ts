/**
 * Snapshot a consensus node's HAPI + block-stream protos (the closure the
 * analyzer needs) to one JSON file, so the analysis no longer needs the work
 * clone and always decodes with the schema of the commit that built the node.
 *
 *   npx tsx shared/scripts/coverage/snapshot-schema.ts --repo-dir <clone> --repo <name> --out <file>
 */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { HAPI_PROTO_SUBDIR, loadSchemaFromProtoDir } from "#shared/coverage/proto-schema.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const repoDir = arg("repo-dir");
const repo = arg("repo");
const out = arg("out");
if (!repoDir || !repo || !out) {
  console.error("usage: snapshot-schema.ts --repo-dir <clone> --repo <name> --out <file>");
  process.exit(2);
}
let sha: string | undefined;
try {
  sha = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
} catch {
  // Not a git checkout (e.g. an extracted tarball); the snapshot is still usable.
}
const schema = loadSchemaFromProtoDir(path.join(repoDir, HAPI_PROTO_SUBDIR), { repo, sha });
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(schema.snapshot()));
console.log(`${out} (${repo}${sha ? `@${sha.slice(0, 10)}` : ""}, ${schema.transactionArms().length} transaction arms)`);
