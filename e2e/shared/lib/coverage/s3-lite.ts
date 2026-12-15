/**
 * Just enough S3 (SigV4, path-style) to list a prefix and download objects
 * from the Solo deployment's MinIO, where the block-stream uploader sidecar
 * moves every finished block (it deletes the node's local copy, so the pod
 * only ever holds the newest two or three blocks).
 *
 * No SDK dependency: the signer is the documented SigV4 algorithm and is
 * checked against AWS's published example in s3-lite.spec.ts.
 */
import * as crypto from "crypto";

export interface S3Config {
  endpoint: string; // e.g. http://127.0.0.1:9000
  bucket: string;
  accessKey: string;
  secretKey: string;
  region?: string;
}

export const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256Hex(data: string): string {
  return crypto.createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: crypto.BinaryLike, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

/** RFC 3986 encoding as SigV4 requires (encodeURIComponent leaves !'()* alone). */
export function rfc3986(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export interface SignInput {
  method: string;
  host: string;
  /** Already-encoded canonical path, e.g. `/bucket/some%20key`. */
  path: string;
  query?: Record<string, string>;
  /** Extra headers to sign (lower-case names); host / x-amz-date / x-amz-content-sha256 are added. */
  headers?: Record<string, string>;
  payloadHash?: string;
  accessKey: string;
  secretKey: string;
  region: string;
  /** `YYYYMMDDTHHMMSSZ` */
  amzDate: string;
}

/** Returns the headers to send, including Authorization. */
export function signV4(input: SignInput): Record<string, string> {
  const payloadHash = input.payloadHash ?? EMPTY_PAYLOAD_SHA256;
  const headers: Record<string, string> = {
    host: input.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": input.amzDate,
    ...Object.fromEntries(Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v.trim()])),
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalQuery = Object.entries(input.query ?? {})
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalRequest = [input.method, input.path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const day = input.amzDate.slice(0, 8);
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", input.amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${input.secretKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, input.region), "s3"), "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function amzNow(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

async function s3Get(cfg: S3Config, key: string, query?: Record<string, string>): Promise<Response> {
  const url = new URL(cfg.endpoint);
  const path = `/${rfc3986(cfg.bucket)}${key ? `/${key.split("/").map(rfc3986).join("/")}` : ""}`;
  const headers = signV4({
    method: "GET",
    host: url.host,
    path,
    query,
    accessKey: cfg.accessKey,
    secretKey: cfg.secretKey,
    region: cfg.region ?? "us-east-1",
    amzDate: amzNow(),
  });
  delete headers.host; // fetch sets it
  const qs = query ? `?${Object.entries(query).map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).join("&")}` : "";
  const res = await fetch(`${url.origin}${path}${qs}`, { headers });
  if (!res.ok) throw new Error(`S3 GET ${path}${qs} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res;
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Every key under `prefix` (ListObjectsV2, following continuation tokens). */
export async function listKeys(cfg: S3Config, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < 10_000; page++) {
    const query: Record<string, string> = { "list-type": "2", prefix, "max-keys": "1000" };
    if (token) query["continuation-token"] = token;
    const xml = await (await s3Get(cfg, "", query)).text();
    for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(xmlUnescape(m[1]));
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    token = xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/)?.[1];
    if (!truncated || !token) break;
    token = xmlUnescape(token);
  }
  return keys;
}

export async function getObject(cfg: S3Config, key: string): Promise<Uint8Array> {
  return new Uint8Array(await (await s3Get(cfg, key)).arrayBuffer());
}
