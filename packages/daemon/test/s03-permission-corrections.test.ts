import { timeTextOf } from "../src/domain/time-values.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { unavailableSeatPersistence } from "./helpers/seat-persistence.js";
import { MemorySeatStartupRecords, memoryStartupRigNames } from "./helpers/memory-seat-startup-records.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { execFile } from "node:child_process";
import { Hono } from "hono";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { claudePostureFlag, codexPostureArg } from "../src/adapters/yolo-mode.js";
import { permissionBindingOverride, validateNativePermissionSelection } from "../src/domain/native-permission-selection.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { PermissionDriftObserver } from "../src/domain/permission-drift-observer.js";
import { diagnoseRuntimePosture, observeClaudePermission, observeCodexSandbox, renderPermissionDriftSummary } from "../src/domain/permission-drift.js";
import { whoamiRoutes } from "../src/routes/whoami.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { refusingSeatInventory } from "./helpers/seat-inventory.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { systemClock } from "../src/adapters/system-clock.js";

// No provider process runs: the red control supplies the daemon's different vocabulary.
vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });
const fsOps = { readFile: () => { throw Error("forbidden read"); }, writeFile: () => { throw Error("forbidden write"); },
  exists: () => false, mkdirp: () => { throw Error("forbidden mkdir"); }, copyFile: () => { throw Error("forbidden copy"); } };
const binding: NodeBinding = { id: "binding", nodeId: mintNodeId("node"), attachmentType: "tmux", tmuxSession: mintSessionName("seat"), tmuxWindow: null,
  tmuxPane: "%1", updatedAt: timeTextOf(""), cwd: "/seat/older-cli", permissionMode: "auto" };
function transport() {
  const sendText = vi.fn<(target: string, text: string) => Promise<{ ok: false; code: string; message: string }>>(() => Promise.resolve({ ok: false as const, code: "offline", message: "offline stop before submission" }));
  return { sendText, tmux: mockShellCommand(stubOf<TmuxAdapter>({ sendText, sendKeys: () => { throw Error("forbidden input"); } })) };
}
function daemonHelp() {
  vi.stubEnv("PATH", "/daemon/new-cli/bin");
  type ExecFileMock = (command: string, args: readonly string[], options: { cwd?: string; env?: Record<string, string | undefined> }, done: (err: Error | null, stdout: string) => void) => void;
  const impl: ExecFileMock = (_command, _args, options, done) => {
    // A target context would see different options, including with relative PATH entries.
    const seat = options.cwd === binding.cwd && options.env?.["PATH"] === "./bin:/seat/bin";
    done(null, `--permission-mode <mode> (choices: "acceptEdits"${seat ? "" : ', "auto"'})`);
  };
  vi.mocked(execFile).mockImplementation(impl as typeof execFile);
}
describe("S03 F1 unresolved seat support refuses before effects", () => {
  it.each(["fresh", "resume", "fork", "legacy"])("does not use daemon cwd/PATH as seat support on %s", async path => {
    daemonHelp(); const t = transport();
    const result = path === "legacy"
      ? await new ClaudeResumeAdapter(t.tmux).resume(mintSessionName("seat"), "claude_id", "original", binding.cwd, "floor", null, "auto")
      : await new ClaudeCodeAdapter({ tmux: t.tmux, fsOps }).launchHarness(binding, { name: mintSessionName("seat"),
        ...(path === "resume" ? { resumeToken: "original" } : {}),
        ...(path === "fork" ? { forkSource: { kind: "native_id" as const, value: "original" } } : {}) });
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain("launch context");
    expect(t.sendText).not.toHaveBeenCalled(); expect(execFile).not.toHaveBeenCalled();
  });
  it("refuses the production selection without writing desired state or audit", async () => {
    daemonHelp(); const prepare = vi.fn(() => { throw Error("unexpected DB access"); });
    type LifecycleDeps = Parameters<typeof testLifecycleDeps>[0];
    const service = new SeatLifecycleService(testLifecycleDeps(stubOf<LifecycleDeps>({ ...unavailableSeatPersistence(), startupStore: stubOf<NonNullable<LifecycleDeps["startupStore"]>>({ startupRecords: new MemorySeatStartupRecords(), rigNames: memoryStartupRigNames }), host: fixedHostEnvironment(), sessionRecords: UNAVAILABLE_SESSION_RECORDS, inventory: refusingSeatInventory(), rigRepo: stubOf<LifecycleDeps["rigRepo"]>({}), eventBus: stubOf<LifecycleDeps["eventBus"]>({}), tmuxAdapter: stubOf<TmuxAdapter>({}) })));
    Reflect.set(service, "resolveSeat", () => ({ nodeId: "node", entry: { runtime: "claude-code" } }));
    Reflect.set(service, "describe", () => ({ nodeId: "node", rigId: "rig", logicalId: "owner", rigName: "rig" }));
    expect(await service.setPermissions({ seatRef: "owner@rig", mode: "auto", actor: "operator", reason: "selected" }))
      .toMatchObject({ ok: false, code: "permission_selection_refused" });
    expect(prepare).not.toHaveBeenCalled(); expect(execFile).not.toHaveBeenCalled();
  });
  it.each([undefined, "floor", "full_bypass"] as const)("retains the ordinary/legacy launch path for %s", async launchPosture => {
    const t = transport();
    await new ClaudeCodeAdapter({ tmux: t.tmux, fsOps }).launchHarness({ ...binding, permissionMode: undefined, launchPosture }, { name: mintSessionName("seat") });
    expect(t.sendText).toHaveBeenCalledOnce();
    expect(t.sendText.mock.calls[0]?.[1]).toContain(claudePostureFlag({}, launchPosture));
    const legacy = transport();
    await new ClaudeResumeAdapter(legacy.tmux).resume(mintSessionName("seat"), "claude_id", "original", binding.cwd, launchPosture);
    expect(legacy.sendText).toHaveBeenCalledOnce(); expect(execFile).not.toHaveBeenCalled();
  });
});

