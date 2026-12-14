// workspaces-oi4t.21.4: values rewritten for the strict template rules still read the same. A mutation of either line
// below left every earlier test green.
import { assert, describe, expect, it } from "vitest";
import { configValue, type ConfigEntry } from "../src/config/config-model.js";
import { demoSnapshot } from "../src/demo-data.js";
import { scopeIdentityLines } from "../src/scopes/scopes-model.js";

describe("converted values read as before", () => {
  it("a seconds setting that is not a whole number of minutes reads in seconds", () => {
    const entry: ConfigEntry = { key: "queue.wait_seconds", group: "general", value: 90, defaultValue: 120, subject: "daemon",
      source: "default", visibility: "shown", reason: null, scope: "instance", application: "live" };
    expect(configValue(entry)).toBe("90 sec");
    expect(configValue(entry, true)).toBe("2 min");
  });

  it("a locked slice names who locked it without the rig part", () => {
    const slice = demoSnapshot().scopes?.[0]?.slices[0];
    assert(slice, "the demo snapshot has a slice");
    assert(!slice.error, "the slice has a readable source");
    const detail = { ...slice, locks: { spec: { by: "pm-lead@some-rig", at: "2026-12-01T10:00:00Z" }, delivery: null } };
    const shown = scopeIdentityLines(detail, "release-x", 120).map((line) => line.text).join("\n");
    expect(shown).toContain("12-01 pm-lead ·");
    expect(shown).not.toContain("some-rig");
  });
});
