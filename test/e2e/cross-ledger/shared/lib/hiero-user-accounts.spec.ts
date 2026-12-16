import { describe, expect, it } from "vitest";
import { assertUserAccountNum, parseCreatedAccountNum } from "./hiero-user-accounts.js";

describe("parseCreatedAccountNum", () => {
  it("reads the account number from yahcli's success line", () => {
    expect(parseCreatedAccountNum("x\nSUCCESS - account num=1234 has been created with balance 5 tinybars")).toBe("1234");
  });
  it("returns null when there is none", () => {
    expect(parseCreatedAccountNum("FAILED to create a new account")).toBeNull();
  });
});

describe("assertUserAccountNum", () => {
  it("accepts ids above 0.0.1000", () => {
    expect(() => assertUserAccountNum("1001")).not.toThrow();
  });
  it("rejects system accounts and non-numbers", () => {
    for (const n of ["2", "50", "100", "1000", "abc", ""]) expect(() => assertUserAccountNum(n)).toThrow(/not a user account/);
  });
});