const modes = ["acceptEdits", "auto", "bypassPermissions"];
const diagnosticFs = { readFile: () => ({ kind: "read" as const, value: JSON.stringify({ permissions: { defaultMode: "acceptEdits", deny: ["example"] } }) }),
  cwdReadable: () => true, commandAvailable: () => true, claudePermissionModes: () => modes };
describe("S03 F2 argument/config evidence is not native enforcement", () => {
  it.each(["codex", "claude-code"])("retains older unmarked %s observations without upgrading their evidence", runtime => {
    const applied = runtime === "codex" ? observeCodexSandbox("-s workspace-write") : observeClaudePermission("--dangerously-skip-permissions");
    delete applied.reason; const before = JSON.stringify(applied);
    const result = diagnoseRuntimePosture({ runtime, cwd: binding.cwd, applied, fs: diagnosticFs, clock: systemClock });
    expect(result.enforcement).toMatchObject({ state: "unknown", expected: applied.value, effective: null });
    expect(JSON.stringify(applied)).toBe(before);
  });
  it.each([["codex", "floor"], ["codex", "full_bypass"], ["claude-code", "floor"], ["claude-code", "full_bypass"],
    ["claude-code", "acceptEdits"], ["claude-code", "auto"], ["claude-code", "bypassPermissions"]])("keeps %s/%s unknown", (runtime, mode) => {
    const selected = permissionBindingOverride(validateNativePermissionSelection(runtime, mode, modes));
    const applied = runtime === "codex" ? observeCodexSandbox(codexPostureArg("", {}, selected.launchPosture))
      : observeClaudePermission(claudePostureFlag({}, selected.launchPosture, selected.permissionMode));
    const result = diagnoseRuntimePosture({ runtime: runtime, cwd: binding.cwd, applied, fs: diagnosticFs, clock: systemClock });
    expect(applied.reason).toBe("emitted_launch_arguments");
    expect(result.enforcement).toMatchObject({ state: "unknown", expected: applied.value, effective: null, reason: "native_permission_effect_unverified" });
    expect(renderPermissionDriftSummary(result)).not.toContain("ALIGNED");
    if (runtime === "claude-code") expect(result).toMatchObject({ configuration: { observed: { defaultMode: "acceptEdits", deny: ["example"] } } });
  });
  it("whoami passes through current-generation argument and separate settings observations", async () => {
    const applied = observeClaudePermission("--permission-mode acceptEdits");
    const facts = { of: () => ({ runtime: "claude-code", cwd: binding.cwd, applied }) };
    const observer = new PermissionDriftObserver({ facts, fs: diagnosticFs, clock: systemClock });
    const app: Hono<{ Variables: Record<string, unknown> }> = new Hono(); app.use("*", async (c, next) => {
      c.set("whoamiService", { resolve: () => ({ identity: { nodeId: "node" } }) });
      c.set("permissionDriftObserver", observer); await next();
    }); app.route("/whoami", whoamiRoutes());
    const response = await app.request("/whoami?nodeId=node&diagnostics=permission");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ permissionDrift: { enforcement: { state: "unknown", effective: null },
      configuration: { observed: { defaultMode: "acceptEdits" }, sourcePath: `${binding.cwd}/.claude/settings.local.json` } } });
    expect(applied.value).toBe("acceptEdits");
  });
});
