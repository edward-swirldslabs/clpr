/**
 * The connector identity bundle hiero-consensus-node's `yahcli clpr create-connector --identity` reads, in
 * the format its `generate-connector-identity` writes: a flat JSON bundle and the private key beside it at
 * `<bundle>.key`. Writing it from a known key and salt gives the Hiero connector the id the same key and
 * salt give on a Solidity ClprService.
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ethers } from "ethers";
import { deriveConnectorId, uncompressedPubKey64 } from "./clpr-ids.js";

/** Write the bundle for `privateKey` (secp256k1) and `salt`, and return its path. */
export function writeConnectorIdentity(privateKey: string, salt: string): string {
  const publicKey = uncompressedPubKey64(privateKey);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clpr-connector-identity-"));
  const bundle = path.join(dir, "identity.json");
  const json = {
    connectorId: deriveConnectorId({ pubKey64: publicKey, salt }),
    publicKey,
    salt: ethers.hexlify(ethers.getBytes(salt)),
    signatureScheme: "ECDSA_SECP256K1",
  };
  fs.writeFileSync(bundle, JSON.stringify(json, null, 2) + "\n");
  fs.writeFileSync(`${bundle}.key`, ethers.hexlify(new ethers.SigningKey(privateKey).privateKey) + "\n", { mode: 0o600 });
  return bundle;
}
