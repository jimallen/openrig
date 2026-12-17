import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { GUARD_ARGV } from "./helpers/claude-guard.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const token = "00000000-0000-4000-8000-000000000006";
const autoScreen = "Restored conversation\n─────────\n❯\u00a0\n─────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n";
const payload = "RC6 harmless startup content";
const startedAt = "Thu Oct  1 05:53:16 2026";

describe("auto-mode startup content requires the launched Claude identity", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it.each(["exact", "exit-zsh", "exit-bash", "missing", "wrong-token", "ambiguous", "background", "replaced-pane", "replaced-process", "unavailable", "plain-shell", "resume-missing", "native", "native-resume", "selected-custom", "selected-changed", "selected-wrong-named", "selected-wrong-conventional", "selected-title"])("startup: %s", async (mode) => {
    const isNative = mode.startsWith("native") || mode.startsWith("selected-");
    const good = ["exact", "native", "native-resume", "selected-custom", "selected-title"].includes(mode);
    const resumes = mode === "resume-missing" || mode === "native-resume";
    const executable = mode === "selected-title" ? "claude" : ["selected-wrong-named", "selected-wrong-conventional"].includes(mode) ? "/other/claude" : mode.startsWith("selected-") ? "/fixture/custom/2.1.285" : "/fixture/.local/share/claude/versions/2.1.285";
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db)), eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("auto-startup"), node = rigRepo.addNode(rig.id, mintLogicalId("test.c"), { runtime: "claude-code" });
    const name = "test-c@auto-startup", session = sessionRegistry.registerSession(node.id, mintSessionName(name));
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%1" });
    const calls: { kind: string; text?: string; keys?: string[] }[] = [];
    let processReads = 0;
    const listProcesses = vi.fn(() => {
      processReads++;
      if (mode === "unavailable") return Promise.reject(new Error("fixture observation unavailable"));
      const native = { pid: 102, ppid: 101, pgid: mode === "background" ? 999 : 101, tpgid: 101,
        executableName: ["selected-title", "selected-wrong-named", "selected-wrong-conventional"].includes(mode) ? "claude" : isNative ? "2.1.285" : "claude", startedAt: mode === "replaced-process" && processReads > 1 ? "changed" : startedAt,
        command: `${isNative ? executable : "/opt/claude.exe"} --permission-mode auto ${resumes ? "--resume" : "--session-id"} ${mode === "wrong-token" ? "other-token" : token} --name ${name}` };
      return Promise.resolve([
        { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
        { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh fixture-launch.txt", startedAt },
        ...(["exit-zsh", "exit-bash", "missing", "plain-shell", "resume-missing"].includes(mode) ? [] : [native]),
        ...(mode === "ambiguous" ? [{ ...native, pid: 103 }] : []),
      ]);
    });
    const tmux = stubOf<TmuxAdapter>({
      hasSession: vi.fn(() => Promise.resolve(true)),
      getPaneCommand: vi.fn(() => Promise.resolve(mode === "exit-zsh" ? "zsh" : mode === "exit-bash" ? "bash" : "sh")),
      capturePaneContent: vi.fn(() => Promise.resolve(mode === "plain-shell" ? "admin@host ~ % " : autoScreen + (mode.startsWith("exit-") ? "Resume this session with:\nclaude --resume old\nadmin@host ~ % " : ""))),
      getPanePid: vi.fn(() => Promise.resolve(100)),
      listPanes: vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: mode === "replaced-pane" && processReads > 0 ? "%2" : "%1" })])),
      sendShellCommand: vi.fn((_target: string, text: string) => { calls.push({ kind: "launch", text }); return Promise.resolve({ ok: true as const }); }),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn((_target: string, text: string) => { calls.push({ kind: "content", text }); return Promise.resolve({ ok: true as const }); }),
      get submitInput() { return submitAlias(this); },
      sendKeys: vi.fn((_target: string, keys: string[]) => { calls.push({ kind: "submit", keys }); return Promise.resolve({ ok: true as const }); }),
    });
    const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => { await Promise.resolve(); }, sessionIdFactory: () => token,
      claudeManagedLaunch: stubOf<ClaudeManagedLaunch>({ prepare: () => Promise.resolve(stubOf<Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>>>({ command: (args: readonly string[]) => `claude ${args.join(" ")}`, assertCurrent: () => { return; }, configDir: "/fixture", ...(isNative ? { executable: mode === "selected-changed" ? "/fixture/custom/2.1.286" : ["selected-wrong-named", "selected-title"].includes(mode) ? "/fixture/custom/2.1.285" : mode === "selected-wrong-conventional" ? "/opt/a/claude" : executable } : {}) })) }),
      fsOps: { exists: () => false, readFile: () => payload, writeFile: () => { return; }, mkdirp: () => { return; }, copyFile: () => { return; } },
    });
    const binding: NodeBinding = { id: "binding", nodeId: node.id, tmuxSession: mintSessionName(name), tmuxPane: "%1", tmuxWindow: null,
      updatedAt: timeTextOf(""), cwd: "/fixture", permissionMode: "auto" };
    const result = await composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, listProcesses }).startNode({
      rigId: rig.id, nodeId: node.id, sessionId: session.id, binding, adapter,
      plan: { runtime: "claude-code", cwd: "/fixture", entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
      resolvedStartupFiles: [{ path: "startup.txt", absolutePath: "/fixture/startup.txt", ownerRoot: "/fixture", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }],
      startupActions: [], isRestore: false, sessionName: mintSessionName(name), readinessTimeoutMs: 1,
      ...(resumes ? { resumeToken: token, resumeType: "claude_id", allowFreshFallback: true } : {}),
    });
    // Launch authorization is distinct from permission to paste/submit startup content.
    expect(calls.filter(c => c.kind === "launch")).toEqual([{ kind: "launch", text: `claude --permission-mode auto ${GUARD_ARGV.join(" ")} ${resumes ? "--resume" : "--session-id"} ${token} --name=${name}` }]);
    if (mode === "resume-missing") expect(result.startupStatus).toBe("attention_required");
    expect({ ok: result.ok, content: calls.filter(c => c.kind === "content"), submit: calls.filter(c => c.kind === "submit") }).toEqual({
      ok: good, content: good ? [{ kind: "content", text: payload }] : [], submit: good ? [{ kind: "submit", keys: ["Enter"] }] : [],
    });
    // Orchestrator checks readiness before content and once more at completion.
    if (good && !resumes) expect(listProcesses).toHaveBeenCalledTimes(4);
    if (mode === "plain-shell") expect(listProcesses).not.toHaveBeenCalled();
    if (good) {
      // The shared proof must stay tied to the exact launch binding/generation.
      for (const changed of [{ id: "replacement" }, { tmuxSession: mintSessionName("replacement@rig") },
        { tmuxPane: "%2" }, { launchGeneration: "replacement" }]) {
        expect((await adapter.checkReady({ ...binding, ...changed })).ready).toBe(false);
      }
    }
  });
});
