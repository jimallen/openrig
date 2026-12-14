import { composeRigSpecSourceService } from "../src/adapters/sqlite-rig-source-composition.js";
import { nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
// OF-102: an operator records the spec source of a rig that was created before OpenRig recorded one, through
// /api/rigs/:rigId/spec-source. Production consequence pinned here: rigs.spec_source_path is what a later
// `rig seat launch --fresh --startup-from spec` re-reads, so a wrong record (a spec for another rig, a path
// that no longer parses, a link replaced by its real path) sends the wrong startup files to a live seat.
// Deployed entrypoint: server.ts mounts rigSpecSourceRoutes at /api/rigs/:rigId/spec-source; the `rig spec-source`
// CLI command (index.ts) calls it. The same module the instantiator uses reads the spec (reanchor, realpath, codec, schema).
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { rigSpecSourceRoutes } from "../src/routes/rig-spec-source.js";
import { mcpSpecRoots, type PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { runningShippedSpecsRoot } from "../src/domain/builtin-startup-files.js";
import { SPEC_FILE_MAX_BYTES } from "../src/domain/culture-file-guard.js";
import { spawnSync } from "node:child_process";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { runStartedChild, STARTED_MARKER } from "./helpers/started-child.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { setContextValue } from "./helpers/context.js";
import { readResultOf } from "../src/adapters/node-file-io.js";
import { specSourceFieldDrift } from "../src/domain/rig-spec-source-service.js";

describe("spec-source drift wording", () => {
  it.each(["runtime", "agent_ref", "profile"] as const)("describes both absent sides and populated %s values", (field) => {
    expect(specSourceFieldDrift(field, null, "seat-value")).toBe(`${field} not declared (seat: seat-value)`);
    expect(specSourceFieldDrift(field, "spec-value", null)).toBe(`${field} spec-value (seat: not set)`);
    expect(specSourceFieldDrift(field, "spec-value", "seat-value")).toBe(`${field} spec-value (seat: seat-value)`);
    expect(specSourceFieldDrift(field, null, undefined)).toBeNull();
  });
});

const SPEC = (name: string, members: Record<string, string[]>) => `version: "0.2"
name: ${name}
pods:
${Object.entries(members).map(([pod, ids]) => `  - id: ${pod}
    label: ${pod}
    members:
${ids.map((id) => `      - id: ${id}
        agent_ref: "local:agents/${id}"
        profile: default
        runtime: claude-code
        cwd: .
`).join("")}    edges: []
`).join("")}edges: []
`;

/** The real file system, judged without owner, temp-folder and writable-bit rules (test fixtures live in the temp folder). */
const PERMISSIVE_IO: PathJudgeIo = {
  lstat: (p) => fs.lstatSync(p), stat: (p) => fs.statSync(p), realpath: (p) => fs.realpathSync(p), resolve: (p) => readResultOf(() => fs.realpathSync(p)),
  uid: () => undefined, tempRoots: () => [],
  exists: (p) => fs.existsSync(p), isExecutable: (p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }, readBytes: (p) => fs.readFileSync(p), guardedRead: nodeGuardedReadOps,
};

describe("OF-102 rig spec-source route", () => {
  let root: string;
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let app: Hono;
  let rigId: string;
  let eventBus: EventBus;
  let trusted: string;
  let home: string;
  let sharedDocsRigs: string;

  /** The route, mounted as server.ts mounts it: the MCP trust roots (released copies under <home>, the library) reach it
   *  as `mcpTrust`; the shared-docs rigs folder is the route's own. */
  function mount(opts: { io?: PathJudgeIo; extraRoots?: string[]; withoutRigRecords?: boolean }): Hono {
    const a = new Hono();
    a.use("*", async (c, next) => {
      const put = (key: string, value: unknown): void => { setContextValue(c, key, value); };
      put("rigRepo", rigRepo);
      put("composedRigRepo", composedRigRepo);
      put("eventBus", eventBus);
      if (!opts.withoutRigRecords) put("rigRecords", new SqliteRigRecords(db, composedRigRepo));
      const mcpTrust = { specRoots: () => [...mcpSpecRoots({ home, specLibraryRoots: [trusted] }), ...(opts.extraRoots ?? [])], io: opts.io ?? NODE_PATH_JUDGE_IO };
      put("mcpTrust", mcpTrust);
      put("rigSpecSourceService", composeRigSpecSourceService(composedRigRepo, {
        rigRecords: opts.withoutRigRecords ? undefined : new SqliteRigRecords(db, composedRigRepo),
        eventBus,
        trust: specSourceTrustOf(nodeSpecSourceFiles, mcpTrust, () => sharedDocsRigs),
      }));
      await next();
    });
    a.route("/api/rigs/:rigId/spec-source", rigSpecSourceRoutes());
    return a;
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of102-")));
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    eventBus = new EventBus(new SqliteRigEventLog(db));
    trusted = path.join(root, "trusted");           // stands in for the spec library root
    home = path.join(root, "home");                 // stands in for the daemon's home (released copies: <home>/.agents-release)
    sharedDocsRigs = path.join(root, "openrig-home", "shared-docs", "rigs");
    for (const dir of [trusted, home, sharedDocsRigs]) fs.mkdirSync(dir, { recursive: true });
    // The fixtures live under the temp folder, which the real judge refuses, so the main app judges with the real
    // file system but no owner, temp-folder or writable-bit rules; the trusted-root anchoring, one-link and
    // real-location rules are the real ones. `realJudge` (below) is the production judge, used where a row needs it.
    app = mount({ io: PERMISSIVE_IO });
    rigId = rigRepo.createRig("team").id;
    const impl = rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.impl"), { runtime: "claude-code", agentRef: "local:agents/impl", profile: "default" });
    rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.qa"), { runtime: "claude-code", agentRef: "local:agents/qa", profile: "default" });
    // A seat with a saved startup context and a session: the rows the command must leave alone.
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'claude-code')")
      .run(impl.id, JSON.stringify([{ path: "guidance/role.md", absolutePath: "/rel/a/agents/impl/guidance/role.md" }]));
    new SessionRegistry(new SqliteSessionRecords(db)).registerSession(impl.id, mintSessionName("dev-impl@team"));
  });
  afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  /** Write a spec file under the trusted library root (or under `base`). */
  const write = (rel: string, text: string, base = trusted) => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  const GOOD = SPEC("team", { dev: ["impl", "qa"] });
  /** POST with no session header unless `headers` says otherwise (workspaces-06u5: no token). */
  const set = (body: Record<string, unknown>, id = rigId, headers: Record<string, string> = {}, target: Hono = app) =>
    target.request(`/api/rigs/${id}/spec-source`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const show = (id = rigId) => app.request(`/api/rigs/${id}/spec-source`);
  const events = () => (db.prepare("SELECT payload FROM events WHERE type = 'rig.spec_source_changed' ORDER BY seq").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as { from: string | null; to: string | null; operator: string });
  const seatState = () => JSON.stringify(["nodes", "sessions", "node_startup_context", "bindings"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()));

  it("where the daemon did not wire the rig records, POST answers 503 rig_records_unavailable, records nothing, and GET still shows", async () => {
    const real = write("rel-a/rigs/team/rig.yaml", GOOD);
    const bare = mount({ io: PERMISSIVE_IO, withoutRigRecords: true });
    const res = await set({ path: real, operator: "jim@ops" }, rigId, undefined, bare);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "rig_records_unavailable" });
    expect(events()).toEqual([]);
    expect((await bare.request(`/api/rigs/${rigId}/spec-source`)).status).toBe(200);
  });

  it("records trusted-root authorization for a tokenless spec-source change from a tailnet peer", async () => {
    const real = write("rel-a/rigs/team/rig.yaml", GOOD);
    const tailnetPeer = { incoming: { socket: { remoteAddress: "100.64.0.9", localAddress: "100.64.0.5" } }, outgoing: {} };
    const request = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: real, operator: "jim@ops" }) };
    const response = await app.request(`/api/rigs/${rigId}/spec-source`, request, tailnetPeer);
    expect(response.status).toBe(200);
    expect(events()).toMatchObject([{ to: real, authorizedBy: "trusted_spec_root" }]);
  });

  it("records the path as typed: a link spelling stays a link, with who changed it, from what and to what", async () => {
    const real = write("rel-a/rigs/team/rig.yaml", GOOD);
    fs.mkdirSync(path.join(trusted, "library"));
    fs.symlinkSync(path.dirname(real), path.join(trusted, "library", "team"));
    const typed = path.join(trusted, "library", "team", "rig.yaml");
    const before = seatState();
    expect(before).toContain("dev-impl@team");   // the instrument sees a session and a saved startup context
    expect(before).toContain("guidance/role.md");

    const res = await set({ path: typed, operator: "jim@ops" });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, from: null, to: typed, changed: true, resolvedPath: real });
    expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBe(typed);
    // The audit says the write passed the trusted-root rule (workspaces-06u5: no operator token), and that the operator name was only claimed.
    expect(events()).toEqual([{ type: "rig.spec_source_changed", rigId, from: null, to: typed, operator: "jim@ops", operatorIdentity: "claimed:v1", authorizedBy: "trusted_spec_root" }]);
    // The message names what changes for the operator: plain --fresh launches and --fresh restores now re-read the spec.
    expect(String(body["effect"])).toContain("a plain `rig seat launch --fresh`");
    expect(String(body["effect"])).toContain("restore");
    expect(String(body["effect"])).toContain("--startup-from stored");
    expect(body["warnings"]).toEqual([]);
    // Never changes any node, session or startup context by itself.
    expect(seatState()).toBe(before);
  });

  it("a later move of the link leads show to the new file; the record stays as typed", async () => {
    const real = write("rel-a/rigs/team/rig.yaml", GOOD);
    fs.mkdirSync(path.join(trusted, "library"));
    fs.symlinkSync(path.dirname(real), path.join(trusted, "library", "team"));
    const typed = path.join(trusted, "library", "team", "rig.yaml");
    await set({ path: typed, operator: "jim@ops" });
    expect(await (await show()).json()).toMatchObject({ specSource: typed, resolvedPath: real });
    fs.rmSync(path.join(trusted, "library", "team"));
    const other = write("rel-b/rigs/team/rig.yaml", GOOD);
    fs.symlinkSync(path.dirname(other), path.join(trusted, "library", "team"));
    expect(await (await show()).json()).toMatchObject({ ok: true, specSource: typed, resolvedPath: other, unavailable: null });
  });

  it("replacing a recorded source audits the old and the new value", async () => {
    const a = write("a/rig.yaml", GOOD);
    const b = write("b/rig.yaml", GOOD);
    await set({ path: a, operator: "jim@ops" });
    expect((await set({ path: b, operator: "orch@ops" })).status).toBe(200);
    expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBe(b);
    expect(events().map((e) => [e.from, e.to, e.operator])).toEqual([[null, a, "jim@ops"], [a, b, "orch@ops"]]);
  });

  it("recording the same path again changes nothing and writes no second event", async () => {
    const a = write("a/rig.yaml", GOOD);
    await set({ path: a, operator: "jim@ops" });
    const again = await (await set({ path: a, operator: "jim@ops" })).json();
    expect(again).toMatchObject({ ok: true, changed: false });
    expect(events()).toHaveLength(1);
  });

  it("subscribers are told of the committed change, once, and not of a repeat that changed nothing", async () => {
    const told: { type: string }[] = [];
    const unsubscribe = eventBus.subscribe((event) => { told.push(event); });
    const a = write("a/rig.yaml", GOOD);
    await set({ path: a, operator: "jim@ops" });
    await set({ path: a, operator: "jim@ops" });
    unsubscribe();
    expect(told.map((event) => event.type)).toEqual(["rig.spec_source_changed"]);
  });

  it("the operator is the transport session when there is one, else the named operator", async () => {
    const a = write("a/rig.yaml", GOOD);
    await set({ path: a, operator: "claimed@ops" }, rigId, { "x-openrig-session": "dev-impl@team" });
    expect(events()[0]).toMatchObject({ operator: "dev-impl@team", operatorIdentity: "transport:v1", authorizedBy: "trusted_spec_root" });
  });

  // F1 of the review of 27ffebc8 made the operator bearer the write's gate. workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no
  // token") removes it: the trusted-root rule below is the write's only gate, from any trusted peer, a seat included.
  describe("the write needs no token: the trusted-root rule alone gates it", () => {
    it("a seat session header with no token records a trusted spec, as transport:v1", async () => {
      const a = write("a/rig.yaml", GOOD);
      const res = await set({ path: a, operator: "dev-impl@team" }, rigId, { "x-openrig-session": "dev-impl@team" });
      expect(res.status).toBe(200);
      expect(events()).toMatchObject([{ to: a, operatorIdentity: "transport:v1", authorizedBy: "trusted_spec_root" }]);
    });

    it("reading stays open: show needs no token", async () => {
      expect((await show()).status).toBe(200);
    });
  });

  // Jim, 2026-10-26, "Trusted folders instead": the spec must be one a seat could not have written. The anchor is the
  // spec's REAL location under a trusted root; the same check `rig seat set-mcp --spec` applies, plus this route's own
  // root <OPENRIG_HOME>/shared-docs/rigs. Whoever asks, a spec outside the roots is refused.
  describe("the spec must lie under a trusted spec root", () => {
    const nothingRecorded = () => { expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBeNull(); expect(events()).toEqual([]); };
    const KERNEL = (name: string) => `version: "0.2"
name: ${name}
permission_policy: builtin:yolo
summary: >
  A kernel-shaped spec: absolute path: agent refs, startup actions, an mcp_servers block and an improve pod.
culture_file: culture/CULTURE.md
pods:
  - id: advisor
    label: Advisor
    members:
      - id: lead
        agent_ref: "path:/opt/homebrew/lib/node_modules/@openrig/cli/daemon/specs/rigs/launch/kernel/agents/advisor/lead"
        runtime: claude-code
        profile: default
        cwd: "/Users/jima/.workspaces/advisor-lead"
  - id: operator
    label: Operator
    members:
      - id: human
        agent_ref: "builtin:terminal"
        runtime: terminal
        profile: none
        cwd: "/Users/jima/.workspaces/operator-human"
        startup:
          actions:
            - type: send_text
              value: rig tui
              phase: after_ready
              applies_on: [fresh_start]
              idempotent: true
      - id: agent
        agent_ref: "path:/opt/homebrew/lib/node_modules/@openrig/cli/daemon/specs/rigs/launch/kernel/agents/operator/agent"
        runtime: codex
        profile: default
        cwd: "/Users/jima/.workspaces/operator-agent"
        mcp_servers:
          lsp:
            command: /Users/jima/.local/opt/mcpls-0.8.0/bin/mcpls
            args: ["--config", "/Users/jima/.agents-release/current/rigs/kernel/mcpls.toml"]
            startup_timeout_sec: 30
            tool_timeout_sec: 60
            enabled_tools: [get_definition, get_references]
    edges:
      - kind: collaborates_with
        from: agent
        to: human
  - id: queue
    label: Queue
    members:
      - id: worker
        agent_ref: "path:/opt/homebrew/lib/node_modules/@openrig/cli/daemon/specs/rigs/launch/kernel/agents/queue/worker"
        runtime: codex
        profile: default
        cwd: "/Users/jima/.workspaces/queue-worker"
  - id: improve
    label: Improve
    members:
      - id: steward
        agent_ref: "path:/Users/jima/.agents-release/current/agents/rsi-steward"
        runtime: claude-code
        profile: default
        permission_policy: builtin:yolo
        cwd: "/Users/jima/.workspaces/improve-steward"
edges:
  - kind: delegates_to
    from: advisor.lead
    to: operator.agent
`;
    const kernelRig = () => {
      const id = rigRepo.createRig("kernel").id;
      for (const logicalId of ["advisor.lead", "operator.human", "operator.agent", "queue.worker", "improve.steward"]) rigRepo.addNode(id, mintLogicalId(logicalId), { runtime: "claude-code" });
      return id;
    };

    it("the reviewer's scenario: a spec a seat wrote itself under the temp folder is refused, whoever asks", async () => {
      const evil = write("seat-wrote-this/rig.yaml", GOOD, root);          // outside every trusted root
      const production = mount({});                       // the production judge
      const res = await set({ path: evil, operator: "dev-impl@team" }, rigId, { "x-openrig-session": "dev-impl@team" }, production);
      expect(res.status).toBe(409);
      const body = await res.json() as { code: string; message: string };
      expect(body.code).toBe("spec_untrusted");
      expect(body.message).toContain("not under a trusted spec root");
      nothingRecorded();
    });

    it("the permissive judge does not make an untrusted spec acceptable either", async () => {
      const evil = write("seat-wrote-this/rig.yaml", GOOD, root);
      const res = await set({ path: evil, operator: "jim@ops" });          // main app (permissive judge), no session header
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "spec_untrusted" });
      nothingRecorded();
    });

    it("a link under a trusted root that points outside it is refused: the real location decides", async () => {
      const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of102-outside-")));
      try {
        fs.writeFileSync(path.join(outside, "rig.yaml"), GOOD);
        fs.symlinkSync(outside, path.join(trusted, "escape"));
        const res = await set({ path: path.join(trusted, "escape", "rig.yaml"), operator: "jim@ops" });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "spec_untrusted" });
        nothingRecorded();
      } finally { fs.rmSync(outside, { recursive: true, force: true }); }
    });

    it("a kernel-shaped spec under <OPENRIG_HOME>/shared-docs/rigs is accepted, recorded as typed", async () => {
      const id = kernelRig();
      const typed = write("kernel/rig.yaml", KERNEL("kernel"), sharedDocsRigs);
      const res = await set({ path: typed, operator: "jim@ops" }, id);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      expect(rigRepo.getRigSpecSource(id)).toBe(typed);
    });

    it("a release-root spec reached through ~/.agents-release/current is accepted, recorded as typed (the link stays a link)", async () => {
      write("rel1/rigs/team/rig.yaml", GOOD, path.join(home, ".agents-release"));
      fs.symlinkSync(path.join(home, ".agents-release", "rel1"), path.join(home, ".agents-release", "current"));
      const typed = path.join(home, ".agents-release", "current", "rigs", "team", "rig.yaml");
      const res = await set({ path: typed, operator: "jim@ops" });
      expect(res.status).toBe(200);
      expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBe(typed);
    });

    // Review L1: the recorded value is the TYPED spelling, read again at every launch, restore and MCP read with no re-check.
    // A link kept in a folder a seat can write could be retargeted to the seat's own file after it was recorded, so the typed
    // path itself must qualify as well as where it leads: lexically under a general trusted root, or exactly
    // <shared-docs rigs>/<name>/rig.yaml.
    describe("the path as typed must qualify too", () => {
      it("the reviewer's link in a seat-writable state folder (<root>/team/state/queue/rig.yaml -> the real <root>/team/rig.yaml) is refused", async () => {
        const real = write("team/rig.yaml", GOOD, sharedDocsRigs);
        fs.mkdirSync(path.join(sharedDocsRigs, "team", "state", "queue"), { recursive: true });
        const link = path.join(sharedDocsRigs, "team", "state", "queue", "rig.yaml");
        fs.symlinkSync(real, link);
        const res = await set({ path: link, operator: "jim@ops" });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "spec_untrusted" });
        nothingRecorded();
        // control: the real path itself is fine, so it is the typed spelling that was refused
        expect((await set({ path: real, operator: "jim@ops" })).status).toBe(200);
      });
      it("a link outside every root that leads to a trusted spec is refused", async () => {
        const real = write("a/rig.yaml", GOOD);
        fs.mkdirSync(path.join(root, "elsewhere"));
        const link = path.join(root, "elsewhere", "rig.yaml");
        fs.symlinkSync(real, link);
        const res = await set({ path: link, operator: "jim@ops" });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "spec_untrusted" });
        nothingRecorded();
        // control: the real path itself is fine
        expect((await set({ path: real, operator: "jim@ops" })).status).toBe(200);
      });
      it("the same link inside a trusted root is accepted (the link's own folder is protected), recorded as typed", async () => {
        const real = write("a/rig.yaml", GOOD);
        fs.mkdirSync(path.join(trusted, "links"));
        const link = path.join(trusted, "links", "rig.yaml");
        fs.symlinkSync(real, link);
        const res = await set({ path: link, operator: "jim@ops" });
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
        expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBe(link);
      });
      it("the typed path's own folders get the ownership and mode checks too: a link kept in a group-writable folder is refused", async () => {
        const real = write("a/rig.yaml", GOOD);
        fs.mkdirSync(path.join(trusted, "ldir"));
        const link = path.join(trusted, "ldir", "rig.yaml");
        fs.symlinkSync(real, link);
        // `ldir` is on the typed chain only; the link's target never passes through it.
        const present = (bits: number): PathJudgeIo => {
          const mask = (p: string, st: fs.Stats): fs.Stats => Object.create(st, { mode: { value: (st.mode & ~0o022) | (p === path.join(trusted, "ldir") ? bits : 0) } }) as fs.Stats;
          return { ...PERMISSIVE_IO, uid: () => process.getuid?.(), lstat: (p) => mask(p, fs.lstatSync(p)), stat: (p) => mask(p, fs.statSync(p)) };
        };
        const accepted = await set({ path: link, operator: "jim@ops" }, rigId, undefined, mount({ io: present(0) }));
        expect(accepted.status, JSON.stringify(await accepted.clone().json())).toBe(200);
        db.prepare("UPDATE rigs SET spec_source_path = NULL WHERE id = ?").run(rigId);
        db.prepare("DELETE FROM events").run();
        const refused = await set({ path: link, operator: "jim@ops" }, rigId, undefined, mount({ io: present(0o020) }));
        expect(refused.status).toBe(409);
        nothingRecorded();
      });
    });

    // Review R6: sandboxed Codex seats get <shared-docs>/rigs/<rig>/state/<pod> as a WRITABLE folder, and it sits inside the
    // route's own root, which spans every rig. That root therefore takes exactly <root>/<name>/rig.yaml, by real location.
    describe("the shared-docs rigs folder takes exactly <name>/rig.yaml", () => {
      it("the reviewer's spec in a seat-writable state folder (<root>/eztrack/state/verify/rig.yaml) is refused, for another rig", async () => {
        const evil = write("eztrack/state/verify/rig.yaml", GOOD, sharedDocsRigs);
        const res = await set({ path: evil, operator: "verify-qa@eztrack" }, rigId, { "x-openrig-session": "verify-qa@eztrack" }, mount({ io: PERMISSIVE_IO }));
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "spec_untrusted" });
        nothingRecorded();
      });
      it("even for the rig it belongs to: a state subfolder never qualifies", async () => {
        const evil = write("team/state/verify/rig.yaml", GOOD, sharedDocsRigs);
        expect((await set({ path: evil, operator: "jim@ops" })).status).toBe(409);
        nothingRecorded();
      });
      it("a deeper path under the rig's own folder is refused", async () => {
        expect((await set({ path: write("team/sub/rig.yaml", GOOD, sharedDocsRigs), operator: "jim@ops" })).status).toBe(409);
        nothingRecorded();
      });
      it("another filename in the rig's folder is refused", async () => {
        expect((await set({ path: write("team/other.yaml", GOOD, sharedDocsRigs), operator: "jim@ops" })).status).toBe(409);
        nothingRecorded();
      });
      it("another rig's <name>/rig.yaml is refused (the folder names neither this rig nor its spec)", async () => {
        const res = await set({ path: write("other/rig.yaml", GOOD, sharedDocsRigs), operator: "jim@ops" });
        expect(res.status).toBe(409);
        const body = await res.json() as { code: string; message: string };
        expect(body.code).toBe("spec_untrusted");
        expect(body.message).toContain("neither this rig's name");
        nothingRecorded();
      });
      it("a folder link to another rig's folder is judged by the real location: refused", async () => {
        write("other/rig.yaml", GOOD, sharedDocsRigs);
        fs.symlinkSync(path.join(sharedDocsRigs, "other"), path.join(sharedDocsRigs, "team"));
        expect((await set({ path: path.join(sharedDocsRigs, "team", "rig.yaml"), operator: "jim@ops" })).status).toBe(409);
        nothingRecorded();
      });
      it("this rig's own <name>/rig.yaml is accepted, recorded as typed", async () => {
        const typed = write("team/rig.yaml", GOOD, sharedDocsRigs);
        const res = await set({ path: typed, operator: "jim@ops" });
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
        expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBe(typed);
      });
      it("a link inside the root typed as <root>/current/rig.yaml is refused: the typed folder must be this rig's or its spec's name", async () => {
        write("team/rig.yaml", GOOD, sharedDocsRigs);
        fs.symlinkSync(path.join(sharedDocsRigs, "team"), path.join(sharedDocsRigs, "current"));
        const res = await set({ path: path.join(sharedDocsRigs, "current", "rig.yaml"), operator: "jim@ops" });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "spec_untrusted" });
        nothingRecorded();
      });
      it("a project rig's spec sits in a folder named for the rig or for the spec: both accepted", async () => {
        const spec = `version: "0.2"\nname: jims-team\nproject_rig: true\npods:\n  - id: dev\n    label: dev\n    members:\n      - id: impl\n        agent_ref: "local:agents/impl"\n        profile: default\n        runtime: claude-code\n        cwd: .\n    edges: []\nedges: []\n`;
        const proj = path.join(root, "myproj", ".workspaces", "dev-impl");
        for (const folder of ["myproj", "jims-team"]) {
          // one rig per folder, each in its own transaction-free fresh row; both are the project rig "myproj"
          const id = rigRepo.createRig("myproj").id;
          rigRepo.addNode(id, mintLogicalId("dev.impl"), { runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd: proj });
          const typed = write(`${folder}/rig.yaml`, spec, sharedDocsRigs);
          const res = await set({ path: typed, operator: "jim@ops" }, id);
          expect(res.status, `${folder}: ${JSON.stringify(await res.clone().json())}`).toBe(200);
        }
      });
    });

    // Review T6: a dev-checkout-shaped path (.../packages/daemon/specs/...) that does not exist is re-anchored to the installed
    // specs when it is READ. Recording judged the re-anchored file but stored the typed spelling, so a seat could name a missing
    // /tmp/.../packages/daemon/specs/... path, then write that file, and later reads would follow the seat's file.
    // Recording therefore names a real file as typed, and judges exactly the value it records.
    describe("what is judged is what is recorded", () => {
      const bundledSpecs = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../specs");
      it("the reviewer's T6: a missing dev-checkout-shaped path whose re-anchored file is trusted is refused as not existing", async () => {
        const typed = path.join(trusted, "dev", "packages", "daemon", "specs", "rigs", "launch", "kernel", "rig.yaml");
        expect(fs.existsSync(typed)).toBe(false);
        const res = await set({ path: typed, operator: "jim@ops" }, rigId, undefined, mount({ io: PERMISSIVE_IO, extraRoots: [bundledSpecs] }));
        expect(res.status).toBe(409);
        const body = await res.json() as { code: string; message: string };
        expect(body.code).toBe("spec_unreadable");
        expect(body.message).toContain("does not exist as typed");
        nothingRecorded();
      });
      it("a missing release-root path is refused as not existing", async () => {
        fs.mkdirSync(path.join(home, ".agents-release", "rel1", "rigs"), { recursive: true });
        fs.symlinkSync(path.join(home, ".agents-release", "rel1"), path.join(home, ".agents-release", "current"));
        const res = await set({ path: path.join(home, ".agents-release", "current", "rigs", "nope", "rig.yaml"), operator: "jim@ops" });
        expect(res.status).toBe(409);
        const body = await res.json() as { code: string; message: string };
        expect(body.code).toBe("spec_unreadable");
        expect(body.message).toContain("does not exist as typed");
        nothingRecorded();
      });
      it("the judged path is the recorded path, or its realpath, and nothing else (a path that exists)", async () => {
        const real = write("specs-copy/rigs/team/rig.yaml", GOOD);
        fs.mkdirSync(path.join(trusted, "links"));
        const link = path.join(trusted, "links", "rig.yaml");
        fs.symlinkSync(real, link);
        for (const typed of [real, link]) {
          const seen: Set<string> = new Set();
          const spy = <T>(read: (p: string) => T) => (p: string): T => { if (p.endsWith(`${path.sep}rig.yaml`)) seen.add(p); return read(p); };
          const io: PathJudgeIo = { ...PERMISSIVE_IO, lstat: spy((p) => PERMISSIVE_IO.lstat(p)), stat: spy((p) => PERMISSIVE_IO.stat(p)), realpath: spy((p) => PERMISSIVE_IO.realpath(p)) };
          const res = await set({ path: typed, operator: "jim@ops" }, rigId, undefined, mount({ io }));
          expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
          expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBe(typed);
          expect(seen.size).toBeGreaterThan(0);   // the instrument saw the judged file
          expect([...seen].filter((p) => p !== typed && p !== fs.realpathSync(typed))).toEqual([]);
          db.prepare("UPDATE rigs SET spec_source_path = NULL WHERE id = ?").run(rigId);
          db.prepare("DELETE FROM events").run();
        }
      });
    });

    // OF-104. A packaged-install-shaped path (.../@openrig/cli/daemon/specs/...) is always read from the RUNNING install by a
    // launch, so a path in another install would be judged here and then read from a different file. Refused when recording.
    describe("OF-104 a packaged-install-shaped path outside the running install", () => {
      it("is refused with spec_packaged_elsewhere, naming the file a launch would read; nothing is recorded", async () => {
        const typed = write("old/node_modules/@openrig/cli/daemon/specs/rigs/team/rig.yaml", GOOD);
        const res = await set({ path: typed, operator: "jim@ops" });
        expect(res.status).toBe(409);
        const body = await res.json() as { code: string; message: string };
        expect(body.code).toBe("spec_packaged_elsewhere");
        expect(body.message).toContain("other than the running one");
        expect(body.message).toContain(path.join(runningShippedSpecsRoot(), "rigs", "team", "rig.yaml"));
        nothingRecorded();
      });
      it("control: the same spec outside any install-shaped path is recorded", async () => {
        const res = await set({ path: write("specs-copy/rigs/team/rig.yaml", GOOD), operator: "jim@ops" });
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      });
    });

    // OF-103. `show` reports what a launch would do with the recorded value, including a value `rig up` recorded before OF-102.
    describe("OF-103 show judges the recorded value as a launch will", () => {
      it("a recorded source under no trusted root is shown as unavailable, with the launch's reason; one under a root is shown as resolved", async () => {
        const outside = write("outside/rig.yaml", GOOD, root);
        rigRepo.setRigSpecSource(mintRigId(rigId), outside);
        expect(await (await show()).json()).toMatchObject({ ok: true, specSource: outside, resolvedPath: null, unavailable: expect.stringContaining("A launch would refuse this source") as unknown });
        const inside = write("inside/rig.yaml", GOOD);
        rigRepo.setRigSpecSource(mintRigId(rigId), inside);
        expect(await (await show()).json()).toMatchObject({ ok: true, specSource: inside, resolvedPath: inside, unavailable: null });
      });
    });

    // The ownership and protection rules of the existing check, shown with the production judge's own rules switched
    // on (the owner rule and the writable-bits rule) over a file system that presents the bits: group- or
    // other-writable folders and files are refused; the same tree without those bits is accepted.
    describe("the existing protection rules apply", () => {
      const presenting = (bits: { dir?: number; file?: number }): PathJudgeIo => {
        const present = (p: string, st: fs.Stats): fs.Stats => {
          const mode = (st.mode & ~0o022) | (p === trusted ? (bits.dir ?? 0) : p.endsWith("rig.yaml") ? (bits.file ?? 0) : 0);
          return Object.create(st, { mode: { value: mode } }) as fs.Stats;
        };
        return { ...PERMISSIVE_IO, uid: () => process.getuid?.(), lstat: (p) => present(p, fs.lstatSync(p)), stat: (p) => present(p, fs.statSync(p)) };
      };
      it("control: the tree without writable bits is accepted", async () => {
        const res = await set({ path: write("a/rig.yaml", GOOD), operator: "jim@ops" }, rigId, undefined, mount({ io: presenting({}) }));
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      });
      it.each([["the spec's folder is writable by group", { dir: 0o020 }], ["the spec file is writable by others", { file: 0o002 }]] as const)("%s: refused", async (_name, bits) => {
        const res = await set({ path: write("a/rig.yaml", GOOD), operator: "jim@ops" }, rigId, undefined, mount({ io: presenting(bits) }));
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "spec_untrusted" });
        nothingRecorded();
      });
    });
  });

  describe("a project rig is named after its project folder, not its spec", () => {
    const projectSpec = (extra = "project_rig: true\n") => `version: "0.2"\nname: jims-team\n${extra}pods:\n  - id: dev\n    label: dev\n    members:\n      - id: impl\n        agent_ref: "local:agents/impl"\n        profile: default\n        runtime: claude-code\n        cwd: .\n    edges: []\nedges: []\n`;
    const projectRig = (name: string, cwd: string) => {
      const id = rigRepo.createRig(name).id;
      rigRepo.addNode(id, mintLogicalId("dev.impl"), { runtime: "claude-code", agentRef: "local:agents/impl", profile: "default", cwd });
      return id;
    };

    it("a project rig spec repoints a project rig whose seat folder is <project>/.workspaces/<seat>", async () => {
      const id = projectRig("myproj", path.join(root, "myproj", ".workspaces", "dev-impl"));
      const spec = write("p/rig.yaml", projectSpec());
      const res = await set({ path: spec, operator: "jim@ops" }, id);
      expect(res.status).toBe(200);
      expect(rigRepo.getRigSpecSource(id)).toBe(spec);
    });

    it("the same spec is refused for a rig that is not that project's (the seat folder names another project)", async () => {
      const id = projectRig("myproj", path.join(root, "otherproj", ".workspaces", "dev-impl"));
      const res = await set({ path: write("p/rig.yaml", projectSpec()), operator: "jim@ops" }, id);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "spec_mismatch" });
      expect(rigRepo.getRigSpecSource(id)).toBeNull();
    });

    it("a spec that is not a project rig spec is still refused on its name", async () => {
      const id = projectRig("myproj", path.join(root, "myproj", ".workspaces", "dev-impl"));
      const res = await set({ path: write("p/rig.yaml", projectSpec("")), operator: "jim@ops" }, id);
      expect(res.status).toBe(409);
      expect(rigRepo.getRigSpecSource(id)).toBeNull();
    });
  });

  describe("warnings: seats a fresh launch from this spec would refuse", () => {
    it("names absent stored values without putting a placeholder in the value slot", async () => {
      db.prepare("UPDATE nodes SET runtime = NULL, agent_ref = NULL, profile = NULL WHERE rig_id = ? AND logical_id = ?").run(rigId, "dev.impl");
      const before = seatState();
      const spec = write("a/rig.yaml", GOOD);
      const response = await set({ path: spec, operator: "jim@ops" });
      expect(response.status).toBe(200);
      const body = await response.json() as { warnings: string[] };
      expect(body.warnings).toEqual(["dev.impl: the spec declares runtime claude-code (seat: not set), agent_ref local:agents/impl (seat: not set), profile default (seat: not set); a fresh launch of this seat from the spec would be refused."]);
      expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBe(spec);
      expect(seatState()).toBe(before);
    });

    it("a seat whose agent_ref differs is named; the spec is still recorded", async () => {
      const a = write("a/rig.yaml", GOOD.replace('"local:agents/qa"', '"local:agents/qa-v2"'));
      const body = await (await set({ path: a, operator: "jim@ops" })).json() as { ok: boolean; warnings: string[] };
      expect(body.ok).toBe(true);
      expect(body.warnings).toHaveLength(1);
      expect(body.warnings[0]).toContain("dev.qa");
      expect(body.warnings[0]).toContain("agent_ref local:agents/qa-v2 (seat: local:agents/qa)");
      expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBe(a);
    });

    it("a seat whose runtime or profile differs is named with each difference", async () => {
      const a = write("a/rig.yaml", GOOD.replace("runtime: claude-code", "runtime: codex").replace("profile: default", "profile: other"));
      const body = await (await set({ path: a, operator: "jim@ops" })).json() as { warnings: string[] };
      expect(body.warnings.join("\n")).toContain("runtime codex (seat: claude-code)");
      expect(body.warnings.join("\n")).toContain("profile other (seat: default)");
    });
  });

  describe("refusals leave the record and the audit trail untouched", () => {
    const refused = async (res: Response, status: number, code: string) => {
      expect(res.status).toBe(status);
      const body = await res.json() as { ok: boolean; code: string; message: string; mismatches?: string[] };
      expect(body).toMatchObject({ ok: false, code });
      expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBeNull();
      expect(events()).toEqual([]);
      return body;
    };

    it("a path that does not exist", async () => {
      const body = await refused(await set({ path: path.join(root, "nope", "rig.yaml"), operator: "jim@ops" }), 409, "spec_unreadable");
      expect(body.message).toContain("does not exist");
    });

    it("a link that leads nowhere", async () => {
      fs.symlinkSync(path.join(root, "gone"), path.join(root, "dangling.yaml"));
      await refused(await set({ path: path.join(root, "dangling.yaml"), operator: "jim@ops" }), 409, "spec_unreadable");
    });

    it("a file that is not YAML", async () => {
      await refused(await set({ path: write("bad.yaml", "pods: [unclosed\n  - : :"), operator: "jim@ops" }), 409, "spec_invalid");
    });

    it("YAML that is not a rig spec", async () => {
      const body = await refused(await set({ path: write("other.yaml", "hello: world\n"), operator: "jim@ops" }), 409, "spec_invalid");
      expect(body.message).toContain("not a valid rig spec");
    });

    it("a spec for another rig: the name differs", async () => {
      const body = await refused(await set({ path: write("x/rig.yaml", SPEC("other", { dev: ["impl", "qa"] })), operator: "jim@ops" }), 409, "spec_mismatch");
      expect(body.mismatches).toEqual(["the spec is named 'other', this rig is 'team'"]);
    });

    it("a spec that does not declare every live seat: each missing seat is reported", async () => {
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("ops.extra"), { runtime: "claude-code" });
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("ops.more"), { runtime: "claude-code" });
      const body = await refused(await set({ path: write("y/rig.yaml", SPEC("team", { dev: ["impl"] })), operator: "jim@ops" }), 409, "spec_mismatch");
      expect(body.mismatches).toEqual([
        "seat dev.qa is not declared in the spec's pods",
        "seat ops.extra is not declared in the spec's pods",
        "seat ops.more is not declared in the spec's pods",
      ]);
    });

    it("name and seats both wrong: both are reported", async () => {
      const body = await refused(await set({ path: write("z/rig.yaml", SPEC("other", { dev: ["impl"] })), operator: "jim@ops" }), 409, "spec_mismatch");
      expect(body.mismatches).toHaveLength(2);
    });

    it("a relative path (it would depend on the daemon's directory)", async () => {
      write("rel/rig.yaml", GOOD);
      await refused(await set({ path: "rel/rig.yaml", operator: "jim@ops" }), 400, "path_not_absolute");
    });

    it("no operator: the change cannot be audited", async () => {
      await refused(await set({ path: write("a/rig.yaml", GOOD) }), 400, "missing_operator");
    });

    it("an unknown rig", async () => {
      const res = await set({ path: write("a/rig.yaml", GOOD), operator: "jim@ops" }, "no-such-rig");
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ ok: false, code: "rig_not_found" });
    });
  });

  it("control: a spec that declares MORE seats than the rig has is accepted (a seat the rig has not grown yet)", async () => {
    const a = write("a/rig.yaml", SPEC("team", { dev: ["impl", "qa", "extra"], ops: ["lead"] }));
    expect((await set({ path: a, operator: "jim@ops" })).status).toBe(200);
  });

  describe("surge seats (<pod>.<member><N>, N from 2) are declared by their base member", () => {
    const refusedSeats = async (res: Response) => {
      expect(res.status).toBe(409);
      const body = await res.json() as { code: string; mismatches: string[] };
      expect(body.code).toBe("spec_mismatch");
      expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBeNull();
      return body.mismatches;
    };

    it("a surge seat passes set, with no warning when it matches its base member", async () => {
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.impl2"), { runtime: "claude-code", agentRef: "local:agents/impl", profile: "default" });
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.qa10"), { runtime: "claude-code", agentRef: "local:agents/qa", profile: "default" });
      const a = write("a/rig.yaml", GOOD);
      const res = await set({ path: a, operator: "jim@ops" });
      expect(res.status).toBe(200);
      expect((await res.json() as { warnings: string[] }).warnings).toEqual([]);
      expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBe(a);
    });

    it("a non-surge extra seat is still refused, beside an accepted surge seat", async () => {
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.impl2"), { runtime: "claude-code", agentRef: "local:agents/impl", profile: "default" });
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.foo"), { runtime: "claude-code" });
      expect(await refusedSeats(await set({ path: write("a/rig.yaml", GOOD), operator: "jim@ops" })))
        .toEqual(["seat dev.foo is not declared in the spec's pods"]);
    });

    it("impl1 and impl02 are not surge seats", async () => {
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.impl1"), { runtime: "claude-code", agentRef: "local:agents/impl", profile: "default" });
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.impl02"), { runtime: "claude-code", agentRef: "local:agents/impl", profile: "default" });
      expect((await refusedSeats(await set({ path: write("a/rig.yaml", GOOD), operator: "jim@ops" }))).sort()).toEqual([
        "seat dev.impl02 is not declared in the spec's pods",
        "seat dev.impl1 is not declared in the spec's pods",
      ]);
    });

    it("a surge seat's base member must be in its own pod", async () => {
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("ops.impl2"), { runtime: "claude-code", agentRef: "local:agents/impl", profile: "default" });
      expect(await refusedSeats(await set({ path: write("a/rig.yaml", GOOD), operator: "jim@ops" })))
        .toEqual(["seat ops.impl2 is not declared in the spec's pods"]);
    });

    it("a spec member literally named impl2 takes precedence: the seat is compared with it, not with impl", async () => {
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.impl2"), { runtime: "claude-code", agentRef: "local:agents/impl2", profile: "default" });
      const body = await (await set({ path: write("a/rig.yaml", SPEC("team", { dev: ["impl", "impl2", "qa"] })), operator: "jim@ops" })).json() as { ok: boolean; warnings: string[] };
      expect(body.ok).toBe(true);
      expect(body.warnings).toEqual([]);
    });

    it("the drift check compares a surge seat with its base member", async () => {
      rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.impl2"), { runtime: "codex", agentRef: "path:/rel/agents/impl", profile: "other" });
      const body = await (await set({ path: write("a/rig.yaml", GOOD), operator: "jim@ops" })).json() as { ok: boolean; warnings: string[] };
      expect(body.ok).toBe(true);
      expect(body.warnings).toHaveLength(1);
      expect(body.warnings[0]).toMatch(/^dev\.impl2: /);
      expect(body.warnings[0]).toContain("runtime claude-code (seat: codex)");
      expect(body.warnings[0]).toContain("agent_ref local:agents/impl (seat: path:/rel/agents/impl)");
      expect(body.warnings[0]).toContain("profile default (seat: other)");
    });
  });

  describe("show", () => {
    it("a rig that records nothing says so", async () => {
      expect(await (await show()).json()).toEqual({ ok: true, rigId, rigName: "team", specSource: null, resolvedPath: null, unavailable: null, hostOverlay: null });
    });

    it("a recorded source that no longer exists is reported unusable, with the recorded spelling kept", async () => {
      const a = write("a/rig.yaml", GOOD);
      await set({ path: a, operator: "jim@ops" });
      fs.rmSync(a);
      const body = await (await show()).json() as Record<string, unknown>;
      expect(body).toMatchObject({ specSource: a, resolvedPath: null });
      expect(String(body["unavailable"])).toContain("does not exist");
    });

    it("an unknown rig is 404", async () => {
      expect((await show("no-such-rig")).status).toBe(404);
    });
  });

  // workspaces-ah4: the spec source is read through the guarded reader with SPEC_FILE_KIND, as the spec library reads specs. A FIFO
  // (which a plain read would block on), a file over SPEC_FILE_MAX_BYTES and a file with more than one hard link are refused with the
  // guard's reason, and nothing is recorded. Census of the live spec trees on Sparky before landing: nothing a spec source points at is
  // refused (reported to the CoS 2026-11-19).
  describe("workspaces-ah4: the spec source is read through the guarded reader", () => {
    const nothingRecorded = () => { expect(rigRepo.getRigSpecSource(mintRigId(rigId))).toBeNull(); expect(events()).toEqual([]); };
    const refused = async (file: string) => {
      const res = await set({ path: file, operator: "jim@ops" });
      const body = await res.json() as { code?: string; message?: string };
      return { status: res.status, body };
    };

    // A FIFO and a hard link were already refused by the judge before ah4 (its trust rule, spec_untrusted), so these two rows pass at the
    // base too; they stay to show the route's answer. The guarded read covers both where the judge cannot: between its check and the read
    // (the adapter rows below).
    it("a FIFO where the spec should be is refused as not a regular file (the judge, before any read)", async () => {
      const fifo = path.join(trusted, "fifo", "rig.yaml");
      fs.mkdirSync(path.dirname(fifo), { recursive: true });
      expect(spawnSync("mkfifo", [fifo]).status, "premise: mkfifo made the FIFO").toBe(0);
      expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
      const { status, body } = await refused(fifo);
      expect(status).toBe(409);
      expect(body.code).toBe("spec_untrusted");
      expect(body.message).toContain("is not a regular file");
      nothingRecorded();
    }, 10_000);

    it("a spec over the spec-file size limit is refused, naming the limit", async () => {
      const big = write("big/rig.yaml", GOOD + "# " + "x".repeat(SPEC_FILE_MAX_BYTES) + "\n");
      expect(fs.statSync(big).size, "premise: over the limit").toBeGreaterThan(SPEC_FILE_MAX_BYTES);
      const { status, body } = await refused(big);
      expect(status).toBe(409);
      expect(body.code).toBe("spec_unreadable");
      expect(body.message).toContain(`over the ${String(SPEC_FILE_MAX_BYTES)}-byte limit`);
      nothingRecorded();
    });

    it("a spec with a second hard link is refused, naming the link count", async () => {
      const a = write("linked/rig.yaml", GOOD);
      fs.linkSync(a, path.join(trusted, "linked", "alias.yaml"));
      expect(fs.statSync(a).nlink, "premise: two hard links").toBe(2);
      const { status, body } = await refused(a);
      expect(status).toBe(409);
      expect(body.message).toMatch(/2 hard links|hard link/);
      nothingRecorded();
    });

    /** One adapterRead at the load ceiling: its start (20 s) and its read (3 s) bounds, each stretched by MAX_LOAD_SCALE, and 8 s for the rest of the test. */
    const ADAPTER_READ_TEST_MS = (20_000 + 3_000) * MAX_LOAD_SCALE + 8_000;

    /**
     * nodeSpecSourceFiles.readText(file) in a child process (a blocking read must not hang this worker); its outcome as text.
     * workspaces-oa25: the child's start (tsx and the import) and its read are judged apart. A fixed 8 s bound over both ended a child that was only slow to
     * start ("TIMED OUT (SIGTERM)" at load 47), so the child says STARTED once the import is done, the start waits on that with a load-scaled bound, and only
     * the read after it carries the hang bound ("a plain read blocks on a FIFO" is what that bound is for).
     */
    const adapterRead = async (file: string): Promise<string> => {
      const adapter = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src/adapters/node-guarded-file-reader.ts");
      const code = `const m = await import(${JSON.stringify(adapter)});
console.log(${JSON.stringify(STARTED_MARKER)});
try { const t = m.nodeSpecSourceFiles.readText(${JSON.stringify(file)}); console.log("READ " + t.length); }
catch (e) { console.log("REFUSED " + e.code + " " + e.message); }`;
      const run = await runStartedChild({
        command: process.execPath, args: ["--import", "tsx", "--input-type=module", "-e", code],
        cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), ".."), startBaseMs: 20_000, workBaseMs: 3_000, what: `the adapter read of ${file}`,
      });
      return run.hung ? "TIMED OUT (SIGKILL)" : run.stdout.trim().split("\n").pop() ?? "";
    };

    it("the adapter: a FIFO is refused at once, never read (a plain read blocks on it)", async () => {
      const fifo = path.join(root, "adapter-fifo");
      expect(spawnSync("mkfifo", [fifo]).status, "premise: mkfifo made the FIFO").toBe(0);
      const out = await adapterRead(fifo);
      expect(out).toMatch(/^REFUSED spec_refused /);
      expect(out).toContain("is not a regular file");
    }, ADAPTER_READ_TEST_MS);

    it("the adapter: a file with a second hard link is refused, naming the count", async () => {
      const a = write("adapter-linked/rig.yaml", GOOD);
      fs.linkSync(a, path.join(trusted, "adapter-linked", "alias.yaml"));
      expect(await adapterRead(a)).toMatch(/^REFUSED spec_refused .*has 2 hard links/);
    }, ADAPTER_READ_TEST_MS);

    it("the adapter: a file over the size limit is refused, naming the limit; a missing file stays ENOENT; a good spec is read", async () => {
      const big = write("adapter-big/rig.yaml", GOOD + "# " + "x".repeat(SPEC_FILE_MAX_BYTES) + "\n");
      expect(await adapterRead(big)).toMatch(new RegExp(`^REFUSED spec_refused .*over the ${String(SPEC_FILE_MAX_BYTES)}-byte limit`));
      expect(await adapterRead(path.join(root, "absent.yaml"))).toMatch(/^REFUSED ENOENT /);
      expect(await adapterRead(write("adapter-good/rig.yaml", GOOD))).toBe(`READ ${String(GOOD.length)}`);
    }, 3 * ADAPTER_READ_TEST_MS);

    it("show reports a recorded source that has since become oversize as unavailable, with the guard's reason", async () => {
      const a = write("grows/rig.yaml", GOOD);
      expect((await set({ path: a, operator: "jim@ops" })).status).toBe(200);
      fs.writeFileSync(a, GOOD + "# " + "x".repeat(SPEC_FILE_MAX_BYTES) + "\n");
      const body = await (await show()).json() as Record<string, unknown>;
      expect(body["specSource"]).toBe(a);
      expect(String(body["unavailable"])).toContain(`over the ${String(SPEC_FILE_MAX_BYTES)}-byte limit`);
    });
  });
});
