import protobuf from "protobufjs";
import { describe, expect, it } from "vitest";
import { analyzeGrpc, grpcTotals, parseGrpcCounters, serviceGroup } from "./grpc.js";
import { Schema } from "./proto-schema.js";

const exposition = (rcv: Record<string, number>, created = 1.79e9) =>
  [
    "# HELP app_ClprService:closeChannelRcv_total number of closeChannel received",
    "# TYPE app_ClprService:closeChannelRcv_total counter",
    ...Object.entries(rcv).map(([k, v]) => `app_${k}Rcv_total{node="0",} ${v.toFixed(1)}`),
    ...Object.keys(rcv).map((k) => `app_${k}Rcv_created{node="0",} ${created}`),
    `app_ClprService:registerChannelHdl_total{node="0",} ${rcv["ClprService:registerChannel"] ?? 0}.0`,
    'app_ClprService:registerChannelRcv_per_sec{node="0",type="mean",} 0.0',
    "app_ClprService:registerChannelFail_created 1.79E9",
    'platform_trans_per_sec{node="0",} 3.0',
  ].join("\n");

const services = [
  { service: "ClprService", methods: ["registerChannel", "closeChannel", "getLedgerConfiguration"] },
  { service: "CryptoService", methods: ["createAccount", "getAccountInfo"] },
];

describe("parseGrpcCounters", () => {
  it("reads the Rcv / Hdl / Fail totals per method and ignores everything else", () => {
    const c = parseGrpcCounters(exposition({ "ClprService:registerChannel": 2, "CryptoService:getAccountInfo": 7 }));
    expect(c.get("ClprService.registerChannel")).toEqual({ received: 2, handled: 2, failed: 0, created: 1.79e9 });
    expect(c.get("CryptoService.getAccountInfo")).toEqual({ received: 7, handled: 0, failed: 0, created: 1.79e9 });
    expect([...c.keys()].sort()).toEqual(["ClprService.registerChannel", "CryptoService.getAccountInfo"]);
  });
});

describe("analyzeGrpc", () => {
  const before = parseGrpcCounters(exposition({ "ClprService:registerChannel": 1, "CryptoService:createAccount": 700 }));
  const after = parseGrpcCounters(
    exposition({ "ClprService:registerChannel": 1, "CryptoService:createAccount": 703, "ClprService:getLedgerConfiguration": 4, "ClprService:legacyRpc": 1 }),
  );

  it("splits tests from setup with the before-tests snapshot", () => {
    const g = analyzeGrpc(services, after, before);
    expect(g.phaseSplit).toBe("ok");
    expect(g.methods["ClprService.registerChannel"]).toMatchObject({ received: 1, tests: { received: 0 } });
    expect(g.methods["ClprService.getLedgerConfiguration"]).toMatchObject({ received: 4, tests: { received: 4 } });
    // Inherited Hiero services are not reported.
    expect(g.methods["CryptoService.createAccount"]).toBeUndefined();
    expect(g.services.map((x) => x.service)).toEqual(["ClprService"]);
  });

  it("totals called CLPR methods, overall and in tests", () => {
    const g = analyzeGrpc(services, after, before);
    expect(grpcTotals(g, ["clpr"])).toEqual({ called: 2, inTests: 1, total: 3 });
  });

  it("lists counters the protos don't declare", () => {
    expect(analyzeGrpc(services, after).notInSchema).toEqual(["ClprService.legacyRpc"]);
  });

  it("without a baseline reports totals only", () => {
    const g = analyzeGrpc(services, after);
    expect(g.phaseSplit).toBe("no-baseline");
    expect(g.methods["ClprService.getLedgerConfiguration"].tests).toBeUndefined();
  });

  it("treats a counter that went down as a node restart: lower-bound totals, no split", () => {
    const restarted = parseGrpcCounters(exposition({ "ClprService:closeChannel": 1, "CryptoService:createAccount": 2 }));
    const g = analyzeGrpc(services, restarted, before);
    expect(g.phaseSplit).toBe("node-restarted");
    expect(g.methods["ClprService.closeChannel"].received).toBe(1);
    expect(g.methods["ClprService.registerChannel"].received).toBe(1);
  });
});

describe("analyzeGrpc restart detection by creation time", () => {
  it("flags a restart even when the counters climbed past their before-tests values", () => {
    const before = parseGrpcCounters(exposition({ "ClprService:closeChannel": 2 }, 1.79e9));
    const after = parseGrpcCounters(exposition({ "ClprService:closeChannel": 9 }, 1.80e9));
    const g = analyzeGrpc(services, after, before);
    expect(g.phaseSplit).toBe("node-restarted");
    expect(g.methods["ClprService.closeChannel"]).toEqual({ received: 11, handled: 0, failed: 0 });
  });
});

describe("methods no client can call", () => {
  it("leaves ClprService.submitBundle out of the totals and says why", () => {
    const svc = [{ service: "ClprService", methods: ["registerChannel", "submitBundle"] }];
    const g = analyzeGrpc(svc, parseGrpcCounters(exposition({ "ClprService:registerChannel": 1 })));
    expect(grpcTotals(g, ["clpr"])).toEqual({ called: 1, inTests: 0, total: 1 });
    expect(g.excluded).toEqual([{ method: "ClprService.submitBundle", reason: expect.stringContaining("node submits inbound bundles itself") }]);
  });

  it("lists only exclusions the node's protos declare", () => {
    expect(analyzeGrpc(services, new Map()).excluded).toEqual([]);
  });
});

describe("serviceGroup", () => {
  it("puts the CLPR service in its area and the rest under Hiero", () => {
    expect(["ClprService", "CryptoService", "TokenService"].map(serviceGroup)).toEqual(["clpr", "hiero", "hiero"]);
  });
});

describe("Schema.grpcServices", () => {
  it("lists the services of package proto with their rpc names", () => {
    const root = protobuf.parse(
      `syntax = "proto3"; package proto;
       message Transaction {} message TransactionResponse {}
       enum ResponseCodeEnum { OK = 0; }
       service ClprService { rpc registerChannel (Transaction) returns (TransactionResponse); rpc closeChannel (Transaction) returns (TransactionResponse); }`,
      { keepCase: true },
    ).root;
    protobuf.parse(`syntax = "proto3"; package mirror; message X {} service NetworkService { rpc getNodes (X) returns (X); }`, root);
    root.resolveAll();
    expect(new Schema(root, { repo: "t" }).grpcServices()).toEqual([{ service: "ClprService", methods: ["registerChannel", "closeChannel"] }]);
  });
});
