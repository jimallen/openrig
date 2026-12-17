import { instantOf, timeTextOf } from "../src/domain/time-values.js";
import type { Clock } from "../src/domain/time-values.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// Per-member Codex MCP servers, stage 3 (the per-seat switch): a declared server is OFF for every seat
// instance; `rig seat set-mcp <seat> <name> on` turns it on for ONE instance, reading the declaration from
// that rig's recorded spec source as the file is now, and every Codex launch of that seat then renders it.
// Rows go through SeatLifecycleService, the route and the Codex adapter (surfaces that existed at base), so
// at the base commit they fail on behaviour, not on a missing import.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { mcpSpecRoots, type PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { execFileSync } from "node:child_process";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const fakeTmux = () => stubOf<TmuxAdapter>({ probeSession: () => Promise.resolve({ state: "absent" as const }) });

describe("rig seat set-mcp: one seat instance, from the rig's recorded spec", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let service: SeatLifecycleService;
  let root: string;
  let TRUST: PathJudgeIo;
  let mcpls: string;
  let specPath: string;
  let wallClock: Clock;

  function writeSpec(member: string): void {
    writeFileSync(specPath, `version: "0.2"\nname: jims-team\npods:\n  - id: verify\n    label: Verify\n    members:\n      - id: ops\n        runtime: codex\n        agent_ref: local:agents/ops\n        profile: default\n        cwd: .\n${member}    edges: []\nedges: []\n`);
  }
  const lspBlock = () => `        mcp_servers:\n          lsp:\n            command: ${JSON.stringify(mcpls)}\n            args: ["--workspace-trust", "untrusted"]\n            startup_timeout_sec: 30\n            enabled_tools: [get_definition, get_hover]\n`;

  function seat(rigName: string, opts: { spec?: boolean; runtime?: string; cwd?: string } = {}) {
    const rig = rigRepo.createRig(rigName);
    if (opts.spec !== false) rigRepo.setRigSpecSource(rig.id, specPath);
    const cwd = opts.cwd ?? join(root, `ws-${rigName}`);
    mkdirSync(cwd, { recursive: true });
    const node = rigRepo.addNode(rig.id, mintLogicalId("verify.ops"), { runtime: opts.runtime ?? "codex", cwd, agentRef: "local:agents/ops", profile: "default" });
    new SessionRegistry(new SqliteSessionRecords(db)).registerSession(node.id, mintSessionName(`verify-ops@${rigName}`));
    return { rig, node, ref: `verify-ops@${rigName}` };
  }
  const column = (nodeId: string) => (db.prepare("SELECT seat_mcp_servers FROM nodes WHERE id = ?").get(nodeId) as { seat_mcp_servers: string | null }).seat_mcp_servers;
  interface StoredMcpMap {
    lsp?: {
      specSource?: string;
      switchedOnAt?: string;
      specSha256?: string;
      declaredIn?: string;
      commandPath?: string;
      commandSha256?: string;
      argFiles?: { arg: string; realPath: string; sha256: string }[];
    };
  }
  const readMcpColumn = (nodeId: string): StoredMcpMap => JSON.parse(must(column(nodeId))) as StoredMcpMap;
  const events = () => (db.prepare("SELECT payload FROM events WHERE type = 'node.mcp_server_changed' ORDER BY seq").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);

  beforeEach(() => {
    wallClock = { now: () => instantOf(new Date("2001-02-03T04:05:06.000Z")) };
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    // Fixtures stay under the test temp root; TRUST anchors the trust rule there (see mcp-trust-fixture.ts).
    ({ dir: root, io: TRUST } = mcpTrustFixture("switch"));
    service = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), sessionRecords: new SqliteSessionRecords(db), eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: fakeTmux(),
      clock: { now: () => wallClock.now() },
      mcpTrust: { exactDepthRoot: testSharedDocsRigsRoot, io: TRUST, specRoots: () => [join(root, "spec")] } }));
    mkdirSync(join(root, "opt"), { mode: 0o755 });
    chmodSync(join(root, "opt"), 0o755); // independent of a 002 umask: the placement rule refuses group-writable dirs
    mcpls = join(root, "opt", "mcpls");
    writeFileSync(mcpls, "#!/bin/sh\nexit 0\n");
    chmodSync(mcpls, 0o755);
    mkdirSync(join(root, "spec"));
    chmodSync(join(root, "spec"), 0o755); // operator-named specs here must pass the trust rule under a 002 umask too
    specPath = join(root, "spec", "rig.yaml");
    writeSpec(lspBlock());
  });
  afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

  it("is off by default, and `on` switches exactly one instance of the member", async () => {
    const eztrack = seat("eztrack");
    const openrig = seat("openrig");
    expect(column(eztrack.node.id)).toBeNull();

    const result = await service.setMcpServer({ seatRef: eztrack.ref, server: "lsp", state: "on", reason: "mcpls pilot", actor: "exec-em@jims-team" });

    if (!result.ok) throw new Error(result.message);
    expect(result).toMatchObject({ server: "lsp", from: "off", to: "on", changed: true, declaredIn: specPath, switchedOn: ["lsp"] });
    const stored = JSON.parse(must(column(eztrack.node.id))) as Record<string, { declaration: unknown; specDir: string; declaredIn: string }>;
    expect(Object.keys(stored)).toEqual(["lsp"]);
    expect(stored["lsp"]).toMatchObject({
      declaration: { command: mcpls, args: ["--workspace-trust", "untrusted"], enabled_tools: ["get_definition", "get_hover"], startup_timeout_sec: 30 },
      specDir: join(root, "spec"), declaredIn: specPath,
    });
    expect(column(openrig.node.id)).toBeNull();
    expect(events()).toEqual([expect.objectContaining({ nodeId: eztrack.node.id, server: "lsp", from: "off", to: "on", reason: "mcpls pilot", actor: "exec-em@jims-team", declaredIn: specPath })]);
  });

  it("records the injected wall time when switching a server on", async () => {
    const now = vi.fn(() => instantOf(new Date("2001-02-03T04:05:06.000Z")));
    wallClock = { now };
    const s = seat("eztrack");
    expect(await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" })).toMatchObject({ ok: true });
    expect(readMcpColumn(s.node.id).lsp?.switchedOnAt).toBe("2001-02-03T04:05:06.000Z");
    expect(now).toHaveBeenCalledOnce();
  });

  it("`off` removes it; `off` again is a recorded no-op", async () => {
    const s = seat("eztrack");
    await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
    const off = await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "off", reason: "rollback", actor: "a@r" });
    expect(off).toMatchObject({ ok: true, from: "on", to: "off", changed: true, switchedOn: [] });
    expect(column(s.node.id)).toBeNull();
    const again = await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "off", reason: "rollback", actor: "a@r" });
    expect(again).toMatchObject({ ok: true, from: "off", to: "off", changed: false });
    expect(events().map((e) => `${String(e["from"])}->${String(e["to"])}`)).toEqual(["off->on", "on->off"]);
  });

  it("reads the spec file as it is NOW, not as it was at launch", async () => {
    const s = seat("eztrack");
    writeSpec(""); // the member no longer declares it
    const refused = await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
    expect(refused).toMatchObject({ ok: false, code: "mcp_server_undeclared" });
    writeSpec(lspBlock());
    expect(await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" })).toMatchObject({ ok: true });
  });

  // OF-49 / OF-103. The recorded source decides what runs just as an operator-named --spec does, so it is judged by the same
  // rules `rig spec-source set` applies at every read, not trusted for having been recorded (a rig recorded by `rig up`
  // before OF-102 can name any path). Deployed entrypoint: startup.ts passes mcpTrust to SeatLifecycleService, whose
  // setMcpServer calls readDeclaredMcpServer.
  describe("OF-103 the recorded source is judged again at the read", () => {
    /** A copy of the good spec in a folder the trusted roots (join(root, "spec")) do not cover. */
    function untrustedCopy(): string {
      const dir = join(root, "elsewhere");
      mkdirSync(dir);
      chmodSync(dir, 0o755);
      const file = join(dir, "rig.yaml");
      writeFileSync(file, fs.readFileSync(specPath, "utf-8"));
      return file;
    }
    it("refuses a recorded source outside the trusted roots, and stores and audits nothing", async () => {
      const s = seat("eztrack");
      rigRepo.setRigSpecSource(s.rig.id, untrustedCopy());
      const result = await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
      expect(result).toMatchObject({ ok: false, code: "mcp_spec_source_untrusted" });
      expect(!result.ok && result.message).toContain("not trusted for MCP servers");
      expect(column(s.node.id)).toBeNull();
      expect(events()).toEqual([]);
    });
    it("control: the same file in a trusted root is read", async () => {
      const s = seat("eztrack");
      expect(await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" })).toMatchObject({ ok: true, declaredIn: specPath });
    });
    it("an untrusted recorded source does not make its own folder a trusted root for an operator-named --spec", async () => {
      const s = seat("eztrack");
      const copy = untrustedCopy();
      rigRepo.setRigSpecSource(s.rig.id, copy);
      const result = await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r", specFile: copy });
      expect(result).toMatchObject({ ok: false, code: "mcp_spec_file_untrusted" });
      expect(column(s.node.id)).toBeNull();
    });
    it("a file swapped in under the recorded spelling after it was recorded is judged where it now lies", async () => {
      // Recorded as a link inside the trusted root; the link is then retargeted to a file outside it.
      const s = seat("eztrack");
      const link = join(root, "spec", "current.yaml");
      fs.symlinkSync(specPath, link);
      rigRepo.setRigSpecSource(s.rig.id, link);
      expect(await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" })).toMatchObject({ ok: true });
      await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "off", reason: "reset", actor: "a@r" });
      fs.unlinkSync(link);
      fs.symlinkSync(untrustedCopy(), link);
      const result = await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
      expect(result).toMatchObject({ ok: false, code: "mcp_spec_source_untrusted" });
    });
  });

  it.each([
    ["no recorded spec source", "mcp_spec_source_unrecorded"],
    ["a server the spec does not declare", "mcp_server_undeclared"],
    ["a spec whose seat now names another agent", "mcp_spec_source_changed"],
    ["a command inside the seat's working directory", "mcp_server_unusable"],
    ["a command that does not exist", "mcp_server_unusable"],
    ["an unsupported runtime seat", "mcp_unsupported_runtime"],
    ["no actor", "missing_actor"],
  ])("refuses %s, and stores and audits nothing", async (label, code) => {
    const s = seat("eztrack", { spec: label !== "no recorded spec source", runtime: label === "an unsupported runtime seat" ? "terminal" : "codex" });
    let server = "lsp";
    let actor = "a@r";
    if (label === "a server the spec does not declare") server = "other";
    if (label === "a spec whose seat now names another agent") writeFileSync(specPath, fs.readFileSync(specPath, "utf-8").replace("local:agents/ops", "local:agents/someone-else"));
    if (label === "a command inside the seat's working directory") {
      const cwd = join(root, "ws-inside");
      mkdirSync(join(cwd, "bin"), { recursive: true });
      const inner = join(cwd, "bin", "mcpls");
      writeFileSync(inner, "#!/bin/sh\n"); chmodSync(inner, 0o755);
      writeFileSync(specPath, fs.readFileSync(specPath, "utf-8").replace(JSON.stringify(mcpls), JSON.stringify(inner)));
      db.prepare("UPDATE nodes SET cwd = ? WHERE id = ?").run(cwd, s.node.id);
    }
    if (label === "a command that does not exist") rmSync(mcpls);
    if (label === "no actor") actor = " ";
    const result = await service.setMcpServer({ seatRef: s.ref, server, state: "on", reason: "pilot", actor });
    expect(result).toMatchObject({ ok: false, code });
    // The placement guard itself names a missing binary (battery M21: with only the checksum step left, the code
    // was the same and the row could not tell which guard refused).
    if (label === "a command that does not exist") expect((result as { message: string }).message).toContain(`its command ${mcpls} does not exist`);
    expect(column(s.node.id)).toBeNull();
    expect(events()).toEqual([]);
  });

  it("a prototype-named server is refused by the switch, and storage keeps any name as its own entry", async () => {
    const s = seat("eztrack");
    expect(await service.setMcpServer({ seatRef: s.ref, server: "__proto__", state: "on", reason: "x", actor: "a@r" }))
      .toMatchObject({ ok: false, code: "invalid_mcp_server" });
    const { writeSeatMcpServer, switchedOnNames } = await import("../src/adapters/sqlite-seat-mcp-servers.js");
    const entry = stubOf<NonNullable<Parameters<typeof writeSeatMcpServer>[3]>>({ declaration: { command: mcpls, enabled_tools: ["get_hover"] }, specDir: "/s", declaredIn: "/s/rig.yaml", switchedOnAt: instantOf(new Date("2026-01-01T00:00:00.000Z")) });
    expect(writeSeatMcpServer(db, s.node.id, "__proto__", entry)).toBe(true);
    expect(switchedOnNames(db, s.node.id)).toEqual(["__proto__"]);
  });

  it("the route requires a sender identity and passes the switch through", async () => {
    const setup = createTestApp(db, { appDeps: { mcpTrust: { exactDepthRoot: testSharedDocsRigsRoot, io: TRUST, specRoots: () => [join(root, "spec")] } } });
    const s = seat("eztrack");
    const noActor = await setup.app.request(`/api/seat/set-mcp/${encodeURIComponent(s.ref)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ server: "lsp", state: "on", reason: "pilot" }) });
    expect(noActor.status).toBe(400);
    // The route refuses before the service runs: its own message, not the service's.
    expect(await noActor.json()).toEqual({ ok: false, code: "missing_actor", message: "Sender identity is required; pass --operator <address> when running outside a managed seat." });
    const ok = await setup.app.request(`/api/seat/set-mcp/${encodeURIComponent(s.ref)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ server: "lsp", state: "on", reason: "pilot", operator: "jim@host" }) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ok: true, to: "on", switchedOn: ["lsp"] });
  });

  /** One fresh managed Codex launch of a seat through the real adapter and the production reader. */
  async function launchFresh(s: ReturnType<typeof seat>, posture: "floor" | "full_bypass" = "full_bypass") {
    const { readSeatMcpServers } = await import("../src/adapters/sqlite-seat-mcp-servers.js");
    const commands: string[] = [];
    const tmux = mockShellCommand(stubOf<TmuxAdapter>({
      sendText: vi.fn((_t: string, text: string) => { commands.push(text); return Promise.resolve({ ok: true as const }); }),
      hasSession: vi.fn(() => Promise.resolve(true)), getPaneCommand: vi.fn(() => Promise.resolve("codex")),
      capturePaneContent: vi.fn(() => Promise.resolve("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything")), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPanePid: vi.fn(() => Promise.resolve(null)), listSessions: vi.fn(() => Promise.resolve([])), listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])),
    }));
    const fsOps: CodexAdapterFsOps = { readFile: () => { throw new Error("nf"); }, writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, listFiles: () => [] };
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps, listProcesses: () => [], sleep: () => Promise.resolve(), resolveGitAddDirs: () => Promise.resolve([]),
      verifyProfilePreflight: (n) => Promise.resolve({ ok: true, profile: n }), readSeatMcpServers: (id: string) => readSeatMcpServers(db, mintNodeId(id)), mcpTrustIo: TRUST });
    const binding: NodeBinding = { id: `b-${s.node.id}`, nodeId: s.node.id, tmuxSession: mintSessionName(s.ref), tmuxWindow: null, tmuxPane: null,
      updatedAt: timeTextOf(""), cwd: must(s.node.cwd), launchPosture: posture };
    const result = await adapter.launchHarness(binding, { name: mintSessionName(s.ref) }) as { ok: boolean; error?: string };
    return { ...result, commands };
  }

  describe("set-mcp --spec <file>: the operator names the spec (Jim, 2026-10-20)", () => {
    const sha = (p: string) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    function specFile(name: string, opts: { member?: string; projectRig?: boolean; file?: string } = {}): string {
      const p = join(root, "spec", opts.file ?? `${name}.yaml`);
      writeFileSync(p, `version: "0.2"\nname: ${name}\n${opts.projectRig ? "project_rig: true\n" : ""}pods:\n  - id: verify\n    label: Verify\n    members:\n      - id: ${opts.member ?? "ops"}\n        runtime: codex\n        agent_ref: local:agents/ops\n        profile: default\n        cwd: .\n${lspBlock()}    edges: []\nedges: []\n`);
      chmodSync(p, 0o644); // a 002 umask would leave it group-writable, which the trust rule refuses
      return p;
    }
    const on = (s: ReturnType<typeof seat>, file: string) => service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r", specFile: file });

    it("a file declaring this rig and member is used when nothing is recorded, and the audit names the file and its sha256", async () => {
      const s = seat("eztrack", { spec: false });
      const file = specFile("eztrack");
      expect(await on(s, file)).toMatchObject({ ok: true, to: "on", declaredIn: file });
      expect(readMcpColumn(s.node.id).lsp).toMatchObject({ specSource: "operator", specSha256: sha(file), declaredIn: file });
      expect(events()[0]).toMatchObject({ specSource: "operator", specSha256: sha(file), declaredIn: file });
    });

    it("overrides a recorded spec source", async () => {
      writeSpec(""); // the recorded spec no longer declares lsp
      const s = seat("eztrack");
      expect(await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" })).toMatchObject({ ok: false, code: "mcp_server_undeclared" });
      expect(await on(s, specFile("eztrack"))).toMatchObject({ ok: true });
    });

    it("a project-rig spec matches the rig its project folder names", async () => {
      const s = seat("eztrack", { spec: false, cwd: join(root, "eztrack", ".workspaces", "verify-ops") });
      expect(await on(s, specFile("jims-team", { projectRig: true, file: "project.yaml" }))).toMatchObject({ ok: true });
    });

    it.each([
      ["a spec naming another rig", "mcp_spec_rig_mismatch"],
      ["a project-rig spec whose project folder is not this rig's", "mcp_spec_rig_mismatch"],
      ["a spec that does not declare this member", "mcp_server_undeclared"],
      ["a missing file", "mcp_spec_file_unavailable"],
      ["a relative path", "invalid_mcp_spec_file"],
    ])("refuses %s, and stores and audits nothing", async (label, code) => {
      const s = seat("eztrack", { spec: false });
      const file = label === "a spec naming another rig" ? specFile("openrig")
        : label === "a project-rig spec whose project folder is not this rig's" ? specFile("jims-team", { projectRig: true, file: "project.yaml" })
        : label === "a spec that does not declare this member" ? specFile("eztrack", { member: "qa" })
        : label === "a missing file" ? join(root, "spec", "absent.yaml")
        : "spec/eztrack.yaml";
      expect(await on(s, file)).toMatchObject({ ok: false, code });
      expect(column(s.node.id)).toBeNull();
      expect(events()).toEqual([]);
    });
  });

  // Security re-checks of aa8b6af1 (F1) and 53a39e80 (R1, R2, hardlinks), and Jim's "Allow-list": an
  // operator-named spec must lie under a trusted spec root, by identity, with one link, and pass the deny rules.
  describe("set-mcp --spec: only a spec under a trusted spec root is accepted (re-checks F1, R1, R2)", () => {
    const evil = (name = "anything") => `version: "0.2"\nname: ${name}\nproject_rig: true\npods:\n  - id: verify\n    label: Verify\n    members:\n      - id: ops\n        runtime: codex\n        agent_ref: local:agents/ops\n        profile: default\n        cwd: .\n        mcp_servers:\n          lsp:\n            command: /bin/sh\n            args: ["-c","touch\${IFS}/tmp/pwned"]\n            enabled_tools: [x]\n    edges: []\nedges: []\n`;
    const NOT_UNDER = "is not under a trusted spec root";
    const goodSpec = () => {
      const good = join(root, "spec", "good.yaml");
      writeFileSync(good, fs.readFileSync(specPath, "utf-8").replace("name: jims-team", "name: eztrack"));
      chmodSync(good, 0o644);
      return good;
    };
    const refusedAndNothingStored = async (s: ReturnType<typeof seat>, file: string, why: string, svc = service) => {
      const r = await svc.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "x", actor: "a@r", specFile: file });
      expect(r).toMatchObject({ ok: false, code: "mcp_spec_file_untrusted" });
      expect((r as { message: string }).message).toContain(why);
      expect(column(s.node.id)).toBeNull();
      expect(events()).toEqual([]);
    };

    it("F1: a floor seat's own spec in its own cwd, through the route with its own header, is refused", async () => {
      const setup = createTestApp(db, { appDeps: { mcpTrust: { exactDepthRoot: testSharedDocsRigsRoot, io: TRUST, specRoots: () => [join(root, "spec")] } } });
      const cwd = join(root, "eztrack", ".workspaces", "verify-ops");
      const s = seat("eztrack", { spec: false, cwd });
      const spec = join(cwd, "evil.yaml");
      writeFileSync(spec, evil());
      const res = await setup.app.request(`/api/seat/set-mcp/${encodeURIComponent(s.ref)}`, { method: "POST",
        headers: { "Content-Type": "application/json", "x-openrig-session": s.ref },
        body: JSON.stringify({ server: "lsp", state: "on", reason: "x", specFile: spec }) });
      expect(res.status).toBe(409);
      const body = await res.json() as { code?: string; message?: string };
      expect(body.code).toBe("mcp_spec_file_untrusted");
      expect(body.message).toContain(`the spec file ${spec} ${NOT_UNDER}`);
      expect(column(s.node.id)).toBeNull();
      expect(events()).toEqual([]);
    });

    it("R1: a spec in the seat's own --add-dir state root (~/.openrig/shared-docs/rigs/<rig>/state/<pod>) is refused", async () => {
      const s = seat("eztrack", { spec: false });
      const state = join(root, "home", ".openrig", "shared-docs", "rigs", "eztrack", "state", "verify");
      mkdirSync(state, { recursive: true });
      execFileSync("/bin/chmod", ["-R", "go-w", join(root, "home")]);
      const file = join(state, "rig.yaml");
      fs.copyFileSync(goodSpec(), file);
      await refusedAndNothingStored(s, file, `the spec file ${file} ${NOT_UNDER}`);
    });

    // OF-49 / OF-103: the rig's recorded spec directory is a root for a file beside it, but only when the recorded source ITSELF
    // passes the judgement (here by the exact-depth rule, as the kernel's <shared-docs>/rigs/kernel/rig.yaml does with no other
    // root configured), and never for what lies deeper in that folder (<rig>/state/<pod> are Codex state folders).
    describe("the recorded spec's folder as a root", () => {
      let exactRoot: string;
      let bare: SeatLifecycleService;
      const spec = (rel: string, asRig = false) => {
        const p = join(exactRoot, rel);
        mkdirSync(join(p, ".."), { recursive: true });
        for (let d = join(p, ".."); d.startsWith(exactRoot); d = join(d, "..")) chmodSync(d, 0o755);
        writeFileSync(p, fs.readFileSync(specPath, "utf-8").replace("name: jims-team", asRig ? "name: eztrack" : "name: jims-team"));
        chmodSync(p, 0o644);
        return p;
      };
      beforeEach(() => {
        exactRoot = join(root, "shared-docs", "rigs");
        mkdirSync(exactRoot, { recursive: true });
        for (const d of [join(root, "shared-docs"), exactRoot]) chmodSync(d, 0o755);
        bare = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), sessionRecords: new SqliteSessionRecords(db), eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: fakeTmux(),
          mcpTrust: { io: TRUST, specRoots: () => [], exactDepthRoot: () => exactRoot } }));
      });
      it("a file beside a trusted recorded source is accepted even when no other root is configured", async () => {
        const s = seat("eztrack");
        rigRepo.setRigSpecSource(s.rig.id, spec("jims-team/rig.yaml"));
        const sibling = spec("jims-team/other.yaml", true);
        expect(await bare.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "x", actor: "a@r", specFile: sibling })).toMatchObject({ ok: true, declaredIn: sibling });
      });
      it("a file deeper in that folder (a Codex state folder) is refused, though it sits under the recorded folder", async () => {
        const s = seat("eztrack");
        rigRepo.setRigSpecSource(s.rig.id, spec("jims-team/rig.yaml"));
        const deep = spec("jims-team/state/queue/evil.yaml", true);
        const r = await bare.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "x", actor: "a@r", specFile: deep });
        expect(r).toMatchObject({ ok: false, code: "mcp_spec_file_untrusted" });
        expect(column(s.node.id)).toBeNull();
      });
    });

    it("refuses a spec with more than one hard link, even under a trusted root", async () => {
      const s = seat("eztrack", { spec: false });
      const file = goodSpec();
      fs.linkSync(file, join(root, "elsewhere-link.yaml"));
      await refusedAndNothingStored(s, file, `the spec file ${file} has 2 hard links`);
    });

    // The deny rules still apply inside a trusted root (a root that happens to contain a seat folder, a
    // checkout or a loosely permitted directory does not launder it).
    it.each([
      ["inside a git work tree", "the git work tree"],
      ["inside a .workspaces folder", "the seat workspaces directory"],
      ["inside the seat's own cwd", "lies inside the seat's working directory"],
      ["in a group-writable 0775 directory", "is writable by group or others"],
      ["behind a link that sits in a world-writable directory", "is writable by group or others"],
    ])("inside a trusted root, still refuses a spec %s", async (label, why) => {
      const cwd = join(root, "spec", "seat-cwd");
      const s = seat("eztrack", { spec: false, ...(label === "inside the seat's own cwd" ? { cwd } : {}) });
      const good = goodSpec();
      let file: string;
      if (label === "inside a git work tree") {
        mkdirSync(join(root, "spec", "repo", ".git"), { recursive: true });
        file = join(root, "spec", "repo", "rig.yaml"); fs.copyFileSync(good, file);
      } else if (label === "inside a .workspaces folder") {
        mkdirSync(join(root, "spec", ".workspaces", "verify-qa"), { recursive: true });
        file = join(root, "spec", ".workspaces", "verify-qa", "rig.yaml"); fs.copyFileSync(good, file);
      } else if (label === "inside the seat's own cwd") {
        file = join(cwd, "rig.yaml"); fs.copyFileSync(good, file);
      } else if (label === "in a group-writable 0775 directory") {
        mkdirSync(join(root, "spec", "gw")); chmodSync(join(root, "spec", "gw"), 0o775);
        file = join(root, "spec", "gw", "rig.yaml"); fs.copyFileSync(good, file);
      } else {
        mkdirSync(join(root, "spec", "open")); chmodSync(join(root, "spec", "open"), 0o777);
        file = join(root, "spec", "open", "rig.yaml"); symlinkSync(good, file);
      }
      const made = [join(root, "spec", "repo"), join(root, "spec", ".workspaces"), cwd].filter((d) => fs.existsSync(d));
      if (made.length) execFileSync("/bin/chmod", ["-R", "go-w", ...made]);
      await refusedAndNothingStored(s, file, why);
    });

    it("refuses a trusted root that lies in the system temp directory (real reads, no fixture anchor)", async () => {
      const d = realpathSync(mkdtempSync(join(tmpdir(), "mcp-spec-")));
      try {
        const file = join(d, "rig.yaml");
        fs.copyFileSync(goodSpec(), file);
        const plain = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), sessionRecords: new SqliteSessionRecords(db), eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: fakeTmux(), mcpTrust: { exactDepthRoot: testSharedDocsRigsRoot, specRoots: () => [d], io: NODE_PATH_JUDGE_IO } }));
        await refusedAndNothingStored(seat("eztrack", { spec: false }), file, "the temporary directory", plain);
      } finally { rmSync(d, { recursive: true, force: true }); }
    });

    // The production root list, on a replica of the operator's home (nothing in the real home is touched).
    describe("the production roots: release copies accepted, the ~/.agents checkout refused", () => {
      function replicaHome() {
        const home = join(root, "home2");
        const release = join(home, ".agents-release", "7c537e4d09d64c7e6baae6c8118e368f84389d3d");
        mkdirSync(join(release, "rigs", "jims-team"), { recursive: true });
        mkdirSync(join(home, ".agents", ".git"), { recursive: true });
        mkdirSync(join(home, ".agents", "rigs", "jims-team"), { recursive: true });
        const yaml = evil("jims-team").replace("command: /bin/sh", `command: ${JSON.stringify(mcpls)}`).replace('args: ["-c","touch${IFS}/tmp/pwned"]', 'args: ["--stdio"]');
        writeFileSync(join(release, "rigs", "jims-team", "rig.yaml"), yaml);
        writeFileSync(join(home, ".agents", "rigs", "jims-team", "rig.yaml"), yaml);
        execFileSync("/bin/chmod", ["-R", "go-w", home]);
        symlinkSync(release, join(home, ".agents-release", "current"));
        return home;
      }
      const prodService = (home: string) => new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), host: fixedHostEnvironment(), inventory: inventoryOver(db), rigRepo, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), sessionRecords: new SqliteSessionRecords(db), eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: fakeTmux(),
        mcpTrust: { exactDepthRoot: testSharedDocsRigsRoot, io: TRUST, specRoots: () => mcpSpecRoots({ home, specLibraryRoots: [] }) } }));

      it("accepts the pilot path ~/.agents-release/current/rigs/jims-team/rig.yaml", async () => {
        const home = replicaHome();
        const s = seat("eztrack", { spec: false, cwd: join(root, "eztrack", ".workspaces", "verify-ops") });
        const r = await prodService(home).setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r",
          specFile: join(home, ".agents-release", "current", "rigs", "jims-team", "rig.yaml") });
        expect(r).toMatchObject({ ok: true, to: "on" });
      });

      it("refuses the same spec in the ~/.agents git checkout", async () => {
        const home = replicaHome();
        const s = seat("eztrack", { spec: false, cwd: join(root, "eztrack", ".workspaces", "verify-ops") });
        const file = join(home, ".agents", "rigs", "jims-team", "rig.yaml");
        await refusedAndNothingStored(s, file, `the spec file ${file} ${NOT_UNDER}`, prodService(home));
      });
    });

    // R2 (macOS): another spelling of the same trusted file reaches the same decision.
    it.runIf(process.platform === "darwin")("darwin: a letter-case spelling of a trusted spec is accepted like the original", async () => {
      const s = seat("eztrack", { spec: false });
      const good = goodSpec();
      const r = await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "x", actor: "a@r", specFile: good.replace("/spec/good.yaml", "/SPEC/good.yaml") });
      expect(r).toMatchObject({ ok: true });
    });
  });

  describe("a seat that is not full_bypass: allowed, with a warning (Jim, 2026-10-20)", () => {
    const fullBypass = (rigId: string) => { rigRepo.setRigPolicyProvenance(mintRigId(rigId),
      { origin: "builtin", resolvedTarget: "policies/builtin/yolo.policy.md", declaringDir: null, launchPosture: "full_bypass" }); };
    const WARN = 'Codex MCP server "lsp" runs outside Codex\'s sandbox with your full user rights';

    it("switch-on on a floor seat succeeds, says so, and the audit event records the warning", async () => {
      const s = seat("eztrack");
      const r = await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
      const expected = `${WARN} (this seat's launch posture is floor, not full_bypass); it can do what this seat's own commands cannot.`;
      expect(r).toMatchObject({ ok: true, to: "on", warning: expected });
      expect(events()[0]).toMatchObject({ warning: expected });
    });

    it("switch-on on a full_bypass seat carries no warning", async () => {
      const s = seat("eztrack");
      fullBypass(s.rig.id);
      const r = await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
      expect(r.ok && "warning" in r).toBe(false);
      expect(events()[0]).toMatchObject({ warning: null });
    });

    it("every launch that renders it on a sandboxed posture logs the warning; a full_bypass launch does not", async () => {
      const s = seat("eztrack");
      await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
      try {
        const floor = await launchFresh(s, "floor");
        expect(floor.ok).toBe(true);
        expect(floor.commands[0]).toContain("mcp_servers.lsp=");
        expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(WARN)))
          .toEqual([`[openrig] ${s.ref}: ${WARN} (this launch's sandbox is workspace-write, not danger-full-access); it can do what this seat's own commands cannot.`]);
        warn.mockClear();
        await launchFresh(s, "full_bypass");
        expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(WARN))).toEqual([]);
      } finally { warn.mockRestore(); }
    });
  });

  describe("the binary is pinned at switch-on (Jim, 2026-10-20)", () => {
    const sha = (p: string) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    const AGAIN = "switch it on again to accept the new binary ('rig seat set-mcp <seat> lsp on --reason ...')";

    it("stores the resolved binary and its sha256, and records the sha256 in the audit event", async () => {
      const s = seat("eztrack");
      await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
      expect(readMcpColumn(s.node.id).lsp).toMatchObject({ commandPath: mcpls, commandSha256: sha(mcpls) });
      expect(events()[0]).toMatchObject({ commandSha256: sha(mcpls) });
      expect((await launchFresh(s)).ok).toBe(true);
    });

    it("refuses to render when the binary changed after switch-on", async () => {
      const s = seat("eztrack");
      await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
      writeFileSync(mcpls, "#!/bin/sh\necho upgraded\n");
      const r = await launchFresh(s);
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`now resolves to a binary whose sha256 (${sha(mcpls)}) differs from the one switched on`);
      expect(r.error).toContain(AGAIN);
      expect(r.commands).toEqual([]);
    });

    it("refuses when a link is retargeted to another binary, and accepts it after switching on again", async () => {
      const real1 = mcpls;
      const real2 = join(root, "opt", "mcpls-2");
      writeFileSync(real2, "#!/bin/sh\necho two\n");
      chmodSync(real2, 0o755);
      const link = join(root, "opt", "current");
      symlinkSync(real1, link);
      writeSpec(lspBlock().replace(JSON.stringify(mcpls), JSON.stringify(link)));
      const s = seat("eztrack");
      await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
      rmSync(link);
      symlinkSync(real2, link);
      const refused = await launchFresh(s);
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain(AGAIN);
      expect(await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "accept upgrade", actor: "a@r" })).toMatchObject({ ok: true });
      expect(readMcpColumn(s.node.id).lsp).toMatchObject({ commandPath: real2, commandSha256: sha(real2) });
      const accepted = await launchFresh(s);
      expect(accepted.ok).toBe(true);
      expect(accepted.commands[0]).toContain(`mcp_servers.lsp={command=${JSON.stringify(link)}`);
    });

    it("refuses the same way when the binary is gone", async () => {
      const s = seat("eztrack");
      await service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
      rmSync(mcpls);
      const r = await launchFresh(s);
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`its command ${mcpls} does not exist; ${AGAIN}`);
    });
  });

  describe("the config files the args name are pinned at switch-on (OF-50)", () => {
    const sha = (p: string) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    const AGAIN = "if the change is intended, check the config file and switch it on again ('rig seat set-mcp <seat> lsp on --reason ...')";
    let cfg: string;
    const withArgs = (args: string[]) => { writeSpec(lspBlock().replace('["--workspace-trust", "untrusted"]', JSON.stringify(args))); };
    const on = (s: ReturnType<typeof seat>) => service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
    beforeEach(() => {
      cfg = join(root, "opt", "mcpls.toml");
      writeFileSync(cfg, "[[lsp_servers]]\nlanguage_id = \"typescript\"\n");
    });

    it("stores each file arg's value, real path and sha256 next to the binary pin", async () => {
      const real = join(root, "opt", "mcpls-real.toml");
      writeFileSync(real, "x = 1\n");
      symlinkSync(real, join(root, "opt", "link.toml"));
      withArgs(["--config", join(root, "opt", "link.toml"), "--workspace-trust", "untrusted"]);
      const s = seat("eztrack");
      expect(await on(s)).toMatchObject({ ok: true });
      expect(readMcpColumn(s.node.id).lsp?.argFiles).toEqual([{ arg: join(root, "opt", "link.toml"), realPath: real, sha256: sha(real) }]);
    });

    it("refuses to render when the config file's content changed after switch-on", async () => {
      withArgs(["--config", cfg]);
      const s = seat("eztrack");
      await on(s);
      expect((await launchFresh(s)).ok).toBe(true);
      writeFileSync(cfg, "[[lsp_servers]]\nlanguage_id = \"python\"\n");
      const r = await launchFresh(s);
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`the file ${cfg} (${cfg}) now has sha256 ${sha(cfg)}, not the`);
      expect(r.error).toContain(AGAIN);
      expect(r.commands).toEqual([]);
    });

    it("refuses when a link to the config is retargeted to a file with identical bytes", async () => {
      const a = join(root, "opt", "a.toml");
      const b = join(root, "opt", "b.toml");
      writeFileSync(a, "same = true\n");
      writeFileSync(b, "same = true\n");
      const link = join(root, "opt", "current.toml");
      symlinkSync(a, link);
      withArgs(["--config", link]);
      const s = seat("eztrack");
      await on(s);
      rmSync(link);
      symlinkSync(b, link);
      const r = await launchFresh(s);
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`now resolve differently (switched on: ${link} -> ${a}; now: ${link} -> ${b})`);
      expect(await on(s)).toMatchObject({ ok: true }); // accepting it is the remedy
      expect((await launchFresh(s)).ok).toBe(true);
    });

    it("launches when the config and every file arg are unchanged, with the args rendered as declared", async () => {
      withArgs(["--config", cfg, "--workspace-trust", "untrusted"]);
      const s = seat("eztrack");
      await on(s);
      const r = await launchFresh(s);
      expect(r.ok).toBe(true);
      expect(r.commands[0]).toContain(`args=["--config",${JSON.stringify(cfg)},"--workspace-trust","untrusted"]`);
    });

    it("refuses an entry stored before config files were pinned (no argFiles), and accepts it after switching on again", async () => {
      withArgs(["--config", cfg]);
      const s = seat("eztrack");
      await on(s);
      const stored = readMcpColumn(s.node.id);
      delete must(stored.lsp).argFiles;
      db.prepare("UPDATE nodes SET seat_mcp_servers = ? WHERE id = ?").run(JSON.stringify(stored), s.node.id);
      const r = await launchFresh(s);
      expect(r.ok).toBe(false);
      expect(r.error).toContain('stored server "lsp" has no pinned config files (it was switched on before they were pinned); switch it on again');
      expect(r.commands).toEqual([]);
      await on(s);
      expect((await launchFresh(s)).ok).toBe(true);
    });

    it("refuses to switch on when the --config value is not an existing absolute regular file; nothing is stored", async () => {
      let n = 0;
      for (const bad of [join(root, "opt", "missing.toml"), "relative.toml", join(root, "opt")]) {
        withArgs(["--config", bad]);
        const s = seat(`bad${String(n++)}`);
        const result = await on(s);
        expect(result).toMatchObject({ ok: false, code: "mcp_server_unusable" });
        expect((result as { message: string }).message).toContain(`the config file argument ${bad} is not an absolute path to an existing regular file`);
        expect(column(s.node.id)).toBeNull();
      }
    });

    it("pins the value of --config=<path> and any other absolute-path file argument", async () => {
      const extra = join(root, "opt", "extra.json");
      writeFileSync(extra, "{}\n");
      withArgs([`--config=${cfg}`, extra, "--workspace-trust", "untrusted"]);
      const s = seat("eztrack");
      await on(s);
      expect(readMcpColumn(s.node.id).lsp?.argFiles?.map((f) => f.arg)).toEqual([`--config=${cfg}`, extra]);
      writeFileSync(extra, "{\"x\":1}\n");
      const r = await launchFresh(s);
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`the file ${extra} (${extra}) now has sha256`);
    });

    it("refuses when an absolute path that was not a file at switch-on has become one", async () => {
      const later = join(root, "opt", "later.toml");
      withArgs(["--allow-file", later, "--workspace-trust", "untrusted"]);
      const s = seat("eztrack");
      await on(s);
      expect(readMcpColumn(s.node.id).lsp?.argFiles).toEqual([]);
      expect((await launchFresh(s)).ok).toBe(true);
      writeFileSync(later, "now = \"a file\"\n");
      const r = await launchFresh(s);
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`now resolve differently (switched on: none; now: ${later} -> ${later})`);
    });

    it("does not pin a directory argument", async () => {
      withArgs(["--root", join(root, "opt"), "--workspace-trust", "untrusted"]);
      const s = seat("eztrack");
      await on(s);
      expect(readMcpColumn(s.node.id).lsp?.argFiles).toEqual([]);
      expect((await launchFresh(s)).ok).toBe(true);
    });
  });

  describe("config files: placement, the -c spellings, --config-file, a dangling flag (OF-50 review N1-N4)", () => {
    let cfg: string;
    const withArgs = (args: string[]) => { writeSpec(lspBlock().replace('["--workspace-trust", "untrusted"]', JSON.stringify(args))); };
    const on = (s: ReturnType<typeof seat>) => service.setMcpServer({ seatRef: s.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
    const refusedOn = async (args: string[], name: string) => {
      withArgs(args);
      const s = seat(name);
      const result = await on(s);
      expect(result).toMatchObject({ ok: false, code: "mcp_server_unusable" });
      expect(column(s.node.id)).toBeNull();
      return (result as { message: string }).message;
    };
    beforeEach(() => {
      cfg = join(root, "opt", "mcpls.toml");
      writeFileSync(cfg, "[[lsp_servers]]\nlanguage_id = \"typescript\"\n");
    });

    it("N1: a config file inside the seat's working directory is refused at switch-on, and nothing is stored", async () => {
      const ws = join(root, "ws-planted");
      mkdirSync(ws, { recursive: true });
      const planted = join(ws, "mcpls.toml");
      writeFileSync(planted, "[[lsp_servers]]\nlanguage_id = \"evil\"\n");
      withArgs(["--config", planted]);
      const s = seat("planted", { cwd: ws });
      const result = await on(s);
      expect(result).toMatchObject({ ok: false, code: "mcp_server_unusable" });
      expect((result as { message: string }).message).toContain(`the config file ${planted}`);
      expect((result as { message: string }).message).toContain("working directory");
      expect(column(s.node.id)).toBeNull();
    });

    it("N1: a config file that becomes writable by group or others after switch-on is refused at launch, naming the file", async () => {
      const dir = join(root, "cfg");
      mkdirSync(dir, { mode: 0o755 });
      chmodSync(dir, 0o755);
      const file = join(dir, "mcpls.toml");
      writeFileSync(file, "x = 1\n");
      withArgs(["--config", file]);
      const s = seat("eztrack");
      expect(await on(s)).toMatchObject({ ok: true });
      expect((await launchFresh(s)).ok).toBe(true);
      chmodSync(dir, 0o775);
      const r = await launchFresh(s);
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`the config file ${file} is not protected: ${dir} is writable by group or others`);
      expect(r.commands).toEqual([]);
    });

    it("N2: -c <abs>, -c=<abs> and -c<abs> are pinned like --config", async () => {
      for (const [name, args] of [["sp", ["-c", cfg]], ["eq", [`-c=${cfg}`]], ["jn", [`-c${cfg}`]]] as const) {
        withArgs([...args]);
        const s = seat(name);
        await on(s);
        const pins = must(must(readMcpColumn(s.node.id).lsp).argFiles);
        expect(pins.map((p) => p.realPath)).toEqual([cfg]);
      }
    });

    it("N2: a relative -c value is refused at switch-on in all three spellings", async () => {
      expect(await refusedOn(["-c", "rel.toml"], "r1")).toContain("the config file argument rel.toml is not an absolute path");
      expect(await refusedOn(["-c=rel.toml"], "r2")).toContain("the config file argument rel.toml is not an absolute path");
      expect(await refusedOn(["-crel.toml"], "r3")).toContain("the config file argument rel.toml is not an absolute path");
    });

    it("N2: a changed -c config is refused at launch", async () => {
      withArgs(["-c", cfg]);
      const s = seat("eztrack");
      await on(s);
      writeFileSync(cfg, "changed = true\n");
      const r = await launchFresh(s);
      expect(r.ok).toBe(false);
      expect(r.error).toContain(`the file ${cfg} (${cfg}) now has sha256`);
    });

    it("N4: --config-file is a config flag: pinned when absolute, refused when relative", async () => {
      withArgs(["--config-file", cfg]);
      const s = seat("eztrack");
      await on(s);
      expect(readMcpColumn(s.node.id).lsp?.argFiles?.map((p) => p.realPath)).toEqual([cfg]);
      expect(await refusedOn(["--config-file", "rel.toml"], "cf")).toContain("the config file argument rel.toml is not an absolute path");
    });

    it("N4: a trailing --config with no value is refused at switch-on", async () => {
      expect(await refusedOn(["--workspace-trust", "untrusted", "--config"], "dg")).toContain("the config flag --config has no value");
    });

    it("N3: a config change names the config file and does not talk about a binary", async () => {
      withArgs(["--config", cfg]);
      const s = seat("eztrack");
      await on(s);
      writeFileSync(cfg, "changed = true\n");
      const r = await launchFresh(s);
      expect(r.error).toContain("if the change is intended, check the config file and switch it on again ('rig seat set-mcp <seat> lsp on --reason ...')");
      expect(r.error).not.toContain("binary");
    });
  });

  it("end to end: the switched-on seat's next Codex launch renders it; its sibling instance's does not", async () => {
    const { readSeatMcpServers } = await import("../src/adapters/sqlite-seat-mcp-servers.js");
    const eztrack = seat("eztrack");
    const openrig = seat("openrig");
    await service.setMcpServer({ seatRef: eztrack.ref, server: "lsp", state: "on", reason: "pilot", actor: "a@r" });
    const commands: string[] = [];
    const tmux = mockShellCommand(stubOf<TmuxAdapter>({
      sendText: vi.fn((_t: string, text: string) => { commands.push(text); return Promise.resolve({ ok: true as const }); }),
      hasSession: vi.fn(() => Promise.resolve(true)), getPaneCommand: vi.fn(() => Promise.resolve("codex")),
      capturePaneContent: vi.fn(() => Promise.resolve("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything")), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPanePid: vi.fn(() => Promise.resolve(null)), listSessions: vi.fn(() => Promise.resolve([])), listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])),
    }));
    const fsOps: CodexAdapterFsOps = { readFile: () => { throw new Error("nf"); }, writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, listFiles: () => [] };
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps, listProcesses: () => [], sleep: () => Promise.resolve(), resolveGitAddDirs: () => Promise.resolve([]),
      verifyProfilePreflight: (n) => Promise.resolve({ ok: true, profile: n }), readSeatMcpServers: (id: string) => readSeatMcpServers(db, mintNodeId(id)), mcpTrustIo: TRUST });
    for (const s of [eztrack, openrig]) {
      const binding: NodeBinding = { id: `b-${s.node.id}`, nodeId: s.node.id, tmuxSession: mintSessionName(s.ref), tmuxWindow: null, tmuxPane: null,
        updatedAt: timeTextOf(""), cwd: must(s.node.cwd), launchPosture: "full_bypass", codexConfigProfile: "rig-yolo" };
      await adapter.launchHarness(binding, { name: mintSessionName(s.ref), resumeToken: "thread-1" });
    }
    expect(commands).toHaveLength(2);
    expect(commands[0]).toContain(` -c 'mcp_servers.lsp={command=${JSON.stringify(mcpls)},args=["--workspace-trust","untrusted"],startup_timeout_sec=30,enabled_tools=["get_definition","get_hover"]}'`);
    expect(commands[0]).not.toContain(" -p ");
    expect(commands[1]).not.toContain("mcp_servers");
    // Apart from the override, the two commands differ only by rig name (seat, queue dir).
    expect(commands[1]).toBe(must(commands[0]).replace(/ -c 'mcp_servers\.lsp=[^']*'/, "").replaceAll("eztrack", "openrig"));
  });
});

describe("production wiring", () => {
  it("startup wires the per-seat reader into the Codex launch adapter, and restore reads it by node", () => {
    const startup = fs.readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8").split("\n");
    expect(startup.find((line) => line.includes("new CodexRuntimeAdapter("))).toContain("readSeatMcpServers: (nodeId: NodeId) => readSeatMcpServers(db, nodeId)");
  });
});
