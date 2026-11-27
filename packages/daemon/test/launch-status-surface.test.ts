// workspaces-m56m: `@openrig/daemon/launch-status` is a narrow *-surface entry. Pins the package export, the names it carries, what it imports, and the rule's
// exact set (the CLI's `rig launch` reads it: a status added or dropped here changes whether a launch prints "Launched").
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as surface from "../src/launch-status-surface.js";
import { NON_RUNNING_LAUNCH_STATUSES, launchStatusIsRunning } from "../src/domain/launch-status.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };

describe("@openrig/daemon/launch-status surface", () => {
  it("the package export points at the surface file", () => {
    expect(pkg.exports["./launch-status"]).toEqual({ types: "./dist/launch-status-surface.d.ts", import: "./dist/launch-status-surface.js" });
  });

  it("carries exactly the set and the predicate, the domain's own values", () => {
    expect(Object.keys(surface).sort()).toEqual(["NON_RUNNING_LAUNCH_STATUSES", "launchStatusIsRunning"]);
    expect(surface.NON_RUNNING_LAUNCH_STATUSES).toBe(NON_RUNNING_LAUNCH_STATUSES);
    expect(surface.launchStatusIsRunning).toBe(launchStatusIsRunning);
  });

  it("imports only the pure launch-status module", () => {
    const imports = [...readFileSync(new URL("../src/launch-status-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/launch-status.js"]);
  });

  it("the rule: exactly these statuses mean no session is running; every other status is a running launch", () => {
    expect([...NON_RUNNING_LAUNCH_STATUSES].sort()).toEqual(["attention_required", "awaiting-decision", "failed"]);
    for (const s of ["awaiting-decision", "attention_required", "failed"]) expect(launchStatusIsRunning(s), s).toBe(false);
    for (const s of ["resumed", "rebuilt", "fresh", "fresh-primed", "operator_recovered", "unknown-future-status"]) expect(launchStatusIsRunning(s), s).toBe(true);
  });
});
