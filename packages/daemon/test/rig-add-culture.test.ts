import { systemClock } from "../src/adapters/system-clock.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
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
import { admitAnyTask } from "./helpers/admit-any-task.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import type { GuardedReadOps } from "../src/domain/credential-file.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, vi, afterEach } from "vitest";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { migrationsForFullTestDb, createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import type { AgentResolverFsOps } from "../src/domain/agent-resolver.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { must } from "./helpers/must.js";

// `rig add` builds a synthetic one-pod spec around the existing pod. That spec never carried the rig's
// culture_file, and the rig record does not store it, so a seat added to a RUNNING rig got the OpenRig
// culture floor but not the rig's own CULTURE.md. `rig add --culture <path>` supplies it explicitly.
// These drive the real instantiator + the real Claude adapter into temp dirs (fake tmux, no real
// processes) and read the seat's actual guidance file.

const MARKER = "RIGCULTURE-MARKER-7f3a";
const BEGIN = "<!-- BEGIN OpenRig MANAGED BLOCK:";

function mockTmux(): TmuxAdapter {
  return mockShellCommand(stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    capturePaneContent: vi.fn(() => Promise.resolve("Claude Code\n>")),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
  }));
}

const realFs = (home: string): ClaudeAdapterFsOps => ({
  readFile: (p) => fs.readFileSync(p, "utf-8"),
  writeFile: (p, c) => { fs.writeFileSync(p, c); },
  exists: (p) => fs.existsSync(p),
  mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
  copyFile: (s, d) => { fs.copyFileSync(s, d); },
  listFiles: (dir) => (fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? fs.readdirSync(dir) : []),
  homedir: home,
});

const noopAdapter = (runtime: string): RuntimeAdapter => ({
  runtime,
  listInstalled: vi.fn(() => Promise.resolve([])),
  project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
  deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
  checkReady: vi.fn(() => Promise.resolve({ ready: true })),
  launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
});

const tmpDirs: string[] = [];
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const rigYaml = (cwd: string) => [
  `version: "0.2"`, `name: culture-rig`, `culture_file: CULTURE.md`, `pods:`, `  - id: dev`, `    label: Dev`, `    members:`,
  `      - id: impl`, `        agent_ref: "local:agents/impl"`, `        profile: default`, `        runtime: claude-code`, `        cwd: "${cwd}"`,
  `    edges: []`, `edges: []`,
].join("\n") + "\n";

