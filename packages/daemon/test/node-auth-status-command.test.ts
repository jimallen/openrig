import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { nodeRunClaudeAuthStatus } from "../src/adapters/node-claude-auth-status.js";
import { nodeAuthStatusCommand } from "../src/adapters/node-auth-status-command.js";
import { makeNodeAuthProbe } from "../src/adapters/node-auth-probe.js";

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

// workspaces-8w5l (review V9): finish() runs from a timer and from events that ignore its promise; a cleanup that throws must still answer the read, and must not be unhandled.
describe("nodeRunClaudeAuthStatus answers when its cleanup throws", () => {
  it("resolves with the timeout answer when stopping the group throws, and reports no unhandled rejection", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "auth-status-throw-"));
    const bin = path.join(dir, "fake-claude");
    writeFileSync(bin, "#!/bin/sh\nsleep 1\n", { mode: 0o755 });
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", listener);
    const realNow = performance.now.bind(performance);
    // groupGone (the group stop's wait) reads the clock: make exactly that caller throw.
    const now = vi.spyOn(performance, "now").mockImplementation(() => {
      if (new Error().stack?.includes("groupGone")) throw new Error("clock failed in the group stop");
      return realNow();
    });
    try {
      const run = await nodeRunClaudeAuthStatus({ file: bin, env: { PATH: "/usr/bin:/bin" }, cwd: dir, timeoutMs: 50, graceMs: 50 });
      expect(run.timedOut).toBe(true);
      expect(now.mock.calls.length).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      now.mockRestore();
      process.off("unhandledRejection", listener);
      unlinkSync(bin);
      rmdirSync(dir);
    }
    expect(unhandled).toEqual([]);
  });
});

// workspaces-39r49 L612 (M5): codexExecutableAvailable must return false whenever `codex --version` exits non-zero or null.
describe("makeNodeAuthProbe.codexExecutableAvailable", () => {
  it("returns true only when codex --version exits 0 and false on non-zero or null exit", async () => {
    const okProbe = makeNodeAuthProbe(() => Promise.resolve({ stdout: "codex 1.0.0\n", stderr: "", exitCode: 0 }));
    const nonzeroProbe = makeNodeAuthProbe(() => Promise.resolve({ stdout: "", stderr: "not found", exitCode: 127 }));
    const nullExitProbe = makeNodeAuthProbe(() => Promise.resolve({ stdout: "", stderr: "", exitCode: null }));
    expect(await okProbe.codexExecutableAvailable()).toBe(true);
    expect(await nonzeroProbe.codexExecutableAvailable()).toBe(false);
    expect(await nullExitProbe.codexExecutableAvailable()).toBe(false);
  });
});
