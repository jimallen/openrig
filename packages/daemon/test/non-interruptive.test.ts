import { senderAlias } from "./helpers/sender-alias.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { rigNonInterruptiveSchema } from "../src/db/migrations/095_rig_non_interruptive.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { nonInterruptiveArgs, nonInterruptiveNotice } from "../src/domain/non-interruptive.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { GUARD_FLAG, GUARD_JSON } from "./helpers/claude-guard.js";

// OF-250: the non-interruptive launch's one --settings now also carries the rig-body guard group.
import { shellQuote } from "../src/adapters/shell-quote.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import type { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";
function spyOf<T extends object, K extends keyof T>(
  obj: T,
  key: K,
): ReturnType<typeof vi.fn<T[K] extends (...args: infer A) => infer R ? (...args: A) => R : never>> {
  return Reflect.get(obj, key) as ReturnType<typeof vi.fn<T[K] extends (...args: infer A) => infer R ? (...args: A) => R : never>>;
}

const NI_JSON = JSON.stringify({ skipDangerousModePermissionPrompt: true, hooks: (JSON.parse(GUARD_JSON) as { hooks: unknown }).hooks });

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function root() { const dir = mkdtempSync(join(tmpdir(), "ni-")); roots.push(dir); return dir; }
function fixture(runtime: string) {
  const tmux = mockShellCommand(stubOf<TmuxAdapter>({
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve(runtime === "codex" ? "codex" : "claude")),
    capturePaneContent: vi.fn(() => Promise.resolve("")), listPanes: vi.fn(() => Promise.resolve([])),
  }));
  const fsOps = { readFile: () => { throw new Error("not found"); }, writeFile: vi.fn(),
    exists: () => false, mkdirp: vi.fn(), copyFile: vi.fn(), listFiles: () => [] };
  const binding = { id: "b", nodeId: "n", cwd: existingRigRoot("work-fixture"), tmuxSession: "dev@test",
    launchPosture: "full_bypass", nonInterruptive: true } as NodeBinding;
  return { tmux, fsOps, binding };
}

