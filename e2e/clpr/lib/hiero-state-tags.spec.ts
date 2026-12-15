/**
 * The Hiero state identifiers clpr-smart-contracts' Hiero verifier reads against the ones the Hiero build
 * under test writes.
 *
 * A Solidity verifier finds a channel, a message or the endpoint manifest in a Hiero state proof by the
 * field number of its slot in Hiero's StateKey and StateValue (platform/state/virtual_map_state.proto),
 * which it hardcodes: SV_*_TAG is the field's protobuf tag ((field << 3) | 2, a length-delimited
 * message), SK_*_FIELD the field itself. A tag that names another field makes the verifier skip the
 * leaf as unknown: nothing fails, and the leaf is never read.
 *
 * The check needs both sibling checkouts, which stage 6 exports (CLPR_SMART_CONTRACTS_DIR,
 * HIERO_DIR) at the lane's pinned refs; without them it skips, saying why.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

/** A `uint64 internal constant NAME = value;`, by name. */
export function solidityConstants(source: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const m of source.matchAll(/\buint64\s+internal\s+constant\s+(\w+)\s*=\s*(\d+)\s*;/g)) found.set(m[1], Number(m[2]));
  return found;
}

/** The body of `message <name> { … }`, braces matched, or undefined. */
function messageBody(proto: string, name: string): string | undefined {
  const start = proto.search(new RegExp(`\\bmessage\\s+${name}\\s*\\{`));
  if (start < 0) return undefined;
  const open = proto.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < proto.length; i++) {
    if (proto[i] === "{") depth++;
    else if (proto[i] === "}" && --depth === 0) return proto.slice(open + 1, i);
  }
  return undefined;
}

/** The `ClprService_I_<STATE>` fields of message `name`, comments removed: state name → field number. */
export function clprStateFields(proto: string, name: string): Map<string, number> {
  const body = messageBody(proto.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""), name);
  if (body === undefined) throw new Error(`no message ${name} in the proto`);
  const found = new Map<string, number>();
  for (const m of body.matchAll(/\bClprService_I_(\w+)\s*=\s*(\d+)\s*;/g)) found.set(m[1], Number(m[2]));
  return found;
}

/** A length-delimited field's tag. */
const lenTag = (field: number) => field * 8 + 2;

/**
 * Each identifier ClprHieroStateProof.sol declares, with the Hiero state it names and how it encodes it. An
 * identifier missing here fails the check, so a new one gets mapped when it is added.
 */
const IDENTIFIERS: Record<string, { message: "StateValue" | "StateKey"; state: string; encodes: "tag" | "field" }> = {
  SV_LEDGER_CONFIGURATION_TAG: { message: "StateValue", state: "LEDGER_CONFIGURATION", encodes: "tag" },
  SV_CHANNEL_TAG: { message: "StateValue", state: "CHANNELS", encodes: "tag" },
  SV_MESSAGE_TAG: { message: "StateValue", state: "MESSAGE_QUEUE", encodes: "tag" },
  SV_ENDPOINT_MANIFEST_TAG: { message: "StateValue", state: "ENDPOINT_MANIFEST", encodes: "tag" },
  SK_MESSAGE_QUEUE_FIELD: { message: "StateKey", state: "MESSAGE_QUEUE", encodes: "field" },
};

/** The identifiers whose value is not what the proto gives, each with what it should be. */
export function mismatches(solidity: string, proto: string): string[] {
  const constants = solidityConstants(solidity);
  const fields = { StateValue: clprStateFields(proto, "StateValue"), StateKey: clprStateFields(proto, "StateKey") };
  const wrong: string[] = [];
  for (const [name, value] of constants) {
    if (!/^(SV_\w+_TAG|SK_\w+_FIELD)$/.test(name)) continue;
    const id = IDENTIFIERS[name];
    if (!id) {
      wrong.push(`${name} = ${value}: not mapped to a Hiero state in this spec`);
      continue;
    }
    const field = fields[id.message].get(id.state);
    if (field === undefined) {
      wrong.push(`${name} = ${value}: ${id.message} has no ClprService_I_${id.state}`);
      continue;
    }
    const want = id.encodes === "tag" ? lenTag(field) : field;
    if (value !== want) wrong.push(`${name} = ${value}, but ${id.message}.ClprService_I_${id.state} is field ${field}: want ${want}`);
  }
  return wrong;
}