async function runningRig() {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "or-rigadd-culture-"));
  tmpDirs.push(root);
  const rigRoot = nodePath.join(root, "rig");
  const implCwd = nodePath.join(root, "impl-repo");
  const addCwd = nodePath.join(root, "added-repo");
  const home = nodePath.join(root, "home");
  for (const d of [nodePath.join(rigRoot, "agents", "impl"), implCwd, addCwd, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(nodePath.join(rigRoot, "agents", "impl", "agent.yaml"),
    `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n`);
  fs.writeFileSync(nodePath.join(rigRoot, "CULTURE.md"), `# Rig culture\n\n${MARKER}\n`);
  fs.writeFileSync(nodePath.join(root, "elsewhere-culture.md"), `# Elsewhere culture\n\n${MARKER}-ABS\n`);

  const db = createDb(nodePath.join(root, "openrig.sqlite"));
  migrate(db, migrationsForFullTestDb);
  const composedRigRepo = composeRigRepository(db);
  const podRepo = new SqlitePodRepository(db);
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const tmux = mockTmux();
  const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
  const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
  const claude = new ClaudeCodeAdapter({ tmux, fsOps: realFs(home), sleep: async () => { await Promise.resolve(); }, sessionIdFactory: () => "sess-add" });
  const resolverFs: AgentResolverFsOps & { guardedRead: GuardedReadOps } = { readFile: (p) => fs.readFileSync(p, "utf-8"), exists: (p) => fs.existsSync(p), guardedRead: nodeGuardedReadOps };
  const inst = podRigInstantiatorOverSqlite(stubOf<Parameters<typeof podRigInstantiatorOverSqlite>[0]>(withSeatEffortReads({ env: process.env, host: fixedHostEnvironment(),
    catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
    db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator, fsOps: stubOf<Parameters<typeof podRigInstantiatorOverSqlite>[0]["fsOps"]>(resolverFs), tmuxAdapter: tmux,
    adapters: { "claude-code": claude, codex: noopAdapter("codex"), terminal: noopAdapter("terminal") },
  })));
  // The "running rig": launched from a spec that HAS a culture_file.
  const up = await inst.instantiate(rigYaml(implCwd), rigRoot);
  expect(up.ok, JSON.stringify(up)).toBe(true);
  const rigId = (up as { ok: true; result: { rigId: string } }).result.rigId;
  const member = (over: Record<string, unknown> = {}) => ({
    id: "mgr", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: addCwd, ...over,
  });
  const read = (name: string) => { const p = nodePath.join(addCwd, name); return fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : null; };
  const startupPaths = (logicalId: string): string[] => {
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = ?").get(logicalId) as { id: string }).id;
    const row = db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id = ?").get(nodeId) as { resolved_files_json: string };
    return (JSON.parse(row.resolved_files_json) as { path: string }[]).map((f) => f.path);
  };
  return { db, root, rigRoot, rigId, tmux, inst, member, read, addCwd, startupPaths };
}

describe("rig add: the rig's own culture reaches a seat added to a running rig", () => {
  it("without --culture the added seat gets the culture FLOOR only (behaviour unchanged, pinned)", async () => {
    const f = await runningRig();
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member(), f.rigRoot, { admit: admitAnyTask });
    expect(out.ok, JSON.stringify(out)).toBe(true);
    const guidance = f.read("CLAUDE.md");
    expect(guidance).toContain(BEGIN);       // the floor and startup blocks are there...
    expect(guidance).not.toContain(MARKER);  // ...the rig's CULTURE.md is not
    expect(f.startupPaths("dev.mgr")).not.toContain("CULTURE.md");
    f.db.close();
  });

  it("culture relative to rigRoot: the added seat's CLAUDE.md carries the rig-culture managed block", async () => {
    const f = await runningRig();
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member(), f.rigRoot, { admit: admitAnyTask, cultureFile: "CULTURE.md" });
    expect(out.ok, JSON.stringify(out)).toBe(true);
    const guidance = must(f.read("CLAUDE.md"));
    // The marker sits INSIDE a managed block (BEGIN ... marker ... END), not loose in the file.
    expect(guidance).toMatch(new RegExp(`${BEGIN}[^\\n]*-->\\n(?:(?!<!-- END)[\\s\\S])*${MARKER}`));
    expect(f.startupPaths("dev.mgr")).toContain("CULTURE.md");
    f.db.close();
  });

  // workspaces-o9o.52: `rig add --culture shipped:<relative>` takes the culture from the running install's own specs folder.
  it("a shipped: culture resolves in the running install's specs folder and is delivered", async () => {
    const f = await runningRig();
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member(), f.rigRoot, { admit: admitAnyTask, cultureFile: "shipped:rigs/launch/kernel/culture/CULTURE.md" });
    expect(out.ok, JSON.stringify(out)).toBe(true);
    const shipped = fs.readFileSync(nodePath.resolve(import.meta.dirname, "../specs/rigs/launch/kernel/culture/CULTURE.md"), "utf8");
    const firstLine = must(shipped.split("\n").find((l) => l.trim().length > 0));
    expect(f.read("CLAUDE.md")).toContain(firstLine);
    f.db.close();
  });

  it("a shipped: culture that climbs out of the install's specs folder is refused before any seat exists", async () => {
    const f = await runningRig();
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member(), f.rigRoot, { admit: admitAnyTask, cultureFile: "shipped:../../package.json" });
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("must stay inside the installed OpenRig's specs folder");
    f.db.close();
  });

  it("an absolute culture path resolves as a launch does (path.resolve(rigRoot, p)) and is delivered", async () => {
    const f = await runningRig();
    const abs = nodePath.join(f.root, "elsewhere-culture.md");
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member(), f.rigRoot, { admit: admitAnyTask, cultureFile: abs });
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(f.read("CLAUDE.md")).toContain(`${MARKER}-ABS`);
    f.db.close();
  });

  it.each([
    ["a file that does not exist (relative)", "NOPE.md", /culture file .*NOPE\.md.* not found/i],
    ["a file that does not exist (absolute)", "/definitely/not/here/CULTURE.md", /culture file .*not found/i],
    ["an empty path", "  ", /cultureFile: must be a non-empty string/],
    ["a non-string", 7, /cultureFile: must be a non-empty string/],
    ["a relative path that escapes the rig root", "../elsewhere-culture.md", /culture_file: path traversal/],
  ])("refuses %s as validation_failed, before any seat is created or launched", async (_label, culture, message) => {
    const f = await runningRig();
    const nodesBefore = (f.db.prepare("SELECT COUNT(*) AS c FROM nodes").get() as { c: number }).c;
    const sessionsBefore = (f.tmux.createSession as ReturnType<typeof vi.fn>).mock.calls.length;
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member(), f.rigRoot, { admit: admitAnyTask, cultureFile: culture as string });
    expect(out).toMatchObject({ ok: false, code: "validation_failed" });
    expect(JSON.stringify(out)).toMatch(message);
    expect((f.db.prepare("SELECT COUNT(*) AS c FROM nodes").get() as { c: number }).c).toBe(nodesBefore);
    expect((f.tmux.createSession as ReturnType<typeof vi.fn>).mock.calls.length).toBe(sessionsBefore);
    expect(f.read("CLAUDE.md")).toBeNull();
    f.db.close();
  });
});

