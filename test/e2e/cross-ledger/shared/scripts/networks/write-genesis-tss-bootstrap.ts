/**
 * Writes the TSS bootstrap data derived from the pinned Hiero genesis fixture, for the components
 * that verify TSS block proofs but never see a LedgerIdPublication transaction (see
 * shared/lib/genesis-tss-bootstrap.ts).
 *
 * Usage: write-genesis-tss-bootstrap.ts [--block-node-json <file>] [--ledger-id-pb <file>]
 */
import * as fs from "node:fs";
import { parseArgs } from "node:util";
import {
  readGenesisTss,
  resolveGenesisTssFile,
  toBlockNodeTssBootstrap,
  toLedgerIdPublicationProto,
} from "#shared/genesis-tss-bootstrap.js";

const { values } = parseArgs({
  options: {
    "block-node-json": { type: "string" },
    "ledger-id-pb": { type: "string" },
  },
  strict: true,
});

const blockNodeJsonFile = values["block-node-json"];
const ledgerIdProtoFile = values["ledger-id-pb"];
if (!blockNodeJsonFile && !ledgerIdProtoFile) {
  throw new Error("Nothing to write: pass --block-node-json and/or --ledger-id-pb");
}

const genesis = readGenesisTss(resolveGenesisTssFile());
if (blockNodeJsonFile) {
  fs.writeFileSync(blockNodeJsonFile, JSON.stringify(toBlockNodeTssBootstrap(genesis), null, 2));
}
if (ledgerIdProtoFile) {
  fs.writeFileSync(ledgerIdProtoFile, toLedgerIdPublicationProto(genesis));
}
