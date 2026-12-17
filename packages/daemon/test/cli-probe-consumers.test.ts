import { describe, expect, it } from "vitest";
import type { CliProbe, ToolHelpRequest } from "../src/domain/cli-probe.js";
import { codexDaemonSupportProbe } from "../src/domain/provider/codex/codex-daemon-support.js";
import { loadClaudePermissionModes } from "../src/domain/permission-drift-observer.js";
import { must } from "./helpers/must.js";

/** workspaces-pocg.3 step 4: what each domain consumer asks the CLI probe, pinned with a recording probe (the stub tools elsewhere answer whatever they are asked). */
function recording(answer: () => Promise<string>): { probe: CliProbe; requests: ToolHelpRequest[] } {
  const requests: ToolHelpRequest[] = [];
  return { requests, probe: { toolHelp: (request) => { requests.push(request); return answer(); }, toolPresent: () => false } };
}

describe("codexDaemonSupportProbe asks for `codex --help` in the seat's folder with the launch PATH and CODEX_HOME, bounded, and forced to end", () => {
  it("passes the folder, the environment, the bound and forceKill", async () => {
    const seen = recording(() => Promise.resolve("Usage: codex [OPTIONS]\n  --no-daemon  do not share a daemon\n"));
    const detect = codexDaemonSupportProbe(seen.probe, "/launch/bin", 7_000, "/home/codex");
    expect(await detect("/seat/cwd")).toEqual({ kind: "supported" });
    expect(seen.requests).toHaveLength(1);
    expect(seen.requests[0]).toMatchObject({ executable: "codex", cwd: "/seat/cwd", timeoutMs: 7_000, forceKill: true, inheritEnvironment: true });
    expect(must(seen.requests[0]).env).toMatchObject({ PATH: "/launch/bin", CODEX_HOME: "/home/codex" });
  });

  it("a probe that fails reads as unknown, naming the failure's first line", async () => {
    const seen = recording(() => Promise.reject(new Error("boom\nsecond line")));
    expect(await codexDaemonSupportProbe(seen.probe)("/seat/cwd")).toEqual({ kind: "unknown", detail: "codex --help failed: boom" });
  });
});

describe("loadClaudePermissionModes asks for `claude --help` within a second", () => {
  it("asks claude with a one-second bound, and answers null when the probe fails", async () => {
    const seen = recording(() => Promise.reject(new Error("nope")));
    expect(await loadClaudePermissionModes(seen.probe)).toBeNull();
    expect(seen.requests).toEqual([{ executable: "claude", timeoutMs: 1_000 }]);
  });
});
