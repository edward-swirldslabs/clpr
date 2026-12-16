/** A read-only HTTP/2 observer. Forward the original gRPC DATA buffers; decode a copy for the assertion. */
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { connect, createSecureServer, createServer, type OutgoingHttpHeaders } from "node:http2";
import { join } from "node:path";
import { createServer as createTcpServer, connect as connectTcp } from "node:net";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

export interface SyncObservation {
  channelId: string;
  proofBytes?: string;
  trustAnchorId?: string;
}

/** Read protobuf bytes fields without re-encoding them. SyncPayload, BundleResponse and BundleRequest use wire 0/2. */
export function bytesFields(bytes: Uint8Array): Map<number, Buffer> {
  const data = Buffer.from(bytes);
  let pos = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift <= 49; shift += 7) {
      if (pos >= data.length) throw new Error("Truncated protobuf varint");
      const b = data[pos++];
      value += (b & 127) * 2 ** shift;
      if (!(b & 128)) return value;
    }
    throw new Error("Protobuf varint exceeds safe observer bounds");
  };
  const out = new Map<number, Buffer>();
  while (pos < data.length) {
    const tag = varint();
    if (tag % 8 === 0) { varint(); continue; }
    if (tag % 8 !== 2 || tag < 8) throw new Error(`Unsupported protobuf tag ${tag}`);
    const length = varint();
    if (length > data.length - pos) throw new Error("Truncated protobuf bytes");
    out.set(Math.floor(tag / 8), data.subarray(pos, pos + length));
    pos += length;
  }
  return out;
}

export function observeSyncPayload(payload: Uint8Array): SyncObservation | undefined {
  // Some streams include a zero-length gRPC message on completion. It carries neither a request
  // nor a proof, so record it separately; it cannot count toward either assertion.
  if (payload.length === 0) return undefined;
  const fields = bytesFields(payload);
  const channel = fields.get(1);
  if (channel?.length !== 32) throw new Error(`Sync payload has no 32-byte channel ID (${payload.length} bytes: ${Buffer.from(payload).subarray(0, 64).toString("hex")})`);
  const proof = fields.has(3) ? bytesFields(fields.get(3)!).get(1) : undefined;
  const request = fields.has(2) ? bytesFields(fields.get(2)!).get(3) ?? Buffer.alloc(0) : undefined;
  const hex = (v: Uint8Array) => `0x${Buffer.from(v).toString("hex")}`;
  return { channelId: hex(channel), ...(proof?.length ? { proofBytes: hex(proof) } : {}),
    ...(request ? { trustAnchorId: hex(request) } : {}) };
}

/** gRPC messages can span DATA frames, or share one frame. */
export class GrpcMessages {
  private pending = Buffer.alloc(0);
  private readonly accept: (message: Buffer) => void;
  private readonly encoding: string;
  constructor(accept: (message: Buffer) => void, encoding = "identity") {
    this.accept = accept;
    this.encoding = encoding;
  }
  push(chunk: Uint8Array): void {
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.pending.length >= 5) {
      const length = this.pending.readUInt32BE(1);
      if (length > 16 * 1024 * 1024) throw new Error("gRPC message exceeds observer limit");
      if (this.pending.length < length + 5) return;
      const compressed = this.pending[0];
      const body = this.pending.subarray(5, 5 + length);
      this.pending = this.pending.subarray(5 + length);
      if (compressed > 1 || (compressed && this.encoding !== "gzip")) throw new Error("Unsupported gRPC compression");
      this.accept(compressed ? gunzipSync(body) : body);
    }
  }
  end(): void {
    if (this.pending.length) throw new Error("Truncated gRPC message");
  }
}

export type Flow = "request" | "response";

/** The certificate and key a TLS route presents to its clients. */
export interface ObserverTls { cert: string; key: string }

/**
 * Includes trailers and both halves of the bidi stream. Decoding never supplies the forwarded bytes.
 * With `tls`, it terminates TLS with that certificate and dials an `https://` upstream over TLS. A route that
 * stands in for a node presents the node's own certificate, so a client pinning that certificate accepts it;
 * the observer does not authenticate the upstream, which is the node it stands in for.
 */