describe("non-interruptive launch choice", () => {
  it("migration preserves existing rigs as off, survives reopen, and is explicitly clearable", () => {
    const file = join(root(), "rig.db"); let db = createDb(file);
    migrate(db, ALL_MIGRATIONS.filter(m => m.name !== rigNonInterruptiveSchema.name));
    let repo = new RigRepository(new SqliteRigRepositoryRecords(db)); const rig = repo.createRig("kept");
    migrate(db, ALL_MIGRATIONS);
    expect(repo.getRigNonInterruptive(rig.id)).toBe(false);
    expect(repo.getRig(rig.id)?.rig.name).toBe("kept");
    repo.setRigNonInterruptive(rig.id, true); db.close();
    db = createDb(file); migrate(db, ALL_MIGRATIONS); repo = new RigRepository(new SqliteRigRepositoryRecords(db));
    expect(repo.getRigNonInterruptive(rig.id)).toBe(true);
    expect(repo.getRigNonInterruptive(repo.createRig("other").id)).toBe(false);
    repo.setRigNonInterruptive(rig.id, false); expect(repo.getRigNonInterruptive(rig.id)).toBe(false);
    expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]); db.close();
  });

  it("one typed operator default is off and does not mutate rig or harness settings", () => {
    const settings = openSettingsStore(join(root(), "config.json"));
    expect(settings.resolveOne("launch.non_interruptive").value).toBe(false);
    settings.set("launch.non_interruptive", "true");
    expect(settings.resolveOne("launch.non_interruptive").value).toBe(true);
    expect(() => { settings.set("launch.non_interruptive", "maybe"); }).toThrow();
  });

  it.each(["claude-code", "codex", "pi"])("%s leaves off/floor/auto and unrelated runtimes unchanged", runtime => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    for (const launchPosture of [undefined, "floor", "auto"] as const) {
      expect(nonInterruptiveArgs(runtime, { launchPosture, nonInterruptive: true })).toEqual([]);
    }
    expect(nonInterruptiveArgs(runtime, { launchPosture: "full_bypass" })).toEqual([]);
    expect(nonInterruptiveArgs(runtime, { launchPosture: "full_bypass", nonInterruptive: false })).toEqual([]);
    if (runtime === "pi") expect(nonInterruptiveArgs(runtime, { launchPosture: "full_bypass", nonInterruptive: true })).toEqual([]);
  });

  it("does not suppress a Claude warning when an explicit native mode overrides bypass", () => {
    expect(nonInterruptiveArgs("claude-code", { nonInterruptive: true, launchPosture: "full_bypass", permissionMode: "acceptEdits" })).toEqual([]);
    expect(nonInterruptiveNotice("claude-code", { nonInterruptive: true, launchPosture: "full_bypass" })).toContain("accepted Claude's bypass-permissions warning");
  });

  it("Codex boolean overrides decode to known notice fields without quoted dotted paths", () => {
    // Codex 0.153.4 keeps the left-hand key literally, then splits every dot:
    // https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/utils/cli/src/config_override.rs
    // https://github.com/openai/codex/blob/rust-v0.153.4/codex-rs/config/src/overrides.rs
    // This models that path contract for our boolean-only overrides, not the native UI.
    const args = nonInterruptiveArgs("codex", { nonInterruptive: true, launchPosture: "full_bypass" });
    interface NestedMap { [key: string]: NestedMap | boolean }
    const layer: NestedMap = {};
    for (let i = 0; i < args.length; i += 2) {
      expect(args[i]).toBe("-c");
      const [key, value] = must(args[i + 1]).split("=");
      expect(value).toBe("true");
      const path = must(key).split(".");
      let table: NestedMap = layer;
      for (const segment of path.slice(0, -1)) {
        const next = table[segment];
        if (typeof next === "object" && next !== null) table = next;
        else { const created: NestedMap = {}; table[segment] = created; table = created; }
      }
      table[must(path.at(-1))] = value === "true";
    }
    expect(layer).toEqual({ notice: {
      hide_full_access_warning: true,
      hide_gpt5_1_migration_prompt: true,
    } });
    // No whole-table assignment or unknown path can reset unrelated notice settings.
    expect(args.filter((_, i) => i % 2 === 1).every(arg => arg.startsWith("notice."))).toBe(true);
  });

  it.each(["fresh", "resume", "fork"] as const)("Claude %s emits only the selected per-launch settings", async mode => {
    const { tmux, fsOps, binding } = fixture("claude-code");
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps, sleep: async () => { await Promise.resolve(); }, sessionIdFactory: () => "fresh-id" });
    const opts = { name: mintSessionName("dev@test"), ...(mode === "resume" ? { resumeToken: "old-id" } : {}),
      ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "old-id" } } : {}) };
    const result = await adapter.launchHarness(binding, opts);
    if (mode === "fresh") {
      expect(result.ok).toBe(true);
      expect(result.ok && result.appliedLaunch).toMatchObject({ state: "observed", value: "bypassPermissions" });
    }
    const command = must(spyOf(tmux, "sendText").mock.calls[0])[1];
    expect(command).toContain(`'--settings' ${shellQuote(NI_JSON)}`);
    expect(command).toContain("--dangerously-skip-permissions");
    expect(fsOps.writeFile).not.toHaveBeenCalled();
    spyOf(tmux, "sendText").mockClear();
    await adapter.launchHarness({ ...binding, nonInterruptive: false }, opts);
    expect(must(spyOf(tmux, "sendText").mock.calls[0])[1]).toBe(command.replace(` '--settings' ${shellQuote(NI_JSON)}`, () => ` ${GUARD_FLAG}`));
  });

  it.each(["fresh", "resume", "fork"] as const)("Codex %s uses the same notices without changing model, sandbox or profile", async mode => {
    const { tmux, fsOps, binding } = fixture("codex");
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps, sleep: async () => { await Promise.resolve(); } });
    const opts = { name: mintSessionName("dev@test"), ...(mode === "resume" ? { resumeToken: "old-id" } : {}),
      ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "old-id" } } : {}) };
    const result = await adapter.launchHarness(binding, opts);
    if (mode === "fresh") {
      expect(result.ok).toBe(true);
      expect(result.ok && result.appliedLaunch).toMatchObject({ state: "observed", value: "danger-full-access" });
    }
    const command = must(spyOf(tmux, "sendShellCommand").mock.calls[0])[1];
    expect(command).toContain("notice.hide_full_access_warning=true");
    expect(command).toContain("notice.hide_gpt5_1_migration_prompt=true");
    expect(command).not.toContain("hide_gpt-5.1-codex-max_migration_prompt");
    expect(command).toContain("-s danger-full-access -a never");
    expect(fsOps.writeFile).not.toHaveBeenCalled();
    spyOf(tmux, "sendShellCommand").mockClear();
    await adapter.launchHarness({ ...binding, nonInterruptive: false }, opts);
    expect(must(spyOf(tmux, "sendShellCommand").mock.calls[0])[1]).toBe(command.replace(/ '-c' 'notice\.[^']*'/g, ""));
  });

  it.each(["fresh", "resume", "fork"] as const)("Codex %s disables startup updates even without a non-interruptive choice", async mode => {
    for (const choice of [
      { launchPosture: "floor" as const },
      { launchPosture: "floor" as const, codexConfigProfile: "custom" },
      { launchPosture: "full_bypass" as const, kernelAuthority: true },
    ]) {
      const { tmux, fsOps, binding } = fixture("codex");
      spyOf(tmux, "sendShellCommand").mockResolvedValue({ ok: false, code: "INERT", message: "inert transport" });
      const adapter = new CodexRuntimeAdapter({ tmux, fsOps, resolveGitAddDirs: () => Promise.resolve([]),
        verifyProfilePreflight: profile => Promise.resolve({ ok: true, profile }) });
      await adapter.launchHarness({ ...binding, ...choice, nonInterruptive: false, model: "chosen-model", effort: "high" }, {
        name: mintSessionName("dev@test"),
        ...(mode === "resume" ? { resumeToken: "old-id" } : {}),
        ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "old-id" } } : {}),
      });
      const command = must(spyOf(tmux, "sendShellCommand").mock.calls[0])[1];
      expect(command.match(/check_for_update_on_startup=false/g)).toHaveLength(1);
      expect(command).toContain("'-c' 'check_for_update_on_startup=false'");
      expect(command).toContain("-m 'chosen-model' -c 'model_reasoning_effort=\"high\"'");
      expect(command).toContain(choice.kernelAuthority ? "-s danger-full-access -a never"
        : choice.codexConfigProfile ? "-p 'custom'" : "-s workspace-write");
      if (mode !== "fresh") {
        expect(command).toContain(` ${mode} `);
        expect(command).toContain(" 'old-id'");
      }
      expect(fsOps.writeFile).not.toHaveBeenCalled();
      expect(spyOf(tmux, "sendKeys")).not.toHaveBeenCalled();
    }
  });

  it.each(["fresh", "resume", "fork"] as const)("managed Claude %s keeps explicit native mode precedence", async mode => {
    const { tmux, fsOps, binding } = fixture("claude-code");
    const command = vi.fn((args: readonly string[]) => JSON.stringify(args));
    const managed = { prepare: () => Promise.resolve({ configDir: "/inert/claude", executable: "claude", assertCurrent: () => { return; }, command }) };
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps, sleep: async () => { await Promise.resolve(); },
      claudeManagedLaunch: stubOf<ClaudeManagedLaunch>(managed) });
    const opts = { name: mintSessionName("dev@test"), ...(mode === "resume" ? { resumeToken: "old-id" } : {}),
      ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "old-id" } } : {}) };
    for (const permissionMode of ["bypassPermissions", "acceptEdits", "auto"]) {
      command.mockClear();
      await adapter.launchHarness({ ...binding, permissionMode }, opts);
      const args = must(command.mock.calls[0])[0];
      expect(args.slice(0, 2)).toEqual(["--permission-mode", permissionMode]);
      expect(args.filter((a) => a === "--settings")).toHaveLength(1);
      expect(JSON.parse(must(args[args.indexOf("--settings") + 1]))).toEqual(permissionMode === "bypassPermissions" ? JSON.parse(NI_JSON) : JSON.parse(GUARD_JSON));
    }
  });

  it("legacy restore adapters also receive the launch-only override", async () => {
    const claude = fixture("claude-code"); const codex = fixture("codex");
    await new ClaudeResumeAdapter(claude.tmux, { sleep: async () => { await Promise.resolve(); }, maxWaitMs: 1 }).resume(mintSessionName("dev@test"), "claude_id", "old-id", "/work", "full_bypass", null, undefined, undefined, undefined, true);
    await new CodexResumeAdapter(codex.tmux, { sleep: async () => { await Promise.resolve(); }, maxWaitMs: 1 }).resume(mintSessionName("dev@test"), "codex_id", "old-id", "/work", undefined, "full_bypass", null, undefined, true);
    expect(must(spyOf(claude.tmux, "sendText").mock.calls[0])[1]).toContain("skipDangerousModePermissionPrompt");
    expect(must(spyOf(codex.tmux, "sendShellCommand").mock.calls[0])[1]).toContain("notice.hide_full_access_warning=true");
  });
});


