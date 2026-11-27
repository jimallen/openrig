// workspaces-m56m: `rig launch` reads the daemon's launch-status rule through `@openrig/daemon/launch-status`; it keeps no copy of the set.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NON_RUNNING_LAUNCH_STATUSES, launchStatusIsRunning } from "@openrig/daemon/launch-status";

const source = readFileSync(new URL("../src/commands/launch.ts", import.meta.url), "utf8");

describe("rig launch and the daemon's launch-status rule (workspaces-m56m)", () => {
  it("the CLI imports the rule from the daemon surface and names no status literal of its own", () => {
    expect(source).toContain('from "@openrig/daemon/launch-status"');
    for (const status of NON_RUNNING_LAUNCH_STATUSES) expect(source.includes(`"${status}"`), `a copy of "${status}" in commands/launch.ts`).toBe(false);
    expect(source).not.toMatch(/NON_RUNNING_LAUNCH_STATUSES\s*=/);
  });

  it("the surface the CLI reads says: three statuses mean no session is running, everything else launched", () => {
    expect(NON_RUNNING_LAUNCH_STATUSES.size).toBe(3);
    expect(launchStatusIsRunning("awaiting-decision")).toBe(false);
    expect(launchStatusIsRunning("resumed")).toBe(true);
  });
});
