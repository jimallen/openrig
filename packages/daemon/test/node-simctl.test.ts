import { beforeEach, describe, expect, it, vi } from "vitest";
import { must } from "./helpers/must.js";

/**
 * workspaces-pocg.3 step 4a (verify-qa2 finding 3): the real simctl adapter's per-operation bounds. xcrun is never run: node:child_process is mocked and the options the adapter
 * hands execFile are read, so a stalled `list` is held to its 20 s and an `erase` to its 120 s without a hung process.
 */
const calls: { file: string; args: string[]; options: { timeout?: number; maxBuffer?: number } }[] = [];
vi.mock("node:child_process", () => ({
  execFile: (file: string, args: string[], options: { timeout?: number; maxBuffer?: number }, done: (err: Error | null, stdout: string) => void) => {
    calls.push({ file, args, options });
    done(null, "answered");
  },
}));

const { nodeSimctlExec } = await import("../src/adapters/node-simctl.js");

beforeEach(() => { calls.length = 0; });

describe("nodeSimctlExec bounds each simctl operation", () => {
  it("runs `xcrun simctl <args>` and answers its standard output", async () => {
    expect(await nodeSimctlExec(["list", "devices", "-j"])).toBe("answered");
    expect(calls[0]).toMatchObject({ file: "xcrun", args: ["simctl", "list", "devices", "-j"] });
  });

  it("an erase gets 120 s; every other operation gets 20 s", async () => {
    await nodeSimctlExec(["erase", "UDID-1"]);
    await nodeSimctlExec(["list", "devices", "-j"]);
    await nodeSimctlExec(["shutdown", "UDID-1"]);
    expect(calls.map((c) => c.options.timeout)).toEqual([120_000, 20_000, 20_000]);
  });

  it("the output buffer is 32 MiB", async () => {
    await nodeSimctlExec(["list"]);
    expect(must(calls[0]).options.maxBuffer).toBe(32 * 1024 * 1024);
  });

  it("a failing xcrun rejects with its own error", async () => {
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFile: (_f: string, _a: string[], _o: unknown, done: (err: Error | null, stdout: string) => void) => { done(new Error("xcrun: not found"), ""); },
    }));
    const { nodeSimctlExec: failing } = await import("../src/adapters/node-simctl.js");
    await expect(failing(["list"])).rejects.toThrow("xcrun: not found");
    vi.doUnmock("node:child_process");
  });
});
