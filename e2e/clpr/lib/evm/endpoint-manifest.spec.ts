import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import { encodeEndpointManifest } from "./endpoint-manifest.js";

const SERVICE = "0x00000000000000000000000000000000000000aa";

describe("encodeEndpointManifest", () => {
  it("encodes a freshly initialized manifest as version 1 and the service address", () => {
    expect(encodeEndpointManifest({ version: 1n, serviceAddress: SERVICE, endpoints: [] })).toBe(
      "0x0801" + "1214" + SERVICE.slice(2),
    );
  });

  it("encodes each endpoint as field 3, with an empty certificate and account omitted", () => {
    const out = encodeEndpointManifest({
      version: 2n,
      serviceAddress: SERVICE,
      endpoints: [{ ipAddress: "10.0.0.1", port: 9545, tlsCertificate: "0x", accountId: "0x" }],
    });
    const ip = ethers.hexlify(ethers.toUtf8Bytes("10.0.0.1")).slice(2);
    // service_endpoint: ip_address (1) "10.0.0.1", port (2) 9545 = varint c9 4a
    const svcEp = "0a08" + ip + "10" + "c94a";
    const body = "0a" + (svcEp.length / 2).toString(16).padStart(2, "0") + svcEp;
    expect(out).toBe("0x0802" + "1214" + SERVICE.slice(2) + "1a" + (body.length / 2).toString(16).padStart(2, "0") + body);
  });

  it("keeps the account and certificate when set", () => {
    const out = encodeEndpointManifest({
      version: 1n,
      serviceAddress: SERVICE,
      endpoints: [{ ipAddress: "1.2.3.4", port: 1, tlsCertificate: "0xbeef", accountId: "0x01" }],
    });
    expect(out.endsWith("1202beef1a0101")).toBe(true);
  });
});
