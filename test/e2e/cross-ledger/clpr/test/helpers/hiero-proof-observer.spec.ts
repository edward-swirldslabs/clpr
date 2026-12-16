import { afterEach, expect, it } from "vitest";
import { connect, createSecureServer, createServer } from "node:http2";
import { X509Certificate } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GrpcMessages, grpcObserver, observeSyncPayload } from "./hiero-proof-observer.js";

const field = (number: number, value: Buffer) => Buffer.concat([Buffer.from([number * 8 + 2, value.length]), value]);
const frame = (body: Buffer, compressed = false) => {
  const header = Buffer.alloc(5); header[0] = compressed ? 1 : 0; header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
};

it("runs its CLI entry point through a ConfigMap-style symlink under native Node TypeScript support", () => {
  const directory = mkdtempSync(join(tmpdir(), "hiero-proof-observer-"));
  try {
    const link = join(directory, "observer.ts");
    const capture = join(directory, "sync.jsonl");
    symlinkSync(fileURLToPath(new URL("./hiero-proof-observer.ts", import.meta.url)), link);
    execFileSync(process.execPath, [link], { env: { ...process.env, OBSERVER_ROUTES: "[]", OBSERVER_FILE: capture }, timeout: 10_000 });
    expect(JSON.parse(readFileSync(capture, "utf8")).ready).toBe(true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it("observes channel, opaque proof and the complete 33-byte request ID without interpreting or rewriting the proof", () => {
  const channel = Buffer.alloc(32, 7);
  const proof = Buffer.from([8, 1, 18, 3, 0, 255, 128]);
  const id = Buffer.concat([Buffer.from([1]), Buffer.alloc(32, 255)]);
  const payload = Buffer.concat([field(1, channel), field(2, field(3, id)), field(3, field(1, proof))]);
  expect(observeSyncPayload(payload)).toEqual({ channelId: `0x${channel.toString("hex")}`,
    trustAnchorId: `0x${id.toString("hex")}`, proofBytes: `0x${proof.toString("hex")}` });
  expect(observeSyncPayload(Buffer.concat([field(1, channel), field(2, Buffer.alloc(0))]))?.trustAnchorId).toBe("0x");
});

it("excludes empty completion frames while rejecting a request or proof with no channel ID", () => {
  expect(observeSyncPayload(Buffer.alloc(0))).toBeUndefined();
  expect(() => observeSyncPayload(field(2, field(3, Buffer.alloc(33, 1))))).toThrow("32-byte channel ID");
  expect(() => observeSyncPayload(field(3, field(1, Buffer.from([8, 1, 18, 0]))))).toThrow("32-byte channel ID");
});

it("reassembles fragmented gRPC headers/bodies and coalesced messages, including negotiated gzip", () => {
  const messages: Buffer[] = [];
  const reader = new GrpcMessages((m) => messages.push(m), "gzip");
  const first = Buffer.from([0, 255, 8, 1]);
  const second = Buffer.alloc(300, 187);
  const wire = Buffer.concat([frame(first), frame(gzipSync(second), true)]);
  for (const byte of wire) reader.push(Buffer.from([byte]));
  reader.end();
  expect(messages).toEqual([first, second]);
});

it("fails an incomplete capture instead of treating it as evidence", () => {
  const reader = new GrpcMessages(() => {});
  reader.push(frame(Buffer.from([1, 2, 3])).subarray(0, 7));
  expect(() => reader.end()).toThrow("Truncated");
  expect(() => observeSyncPayload(Buffer.from([10, 32, 1]))).toThrow("Truncated");
});

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

it("forwards the exact DATA bytes and trailers in a bidirectional HTTP/2 exchange before the client half-closes", async () => {
  const upstream = createServer();
  cleanup.push(() => upstream.close());
  const first = Buffer.from([0, 128, 255, 8, 1]);
  const second = Buffer.from([255, 0, 1, 18]);
  const requestChunks: Buffer[] = [];
  upstream.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0", "grpc-message": "done" }));
    let n = 0;
    const reader = new GrpcMessages(() => {
      stream.write(frame(++n === 1 ? first : second));
      if (n === 2) stream.end();
    });
    stream.on("data", (chunk: Buffer) => { requestChunks.push(chunk); reader.push(chunk); });
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const upstreamPort = (upstream.address() as AddressInfo).port;
  const observations: Buffer[] = [];
  const errors: Error[] = [];
  const proxy = grpcObserver(`http://127.0.0.1:${upstreamPort}`, (_, bytes) => observations.push(bytes), (e) => errors.push(e));
  cleanup.push(() => proxy.close());
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const client = connect(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
  cleanup.push(() => client.destroy());
  const stream = client.request({ ":path": "/proto.ClprEndpointService/sync", ":method": "POST", "content-type": "application/grpc" });
  const response: Buffer[] = [];
  let status: string | string[] | number | undefined;
  const received = new GrpcMessages(() => { stream.end(frame(second)); });
  let firstResponse = true;
  stream.on("data", (chunk: Buffer) => {
    response.push(chunk);
    if (firstResponse) { firstResponse = false; received.push(chunk); }
  });
  stream.on("trailers", (headers) => { status = headers["grpc-status"]; });
  stream.write(frame(first));
  await once(stream, "end");
  expect(Buffer.concat(requestChunks)).toEqual(Buffer.concat([frame(first), frame(second)]));
  expect(Buffer.concat(response)).toEqual(Buffer.concat([frame(first), frame(second)]));
  expect(observations).toEqual([first, first, second, second]);
  expect(status).toBe("0");
  expect(errors).toEqual([]);
});

it("terminates TLS with the certificate it is given and reaches a TLS upstream, observing the decrypted messages", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hiero-proof-observer-tls-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const keyFile = join(directory, "tls.key");
  const certFile = join(directory, "tls.crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", "/CN=node1"], { stdio: "ignore" });
  const tls = { cert: readFileSync(certFile, "utf8"), key: readFileSync(keyFile, "utf8") };
  const upstream = createSecureServer(tls);
  cleanup.push(() => upstream.close());
  const payload = Buffer.from([8, 1, 18, 2, 0, 255]);
  let upstreamEncrypted: boolean | undefined;
  upstream.on("stream", (stream) => {
    upstreamEncrypted = (stream.session?.socket as TLSSocket | undefined)?.encrypted;
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    stream.on("data", () => stream.end(frame(payload)));
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const observations: Buffer[] = [];
  const errors: Error[] = [];
  const proxy = grpcObserver(`https://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    (_, bytes) => observations.push(bytes), (e) => errors.push(e), tls);
  cleanup.push(() => proxy.close());
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  // A client that accepts a peer by its certificate, as a relay pinning the node's certificate hash does.
  const client = connect(`https://127.0.0.1:${(proxy.address() as AddressInfo).port}`, { rejectUnauthorized: false });
  cleanup.push(() => client.destroy());
  await once(client, "connect");
  const presented = (client.socket as TLSSocket).getPeerCertificate().raw;
  expect(presented.equals(new X509Certificate(tls.cert).raw)).toBe(true);
  const stream = client.request({ ":path": "/proto.ClprEndpointService/sync", ":method": "POST", "content-type": "application/grpc" });
  const response: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => response.push(chunk));
  stream.end(frame(payload));
  await once(stream, "end");
  expect(Buffer.concat(response)).toEqual(frame(payload));
  expect(observations).toEqual([payload, payload]);
  expect(upstreamEncrypted).toBe(true);
  expect(errors).toEqual([]);
});
