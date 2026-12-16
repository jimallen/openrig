import { describe, expect, it } from "vitest";
import {
  earlyBundleConflict,
  legacyBundleInstallContext,
  needsEarlyBundleConflictCheck,
  refuseLegacyBundleBeforeInstall,
  refuseRunningPodBundleBeforeWrite,
} from "../src/domain/bundle/bundle-install-policy.js";
import type { BundleInstallContext } from "../src/domain/bundle/bundle-install-context.js";
import { rigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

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
    expect(earlyBundleConflict("team", { ...context, existing: [{ ...must(context.existing[0]), state: "stopped" }] })).toBeNull();
  });

  it.each([
    ["bundle_install", "apply", true], ["local_bootstrap", "apply", true],
    ["bundle_install", "plan", false], ["local_bootstrap", "plan", false],
  ] as const)("v2 pre-write policy=%s mode=%s refuses running=%s", (policy, mode, expected) => {
    expect(refuseRunningPodBundleBeforeWrite(policy, mode, context)).toBe(expected);
    expect(refuseRunningPodBundleBeforeWrite(policy, mode, { ...context, existing: [] })).toBe(false);
  });

  it.each([
    ["bundle_install", "apply", "rig_name_running", "rig_name_exists"],
    ["local_bootstrap", "apply", "rig_name_running", "rig_name_exists"],
    ["bundle_install", "plan", null, null],
    ["local_bootstrap", "plan", null, null],
  ] as const)("v1 pre-install policy=%s mode=%s refuses running=%s stopped=%s", (policy, mode, expectedRunning, expectedStopped) => {
    const stoppedContext: BundleInstallContext = {
      ...context,
      existing: [{ ...must(context.existing[0]), state: "stopped" }],
    };
    const mixedContext: BundleInstallContext = {
      ...context,
      existing: [
        { rigId: rigId("stopped-one"), name: "team", state: "stopped", source: null, version: null },
        { rigId: rigId("running-one"), name: "team", state: "running", source: null, version: null },
      ],
    };
    expect(refuseLegacyBundleBeforeInstall(policy, mode, context)).toBe(expectedRunning);
    expect(refuseLegacyBundleBeforeInstall(policy, mode, stoppedContext)).toBe(expectedStopped);
    expect(refuseLegacyBundleBeforeInstall(policy, mode, mixedContext)).toBe(expectedRunning);
    expect(refuseLegacyBundleBeforeInstall(policy, mode, { ...context, existing: [] })).toBeNull();
  });

  it("legacyBundleInstallContext produces truthful v1 resolutions without suggesting stop-and-retry replacement", () => {
    const running = legacyBundleInstallContext("team", context);
    expect(running.resolutions[1]).toContain("cannot replace a stopped team");
    expect(running.resolutions[1]).toContain("'rig down existing'");
    expect(running.resolutions[1]).toContain("'rig archive existing'");
    expect(running.resolutions.join("\n")).not.toMatch(/replace the stopped team/i);

    const stopped = legacyBundleInstallContext("team", { ...context, existing: [{ ...must(context.existing[0]), state: "stopped" }] });
    expect(stopped.resolutions[0]).toContain("'rig up --existing existing'");
    expect(stopped.resolutions[1]).toContain("'rig archive existing'");
    expect(stopped.resolutions[1]).not.toContain("rig down");
    expect(stopped.resolutions.join("\n")).not.toMatch(/replace the stopped team/i);

    expect(legacyBundleInstallContext("team", { ...context, existing: [] }).resolutions).toEqual(context.resolutions);
  });
});