// A culture file that EXISTS but cannot be delivered (a directory, an unreadable file) used to pass the
// existsSync-only check, then fail as a required startup file AFTER the seat was created. The check is
// now: the path, followed through symlinks, is a regular file the daemon can read. Symlinks are FOLLOWED
// (a CULTURE.md that is a link to a shared file is a normal setup); what the link points at is judged.
describe("rig add: the culture file must be a readable regular file, checked before any seat exists", () => {
  async function refused(f: Awaited<ReturnType<typeof runningRig>>, culture: string, message: RegExp) {
    const nodesBefore = (f.db.prepare("SELECT COUNT(*) AS c FROM nodes").get() as { c: number }).c;
    const sessionsBefore = (f.tmux.createSession as ReturnType<typeof vi.fn>).mock.calls.length;
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member(), f.rigRoot, { admit: admitAnyTask, cultureFile: culture });
    expect(out).toMatchObject({ ok: false, code: "validation_failed" });
    expect(JSON.stringify(out)).toMatch(message);
    expect((f.db.prepare("SELECT COUNT(*) AS c FROM nodes").get() as { c: number }).c).toBe(nodesBefore);
    expect((f.tmux.createSession as ReturnType<typeof vi.fn>).mock.calls.length).toBe(sessionsBefore);
    expect(f.read("CLAUDE.md")).toBeNull();
  }

  it("a directory (relative to the rig root) is refused as not a regular file", async () => {
    const f = await runningRig();
    await refused(f, "agents", /culture file .*agents.* is not a regular file/i);
    f.db.close();
  });

  it("a directory (absolute) is refused as not a regular file", async () => {
    const f = await runningRig();
    await refused(f, f.rigRoot, /is not a regular file/i);
    f.db.close();
  });

  it("a symlink to a directory is refused (the link is followed, the directory judged)", async () => {
    const f = await runningRig();
    fs.symlinkSync(nodePath.join(f.rigRoot, "agents"), nodePath.join(f.rigRoot, "culture-dir-link"));
    await refused(f, "culture-dir-link", /is not a regular file/i);
    f.db.close();
  });

  // exists() is true for these and statSync succeeds; only the file-type check refuses them. A FIFO is the
  // dangerous one: reading it as a startup file would block the daemon forever. (isDirectory() in place of
  // isFile() passes both of these, which the directory rows above cannot see.)
  it("a FIFO is refused as not a regular file", async () => {
    const f = await runningRig();
    const fifo = nodePath.join(f.rigRoot, "culture.fifo");
    execFileSync("mkfifo", [fifo]);
    // A writer parked on the FIFO, looping so every read (the daemon may read a startup file more than
    // once) finds a writer. Correct code never opens the FIFO, so the writer stays blocked and is killed
    // below. A regression that lets the FIFO through would read it, so the row FAILS (seat created)
    // instead of hanging the synchronous read and the whole worker.
    const writer = spawn("sh", ["-c", 'while :; do printf "%s" "$1" > "$2"; done', "sh", `# fifo\n${MARKER}\n`, fifo], { stdio: "ignore" });
    try {
      await refused(f, "culture.fifo", /culture file .*culture\.fifo.* is not a regular file/i);
    } finally { writer.kill("SIGKILL"); }
    f.db.close();
  });

  it("a device file (/dev/null), directly and through a symlink, is refused as not a regular file", async () => {
    const f = await runningRig();
    await refused(f, "/dev/null", /culture file .*\/dev\/null.* is not a regular file/i);
    fs.symlinkSync("/dev/null", nodePath.join(f.rigRoot, "null-link.md"));
    await refused(f, "null-link.md", /culture file .*null-link\.md.* is not a regular file/i);
    f.db.close();
  });

  it("a dangling symlink is refused as not found", async () => {
    const f = await runningRig();
    fs.symlinkSync(nodePath.join(f.root, "gone.md"), nodePath.join(f.rigRoot, "dangling.md"));
    await refused(f, "dangling.md", /not found/i);
    f.db.close();
  });

  // chmod 000 only denies a non-root user; as root the file stays readable and the row cannot be set up.
  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)("an unreadable file is refused as not readable", async () => {
    const f = await runningRig();
    const locked = nodePath.join(f.rigRoot, "LOCKED.md");
    fs.writeFileSync(locked, `# locked\n${MARKER}\n`);
    fs.chmodSync(locked, 0o000);
    try {
      await refused(f, "LOCKED.md", /culture file .*LOCKED\.md.* is not readable/i);
    } finally { fs.chmodSync(locked, 0o600); }
    f.db.close();
  });

  it("a symlink to a regular file is followed and its content delivered", async () => {
    const f = await runningRig();
    fs.symlinkSync(nodePath.join(f.root, "elsewhere-culture.md"), nodePath.join(f.rigRoot, "LINKED.md"));
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member(), f.rigRoot, { admit: admitAnyTask, cultureFile: "LINKED.md" });
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(f.read("CLAUDE.md")).toContain(`${MARKER}-ABS`);
    f.db.close();
  });
});

