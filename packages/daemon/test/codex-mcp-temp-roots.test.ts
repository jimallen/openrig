import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PATH_JUDGE_IO } from "../src/domain/codex-mcp-servers.js";

/**
 * workspaces-pocg.3: the temp roots a sandboxed Codex seat may write are named from the environment ($TMPDIR, $TMP, $TEMP and the fixed ones), where they
 * used to ask node:os.tmpdir(), which reads those same variables before it falls back to /tmp. The domain asks no node:os; this pins that no root is lost.
 */
describe("the default temp roots of the MCP path judgement", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("always holds the fixed roots, and each of $TMPDIR, $TMP and $TEMP when set", () => {
    vi.stubEnv("TMPDIR", "/scratch/tmpdir-root");
    vi.stubEnv("TMP", "/scratch/tmp-root");
    vi.stubEnv("TEMP", "/scratch/temp-root");
    const roots = DEFAULT_PATH_JUDGE_IO.tempRoots();
    expect(roots).toEqual(expect.arrayContaining(["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/scratch/tmpdir-root", "/scratch/tmp-root", "/scratch/temp-root"]));
  });

  it("leaves out a variable that is unset or empty, and names no empty root", () => {
    vi.stubEnv("TMPDIR", "");
    vi.stubEnv("TMP", "");
    vi.stubEnv("TEMP", "");
    const roots = DEFAULT_PATH_JUDGE_IO.tempRoots();
    expect(roots).toContain("/tmp");
    expect(roots).not.toContain("");
    expect(roots.every((root) => root.startsWith("/"))).toBe(true);
  });
});
