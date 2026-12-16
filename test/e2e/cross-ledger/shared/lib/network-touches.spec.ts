import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as http2 from "node:http2";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { inTouchScope, NETWORK_TOUCHES_FILE, recordNetworkTouch, type TouchScope } from "./network-touches.js";

describe("network touches", () => {
  const httpServer = http.createServer((_req, res) => res.end("{}"));
  const otherServer = http.createServer((_req, res) => res.end("{}"));
  const h2Server = http2.createServer();
  h2Server.on("stream", (stream) => {
    stream.respond({ ":status": 200 });
    stream.end();
  });
  const port = (server: { address(): unknown }) => (server.address() as AddressInfo).port;
  const listen = (server: { listen(port: number, host: string, cb: () => void): unknown }) =>
    new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const saved = { ...process.env };
  let runDir = "";

  beforeAll(async () => {
    await Promise.all([listen(httpServer), listen(otherServer), listen(h2Server)]);
    // Before the first request: the endpoint map is read from the environment once.
    process.env.BESU_RPC_URL = `http://localhost:${port(httpServer)}`;
    process.env.HIERO_HAPI_PORT = `127.0.0.1:${port(h2Server)}`;
  });
  afterAll(() => {
    httpServer.close();
    otherServer.close();
    h2Server.close();
    process.env = saved;
  });
  afterEach(() => {
    fs.rmSync(runDir, { recursive: true, force: true });
    delete process.env.E2E_RUN_DIR;
  });

  const scope = (title: string): TouchScope => ({ area: "clpr/pingpong", roles: { source: "besu1", destination: "hiero1" }, title });
  const startRun = () => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), "touches-"));
    process.env.E2E_RUN_DIR = runDir;
  };
  const recorded = () => {
    const file = path.join(runDir, "tests", NETWORK_TOUCHES_FILE);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const httpGet = (url: string) =>
    new Promise<void>((resolve, reject) => http.get(url, { headers: { Host: "elsewhere.example" } }, (res) => res.resume().on("end", resolve)).on("error", reject));

  it("records a fetch to a network's endpoint against the test, once", async () => {
    startRun();
    await inTouchScope(scope("PP1 — a"), async () => {
      await (await fetch(`http://localhost:${port(httpServer)}/`)).text();
      await (await fetch(`http://127.0.0.1:${port(httpServer)}/`)).text();
    });
    expect(recorded()).toEqual([{ ...scope("PP1 — a"), network: "besu1" }]);
  });

  it("records a node:http request by the peer it connects to, whatever its Host header says", async () => {
    startRun();
    await inTouchScope(scope("PP1 — b"), () => httpGet(`http://localhost:${port(httpServer)}/`));
    expect(recorded()).toEqual([{ ...scope("PP1 — b"), network: "besu1" }]);
  });

  it("records an http2 (gRPC) stream by its authority", async () => {
    startRun();
    await inTouchScope(scope("PP1 — c"), async () => {
      const session = http2.connect(`http://127.0.0.1:${port(h2Server)}`);
      const stream = session.request({ ":path": "/" });
      stream.resume();
      await new Promise((resolve) => stream.on("end", resolve));
      session.close();
    });
    expect(recorded()).toEqual([{ ...scope("PP1 — c"), network: "hiero1" }]);
  });

  it("records a request to an endpoint of no network as outside any network", async () => {
    startRun();
    await inTouchScope(scope("PP1 — d"), async () => (await fetch(`http://localhost:${port(otherServer)}/`)).text());
    expect(recorded()).toEqual([{ ...scope("PP1 — d"), outside: `localhost:${port(otherServer)}`, via: "request" }]);
  });

  it("records the kubectl and yahcli commands a test starts, through the functions modules imported by name", async () => {
    startRun();
    await inTouchScope(scope("PP1 — e"), async () => {
      spawnSync("kubectl", ["exec", "besu2-0", "--", "true"]);
      await promisify(execFile)(path.join(runDir, "yahcli"), ["-n", "localhost", "accounts"]).catch(() => undefined);
      spawnSync("true", []);
    });
    expect(recorded()).toEqual([
      { ...scope("PP1 — e"), network: "besu2" },
      { ...scope("PP1 — e"), network: "hiero1" },
    ]);
  });

  it("records a touch the test reports itself", () => {
    startRun();
    inTouchScope(scope("PP1 — f"), () => recordNetworkTouch("besu3"));
    expect(recorded()).toEqual([{ ...scope("PP1 — f"), network: "besu3" }]);
  });

  it("records nothing outside a test", async () => {
    startRun();
    await (await fetch(`http://localhost:${port(httpServer)}/`)).text();
    expect(recorded()).toEqual([]);
  });

  it("records nothing without E2E_RUN_DIR", async () => {
    startRun();
    delete process.env.E2E_RUN_DIR;
    await inTouchScope(scope("PP1 — g"), async () => (await fetch(`http://localhost:${port(httpServer)}/`)).text());
    expect(recorded()).toEqual([]);
  });
});

