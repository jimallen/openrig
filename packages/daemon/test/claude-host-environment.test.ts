import { systemClock } from "../src/adapters/system-clock.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { TMUX_CLIENT_ENV_KEYS } from "../src/adapters/tmux-server.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { nodeClaudeExecutableFiles } from "../src/adapters/node-provider-files.js";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { daemonHomeForClaudeConfigDir } from "../src/domain/provider/claude/claude-config-dir.js";
import { nativeClaudeFlag, NATIVE_CLAUDE_ENV } from "../src/domain/provider/claude/native-claude-setting.js";
import { settingsFileSignature } from "../src/adapters/node-settings-signature.js";
import { claudeAuthReaderEnv, claudeAuthStatusReader, resolveClaudeExecutable } from "../src/domain/provider/claude-auth-status-reader.js";
import { parseInstant } from "../src/domain/time-values.js";
import type { ClaudeAuthStatusRequest, RunClaudeAuthStatus } from "../src/domain/provider/claude-auth-status-run.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeGuardedReadOps, nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { existsSync, readFileSync } from "node:fs";

/**
 * workspaces-ilu0, slice 2 (HEX-005): the three Claude files of the domain ask the host for the environment. They read no `process.env` of their own.
 * Every row sets the PROCESS environment to a value that differs from the HOST's, so a read of the wrong one shows.
 */
// binWithClaude() makes a fake-bin directory holding one file, `claude`, inside a root of its own for the test. The test removes exactly
// that file and then the empty directory (unlink and rmdir, never a recursive delete), and the afterEach fails on any entry of the root
// that was not removed. The root is the one directory makeOwnedTemp made, and removeOwnedTemp takes only that (workspaces-hubk).
let tmpRoot = "";
const fakeBins: string[] = [];
beforeEach(() => { tmpRoot = makeOwnedTemp(nodePath.join(tmpdir(), "hubk-claude-host-")); });
afterEach(() => {
  vi.unstubAllEnvs();
  try {
    for (const bin of fakeBins.splice(0)) { unlinkSync(nodePath.join(bin, "claude")); rmdirSync(bin); }
    expect(readdirSync(tmpRoot), "binWithClaude left a fake-bin directory behind").toEqual([]);
  } finally { removeOwnedTemp(tmpRoot); }
});

