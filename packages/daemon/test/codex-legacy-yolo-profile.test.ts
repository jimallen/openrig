import { timeTextOf } from "../src/domain/time-values.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { execFileSync } from "node:child_process";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { must } from "./helpers/must.js";

const kinds = ["fresh", "fork", "resume", "restore"] as const;
afterEach(() => vi.unstubAllEnvs());

async function launch(kind: typeof kinds[number], posture?: "floor" | "full_bypass" | "auto") {
  const tmux = mockShellCommand(Object.assign(new TmuxAdapter(() => Promise.resolve("")), {
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    getPaneCommand: vi.fn(() => Promise.resolve("codex")),
    capturePaneContent: vi.fn(() => Promise.resolve("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything")),
    capturePaneScreen: vi.fn(() => Promise.resolve("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything")),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPanePid: vi.fn(() => Promise.resolve(null)),
    listSessions: vi.fn(() => Promise.resolve([])), listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])),
  }));
  const fsOps: CodexAdapterFsOps = { readFile: () => { throw new Error("not found"); }, writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, listFiles: () => [] };
  const profile = "named profile";
  const binding: NodeBinding = { id: "b1", nodeId: nodeId("n1"), tmuxSession: sessionName("r01-ops"), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd: "/seat-dir", codexConfigProfile: profile, ...(posture ? { launchPosture: posture } : {}) };
  if (kind === "restore") {
    const adapter = new CodexResumeAdapter(tmux, { sleep: async () => { await Promise.resolve(); }, maxWaitMs: 0, exec: () => Promise.resolve("") });
    await adapter.resume(sessionName("r01-ops"), "codex_id", "thread-7", binding.cwd, profile, posture);
  } else {
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps, listProcesses: () => [], sleep: async () => { await Promise.resolve(); }, verifyProfilePreflight: (name) => Promise.resolve({ ok: true as const, profile: name }), resolveGitAddDirs: () => Promise.resolve([]) });
    await adapter.launchHarness(binding, { name: sessionName("dev-impl@test-rig"), ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-7" } } : kind === "resume" ? { resumeToken: "thread-7" } : {}) });
  }
  const commands = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[1]));
  expect(commands).toHaveLength(1);
  const command = must(commands[0]);
  expect(command.startsWith("codex ")).toBe(true);
  const printer = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";
  return JSON.parse(execFileSync("/bin/sh", ["-c", `${JSON.stringify(process.execPath)} -e ${JSON.stringify(printer)} --${command.slice(5)}`], { encoding: "utf8" })) as string[];
}

describe("legacy Codex YOLO preserves profile and explicit approval on every path", () => {
  for (const kind of kinds) {
    it(`${kind}: emits the full legacy YOLO argv with the selected profile`, async () => {
      vi.stubEnv("OPENRIG_YOLO", "1");
      vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", "/private-shared");
      const dir = ["--add-dir", "/private-shared/rigs/test-rig/state/dev"];
      const end = kind === "fresh" ? ["-C", "/seat-dir", ...dir] : kind === "fork" ? ["fork", ...dir, "parent-7"] : kind === "resume" ? ["resume", ...dir, "thread-7"] : ["resume", "thread-7"];
      expect(await launch(kind)).toEqual(["-p", "named profile", "-s", "danger-full-access", "-a", "never", "-c", "check_for_update_on_startup=false", "-c", "allow_login_shell=false", ...end]);
    });
  }
});

describe("legacy opt-in and resolved-posture controls", () => {
  for (const kind of kinds) {
    it(`${kind}: resolved floor and full bypass override the legacy environment`, async () => {
      vi.stubEnv("OPENRIG_YOLO", "1");
      vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", "/private-shared");
      const dir = ["--add-dir", "/private-shared/rigs/test-rig/state/dev"];
      const end = kind === "fresh" ? ["-C", "/seat-dir", ...dir] : kind === "fork" ? ["fork", ...dir, "parent-7"] : kind === "resume" ? ["resume", ...dir, "thread-7"] : ["resume", "thread-7"];
      const operational = ["-c", "check_for_update_on_startup=false", "-c", "allow_login_shell=false"];
      expect(await launch(kind, "floor")).toEqual(["-p", "named profile", ...operational, ...end]);
      expect(await launch(kind, "full_bypass")).toEqual(["-s", "danger-full-access", "-a", "never", ...operational, ...end]);
    });
  }

  it("honors both legacy spellings and keeps the unselected and resolved postures unchanged", async () => {
    const { codexPostureArg } = await import("../src/domain/yolo-mode.js");
    const profile = " -p 'named profile'";
    for (const value of ["1", "true"]) {
      expect(codexPostureArg(profile, { OPENRIG_YOLO: value })).toBe(`${profile} -s danger-full-access -a never`);
      expect(codexPostureArg("", { OPENRIG_YOLO: value })).toBe(" -s danger-full-access -a never");
      expect(codexPostureArg(profile, { OPENRIG_YOLO: value }, "floor")).toBe(profile);
      expect(codexPostureArg(profile, { OPENRIG_YOLO: value }, "auto")).toBe(profile);
      expect(codexPostureArg(profile, { OPENRIG_YOLO: value }, "full_bypass")).toBe(" -s danger-full-access -a never");
    }
    expect(codexPostureArg(profile, {})).toBe(profile);
    expect(codexPostureArg("", {})).toBe(" -s workspace-write");
    expect(codexPostureArg(profile, { OPENRIG_YOLO: "0" })).toBe(profile);
  });

  it("records the explicit sandbox and approval flags even with a profile, without mistaking a profile name for flags", async () => {
    const { observeCodexSandbox } = await import("../src/domain/permission-drift.js");
    expect(observeCodexSandbox(" -p 'named profile' -s danger-full-access -a never")).toEqual({
      runtime: "codex", axis: "sandbox", state: "observed", value: "danger-full-access", approvalPolicy: "never", reason: "emitted_launch_arguments",
    });
    expect(observeCodexSandbox(" -p 'named -s danger-full-access -a never'")).toMatchObject({ state: "unknown", reason: "named_profile_unresolved" });
  });
});
