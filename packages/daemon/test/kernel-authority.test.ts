import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { readSeatMcpServers } from "../src/adapters/sqlite-seat-mcp-servers.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { observeClaudePaneProcess } from "../src/domain/native-process-lineage.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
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
function fixture(runtime: string, name = "kernel") {
  vi.stubEnv("OPENRIG_YOLO", "0");
  const db = createFullTestDb(); dbs.push(db);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), rig = rigRepo.createRig(name);
  const node = rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), { runtime, cwd: "/inert/kernel" });
  const store = new NativePermissionStore(new SqliteNativePermissionRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db));
  const session = registry.registerSession(node.id, mintSessionName("operator.agent@kernel"));
  const binding = { id: "binding", nodeId: node.id, cwd: "/inert/kernel", tmuxSession: session.sessionName,
    launchPosture: "floor" } as NodeBinding;
  return { db, rigRepo, rig, node, store, registry, session, binding };
}
function transport() {
  const send = vi.fn<(session: string, command: string, ...args: unknown[]) => Promise<{ ok: false; code: string; message: string }>>(() => Promise.resolve({ ok: false as const, code: "inert", message: "inert transport: no native execution" }));
  const tmux = stubOf<TmuxAdapter>({ sendShellCommand: send, sendText: send });
  const fsOps = { readFile: () => { throw new Error("missing"); }, exists: () => false,
    writeFile: vi.fn(() => { throw new Error("unexpected permission write"); }), mkdirp: vi.fn(), copyFile: vi.fn() };
  return { send, tmux, fsOps };
}
function assertGrant(command: string, runtime: string) {
  if (runtime === "claude-code") {
    expect(command).toContain("--permission-mode acceptEdits");
    expect(command).toContain("Bash(rig:*)"); expect(command).toContain("Bash(tmux:*)");
    expect(command).toContain('"Skill"'); expect(command).not.toContain("--dangerously-skip-permissions");
    expect(command).not.toContain("skipDangerousModePermissionPrompt");
    const args = operationalLaunchArgs("claude-code", { kernelAuthority: true });
    expect(command).toContain(args.map(arg => ` ${shellQuote(arg)}`).join(""));
    const settings = JSON.parse(must(args[1])) as {
      permissions: { allow: string[] };
      hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
    };
    expect(Object.keys(settings)).toEqual(["permissions", "hooks"]);
    expect(Object.keys(settings.permissions)).toEqual(["allow"]); // no reset of user ask/deny
    expect(settings.permissions.allow).toEqual(expect.arrayContaining([
      "Read(~/**)", "WebFetch", "Bash(claude auth status:*)", "Bash(codex login status:*)",
      "Bash(command -v:*)", "Bash(python3:*)", "Bash(cd:*)", "Bash(sort:*)", "Bash(wc:*)",
    ]));
    expect(settings.permissions.allow).not.toContain("Bash");
    expect(must(settings.hooks.PreToolUse[0]).matcher).toBe("Bash");
    expect(must(must(settings.hooks.PreToolUse[0]).hooks[0]).command).toContain("claude-team-permissions.cjs");
  } else {
    expect(command).toContain("-s danger-full-access -a never");
    expect(command).toContain("notice.hide_full_access_warning=true");
    expect(command).toContain("notice.hide_gpt5_1_migration_prompt=true");
  }
}
const modes = ["fresh", "resume", "fork"] as const;
const variants = ["rig.yaml", "rig-claude-only.yaml", "rig-codex-only.yaml"];
describe("kernel operational launch default", () => {
  for (const variant of variants) for (const mode of modes) {
    it(`${variant} ${mode}: all shipped agent seats reach the real command builder without shared permission writes`, async () => {
      const spec = parse(readFileSync(join(__dirname, "../specs/rigs/launch/kernel", variant), "utf8")) as {
        name: string;
        pods: { members: { runtime: string }[] }[];
      };
      for (const pod of spec.pods) for (const member of pod.members) {
        if (member.runtime === "terminal") continue;
        const f = fixture(member.runtime, spec.name), t = transport();
        const b = f.store.apply(f.binding, member.runtime);
        const adapter = member.runtime === "claude-code" ? new ClaudeCodeAdapter(t) : new CodexRuntimeAdapter(t);
        await adapter.launchHarness(b, { name: mintSessionName("seat"), ...(mode === "resume" ? { resumeToken: "original" } : {}),
          ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "original" } } : {}) });
        assertGrant(must(t.send.mock.calls[0])[1], member.runtime);
        expect(b.kernelAuthority).toBe(true);
        expect(f.store.resolve(f.node.id, member.runtime).source).toBe("kernel_default");
        expect(t.fsOps.writeFile).not.toHaveBeenCalled();
      }
    });
  }
  it.each(["codex", "claude-code"])("%s other rigs with kernel-like cwd/pane keep the floor, even with a stale marker", async runtime => {
    const f = fixture(runtime, "project"), t = transport();
    const b = f.store.apply({ ...f.binding, kernelAuthority: true }, runtime);
    expect(b.kernelAuthority).toBe(false); expect(b.launchPosture).toBe("floor");
    const adapter = runtime === "codex" ? new CodexRuntimeAdapter(t) : new ClaudeCodeAdapter(t);
    await adapter.launchHarness(b, { name: mintSessionName("seat") }); const cmd = must(t.send.mock.calls[0])[1];
    if (runtime === "claude-code") {
      expect(cmd).toContain("claude-team-permissions.cjs");
      expect(cmd).not.toContain("Bash(tmux:*)");
    }
    expect(cmd).not.toContain("notice.");
    expect(cmd).toContain(runtime === "codex" ? "-s workspace-write" : "--permission-mode acceptEdits");
  });
  it.each(["codex", "claude-code"])("%s explicit choices and authored policies precede the default", runtime => {
    const f = fixture(runtime);
    f.store.write(f.node.id, { runtime: runtime as "codex" | "claude-code", mode: runtime === "codex" ? "floor" : "plan" }, "operator", "deliberate choice");
    expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(false);
    expect(f.store.resolve(f.node.id, runtime).source).toBe("explicit");
    f.store.write(f.node.id, null, "operator", "inherit");
    f.rigRepo.setRigPermissionPolicy(f.rig.id, "builtin:locked");
    expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(false);
    f.rigRepo.setRigPermissionPolicy(f.rig.id, null);
    f.db.prepare("UPDATE nodes SET permission_policy='builtin:locked' WHERE id=?").run(f.node.id);
    expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(false);
    f.db.prepare("UPDATE nodes SET permission_policy=NULL WHERE id=?").run(f.node.id);
    expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(true);
  });
  it.each(["claude-code", "codex"])("%s unavailable kernel lookup keeps the floor without a kernel grant", runtime => {
    const f = fixture(runtime);
    const prepare = f.db.prepare.bind(f.db);
    const lookup = vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("SELECT r.name")) throw new Error("kernel metadata unavailable");
      return prepare(sql);
    });
    try {
      expect(f.store.apply(f.binding, runtime)).toMatchObject({ kernelAuthority: false, launchPosture: "floor" });
      expect(f.store.resolve(f.node.id, runtime)).toMatchObject({ source: "system_default", launchPosture: "floor" });
    } finally { lookup.mockRestore(); }
  });
  it("named Codex profiles remain selected and terminal/Pi never receive a kernel native grant", () => {
    const f = fixture("codex");
    f.db.prepare("UPDATE nodes SET codex_config_profile='operator-choice' WHERE id=?").run(f.node.id);
    expect(f.store.apply(f.binding, "codex").kernelAuthority).toBe(false);
    for (const runtime of ["terminal", "pi"]) expect(f.store.apply(f.binding, runtime).kernelAuthority).toBe(false);
  });
  for (const runtime of ["claude-code", "codex"]) for (const mode of modes) {
    it(`${runtime} startup recomputes the kernel default on ${mode}`, async () => {
      const f = fixture(runtime);
      const launchHarness = vi.fn(() => Promise.resolve({ ok: false as const, error: "inert boundary" }));
      const adapter = stubOf<RuntimeAdapter>({ runtime, project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
        deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }), launchHarness });
      const orchestrator = composeStartupOrchestrator(composeRigRepository(f.db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: f.db, launchObservations: new SqliteAppliedLaunchObservations(f.db), seatHistory: testSeatHistory(f.db), seatInventoryFacts: testSeatInventoryFacts(f.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), seatWriter: new SqliteSeatWriter(f.db, f.registry), outboxPorts: testOutboxPorts(f.db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(f.db), sessionRecords: f.registry.sessionRecords, eventBus: new EventBus(new SqliteRigEventLog(f.db)), tmuxAdapter: {} as TmuxAdapter });
      await orchestrator.startNode({ rigId: f.rig.id, nodeId: f.node.id, sessionId: f.session.id,
        binding: { ...f.binding, kernelAuthority: false }, adapter, plan: stubOf<ProjectionPlan>({ entries: [] }),
        resolvedStartupFiles: [], startupActions: [], isRestore: mode === "resume",
        ...(mode === "resume" ? { resumeToken: "retained", resumeType: runtime === "codex" ? "codex_id" : "claude_id" } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
      expect(launchHarness).toHaveBeenCalledWith(expect.objectContaining({ kernelAuthority: true,
        launchPosture: runtime === "codex" ? "full_bypass" : "floor" }), expect.anything());
    });
  }
  it.each(["codex", "claude-code"])("legacy restore threads %s kernel choice into the real resume adapter", async runtime => {
    const f = fixture(runtime), t = transport();
    const actual = runtime === "codex" ? new CodexResumeAdapter(t.tmux) : new ClaudeResumeAdapter(t.tmux);
    const resume = vi.fn((...args: unknown[]) => (actual.resume as (...args: unknown[]) => unknown)(...args));
    const ctx = { seatMcpSelection: { selection: (id: Parameters<typeof readSeatMcpServers>[1]) => readSeatMcpServers(f.db, id) }, restoreSeatFacts: testSeatInventoryFacts(f.db), db: f.db, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), rigRepo: f.rigRepo, sessionRegistry: f.registry, sessionRecords: new SqliteSessionRecords(f.db), appliedLaunchStore: new SqliteAppliedLaunchObservations(f.db),
      claudeResume: { canResume: () => runtime === "claude-code", resume }, codexResume: { canResume: () => runtime === "codex", resume } };
    const attemptResume: unknown = Reflect.get(RestoreOrchestrator.prototype, "attemptResume");
    if (typeof attemptResume !== "function") throw new Error("missing attemptResume");
    await (Reflect.apply(attemptResume, ctx, [f.node.id, "seat", runtime === "codex" ? "codex_id" : "claude_id", "original", "/inert", null, "model", "floor"]) as Promise<unknown>);
    assertGrant(must(t.send.mock.calls[0])[1], runtime);
  });
  it.each(["--settings", "--settings --unknown"])("strict identity rejects malformed settings value: %s", async settings => {
    const row = { pid: 10, ppid: 1, pgid: 10, tpgid: 10, executableName: "claude", startedAt: "start",
      command: `claude --session-id native-id ${settings}` };
    expect(await observeClaudePaneProcess({ target: "seat", tmux: { getPanePid: () => Promise.resolve(10) },
      expectedToken: "native-id", listProcesses: () => Promise.resolve([row]) })).toBeNull();
  });
  it("launch-only settings do not obscure exact Claude process identity; unrelated args still fail", async () => {
    const root = { pid: 10, ppid: 1, pgid: 10, tpgid: 10, executableName: "claude", startedAt: "start" };
    const input = { target: "seat", tmux: { getPanePid: () => Promise.resolve(10) }, expectedToken: "native-id" };
    for (const settings of ['--settings \'{"permissions":{"allow":["Bash(rig:*)"]}}\'', "--settings=/inert/settings.json"]) {
      const command = `claude --permission-mode acceptEdits ${settings} --session-id native-id`;
      expect(await observeClaudePaneProcess({ ...input, listProcesses: () => Promise.resolve([{ ...root, command }]) })).not.toBeNull();
      expect(await observeClaudePaneProcess({ ...input, listProcesses: () => Promise.resolve([{ ...root, command: command + " --unknown" }]) })).toBeNull();
      expect(await observeClaudePaneProcess({ ...input, expectedToken: "other", listProcesses: () => Promise.resolve([{ ...root, command }]) })).toBeNull();
    }
  });
});
