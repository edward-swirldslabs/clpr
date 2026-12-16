import { describe, expect, it } from "vitest";
import { parseClprOutcome } from "./hiero-clpr.js";

describe("parseClprOutcome", () => {
  it("reads a success line", () => {
    expect(parseClprOutcome("INFO SUCCESS - closed CLPR channel (precheck=OK, status=SUCCESS)\n")).toEqual({
      ok: true,
      precheck: "OK",
      status: "SUCCESS",
      code: "SUCCESS",
    });
  });

  it("takes the receipt status when the transaction reached consensus", () => {
    const out = "WARN FAILED - could not close CLPR channel (precheck=OK, status=CLPR_CHANNEL_NOT_FOUND)";
    expect(parseClprOutcome(out)).toMatchObject({ ok: false, code: "CLPR_CHANNEL_NOT_FOUND" });
  });

  it("takes the precheck when the transaction never reached consensus", () => {
    const out = "FAILED - could not register CLPR channel (precheck=CLPR_NOT_ENABLED, status=n/a)";
    expect(parseClprOutcome(out)).toMatchObject({ ok: false, precheck: "CLPR_NOT_ENABLED", status: "n/a", code: "CLPR_NOT_ENABLED" });
  });

  it("uses the last outcome line, after a retried attempt", () => {
    const out = [
      "FAILED - could not register CLPR connector (precheck=BUSY, status=n/a)",
      "SUCCESS - registered CLPR connector (precheck=OK, status=SUCCESS)",
    ].join("\n");
    expect(parseClprOutcome(out)).toMatchObject({ ok: true, code: "SUCCESS" });
  });

  it("returns null without an outcome line", () => {
    expect(parseClprOutcome("Exception in thread main: picocli.CommandLine$MissingParameterException")).toBeNull();
  });
});
