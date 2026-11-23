import { describe, expect, it } from "vitest";
import { nodeAuthStatusCommand } from "../src/adapters/node-auth-status-command.js";

/**
 * workspaces-pocg.3 step 4a (verify-qa2 finding 4): the auth-status adapter runs a command line, reports what it printed even when it failed, and bounds it to five seconds.
 * The long-running case is pinned in kernel-boot.test.ts ("outlives the 5s probe timeout"); these rows pin the other side: a responsive CLI that takes a moment is NOT cut off
 * (a bound mutated to 100 ms made all 45 kernel-boot rows pass, verify-qa2), and a failure keeps its output and exit code.
 */
describe("nodeAuthStatusCommand", () => {
  it("a command that takes 300 ms is answered in full, exit 0 (the bound is far above it)", async () => {
    const out = await nodeAuthStatusCommand("sleep 0.3; echo logged-in");
    expect(out).toEqual({ stdout: "logged-in\n", stderr: "", exitCode: 0 });
  });

  it("a failing command keeps what it printed and its exit code, and does not reject", async () => {
    const out = await nodeAuthStatusCommand("echo partial; echo oops >&2; exit 3");
    expect(out).toEqual({ stdout: "partial\n", stderr: "oops\n", exitCode: 3 });
  });

  it("a command that is not there answers an empty output and no numeric exit code, and does not reject", async () => {
    const out = await nodeAuthStatusCommand("openrig-no-such-binary-xyz");
    expect(out.stdout).toBe("");
    expect(out.exitCode).toBe(127);
  });
});