describe("the identifier checks themselves", () => {
  const proto = `
    message StateKey {
      oneof key {
        /** comment = 99; */
        proto.ProtoBytes ClprService_I_CHANNELS = 60;
        com.example.Key ClprService_I_MESSAGE_QUEUE = 62;
      }
    }
    message StateValue {
      oneof value {
        com.example.Channel ClprService_I_CHANNELS = 60;
        com.example.Value ClprService_I_MESSAGE_QUEUE = 62;
        proto.ProtoBytes ClprService_I_PENDING_CONNECTOR_COMMITMENTS = 64; // not the manifest
        com.example.Manifest ClprService_I_ENDPOINT_MANIFEST = 66;
      }
    }`;
  const solidity = (manifestTag: number) => `
    uint64 internal constant SK_MESSAGE_QUEUE_FIELD = 62;
    uint64 internal constant SV_CHANNEL_TAG = 482;
    uint64 internal constant SV_MESSAGE_TAG = 498;
    uint64 internal constant SV_ENDPOINT_MANIFEST_TAG = ${manifestTag};
    uint64 internal constant MP_HASH = 3;`;

  it("accepts identifiers that match the proto's fields", () => {
    expect(mismatches(solidity(530), proto)).toEqual([]);
  });

  it("names an identifier that points at another field", () => {
    expect(mismatches(solidity(514), proto)).toEqual([
      "SV_ENDPOINT_MANIFEST_TAG = 514, but StateValue.ClprService_I_ENDPOINT_MANIFEST is field 66: want 530",
    ]);
  });

  it("names an identifier this spec doesn't map", () => {
    expect(mismatches(`uint64 internal constant SV_NEW_STATE_TAG = 600;`, proto)).toEqual([
      "SV_NEW_STATE_TAG = 600: not mapped to a Hiero state in this spec",
    ]);
  });
});

const SOLIDITY_FILE = "src/libraries/proof/hiero/ClprHieroStateProof.sol";
const PROTO_FILE = "hapi/hedera-protobuf-java-api/src/main/proto/platform/state/virtual_map_state.proto";
const contractsDir = process.env.CLPR_SMART_CONTRACTS_DIR;
const hieroDir = process.env.HIERO_DIR;
const SKIP_REASON =
  contractsDir && hieroDir ? undefined : "needs CLPR_SMART_CONTRACTS_DIR and HIERO_DIR, which stage 6 exports";

/**
 * Identifiers pinned to a known defect, each with the issue that tracks it. The check tolerates exactly
 * these, and fails once one of them matches the proto, so its pin is removed in the change that picks up
 * the fix.
 */
const PINNED: Record<string, string> = {};

/** The identifier a `mismatches` line is about. */
const identifierOf = (line: string): string => line.split(" ")[0];

describe.skipIf(SKIP_REASON !== undefined)(
  `the Hiero verifier's state identifiers match the Hiero build${SKIP_REASON ? ` [SKIPPED: ${SKIP_REASON}]` : ""}`,
  () => {
    const read = () => {
      const solidity = fs.readFileSync(path.join(contractsDir!, SOLIDITY_FILE), "utf8");
      const proto = fs.readFileSync(path.join(hieroDir!, PROTO_FILE), "utf8");
      expect(solidityConstants(solidity).size, `${SOLIDITY_FILE} declares identifiers`).toBeGreaterThan(0);
      return mismatches(solidity, proto);
    };
    const against = `${contractsDir}/${SOLIDITY_FILE} against ${hieroDir}/${PROTO_FILE}`;

    it("every SV_*_TAG and SK_*_FIELD in ClprHieroStateProof.sol is the field the Hiero build writes, but the pinned ones", () => {
      expect(read().filter((line) => !(identifierOf(line) in PINNED)), against).toEqual([]);
    });

    it("each pinned identifier still names another field: once it matches, remove its pin", () => {
      const wrong = new Set(read().map(identifierOf));
      for (const [name, issue] of Object.entries(PINNED)) {
        expect(wrong.has(name), `${name} now matches the proto: the defect ${issue} tracks is fixed, so remove its pin`).toBe(true);
      }
    });
  },
);