describe("persisted choice at the launch boundary", () => {
  it.each([
    // A rig without an authored or requested choice must keep its export undeclared.
    [undefined, undefined, false],
    [undefined, true, true], [true, undefined, true], [true, false, false],
    [false, true, true], [false, undefined, false],
  ] as const)("authored %s / request %s persists %s before launch and restore", async (declared, request, expected) => {
    const db = createFullTestDb();
    const bindings: NodeBinding[] = [];
    const adapter = { runtime: "claude-code", listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
      launchHarness: (b: NodeBinding) => { bindings.push(b); return Promise.resolve({ ok: true }); },
      checkReady: () => Promise.resolve({ ready: true }) } as RuntimeAdapter;
    const agent = 'name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n';
    const setup = createTestApp(db, { adapters: { "claude-code": adapter }, podInstantiatorFsOps: {
      exists: (p: string) => p.includes("agents/impl"),
      readFile: (p: string) => { if (p.includes("agents/impl")) return agent; throw new Error("missing"); },
    } });
    try {
      const spec = `version: "0.2"
name: ni-pod
${declared === undefined ? "" : `non_interruptive: ${String(declared)}\n`}permission_policy: builtin:yolo
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        runtime: claude-code
        agent_ref: local:agents/impl
        profile: default
        cwd: .
      - id: locked
        runtime: claude-code
        agent_ref: local:agents/impl
        profile: default
        permission_policy: builtin:locked
        cwd: .
    edges: []
edges: []
`;
      const result = await setup.podInstantiator.instantiate(spec, existingRigRoot("work-fixture"), { nonInterruptive: request });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(bindings).toHaveLength(2);
      expect(bindings.map(b => [b.nonInterruptive, b.launchPosture])).toEqual([[expected, "full_bypass"], [expected, "floor"]]);
      const rigId = (result as { ok: true; result: { rigId: string } }).result.rigId;
      expect(setup.rigRepo.getRigNonInterruptive(mintRigId(rigId))).toBe(expected);
      const exported = setup.rigSpecExporter.exportRig(mintRigId(rigId));
      if (expected) expect(exported).toMatchObject({ nonInterruptive: true });
      else expect(exported).not.toHaveProperty("nonInterruptive");
      const exportedYaml = RigSpecCodec.serialize(exported as import("../src/domain/rigspec-types.js").RigSpec);
      if (expected) expect(exportedYaml).toContain("non_interruptive: true");
      else expect(exportedYaml).not.toContain("non_interruptive:");
      expect(nonInterruptiveArgs("claude-code", must(bindings[1]))).toEqual([]);
      const rig = must(setup.rigRepo.getRig(mintRigId(rigId)));
      const node = must(rig.nodes.find(n => n.logicalId === "dev.impl"));
      const session = must(setup.sessionRegistry.getSessionsForRig(mintRigId(rigId)).find(s => s.nodeId === node.id));
      const replay = { rigId: mintRigId(rigId), nodeId: node.id, sessionId: session.id, binding: { ...must(bindings[0]), nonInterruptive: false },
        adapter, plan: { runtime: "claude-code", cwd: existingRigRoot("work-fixture"), entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
        resolvedStartupFiles: [], startupActions: [], isRestore: true, resumeToken: "retained-history" };
      await setup.startupOrchestrator.startNode(replay);
      expect(must(bindings.at(-1)).nonInterruptive).toBe(expected);
      setup.rigRepo.setRigNonInterruptive(mintRigId(rigId), false);
      await setup.startupOrchestrator.startNode({ ...replay, binding: { ...replay.binding, nonInterruptive: true } });
      expect(must(bindings.at(-1)).nonInterruptive).toBe(false);
    } finally { db.close(); }
  });
});


describe("authored non-interruptive schema and codec", () => {
  const raw = { version: "0.2", name: "choice", pods: [{ id: "dev", label: "Dev", members: [{ id: "shell", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "." }], edges: [] }], edges: [] };
  it.each([true, false, undefined])("round-trips declaration %s without converting absence", choice => {
    const spec = { ...raw, ...(choice !== undefined ? { non_interruptive: choice } : {}) };
    expect(RigSpecSchema.validate(spec).valid).toBe(true);
    const normalized = RigSpecSchema.normalize(spec);
    expect(normalized.nonInterruptive).toBe(choice);
    const output = RigSpecCodec.parse(RigSpecCodec.serialize(normalized)) as Record<string, unknown>;
    expect(output["non_interruptive"]).toBe(choice);
  });
  it.each([null, "true", 1])("rejects non-boolean declaration %s", choice => {
    expect(RigSpecSchema.validate({ ...raw, non_interruptive: choice }).errors).toContain("non_interruptive: must be a boolean");
  });
});
