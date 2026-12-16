// The bundle compatibility verdict is pure (workspaces-egy6.10): declared minimums against the running daemon and CLI versions.
import { describe, expect, it } from "vitest";
import { checkBundleCompatibility, compareVersions } from "../src/domain/bundle/bundle-compatibility.js";

describe("compareVersions", () => {
  it.each([["1.2.3", "1.2.3", 0], ["1.2.3", "1.2.4", -1], ["1.10.0", "1.9.9", 1], ["1.2", "1.2.0", 0], ["0.5.0", "0.10.0", -1]] as const)(
    "%s vs %s is %d", (a, b, want) => { expect(compareVersions(a, b)).toBe(want); });
  it("a non-numeric version is below every real minimum, so an unknown daemon is refused rather than waved through", () => {
    expect(compareVersions("unknown", "0.1.0")).toBe(-1);
  });
});

describe("checkBundleCompatibility", () => {
  it("no block, or an empty block, asks for nothing", () => {
    expect(checkBundleCompatibility(undefined, "0.5.0", "0.5.0")).toBeNull();
    expect(checkBundleCompatibility({}, "0.5.0", "0.5.0")).toBeNull();
  });
  it("a minimum at the running version is met; one above it is a daemon_version_mismatch carrying required, actual and a description", () => {
    expect(checkBundleCompatibility({ minDaemonVersion: "0.5.0" }, "0.5.0", undefined)).toBeNull();
    expect(checkBundleCompatibility({ minDaemonVersion: "0.5.1" }, "0.5.0", undefined)).toEqual([
      { reason: "daemon_version_mismatch", required: "0.5.1", actual: "0.5.0", description: "bundle requires daemon >= 0.5.1, current daemon is 0.5.0" }]);
  });
  it("the CLI minimum is judged only when the client sent its version", () => {
    expect(checkBundleCompatibility({ minCliVersion: "9.0.0" }, "0.5.0", undefined)).toBeNull();
    expect(checkBundleCompatibility({ minCliVersion: "9.0.0" }, "0.5.0", "0.4.0")?.map((f) => f.reason)).toEqual(["cli_version_mismatch"]);
  });
  it("both minimums unmet give both failures, daemon first", () => {
    expect(checkBundleCompatibility({ minDaemonVersion: "9.0.0", minCliVersion: "9.0.0" }, "0.5.0", "0.4.0")?.map((f) => f.reason))
      .toEqual(["daemon_version_mismatch", "cli_version_mismatch"]);
  });
});
