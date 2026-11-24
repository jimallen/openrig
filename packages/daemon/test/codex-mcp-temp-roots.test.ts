import { afterEach, describe, expect, it, vi } from "vitest";
import { nodePathJudgeIo } from "../src/adapters/node-path-judge-io.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

/**
 * workspaces-pocg.3 step 3 (verify-qa F1), moved to the adapter by pocg.10.1 (P3a): the temp roots a sandboxed Codex seat may write are the fixed ones and the HOST's
 * temp directory. The adapter reads neither node:os nor $TMPDIR, $TMP or $TEMP: a host whose temp directory differs from those variables is answered with the host's.
 * There is no installed global any more: the io is built from the host it is given, and with no host it names the fixed roots only.
 */
describe("the temp roots of the MCP path judgement", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("with an explicit host: the fixed roots and that host's temp directory, whatever $TMPDIR, $TMP and $TEMP say", () => {
    vi.stubEnv("TMPDIR", "/scratch/tmpdir-root");
    vi.stubEnv("TMP", "/scratch/tmp-root");
    vi.stubEnv("TEMP", "/scratch/temp-root");
    const roots = nodePathJudgeIo(fixedHostEnvironment({ tempDir: "/host/own-tmp" })).tempRoots();
    expect(roots).toEqual(expect.arrayContaining(["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/host/own-tmp"]));
    for (const fromEnv of ["/scratch/tmpdir-root", "/scratch/tmp-root", "/scratch/temp-root"]) expect(roots).not.toContain(fromEnv);
  });

  it("an io built with no host names only the fixed roots, whatever $TMPDIR says; two ios built from different hosts do not share state", () => {
    vi.stubEnv("TMPDIR", "/scratch/tmpdir-root");
    const none = nodePathJudgeIo(null);
    const withHost = nodePathJudgeIo(fixedHostEnvironment({ tempDir: "/host/installed-tmp" }));
    expect(none.tempRoots()).not.toContain("/scratch/tmpdir-root");
    expect(withHost.tempRoots()).toContain("/host/installed-tmp");
    expect(none.tempRoots()).not.toContain("/host/installed-tmp");
  });

  it("names no empty root", () => {
    const roots = nodePathJudgeIo(fixedHostEnvironment({ tempDir: "" })).tempRoots();
    expect(roots).not.toContain("");
    expect(roots.every((root) => root.startsWith("/"))).toBe(true);
  });
});
