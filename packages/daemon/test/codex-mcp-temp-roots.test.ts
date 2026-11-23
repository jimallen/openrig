import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PATH_JUDGE_IO, installPathJudgeHost, pathJudgeIoOf } from "../src/domain/codex-mcp-servers.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

/**
 * workspaces-pocg.3 step 3 (verify-qa F1): the temp roots a sandboxed Codex seat may write are the fixed ones and the HOST's temp directory. The domain reads neither
 * node:os nor $TMPDIR, $TMP or $TEMP: a host whose temp directory differs from those variables is answered with the host's.
 */
describe("the temp roots of the MCP path judgement", () => {
  afterEach(() => { vi.unstubAllEnvs(); installPathJudgeHost(null); });

  it("with an explicit host: the fixed roots and that host's temp directory, whatever $TMPDIR, $TMP and $TEMP say", () => {
    vi.stubEnv("TMPDIR", "/scratch/tmpdir-root");
    vi.stubEnv("TMP", "/scratch/tmp-root");
    vi.stubEnv("TEMP", "/scratch/temp-root");
    const roots = pathJudgeIoOf(fixedHostEnvironment({ tempDir: "/host/own-tmp" })).tempRoots();
    expect(roots).toEqual(expect.arrayContaining(["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/host/own-tmp"]));
    for (const fromEnv of ["/scratch/tmpdir-root", "/scratch/tmp-root", "/scratch/temp-root"]) expect(roots).not.toContain(fromEnv);
  });

  it("the default judgement uses the installed host's temp directory, and with none installed only the fixed roots", () => {
    vi.stubEnv("TMPDIR", "/scratch/tmpdir-root");
    expect(DEFAULT_PATH_JUDGE_IO.tempRoots()).not.toContain("/scratch/tmpdir-root");
    installPathJudgeHost(fixedHostEnvironment({ tempDir: "/host/installed-tmp" }));
    expect(DEFAULT_PATH_JUDGE_IO.tempRoots()).toContain("/host/installed-tmp");
    installPathJudgeHost(null);
    expect(DEFAULT_PATH_JUDGE_IO.tempRoots()).not.toContain("/host/installed-tmp");
  });

  it("names no empty root", () => {
    const roots = pathJudgeIoOf(fixedHostEnvironment({ tempDir: "" })).tempRoots();
    expect(roots).not.toContain("");
    expect(roots.every((root) => root.startsWith("/"))).toBe(true);
  });
});