describe("the Claude auth status reader's child environment is the host's", () => {
  function binWithClaude(): string {
    const bin = mkdtempSync(nodePath.join(tmpRoot, "ilu0b-bin-"));
    fakeBins.push(bin);
    const claude = nodePath.join(bin, "claude");
    writeFileSync(claude, "#!/bin/sh\n");
    chmodSync(claude, 0o755);
    return bin;
  }
  const loggedIn = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "a@b.c", orgId: "o", orgName: "O", subscriptionType: "max" });

  it("finds the executable on the host's PATH and builds the child environment from the host's variables", async () => {
    const bin = binWithClaude();
    vi.stubEnv("ILU0B_PROBE", "from-process");
    let seen: ClaudeAuthStatusRequest | null = null;
    const run: RunClaudeAuthStatus = (request) => { seen = request; return Promise.resolve({ code: 0, stdout: loggedIn, timedOut: false }); };
    const host = fixedHostEnvironment({ environment: { PATH: bin, ILU0B_PROBE: "from-host" } });
    const answer = await claudeAuthStatusReader(run, host, nodeClaudeExecutableFiles, { clock: { now: () => parseInstant("2026-01-01T00:00:00.000Z") } })();
    expect(answer.ok).toBe(true);
    const request = seen as ClaudeAuthStatusRequest | null;
    expect(request?.file).toBe(nodePath.join(bin, "claude"));
    expect(request?.env["ILU0B_PROBE"]).toBe("from-host");
  });

  it("a host whose PATH holds no claude executable answers binary_not_found, whatever the process PATH holds", async () => {
    vi.stubEnv("PATH", binWithClaude());
    const run: RunClaudeAuthStatus = () => Promise.resolve({ code: 0, stdout: loggedIn, timedOut: false });
    const answer = await claudeAuthStatusReader(run, fixedHostEnvironment({ environment: { PATH: "/nowhere-ilu0b" } }), nodeClaudeExecutableFiles, { clock: { now: () => parseInstant("2026-01-01T00:00:00.000Z") } })();
    expect(answer.ok ? "ok" : answer.reason).toBe("binary_not_found");
  });

  it("the host is asked at each read, not once at creation", async () => {
    const bin = binWithClaude();
    let path = "/nowhere-ilu0b";
    const run: RunClaudeAuthStatus = () => Promise.resolve({ code: 0, stdout: loggedIn, timedOut: false });
    // A new object at each answer, so a reader that kept the first one would show.
    const host = { ...fixedHostEnvironment(), environment: () => ({ PATH: path }) };
    const read = claudeAuthStatusReader(run, host, nodeClaudeExecutableFiles, { clock: { now: () => parseInstant("2026-01-01T00:00:00.000Z") } });
    expect((await read()).ok).toBe(false);
    path = bin;
    expect((await read()).ok).toBe(true);
  });

  it("claudeAuthReaderEnv takes its base from the caller", () => {
    expect(claudeAuthReaderEnv({ home: "/h" }, { KEEP: "k" }, TMUX_CLIENT_ENV_KEYS)).toEqual({ KEEP: "k", HOME: "/h", DISABLE_AUTOUPDATER: "1" });
  });

  it("requires an executable regular file for claude and returns an absolute path for a relative PATH hit", () => {
    const probeDir = mkdtempSync(nodePath.join(tmpRoot, "l100-exec-"));
    const dirNamedClaude = nodePath.join(probeDir, "claude");
    const nonExecDir = mkdtempSync(nodePath.join(tmpRoot, "l100-nonexec-"));
    const nonExecClaude = nodePath.join(nonExecDir, "claude");
    const execBin = binWithClaude();
    try {
      mkdirSync(dirNamedClaude, { mode: 0o755 });
      chmodSync(dirNamedClaude, 0o755);
      writeFileSync(nonExecClaude, "#!/bin/sh\n");
      chmodSync(nonExecClaude, 0o644);
      expect(nodeClaudeExecutableFiles.isExecutableFile(dirNamedClaude)).toBe(false);
      expect(nodeClaudeExecutableFiles.isExecutableFile(nonExecClaude)).toBe(false);
      expect(nodeClaudeExecutableFiles.isExecutableFile(nodePath.join(execBin, "claude"))).toBe(true);
      const relExecBin = nodePath.relative(process.cwd(), execBin);
      expect(nodePath.isAbsolute(relExecBin)).toBe(false);
      const resolved = resolveClaudeExecutable({ PATH: [probeDir, nonExecDir, relExecBin].join(nodePath.delimiter) }, nodeClaudeExecutableFiles);
      expect(resolved).toBe(nodePath.resolve(execBin, "claude"));
      expect(resolved !== null && nodePath.isAbsolute(resolved)).toBe(true);
    } finally {
      rmdirSync(dirNamedClaude);
      rmdirSync(probeDir);
      unlinkSync(nonExecClaude);
      rmdirSync(nonExecDir);
    }
  });
});

describe("the daemon's HOME for a seat's Claude config home is the host's", () => {
  it("is the HOME of the environment it is given", () => {
    vi.stubEnv("HOME", "/process/home");
    expect(daemonHomeForClaudeConfigDir({ HOME: "/host/home" })).toBe("/host/home");
    expect(daemonHomeForClaudeConfigDir({})).toBeUndefined();
  });
});