// Load order matters here, so each case runs in a fresh node process: vitest has loaded child_process already.
describe("network touches, by load order", () => {
  const MODULE = path.join(__dirname, "network-touches.ts");
  const TSX = path.resolve(__dirname, "../../node_modules/.bin/tsx");
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

  /** Run `body` (an ES module's top level, with `run` = the run dir and `scope`) in a fresh process; return what it recorded. */
  function inFreshProcess(body: string): { status: number | null; stderr: string; records: unknown[]; fileExists: boolean } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "touches-order-"));
    dirs.push(dir);
    const script = path.join(dir, "script.mts");
    fs.writeFileSync(script, `const scope = { area: "clpr/x", roles: { ledger: "hiero1" }, title: "X1 — a" };\n${body}\n`);
    const result = spawnSync(TSX, [script], { env: { ...process.env, E2E_RUN_DIR: dir, MODULE_URL: pathToFileURL(MODULE).href }, encoding: "utf8" });
    const file = path.join(dir, "tests", NETWORK_TOUCHES_FILE);
    const fileExists = fs.existsSync(file);
    const records = fileExists ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { status: result.status, stderr: result.stderr, records, fileExists };
  }

  it("creates the record file when it installs, so a run whose tests reached nothing still has one", () => {
    const { status, stderr, records, fileExists } = inFreshProcess(`
      const touches = await import(process.env.MODULE_URL);
      touches.installNetworkTouchRecorder();
    `);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(fileExists).toBe(true);
    expect(records).toEqual([]);
  });

  it("installs over an execFile a module promisified before it, and records through promisify afterwards", () => {
    const { status, stderr, records } = inFreshProcess(`
      import { execFile } from "node:child_process";
      import { promisify } from "node:util";
      promisify(execFile);
      const touches = await import(process.env.MODULE_URL);
      touches.installNetworkTouchRecorder();
      await touches.inTouchScope(scope, () => promisify(execFile)("kubectl", ["exec", "network-node1-0", "--", "true"]).catch(() => undefined));
    `);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(records).toEqual([{ area: "clpr/x", roles: { ledger: "hiero1" }, title: "X1 — a", network: "hiero1" }]);
  });

  it("records once, against the scope of any instance of the module, when a process loads it twice", () => {
    const { status, stderr, records } = inFreshProcess(`
      import { spawnSync } from "node:child_process";
      const first = await import(process.env.MODULE_URL + "?first");
      const second = await import(process.env.MODULE_URL + "?second");
      first.installNetworkTouchRecorder();
      second.installNetworkTouchRecorder();
      second.inTouchScope(scope, () => spawnSync("kubectl", ["exec", "network-node1-0", "--", "true"]));
    `);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(records).toEqual([{ area: "clpr/x", roles: { ledger: "hiero1" }, title: "X1 — a", network: "hiero1" }]);
  });
});
