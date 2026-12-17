import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { readSeatMcpServers } from "../src/adapters/sqlite-seat-mcp-servers.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { GUARD_GROUP, GUARD_JSON } from "./helpers/claude-guard.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const dbs: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); vi.unstubAllEnvs(); });
function fixture(runtime: string, name = "workshop") {
  vi.stubEnv("OPENRIG_YOLO", "0");
  const db = createFullTestDb(); dbs.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), rig = rigRepo.createRig(name);
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev.builder"), { runtime, cwd: "/inert/project" });
  const store = new NativePermissionStore(new SqliteNativePermissionRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db));
  const session = registry.registerSession(node.id, mintSessionName(`dev-builder@${name}`));
  const binding = { id: "binding", nodeId: node.id, cwd: "/inert/project", tmuxSession: session.sessionName,
    launchPosture: "floor" } as NodeBinding;
  return { db, rigRepo, rig, node, store, registry, session, binding };
}
function transport() {
  const send = vi.fn<(target: string, text: string, ...rest: unknown[]) => Promise<{ ok: false; code: string; message: string }>>(() => Promise.resolve({ ok: false as const, code: "inert", message: "inert boundary" }));
  const tmux = stubOf<TmuxAdapter>({ sendShellCommand: send, sendText: send });
  const fsOps = { readFile: () => { throw new Error("missing"); }, exists: () => false,
    writeFile: vi.fn(() => { throw new Error("unexpected permission file write"); }), mkdirp: vi.fn(), copyFile: vi.fn() };
  const prepareTeamWorkspace = vi.fn(() => ["/configured/work space", "/configured/shared/rigs/workshop/state/dev"]);
  return { send, tmux, fsOps, prepareTeamWorkspace };
}
function assertDefault(cmd: string, runtime: string) {
  if (runtime === "claude-code") {
    const args = operationalLaunchArgs("claude-code", { teamPermissionDefault: true, launchPosture: "floor" });
    expect(cmd, "team settings must reach the native command").toContain(args.map(arg => ` ${shellQuote(arg)}`).join(""));
    const settings = JSON.parse(must(args[1])) as {
      permissions: { allow: string[]; ask?: unknown; deny?: unknown };
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    expect(Object.keys(settings)).toEqual(["permissions", "hooks"]);
    expect(settings.permissions.allow).toContain("Bash(rig:*)");
    expect(settings.permissions.allow).toContain("Bash(npm test:*)");
    expect(settings.permissions.allow).not.toContain("Bash(tmux:*)");
    expect(settings.permissions.allow).not.toContain("Bash(node:*)");
    expect(settings.permissions.ask).toBeUndefined();
    // OF-250: the team hook first, the rig-body guard appended as a second group in the SAME --settings.
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    expect(must(settings.hooks.PreToolUse[0]).matcher).toBe("Bash");
    expect(must(must(settings.hooks.PreToolUse[0]).hooks[0]).command).toContain("claude-team-permissions.cjs");
    expect(settings.hooks.PreToolUse[1]).toEqual(GUARD_GROUP);
    expect(settings.permissions.deny).toBeUndefined();
    expect(cmd).toContain("--permission-mode acceptEdits");
  } else {
    expect(cmd, "configured workspace must reach native command").toContain("--add-dir '/configured/work space'");
    expect(cmd).toContain("--add-dir '/configured/shared/rigs/workshop/state/dev'");
    expect(cmd).toContain("-s workspace-write");
    expect(cmd).not.toContain("-a never");
    expect(cmd).not.toContain("danger-full-access");
  }
}
describe("team launch permission defaults", () => {
  for (const runtime of ["claude-code", "codex"]) for (const mode of ["fresh", "resume", "fork"] as const) {
    it(`${runtime} ${mode}: default reaches real launch command without permission files`, async () => {
      const f = fixture(runtime), t = transport(), b = f.store.apply(f.binding, runtime);
      const adapter = runtime === "claude-code" ? new ClaudeCodeAdapter(t) : new CodexRuntimeAdapter(t);
      await adapter.launchHarness(b, { name: f.session.sessionName,
        ...(mode === "resume" ? { resumeToken: "original" } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "original" } } : {}) });
      assertDefault(must(t.send.mock.calls[0])[1], runtime);
      expect(t.fsOps.writeFile).not.toHaveBeenCalled();
      if (runtime === "codex") expect(t.prepareTeamWorkspace).toHaveBeenCalledExactlyOnceWith(f.session.sessionName);
    });
  }
  for (const runtime of ["claude-code", "codex"]) {
    it(`${runtime}: authored rig/member choices including none take precedence`, () => {
      const f = fixture(runtime);
      for (const policy of ["none", "builtin:locked", "builtin:standard", "builtin:yolo", "policy/custom.md"]) {
        for (const table of ["rigs", "nodes"]) {
          f.db.prepare(`UPDATE ${table} SET permission_policy=? WHERE id=?`).run(policy, table === "rigs" ? f.rig.id : f.node.id);
          expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: false });
          f.db.prepare(`UPDATE ${table} SET permission_policy=NULL WHERE id=?`).run(table === "rigs" ? f.rig.id : f.node.id);
        }
      }
      expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: true });
    });
    it(`${runtime}: an explicit seat choice overrides a stale team marker`, () => {
      const f = fixture(runtime);
      f.store.write(f.node.id, { runtime: runtime as "codex" | "claude-code", mode: runtime === "codex" ? "floor" : "plan" }, "person", "selected");
      expect(f.store.apply({ ...f.binding, teamPermissionDefault: true }, runtime)).toMatchObject({ teamPermissionDefault: false });
      f.store.write(f.node.id, null, "person", "inherit");
      expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: true });
    });
    it(`${runtime}: startup derives the default before launch`, async () => {
      const f = fixture(runtime);
      const launchHarness = vi.fn<(binding: NodeBinding) => Promise<{ ok: false; error: string }>>(() => Promise.resolve({ ok: false as const, error: "inert boundary" }));
      const adapter = stubOf<RuntimeAdapter>({ runtime, project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
        deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }), launchHarness });
      const orchestrator = composeStartupOrchestrator(composeRigRepository(f.db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: f.db, launchObservations: new SqliteAppliedLaunchObservations(f.db), seatHistory: testSeatHistory(f.db), seatInventoryFacts: testSeatInventoryFacts(f.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), seatWriter: new SqliteSeatWriter(f.db, f.registry), outboxPorts: testOutboxPorts(f.db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(f.db), sessionRecords: f.registry.sessionRecords, eventBus: new EventBus(new SqliteRigEventLog(f.db)), tmuxAdapter: {} as TmuxAdapter });
      await orchestrator.startNode({ rigId: f.rig.id, nodeId: f.node.id, sessionId: f.session.id, binding: f.binding,
        adapter, plan: stubOf<ProjectionPlan>({ entries: [] }), resolvedStartupFiles: [], startupActions: [], isRestore: false });
      expect(must(launchHarness.mock.calls[0])[0]).toMatchObject({ teamPermissionDefault: true, kernelAuthority: false });
    });
    it(`${runtime}: legacy restore reaches the same real command`, async () => {
      const f = fixture(runtime), t = transport();
      const actual = runtime === "codex" ? new CodexResumeAdapter(t.tmux, t) : new ClaudeResumeAdapter(t.tmux);
      const resume = (...args: unknown[]) => (actual.resume as (...args: unknown[]) => unknown)(...args);
      const ctx = { seatMcpSelection: { selection: (id: Parameters<typeof readSeatMcpServers>[1]) => readSeatMcpServers(f.db, id) }, restoreSeatFacts: testSeatInventoryFacts(f.db), db: f.db, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), rigRepo: f.rigRepo, sessionRegistry: f.registry, sessionRecords: new SqliteSessionRecords(f.db),
        claudeResume: { canResume: () => runtime === "claude-code", resume }, codexResume: { canResume: () => runtime === "codex", resume } };
      const attemptResume: unknown = Reflect.get(RestoreOrchestrator.prototype, "attemptResume");
      if (typeof attemptResume !== "function") throw new Error("missing attemptResume");
      await (Reflect.apply(attemptResume, ctx, [f.node.id, f.session.sessionName,
        runtime === "codex" ? "codex_id" : "claude_id", "original", "/inert", null, "model", "floor"]) as Promise<unknown>);
      assertDefault(must(t.send.mock.calls[0])[1], runtime);
    });
  }
  it("named Codex profiles, kernel, Pi and terminal keep their previous path", () => {
    const f = fixture("codex");
    f.db.prepare("UPDATE nodes SET codex_config_profile='chosen' WHERE id=?").run(f.node.id);
    expect(f.store.apply(f.binding, "codex")).toMatchObject({ teamPermissionDefault: false });
    for (const runtime of ["pi", "terminal"]) expect(f.store.apply(f.binding, runtime)).toMatchObject({ teamPermissionDefault: false });
    const kernel = fixture("codex", "kernel");
    expect(kernel.store.apply(kernel.binding, "codex")).toMatchObject({ teamPermissionDefault: false, kernelAuthority: true, launchPosture: "full_bypass" });
  });
  it("an unavailable default lookup keeps existing behavior", () => {
    const f = fixture("codex"), prepare = f.db.prepare.bind(f.db);
    vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("SELECT r.name")) throw new Error("metadata unavailable");
      return prepare(sql);
    });
    expect(f.store.apply(f.binding, "codex")).toMatchObject({ teamPermissionDefault: false, launchPosture: "floor" });
  });
  it("explicit native mode and non-interruptive flags are preserved", () => {
    expect(operationalLaunchArgs("claude-code", { teamPermissionDefault: true, permissionMode: "plan" })).toEqual(["--settings", GUARD_JSON]); // OF-250: only the guard
    const choice: Parameters<typeof operationalLaunchArgs>[1] = { teamPermissionDefault: true, launchPosture: "full_bypass", nonInterruptive: true };
    expect(operationalLaunchArgs("claude-code", choice)).toEqual(["--settings", JSON.stringify({ skipDangerousModePermissionPrompt: true, hooks: (JSON.parse(GUARD_JSON) as { hooks: unknown }).hooks })]);
  });
});
