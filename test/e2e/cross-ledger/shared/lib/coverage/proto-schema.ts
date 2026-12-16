/**
 * Loads a node's HAPI + block-stream schema with protobufjs and answers the
 * questions the analyzers ask of it: which TransactionBody arms exist, what
 * each ResponseCodeEnum / StateIdentifier value is called, which message type a
 * name refers to.
 *
 * Two sources, same result:
 *   - a proto tree (`hapi/hedera-protobuf-java-api/src/main/proto` of the work
 *     clone that built the node), at collection time;
 *   - a snapshot JSON written by `snapshotSchema`, when re-analyzing a
 *     downloaded run without the work clones.
 */
import * as fs from "fs";
import * as path from "path";
import protobuf from "protobufjs";
import { typeName } from "./wire-decode.js";

/** Relative to a consensus-node repo root. */
export const HAPI_PROTO_SUBDIR = "hapi/hedera-protobuf-java-api/src/main/proto";

/** Entry files; protobufjs follows their imports for the rest of the closure. Every
 * `services/*.proto` declaring a gRPC service is loaded as well (see serviceFiles). */
const ENTRY_FILES = [
  "block/stream/block.proto",
  "services/transaction.proto",
  "services/transaction_contents.proto",
  "services/response_code.proto",
  "services/basic_types.proto",
];

export interface SchemaSource {
  repo: string;
  sha?: string;
}

export interface SchemaSnapshot {
  source: SchemaSource;
  root: protobuf.INamespace;
}

export const T = {
  block: "com.hedera.hapi.block.stream.Block",
  blockItem: "com.hedera.hapi.block.stream.BlockItem",
  signedTransaction: "proto.SignedTransaction",
  transactionBody: "proto.TransactionBody",
  transactionResult: "com.hedera.hapi.block.stream.output.TransactionResult",
  transactionOutput: "com.hedera.hapi.block.stream.output.TransactionOutput",
  stateChanges: "com.hedera.hapi.block.stream.output.StateChanges",
  stateChange: "com.hedera.hapi.block.stream.output.StateChange",
  mapChangeKey: "com.hedera.hapi.block.stream.output.MapChangeKey",
  mapChangeValue: "com.hedera.hapi.block.stream.output.MapChangeValue",
  singletonUpdate: "com.hedera.hapi.block.stream.output.SingletonUpdateChange",
  queuePush: "com.hedera.hapi.block.stream.output.QueuePushChange",
  newState: "com.hedera.hapi.block.stream.output.NewStateChange",
  responseCode: "proto.ResponseCodeEnum",
  stateIdentifier: "com.hedera.hapi.block.stream.output.StateIdentifier",
  atomicBatch: "proto.AtomicBatchTransactionBody",
} as const;

/** Large state values the analyzers only decode on demand (decode them shallow). */
export const STATE_VALUE_TYPES: ReadonlySet<string> = new Set([T.mapChangeKey, T.mapChangeValue, T.singletonUpdate, T.queuePush, T.newState]);

export class Schema {
  readonly root: protobuf.Root;
  readonly source: SchemaSource;
  private readonly responseCodes: Record<number, string>;
  private readonly stateIds: Record<number, string>;

  constructor(root: protobuf.Root, source: SchemaSource) {
    this.root = root;
    this.source = source;
    this.responseCodes = this.enumNames(T.responseCode);
    this.stateIds = this.enumNames(T.stateIdentifier);
  }

  type(name: string): protobuf.Type {
    return this.root.lookupType(name);
  }

  hasType(name: string): boolean {
    return this.root.lookup(name) instanceof protobuf.Type;
  }

  enumNames(name: string): Record<number, string> {
    const e = this.root.lookup(name);
    if (!(e instanceof protobuf.Enum)) return {};
    return { ...e.valuesById };
  }

  enumValues(name: string): Record<string, number> {
    const e = this.root.lookup(name);
    return e instanceof protobuf.Enum ? { ...e.values } : {};
  }

  responseCodeName(code: number): string {
    return this.responseCodes[code] ?? `#${code}`;
  }

  /** `STATE_ID_CLPR_CHANNELS` -> `CLPR_CHANNELS`; unknown ids as `#<id>`. */
  stateIdName(id: number): string {
    const n = this.stateIds[id];
    return n ? n.replace(/^STATE_ID_/, "") : `#${id}`;
  }

  /** TransactionBody `data` oneof arms: name -> { field number, message type }. */
  transactionArms(): Array<{ name: string; id: number; type: string }> {
    const body = this.type(T.transactionBody);
    const data = body.oneofs?.data;
    if (!data) return [];
    return data.fieldsArray
      .map((f) => ({ name: f.name, id: f.id, type: f.resolvedType ? typeName(f.resolvedType) : f.type }))
      .sort((a, b) => a.id - b.id);
  }

  /** Arms of a named oneof on a message type, e.g. BlockItem.item. */
  oneofArms(type: string, oneof: string): string[] {
    return this.type(type).oneofs?.[oneof]?.fieldsArray.map((f) => f.name) ?? [];
  }

  /**
   * The HAPI gRPC services (package `proto`) and their rpc names, sorted. Empty for a snapshot
   * taken before the service protos were part of it.
   */
  grpcServices(): Array<{ service: string; methods: string[] }> {
    const out: Array<{ service: string; methods: string[] }> = [];
    const walk = (ns: protobuf.NamespaceBase) => {
      for (const o of ns.nestedArray) {
        if (o instanceof protobuf.Service) {
          if (typeName(o).startsWith("proto.")) out.push({ service: o.name, methods: o.methodsArray.map((m) => m.name) });
        } else if (o instanceof protobuf.Namespace) {
          walk(o);
        }
      }
    };
    walk(this.root);
    return out.sort((a, b) => a.service.localeCompare(b.service));
  }

  snapshot(): SchemaSnapshot {
    return { source: this.source, root: this.root.toJSON() as protobuf.INamespace };
  }
}

/** Load the closure of the block-stream + transaction protos under `protoDir`. */
/** `services/*.proto` files that declare a gRPC service: the gRPC surface. */
function serviceFiles(protoDir: string): string[] {
  const dir = path.join(protoDir, "services");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".proto") && /^service\s+\w+/m.test(fs.readFileSync(path.join(dir, f), "utf8")))
    .map((f) => `services/${f}`)
    .sort();
}

export function loadSchemaFromProtoDir(protoDir: string, source: SchemaSource): Schema {
  const root = new protobuf.Root();
  root.resolvePath = (_origin, target) => path.join(protoDir, target);
  const entries = [...ENTRY_FILES, ...serviceFiles(protoDir)].filter((f) => fs.existsSync(path.join(protoDir, f)));
  if (!entries.includes("block/stream/block.proto") || !entries.includes("services/transaction.proto")) {
    throw new Error(`${protoDir} does not look like a HAPI proto root (block/stream/block.proto missing)`);
  }
  root.loadSync(entries, { keepCase: true });
  root.resolveAll();
  return new Schema(root, source);
}

export function loadSchemaFromSnapshot(snapshot: SchemaSnapshot): Schema {
  const root = protobuf.Root.fromJSON(snapshot.root);
  root.resolveAll();
  return new Schema(root, snapshot.source);
}

export function readSchemaSnapshot(file: string): Schema {
  return loadSchemaFromSnapshot(JSON.parse(fs.readFileSync(file, "utf8")) as SchemaSnapshot);
}
