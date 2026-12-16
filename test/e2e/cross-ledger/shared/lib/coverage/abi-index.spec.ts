import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ethers } from "ethers";
import { afterAll, describe, expect, it } from "vitest";
import { AbiIndex, readFoundryOut } from "./abi-index.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-abi-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const PING = { type: "function", name: "ping", inputs: [{ name: "x", type: "uint256" }], outputs: [], stateMutability: "nonpayable" };

function artifact(name: string, source: string, deployedBytecode: Record<string, unknown>, abi: unknown[] = [PING]) {
  const file = path.join(dir, `${path.basename(source)}`);
  fs.mkdirSync(file, { recursive: true });
  fs.writeFileSync(
    path.join(file, `${name}.json`),
    JSON.stringify({ abi, deployedBytecode, metadata: { settings: { compilationTarget: { [source]: name } } } }),
  );
}

const LIB_PLACEHOLDER = "__$0123456789abcdef0123456789abcdef01$__";
// Bytes 2..3 are an immutable the constructor sets.
artifact("Plain", "src/Plain.sol", { object: "0x60016002600360046005", immutableReferences: { "7": [{ start: 2, length: 2 }] } });
// Bytes 2..21 are a linked library's address.
artifact("Linked", "src/Linked.sol", {
  object: `0x6001${LIB_PLACEHOLDER}ff`,
  linkReferences: { "src/Lib.sol": { Lib: [{ start: 2, length: 20 }] } },
});
artifact("IThing", "src/IThing.sol", { object: "0x" });
artifact("Helper", "test/Helper.t.sol", { object: "0x6001600260036004600500" });

describe("readFoundryOut", () => {
  const { contracts } = readFoundryOut(dir, "repo");
  const byName = Object.fromEntries(contracts.map((c) => [c.name, c]));

  it("indexes each contract with its scope, deployability and selectors", () => {
    expect(byName.Plain).toMatchObject({ id: "repo:src/Plain.sol:Plain", scope: "src", deployable: true });
    expect(byName.IThing.deployable).toBe(false);
    expect(byName.Helper.scope).toBe("test");
    expect(byName.Plain.functions).toEqual([{ sig: "ping(uint256)", id: ethers.id("ping(uint256)").slice(0, 10), mutability: "nonpayable" }]);
  });
});

describe("AbiIndex.identify", () => {
  const { contracts, templates } = readFoundryOut(dir, "repo");
  const index = new AbiIndex(contracts, templates);

  it("matches code that differs only in immutable bytes", () => {
    expect(index.identify("0x6001aaaa600360046005")).toEqual(["repo:src/Plain.sol:Plain"]);
    expect(index.identify("0x6001aaaa600360046006")).toEqual([]);
  });

  it("matches code whose linked library address was filled in", () => {
    expect(index.identify(`0x6001${"ab".repeat(20)}ff`)).toEqual(["repo:src/Linked.sol:Linked"]);
    expect(index.identify(`0x6001${"ab".repeat(20)}fe`)).toEqual([]);
  });

  it("identifies nothing for an empty account", () => {
    expect(index.identify("0x")).toEqual([]);
  });
});