describe("rig add: the add fragment carries remote_control", () => {
  function remoteControlName(cmd: string): string {
    const match = /'--remote-control=([^']+)'/.exec(cmd);
    if (match === null) throw new Error(`missing remote-control argument: ${cmd}`);
    const [, name] = match;
    if (name === undefined) throw new Error(`missing remote-control session: ${cmd}`);
    return name;
  }

  it("rejects a launch command without a remote-control argument", () => {
    expect(() => remoteControlName("claude --remote-control")).toThrow("missing remote-control argument: claude --remote-control");
    expect(remoteControlName("claude '--remote-control=seat@rig'")).toBe("seat@rig");
  });

  it("`remote_control: true` in the fragment persists on the new node and the real launch command carries --remote-control <session name>", async () => {
    const f = await runningRig();
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member({ remote_control: true }), f.rigRoot, { admit: admitAnyTask });
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(f.db.prepare("SELECT remote_control FROM nodes WHERE logical_id = 'dev.mgr'").get()).toEqual({ remote_control: 1 });
    const sent = (f.tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1] as string).filter((t) => t.includes("claude "));
    const cmd = sent.find((t) => t.includes("--remote-control"));
    expect(cmd, `commands sent: ${sent.join(" | ")}`).toBeDefined();
    if (cmd === undefined) throw new Error("missing remote-control launch command");
    const name = remoteControlName(cmd);
    expect(cmd).toContain(`--name=${name}`);
    // The sibling seat added by the spec (no remote_control) launched without it.
    expect(sent.filter((t) => t.includes("--remote-control"))).toHaveLength(1);
    f.db.close();
  });

  it.each([
    ["a non-boolean", { remote_control: "yes" }, /remote_control: must be a boolean/],
    ["true on a non-claude runtime", { runtime: "codex", remote_control: true }, /remote_control: only valid when runtime is \\"claude-code\\"/],
  ])("%s is refused by the add fragment's schema", async (_label, over, message) => {
    const f = await runningRig();
    const out = await f.inst.addMemberToPod(mintRigId(f.rigId), "dev", f.member(over), f.rigRoot, { admit: admitAnyTask });
    expect(out).toMatchObject({ ok: false, code: "validation_failed" });
    expect(JSON.stringify(out)).toMatch(message);
    expect(f.db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE logical_id = 'dev.mgr'").get()).toEqual({ c: 0 });
    f.db.close();
  });
});

describe("POST /api/rigs/:rigId/pods/:pod/members carries cultureFile to the instantiator", () => {
  function route() {
    const db = createFullTestDb();
    const setup = createTestApp(db);
    const spy = vi.spyOn(setup.podInstantiator, "addMemberToPod").mockResolvedValue({ ok: false, code: "pod_not_found", message: "stub" });
    const rig = setup.rigRepo.createRig("r");
    const post = (body: Record<string, unknown>) => setup.app.request(`/api/rigs/${rig.id}/pods/dev/members`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { db, spy, post };
  }
  const member = { id: "mgr", runtime: "claude-code", agent_ref: "local:agents/impl", profile: "default", cwd: "." };

  it("a string cultureFile reaches addMemberToPod's options; absent reaches it as undefined", async () => {
    const { db, spy, post } = route();
    await post({ member, rigRoot: "/rr", cultureFile: "CULTURE.md" });
    expect(must(spy.mock.calls[0])[4]).toMatchObject({ cultureFile: "CULTURE.md" });
    await post({ member, rigRoot: "/rr" });
    expect(must(spy.mock.calls[1])[4].cultureFile).toBeUndefined();
    db.close();
  });

  it.each([[7], [""], [["a"]]])("a present non-string/empty cultureFile %j is a 400, never silently dropped", async (value) => {
    const { db, spy, post } = route();
    const res = await post({ member, cultureFile: value });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/cultureFile: must be a non-empty string/);
    expect(spy).not.toHaveBeenCalled();
    db.close();
  });
});
