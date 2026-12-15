/**
 * Download a Solo node's block files from the deployment's MinIO.
 *
 * Solo's `blockstream-uploader` sidecar uploads each finished block to bucket
 * `solo-streams` (prefix `blockStreams/`) and deletes the node's local copy, so
 * the full history of a run exists only there. The root credentials come from
 * the deployment's in-cluster secret and never touch disk.
 *
 *   npx tsx shared/scripts/coverage/fetch-minio-blocks.ts --out <dir> [--namespace default]
 */
import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { kubectlOutput } from "#shared/k8s.js";
import { getObject, listKeys, type S3Config } from "#shared/coverage/s3-lite.js";

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const SECRETS = ["minio-secrets", "myminio-env-configuration"];
const BUCKET = "solo-streams";

function minioCredentials(namespace: string): { accessKey: string; secretKey: string } {
  for (const name of SECRETS) {
    let env: string;
    try {
      env = Buffer.from(kubectlOutput(["get", "secret", name, "-n", namespace, "-o", "jsonpath={.data.config\\.env}"]), "base64").toString("utf8");
    } catch {
      continue;
    }
    const user = env.match(/MINIO_ROOT_USER=["']?([^"'\n]+)/)?.[1];
    const pass = env.match(/MINIO_ROOT_PASSWORD=["']?([^"'\n]+)/)?.[1];
    if (user && pass) return { accessKey: user, secretKey: pass };
  }
  throw new Error(`no MinIO root credentials in secrets ${SECRETS.join(", ")} (namespace ${namespace})`);
}

/** `kubectl port-forward svc/minio-hl :9000`, resolving once kubectl reports the local port. */
function portForward(namespace: string): Promise<{ port: number; stop: () => void }> {
  return new Promise((resolve, reject) => {
    const child = spawn("kubectl", ["port-forward", "-n", namespace, "svc/minio-hl", ":9000"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`port-forward to svc/minio-hl timed out: ${stderr.trim()}`));
    }, 30_000);
    child.stdout.on("data", (d: Buffer) => {
      const m = d.toString().match(/Forwarding from 127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ port: Number(m[1]), stop: () => child.kill() });
      }
    });
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`port-forward exited (${code}): ${stderr.trim()}`));
    });
  });
}

async function main(): Promise<void> {
  const out = arg("out");
  const namespace = arg("namespace", process.env.NAMESPACE ?? "default")!;
  const prefix = arg("prefix", "blockStreams/")!;
  if (!out) {
    console.error("usage: fetch-minio-blocks.ts --out <dir> [--namespace ns] [--prefix blockStreams/]");
    process.exit(2);
  }
  const creds = minioCredentials(namespace);
  const pf = await portForward(namespace);
  try {
    const cfg: S3Config = { endpoint: `http://127.0.0.1:${pf.port}`, bucket: BUCKET, ...creds };
    const keys = (await listKeys(cfg, prefix)).filter((k) => /\.blk(\.gz)?$/.test(k));
    let next = 0;
    let bytes = 0;
    const worker = async () => {
      while (next < keys.length) {
        const key = keys[next++];
        const dest = path.join(out, key.slice(prefix.length));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const data = await getObject(cfg, key);
        bytes += data.length;
        fs.writeFileSync(dest, data);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    console.log(`fetched ${keys.length} block files (${(bytes / 1e6).toFixed(1)} MB) from s3://${BUCKET}/${prefix}`);
  } finally {
    pf.stop();
  }
}

main().catch((e) => {
  console.error(`fetch-minio-blocks: ${(e as Error).message}`);
  process.exit(1);
});