export function grpcObserver(
  upstream: string, accept: (flow: Flow, payload: Buffer) => void, error: (e: Error, fatal?: boolean) => void, tls?: ObserverTls,
) {
  const server = tls ? createSecureServer({ cert: tls.cert, key: tls.key }) : createServer();
  server.on("stream", (incoming, headers) => {
    const session = tls ? connect(upstream, { rejectUnauthorized: false }) : connect(upstream);
    session.on("error", (e) => { if (!incoming.destroyed) incoming.close(); error(e, false); });
    const outgoing = session.request(headers);
    const observe = headers[":path"] === "/proto.ClprEndpointService/sync";
    const reader = (flow: Flow, encoding: string) => new GrpcMessages((bytes) => accept(flow, bytes), encoding);
    const requestReader = reader("request", String(headers["grpc-encoding"] ?? "identity"));
    let responseReader: GrpcMessages | undefined;
    let trailers: OutgoingHttpHeaders = {};
    const safely = (f: () => void) => { try { f(); } catch (e) { error(e as Error, true); } };
    if (observe) incoming.on("data", (chunk: Buffer) => safely(() => requestReader.push(chunk)));
    incoming.on("end", () => { if (observe) safely(() => requestReader.end()); });
    outgoing.on("response", (responseHeaders) => {
      if (incoming.destroyed) return;
      incoming.respond(responseHeaders, { waitForTrailers: true });
      if (observe) responseReader = reader("response", String(responseHeaders["grpc-encoding"] ?? "identity"));
    });
    outgoing.on("data", (chunk: Buffer) => safely(() => responseReader?.push(chunk)));
    outgoing.on("trailers", (h) => { trailers = h; });
    outgoing.on("end", () => safely(() => responseReader?.end()));
    incoming.on("wantTrailers", () => incoming.sendTrailers(trailers));
    outgoing.on("error", (e) => { if (!incoming.destroyed) incoming.close(); error(e, false); });
    incoming.on("error", () => outgoing.close());
    outgoing.on("close", () => session.close());
    incoming.on("aborted", () => { outgoing.close(); session.close(); });
    incoming.pipe(outgoing);
    outgoing.pipe(incoming);
  });
  return server;
}

/** A route with `tls` terminates TLS with the certificate and key in OBSERVER_TLS_DIR (tls.crt, tls.key). */
export interface ObserverRoute { port: number; upstream: string; source: "hiero" | "relay"; grpc: boolean; tls?: boolean }

// ConfigMap files are symlinks. ESM resolves import.meta.url to the target while argv keeps the link.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const routes = JSON.parse(process.env.OBSERVER_ROUTES ?? "[]") as ObserverRoute[];
  const file = process.env.OBSERVER_FILE ?? "/captures/sync.jsonl";
  const record = (value: object) => appendFileSync(file, `${JSON.stringify({ time: Date.now(), ...value })}\n`);
  const tlsDir = process.env.OBSERVER_TLS_DIR ?? "/tls";
  for (const route of routes) {
    if (route.grpc) {
      const tls = route.tls
        ? { cert: readFileSync(join(tlsDir, "tls.crt"), "utf8"), key: readFileSync(join(tlsDir, "tls.key"), "utf8") }
        : undefined;
      grpcObserver(`${tls ? "https" : "http"}://${route.upstream}`, (flow, payload) => {
        const observation = observeSyncPayload(payload);
        record({ fromHiero: route.source === "hiero" ? flow === "response" : flow === "request",
          ...(observation ?? { emptySyncMessage: true }) });
      }, (e, fatal) => record({ error: e.message, fatal }), tls).listen(route.port, "0.0.0.0");
    } else {
      const [host, port] = route.upstream.split(":");
      createTcpServer((socket) => {
        const peer = connectTcp(Number(port), host);
        socket.on("error", () => peer.destroy()); peer.on("error", () => socket.destroy());
        socket.pipe(peer).pipe(socket);
      }).listen(route.port, "0.0.0.0");
    }
  }
  record({ ready: true });
}
