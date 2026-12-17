import { beforeEach, describe, expect, it, vi } from "vitest";
import { must } from "./helpers/must.js";

/**
 * workspaces-pocg.3 step 4a (verify-qa2 probe 5): the preflight runtime probes are bounded to ten seconds, run through a shell, answer standard output as text and run inside
 * the named sync site. node:child_process is mocked, so no probe is run: the options the adapter hands execSync are read.
 */
const calls: { command: string; options: { timeout?: number; encoding?: string; cwd?: string; stdio?: unknown } }[] = [];
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execSync: (command: string, options: { timeout?: number; encoding?: string; cwd?: string; stdio?: unknown }) => {
    calls.push({ command, options });
    if (command === "fails") throw new Error("exit 1");
    return "v1.2.3\n";
  },
}));

const { createNodePreflightExec } = await import("../src/adapters/node-preflight-exec.js");

beforeEach(() => { calls.length = 0; });

describe("createNodePreflightExec", () => {
  it("answers the probe's standard output as text, bounded to ten seconds, its output piped", async () => {
    const exec = createNodePreflightExec("test.site");
    expect(await exec("claude --version")).toBe("v1.2.3\n");
    expect(calls[0]).toMatchObject({ command: "claude --version", options: { timeout: 10_000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] } });
  });

  it("a version probe runs from the folder runtimeVersionProbeCwd names; any other command from the daemon's own", async () => {
    const exec = createNodePreflightExec("test.site");
    await exec("codex --version");
    await exec("echo hello");
    expect(must(calls[0]).options.cwd).toEqual(expect.any(String));
    expect(must(calls[1]).options.cwd).toBeUndefined();
  });

  it("a failing probe rejects with its error", async () => {
    await expect(createNodePreflightExec("test.site")("fails")).rejects.toThrow("exit 1");
  });
});