describe("the native Claude flag reads the host's override", () => {
  const store = (reads: { n: number }) => ({ configPath: "/nonexistent/ilu0b.json", resolveOne: () => { reads.n++; return { value: true }; } });

  it("a change in the host's override reaches the next read; a change in the process environment does not", () => {
    const reads = { n: 0 };
    const environment: Record<string, string | undefined> = {};
    const flag = nativeClaudeFlag(store(reads), fixedHostEnvironment({ environment }), settingsFileSignature);
    expect([flag(), flag(), reads.n]).toEqual([true, true, 1]);
    vi.stubEnv(NATIVE_CLAUDE_ENV, "false");
    flag();
    expect(reads.n).toBe(1);
    environment[NATIVE_CLAUDE_ENV] = "false";
    flag();
    expect(reads.n).toBe(2);
  });
});

describe("the instantiator expands a member's ~/ Claude home against the host's HOME", () => {
  it("materialization stores the home under the host's HOME, whatever the process HOME is", async () => {
    vi.stubEnv("HOME", "/process/home");
    const db = createFullTestDb();
    try {
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const tmux = new TmuxAdapter(() => Promise.resolve(""));
      const host = fixedHostEnvironment({ homeDir: "/h", environment: { HOME: "/host/home" } });
      const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({
        catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: {}, host, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
        specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
        db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus,
        nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host, credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db }),
        startupOrchestrator: composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host, guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux }),
        fsOps: lexicalAgentFs({ readFile: (p: string) => readFileSync(p, "utf-8"), exists: (p: string) => existsSync(p) }),
        adapters: {},
      }));
      const spec = RigSpecSchema.normalize({ version: "0.2", name: "ilu0b-rig", pods: [{ id: "dev", label: "Dev", edges: [], members: [{ id: "impl", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "/tmp", claude_config_dir: "~/.claude-cel" }] }], edges: [] });
      const result = await inst.materializeValidatedSpec(spec, "/tmp", []);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(JSON.stringify(result));
      const node = rigRepo.getRig(result.result.rigId)?.nodes.find((n) => n.logicalId === "dev.impl");
      expect(node).toBeDefined();
      if (!node) throw new Error("materialized node missing");
      expect(rigRepo.getNodeClaudeConfigDir(node.id)).toBe("/host/home/.claude-cel");
    } finally { db.close(); }
  });
});

describe("rig up expands a member's ~/ Claude home against the host's HOME (the launch path)", () => {
  it("instantiate stores the home under the host's HOME, whatever the process HOME is", async () => {
    const hostHome = realpathSync(mkdtempSync(nodePath.join(tmpdir(), "ilu0b-launch-home-")));
    mkdirSync(nodePath.join(hostHome, ".claude-cel"));
    vi.stubEnv("HOME", "/process/home");
    const db = createFullTestDb();
    try {
      const adapter: RuntimeAdapter = {
        runtime: "claude-code",
        listInstalled: vi.fn(() => Promise.resolve([])),
        project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
        checkReady: vi.fn(() => Promise.resolve({ ready: true })),
        launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
      };
      const setup = createTestApp(db, {
        adapters: { "claude-code": adapter },
        podInstantiatorHost: fixedHostEnvironment({ environment: { HOME: hostHome } }),
        podInstantiatorFsOps: {
          readFile: (p: string) => { if (p.includes("agents/impl")) return 'name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []'; throw new Error(`Not found: ${p}`); },
          exists: (p: string) => p.includes("agents/impl"),
        },
      });
      const spec = { version: "0.2", name: "ilu0b-launch", pods: [{ id: "dev", label: "Dev", edges: [], members: [{ id: "cel", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: ".", claude_config_dir: "~/.claude-cel" }] }], edges: [] };
      const outcome = await setup.podInstantiator.instantiate(RigSpecCodec.serialize(RigSpecSchema.normalize(spec)), existingRigRoot("ilu0b-launch"));
      expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
      const row = db.prepare("SELECT claude_config_dir AS home FROM nodes WHERE logical_id = 'dev.cel'").get() as { home: string | null } | undefined;
      expect(row?.home).toBe(nodePath.join(hostHome, ".claude-cel"));
    } finally { db.close(); rmSync(hostHome, { recursive: true, force: true }); }
  });
});
