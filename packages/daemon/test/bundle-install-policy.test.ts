import { describe, expect, it } from "vitest";
import { earlyBundleConflict, needsEarlyBundleConflictCheck, refuseRunningPodBundleBeforeWrite } from "../src/domain/bundle/bundle-install-policy.js";
import type { BundleInstallContext } from "../src/domain/bundle/bundle-install-context.js";
import { rigId } from "../src/domain/rig-id.js";

const context: BundleInstallContext = {
  offered: { name: "offered", version: "1", source: "archive" },
  existing: [{ rigId: rigId("existing"), name: "team", state: "running", source: null, version: null }],
  resolutions: ["use", "stop", "cancel"],
};

describe("bundle install entry policies", () => {
  it.each([
    ["bundle_install", false, true, true], ["bundle_install", true, true, false],
    ["bundle_install", false, false, false], ["local_bootstrap", false, true, false],
  ] as const)("early check policy=%s force=%s facts=%s is %s", (policy, force, facts, expected) => {
    expect(needsEarlyBundleConflictCheck(policy, force, facts)).toBe(expected);
  });

  it("detects only a running rig with the offered rig name", () => {
    expect(earlyBundleConflict("team", context)?.conflicts[0]?.collisionWith.rigId).toBe("existing");
    expect(earlyBundleConflict("other", context)).toBeNull();
    expect(earlyBundleConflict("team", { ...context, existing: [{ ...context.existing[0]!, state: "stopped" }] })).toBeNull();
  });

  it.each([
    ["bundle_install", "apply", true], ["local_bootstrap", "apply", true],
    ["bundle_install", "plan", false], ["local_bootstrap", "plan", false],
  ] as const)("v2 pre-write policy=%s mode=%s refuses running=%s", (policy, mode, expected) => {
    expect(refuseRunningPodBundleBeforeWrite(policy, mode, context)).toBe(expected);
    expect(refuseRunningPodBundleBeforeWrite(policy, mode, { ...context, existing: [] })).toBe(false);
  });
});
