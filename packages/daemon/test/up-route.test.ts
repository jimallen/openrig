import { requirePresent } from "./helpers/require-present.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { instantOf } from "../src/domain/time-values.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type Database from "better-sqlite3";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import type { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { buildAttentionResponse } from "../src/routes/up.js";
import { setOffCommands, rigWords, closesCleanly } from "./helpers/shell-argv.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId, type RigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
interface UpRouteNode {
  status?: string;
  logicalId: string;
  intendedAction?: string;
  reason?: string;
  reattach?: unknown;
  wouldRefuse?: string;
  occupantSessionId?: string;
}

interface UpRouteBody {
  status?: string;
  code?: string;
  error: string;
  rigId: RigId;
  rigResult?: string;
  snapshotKind?: string;
  snapshotId?: string;
  snapshot?: unknown;
  wouldCaptureCurrentState?: boolean;
  mode?: string;
  mutated?: boolean;
  warnings: string[];
  errors: string[];
  nodes: UpRouteNode[];
  blockers: { path?: string }[];
  archivedRigIds?: string[];
}

interface Attention409Body {
  status: string;
  rigId: string;
  error: { fact: string; consequence: string; action: string };
  attentionNodes: { logicalId: string }[];
  stages: { stage: string; detail: { paneTails?: unknown } }[];
}

const jsonBody = async <T = UpRouteBody>(res: Response): Promise<T> => (await res.json()) as T;

const VALID_SPEC = `
schema_version: 1
name: r99
version: "1.0"
nodes:
  - id: dev
    runtime: claude-code
edges: []
`.trim();

function insertStartupContextRow(db: Database.Database, nodeId: string) {
  db.prepare(
    "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
  ).run(nodeId, "[]", "[]", "[]", "claude-code");
}

describe("Up API route", () => {
  let db: Database.Database;
  let app: ReturnType<typeof createTestApp>["app"];
  let tmpDir: string;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let snapshotCapture: SnapshotCapture;
  let snapshotRepo: ReturnType<typeof createTestApp>["snapshotRepo"];
  let restoreOrchestrator: RestoreOrchestrator;
  let tmuxAdapter: ReturnType<typeof createTestApp>["tmuxAdapter"];

  beforeEach(() => {
    db = createFullTestDb();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "up-route-"));
    // Create test app with real UpCommandRouter fsOps pointing to tmpDir
    const setup = createTestApp(db);
    app = setup.app;
    rigRepo = setup.rigRepo;
    sessionRegistry = setup.sessionRegistry;
    snapshotCapture = setup.snapshotCapture;
    snapshotRepo = setup.snapshotRepo;
    restoreOrchestrator = setup.restoreOrchestrator;
    tmuxAdapter = setup.tmuxAdapter;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // T5: Missing sourceRef -> 400
  it("POST /api/up with missing sourceRef returns 400", async () => {
    const res = await app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  // T2: Unknown source -> 400
  it.each(["existing rig", "bundle"] as const)("refuses configuration on %s with the existing wire response", async (kind) => {
    const sourceRef = kind === "existing rig" ? "existing-rig" : path.join(tmpDir, "team.rigbundle");
    if (kind === "bundle") fs.writeFileSync(sourceRef, "bundle");
    const disk = createTestApp(db, { upRouterFsOps: {
      exists: (p: string) => fs.existsSync(p),
      readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      readHead: (p: string, n: number) => fs.readFileSync(p).subarray(0, n),
    } });
    const res = await disk.app.request("/api/up", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef, configuration: { preset: "custom" } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      ok: false,
      code: "configuration_not_applicable",
      error: kind === "existing rig"
        ? "--preset/--seat/--runtime only apply when launching a spec, not when restoring an existing rig."
        : "A .rigbundle archive is already built for one configuration; rebuild it with 'rig bundle create --preset/--seat' or pass the source rig spec.",
    });
  });

  it("POST /api/up with nonexistent source returns 400", async () => {
    const res = await app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: "/nonexistent/file.yaml" }),
    });
    expect(res.status).toBe(400);
    const body = await jsonBody(res);
    expect(body.error).toContain("not found");
  });

  it("does not let an archived namesake make a live rig name ambiguous", async () => {
    const archived = rigRepo.createRig("restore-name");
    rigRepo.archiveRig(archived.id);
    rigRepo.createRig("restore-name");

    const res = await app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: "restore-name" }),
    });

    expect(res.status).toBe(404);
    const body = await jsonBody(res);
    expect(body.code).toBe("no_snapshot");
    // OF-288: the start-fresh command is set off.
    expect(setOffCommands(body.error)).toEqual(["rig up <spec-path>"]);
    expect(closesCleanly(body.error, requirePresent(setOffCommands(body.error)[0]))).toBe(true);
  });

  // OF-150: this row once pinned the opposite (#513 kept the old fallback to an archived rig). The CLI has refused an
  // archived-only name since OPR.0.3.3.19 AC-7, but rig up --host and the MCP tool post here directly, so the daemon refuses too.
  it("refuses the sole archived rig by name when no active rig has that name, with the unarchive command, and restores nothing", async () => {
    const rig = rigRepo.createRig("archived-restore");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@archived-restore"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "tok-archived", "relaunch_fresh", session.id);
    forceSessionStatus(sessionRegistry, session.id, "running");
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    rigRepo.archiveRig(rig.id);

    const res = await app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: "archived-restore" }),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { code: string; error: string; archivedRigIds: string[] };
    expect(body).toMatchObject({ code: "rig_archived", archivedRigIds: [rig.id] });
    // workspaces-43k2.19 (N1/N2): a name only archived rigs carry is refused in the rule's one text, and the route adds its next step
    expect(body.error).toBe(`Rig ${rig.id} ("archived-restore") is archived, and an archived rig runs nothing. Bring it back first with 'rig unarchive ${rig.id}'. Then run 'rig up ${rig.id} --existing'.`);
    // OF-287 nits: each command is set off, so pasted alone it is its own words, with the comma and full stop outside it
    expect(setOffCommands(body.error).map(rigWords)).toEqual([["unarchive", rig.id], ["up", rig.id, "--existing"]]);
    for (const c of setOffCommands(body.error)) expect(closesCleanly(body.error, c)).toBe(true);
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(session.id)).toEqual({ status: "exited" });
    expect(rigRepo.findRigById(rig.id)?.archived).toBe(true);
  });

  it("refuses a name two archived rigs share, listing both ids (OF-150)", async () => {
    const a = rigRepo.createRig("archived-pair");
    const b = rigRepo.createRig("archived-pair");
    rigRepo.archiveRig(a.id);
    rigRepo.archiveRig(b.id);

    const res = await app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: "archived-pair" }),
    });

    expect(res.status).toBe(409);
    const body = await res.json() as { code: string; error: string; archivedRigIds: string[] };
    expect(body.code).toBe("rig_archived");
    expect([...body.archivedRigIds].sort()).toEqual([a.id, b.id].sort());
    expect(body.error).toContain(a.id);
    expect(body.error).toContain(b.id);
    // placeholders are not pasteable as they are, but are still set off whole, with the full stop outside
    expect(body.error).toBe(`Rigs named "archived-pair" are all archived (${body.archivedRigIds.join(", ")}), and an archived rig runs nothing. Bring back the one you want first with 'rig unarchive <rig-id>'. Then run 'rig up <rig-id> --existing'.`);
  });

  it("keeps two active rigs with the same name ambiguous", async () => {
    rigRepo.createRig("ambiguous-restore");
    rigRepo.createRig("ambiguous-restore");

    const res = await app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: "ambiguous-restore" }),
    });

    expect(res.status).toBe(409);
    const ambiguous = await jsonBody(res);
    expect(ambiguous.code).toBe("ambiguous_name");
    expect(ambiguous.error).toContain("by its id: 'rig up <rig-id> --existing'.");
  });

  // T6: Startup wiring
  it("createDaemon wires /api/up route", async () => {
    db.close();
    const { createDaemon } = await import("../src/startup.js");
    const { app: daemonApp, db: daemonDb } = await createDaemon({ dbPath: ":memory:" });
    try {
      const res = await daemonApp.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(400); // Proves route is mounted
    } finally {
      daemonDb.close();
    }
  });

  // OF-135: `rig up --existing <ref>` takes a rig id as well as a name. An exact id comes first, archived included (ids
  // are unique), then a name — the precedence of `rig down` / `rig add` (cli/src/rig-handle.ts). Names behave as before.
  describe("a rig id as the source (OF-135)", () => {
    function stoppedRig(name: string) {
      const rig = rigRepo.createRig(name);
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName(`worker@${name}`));
      db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run("relaunch_fresh", session.id);
      forceSessionStatus(sessionRegistry, session.id, "running");
      const snapshot = snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      forceSessionStatus(sessionRegistry, session.id, "exited");
      return { ...rig, snapshotId: snapshot.id };
    }
    const up = (sourceRef: string) => app.request("/api/up", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRef }),
    });

    it("restores the one rig an id names when two rigs share its name, and reports the rig's name", async () => {
      stoppedRig("shared-name");
      const second = stoppedRig("shared-name");
      const ambiguous = await up("shared-name"); // the name stays ambiguous, and says how to name one rig
      expect(ambiguous.status).toBe(409);
      const refusal = await jsonBody(ambiguous);
      expect(refusal.code).toBe("ambiguous_name");
      expect(refusal.error).toContain("rig up <rig-id> --existing");
      expect(refusal.error).not.toContain("rig restore --rig");
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

      const res = await up(second.id);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "restored", rigId: second.id, rigName: "shared-name", rigHandle: second.id });
      expect(restoreSpy.mock.calls.map((call) => call[0])).toEqual([second.snapshotId]); // that rig's snapshot
    });

    it("an id wins over a rig whose NAME is that id", async () => {
      const real = stoppedRig("real-rig");
      stoppedRig(real.id); // a rig named like the first rig's id
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

      const res = await up(real.id);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ rigId: real.id, rigName: "real-rig" });
      expect(restoreSpy.mock.calls.map((call) => call[0])).toEqual([real.snapshotId]);
    });

    it("a name shaped like an id that is no rig's id is still a name", async () => {
      const named = stoppedRig("01ZZZZZZZZZZZZZZZZZZZZZZZZ");
      const res = await up("01ZZZZZZZZZZZZZZZZZZZZZZZZ");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ rigId: named.id, rigHandle: "01ZZZZZZZZZZZZZZZZZZZZZZZZ" }); // a unique name
    });

    it("an archived rig's id is refused with the unarchive command, and nothing is restored", async () => {
      const rig = stoppedRig("archived-by-id");
      rigRepo.archiveRig(rig.id);
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

      const res = await up(rig.id);

      expect(res.status).toBe(409);
      const body = await jsonBody(res);
      expect(body.code).toBe("rig_archived");
      expect(body.error).toMatch(new RegExp(`^Rig ${rig.id} \\(".*"\\) is archived, and an archived rig runs nothing\\. `));
      expect(body.error.endsWith(`Bring it back first with 'rig unarchive ${rig.id}'. Then run 'rig up ${rig.id} --existing'.`)).toBe(true);
      expect(setOffCommands(body.error).map(rigWords)).toEqual([["unarchive", rig.id], ["up", rig.id, "--existing"]]);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it("an id no rig has is not found, as an unknown name is", async () => {
      const res = await up("01AAAAAAAAAAAAAAAAAAAAAAAA");
      expect(res.status).toBe(404);
      expect((await jsonBody(res)).code).toBe("rig_not_found");
    });
  });

  it("POST /api/up restoring an existing rig name includes rigResult", async () => {
    const rig = rigRepo.createRig("restore-me");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@restore-me"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "tok-restore", "relaunch_fresh", session.id);
    forceSessionStatus(sessionRegistry, session.id, "running");
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    forceSessionStatus(sessionRegistry, session.id, "exited");

    const res = await app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: "restore-me" }),
    });

    expect(res.status).toBe(200);
    const body = await jsonBody(res);
    expect(body.status).toBe("restored");
    expect(body.rigResult).toBe("partially_restored");
    expect(requirePresent(body.nodes[0]).status).toBe("fresh-primed");
  });

  // OF-32 stage 3: `rig up <rig> --existing --startup-from stored` reaches the restore as its startupFrom.
  it.each([["stored", "stored"], ["spec", "spec"], [undefined, undefined]] as const)("POST /api/up forwards startupFrom %s to the restore", async (sent, received) => {
    const rig = rigRepo.createRig(`startup-from-${sent ?? "none"}`);
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(`worker@${rig.name}`));
    db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run("relaunch_fresh", session.id);
    forceSessionStatus(sessionRegistry, session.id, "running");
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

    const res = await app.request("/api/up", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: rig.name, ...(sent ? { startupFrom: sent } : {}) }),
    });

    expect(res.status).toBe(200);
    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect((requirePresent(restoreSpy.mock.calls[0])[1] as { startupFrom?: string }).startupFrom).toBe(received);
  });

  it.each([
    ["an unknown value", { startupFrom: "release" }, "must be one of"],
    ["a new rig from a spec", { startupFrom: "stored" }, "applies only when rig up restores an existing rig"],
  ] as const)("POST /api/up refuses startupFrom for %s", async (_label, body, text) => {
    const spec = path.join(tmpDir, "rig.yaml");
    fs.writeFileSync(spec, VALID_SPEC);
    // A router that sees the real file, so the spec is classified as a new rig (not a rig name).
    const disk = createTestApp(db, { upRouterFsOps: {
      exists: (p: string) => fs.existsSync(p),
      readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      readHead: (p: string, n: number) => fs.readFileSync(p).subarray(0, n),
    } });
    const restoreSpy = vi.spyOn(disk.restoreOrchestrator, "restore");
    const boot = vi.spyOn(disk.bootstrapOrchestrator, "bootstrap");
    const res = await disk.app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRef: spec, ...body }) });
    expect(res.status).toBe(400);
    const json = await jsonBody(res);
    expect(json).toMatchObject({ code: "invalid_startup_from", error: expect.stringContaining(text) as unknown });
    // OF-288: a command the refusal names is set off.
    for (const command of setOffCommands(json.error)) expect(closesCleanly(json.error, command)).toBe(true);
    if (body.startupFrom === "stored") expect(setOffCommands(json.error)).toEqual(["rig up <rig-name> --existing"]);
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(boot).not.toHaveBeenCalled();
  });

  it.each(["cli", "explorer"])("%s up selects the pre-down snapshot for plan and apply after a fresh occupant stops", async (entryPoint) => {
    const rig = rigRepo.createRig("fresh-down-up");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@fresh-down-up"), "fresh");
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "claude_name", "fresh-native-session", "hook");
    db.prepare("INSERT INTO events (rig_id, type, payload) VALUES (?, 'seat.fresh_launched', ?)").run(rig.id, JSON.stringify({
      nodeId: node.id, sessionId: session.id, newGeneration: requirePresent(sessionRegistry.currentOccupantTenure(node.id)).generationUuid,
    }));
    const down = await app.request("/api/down", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rigId: rig.id, force: true }),
    });
    expect(down.status).toBe(200);
    const { snapshotId, errors } = await jsonBody(down);
    expect(errors).toEqual([]);
    expect(requirePresent(sessionRegistry.getSessionsForRig(rig.id)[0]).status).toBe("exited");
    const beforePlan = db.prepare("SELECT total_changes() AS count").get();
    const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");
    const up = (plan: boolean) => app.request(entryPoint === "cli" ? "/api/up" : `/api/rigs/${rig.id}/up`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRef: rig.name, plan }),
    });

    const plan = await up(true);
    expect(plan.status).toBe(200);
    expect(await plan.json()).toMatchObject({
      snapshot: { id: snapshotId }, wouldCaptureCurrentState: false,
      nodes: [{ occupantSessionId: session.id, intendedAction: "resume-original" }],
    });
    expect(restoreSpy).not.toHaveBeenCalled();
    expect(db.prepare("SELECT total_changes() AS count").get()).toEqual(beforePlan);

    const restored = await up(false);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ status: "restored", snapshotKind: "auto-pre-down" });
    expect(restoreSpy).toHaveBeenCalledWith(snapshotId, expect.any(Object));
    expect(Reflect.get(tmuxAdapter, "sendText")).toHaveBeenCalledWith("r00-fresh-down-up-worker", expect.stringContaining("--resume 'fresh-native-session'"));
  });

  it.each([[false, true, true], [true, undefined, true], [true, false, false], [false, undefined, false]] as const)("non-interruptive stored %s / option %s restores as %s; plan does not write", async (stored, option, expected) => {
    const rig = rigRepo.createRig("saved-choice");
    rigRepo.setRigNonInterruptive(rig.id, stored);
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("worker@saved-choice"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "retained", "relaunch_fresh", session.id);
    forceSessionStatus(sessionRegistry, session.id, "running");
    snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    const request = (plan: boolean) => app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRef: "saved-choice", nonInterruptive: option, plan }) });
    expect((await request(true)).status).toBe(200);
    expect(rigRepo.getRigNonInterruptive(rig.id)).toBe(stored);
    const response = await request(false);
    expect(response.status).toBe(200);
    expect(rigRepo.getRigNonInterruptive(rig.id)).toBe(expected);
    if (expected) expect((await jsonBody(response)).warnings.join(" ")).toContain("saved for this rig");
  });

  it("POST /api/up restoring an existing rig name returns validation blockers", async () => {
    const rig = rigRepo.createRig("restore-blocked");
    const fixtureNode = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
    const session = sessionRegistry.registerSession(fixtureNode.id, mintSessionName("worker@restore-blocked"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "tok-blocked", "relaunch_fresh", session.id);
    forceSessionStatus(sessionRegistry, session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    const data = JSON.parse(JSON.stringify(snap.data)) as { nodes: { id: string }[]; nodeStartupContext: Record<string, unknown> };
    const node = requirePresent(data.nodes[0]);
    const missingPath = `/tmp/openrig-slice7-up-missing-${String(Date.now())}.md`;
    data.nodeStartupContext[node.id] = {
      projectionEntries: [],
      resolvedStartupFiles: [{
        path: "startup.md",
        absolutePath: missingPath,
        ownerRoot: "/tmp",
        deliveryHint: "guidance_merge",
        required: true,
        appliesOn: ["restore"],
      }],
      startupActions: [],
      runtime: "claude-code",
    };
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);

    const res = await app.request("/api/up", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: "restore-blocked", nonInterruptive: true }),
    });

    expect(res.status).toBe(409);
    const body = await jsonBody(res);
    expect(body.status).toBe("not_attempted");
    expect(body.code).toBe("pre_restore_validation_failed");
    expect(body.rigResult).toBe("not_attempted");
    expect(requirePresent(body.blockers[0]).path).toBe(missingPath);
    expect(rigRepo.getRigNonInterruptive(rig.id)).toBe(false);
  });

  // L3b: rig-name path falls back to manual snapshot when no auto-pre-down exists.
  // Both routes preserve auto-pre-down preference and echo `snapshotKind`.
  describe("L3b snapshot-selection fallback", () => {
    it("auto-pre-down preferred when present; response echoes snapshotKind=auto-pre-down", async () => {
      const rig = rigRepo.createRig("auto-pref");
      rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
      // Capture manual first, then auto-pre-down. Auto-pre-down must win.
      snapshotCapture.captureSnapshot(rig.id, "manual");
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "auto-pref" }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.status).toBe("restored");
      expect(body.snapshotKind).toBe("auto-pre-down");
    });

    it("falls back to manual snapshot when no auto-pre-down exists; response echoes snapshotKind=manual", async () => {
      const rig = rigRepo.createRig("manual-only");
      rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
      snapshotCapture.captureSnapshot(rig.id, "manual");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "manual-only" }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.status).toBe("restored");
      expect(body.snapshotKind).toBe("manual");
    });

    it("returns 404 with updated 'no restore-usable snapshot' message when no usable snapshot exists", async () => {
      const rig = rigRepo.createRig("no-snap");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "no-snap" }),
      });

      expect(res.status).toBe(404);
      const body = await jsonBody(res);
      expect(body.code).toBe("no_snapshot");
      expect(body.error).toContain("restore-usable");
      // Old message specifically said "auto-pre-down" — must NOT anymore.
      expect(body.error).not.toContain("auto-pre-down snapshot");
      expect(body).toEqual({
        error: "Rig exists but has no restore-usable snapshot and current DB state is insufficient for rehydrate. Start fresh with 'rig up <spec-path>'.",
        code: "no_snapshot",
        blockers: ["rig has no nodes to rehydrate"],
      });
      const plan = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "no-snap", plan: true }),
      });
      expect(plan.status).toBe(404);
      expect(await jsonBody(plan)).toEqual(body);
      for (const planning of [false, true]) {
        const explorer = await app.request(`/api/rigs/${rig.id}/up`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ plan: planning }),
        });
        expect(explorer.status).toBe(404);
        expect(await jsonBody(explorer)).toEqual({
          ...body,
          error: `Rig "no-snap" exists but has no restore-usable snapshot and current DB state is insufficient for rehydrate. Start fresh with 'rig up <spec-path>'.`,
        });
      }
    });

    it.each(["cli", "explorer"])("%s refuses a foreign-rig snapshot before plan, capture or restore", async (entryPoint) => {
      const rig = rigRepo.createRig("requested-rig");
      const other = rigRepo.createRig("other-rig");
      snapshotCapture.captureSnapshot(other.id, "auto-periodic");
      const foreign = snapshotRepo.selectRestoreUsable(other.id);
      if (!foreign.ok) throw new Error("fixture snapshot missing");
      vi.spyOn(snapshotRepo, "selectRestoreUsable").mockReturnValue(foreign);
      const capture = vi.spyOn(snapshotCapture, "captureSnapshot");
      const restore = vi.spyOn(restoreOrchestrator, "restore");
      for (const planning of [false, true]) {
        const url = entryPoint === "cli" ? "/api/up" : `/api/rigs/${rig.id}/up`;
        const response = await app.request(url, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourceRef: rig.name, plan: planning }) });
        expect(response.status).toBe(404);
        expect(await jsonBody(response)).toEqual({ code: "snapshot_wrong_rig", error: `Snapshot ${foreign.snapshot.id} belongs to rig ${other.id}, not ${rig.id}` });
      }
      const current = rigRepo.getRig(rig.id);
      if (!current) throw new Error("fixture rig disappeared");
      const direct = await restoreOrchestrator.restoreRehydrating(current);
      expect(direct).toMatchObject({ kind: "wrong_rig" });
      expect(capture).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
    });

    it("captures auto-rehydrate snapshot from durable current state when no usable snapshot exists", async () => {
      const rig = rigRepo.createRig("current-state-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@current-state-rig"));
      forceSessionStatus(sessionRegistry, session.id, "stopped");
      forceStartupStatus(sessionRegistry, session.id, "failed");
      insertStartupContextRow(db, node.id);

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "current-state-rig" }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.status).toBe("restored");
      expect(body.snapshotKind).toBe("auto-rehydrate");
      expect(body.warnings).toContain("No restore-usable snapshot existed; captured current DB state as auto-rehydrate snapshot for reboot recovery.");
    });

    it("the restore service selects without writing and captures current state only on execution", async () => {
      const rig = rigRepo.createRig("direct-rehydrate-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@direct-rehydrate-rig"));
      forceSessionStatus(sessionRegistry, session.id, "stopped");
      forceStartupStatus(sessionRegistry, session.id, "failed");
      insertStartupContextRow(db, node.id);
      const before = snapshotRepo.listSnapshots(rig.id).length;
      const current = rigRepo.getRig(rig.id);
      if (!current) throw new Error("fixture rig disappeared");
      const source = restoreOrchestrator.selectRehydrateSource(current);
      expect(source.kind).toBe("current");
      expect(snapshotRepo.listSnapshots(rig.id)).toHaveLength(before);
      if (source.kind !== "current") throw new Error("expected current-state rehydrate");
      const fixedNow = Date.parse("2099-01-02T03:04:05.000Z");
      const clock = vi.spyOn(systemClock, "now").mockReturnValue(instantOf(new Date(fixedNow)));
      const outcome = await restoreOrchestrator.restoreRehydrating(current).finally(() => { clock.mockRestore(); });
      expect(outcome.kind).toBe("restored");
      if (outcome.kind !== "restored") throw new Error("restore was refused");
      expect(outcome.snapshot.kind).toBe("auto-rehydrate");
      expect(outcome.snapshotSelection.ageMs).toBe(fixedNow - Date.parse(outcome.snapshot.createdAt.replace(" ", "T") + "Z"));
      expect(outcome.capturedCurrentState).toBe(true);
      expect(outcome.result.ok).toBe(true);
      expect(snapshotRepo.listSnapshots(rig.id).length).toBeGreaterThan(before);
    });

    it.each(["cli", "explorer"])("%s plans from the detached current occupant when an older restore snapshot names a prior occupant", async (entryPoint) => {
      const rig = rigRepo.createRig("stale-occupant-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
      insertStartupContextRow(db, node.id);

      const prior = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@stale-occupant-rig"));
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?")
        .run("claude_id", "11111111-1111-4111-8111-111111111111", "running", prior.id);
      snapshotCapture.captureSnapshot(rig.id, "auto-periodic");

      sessionRegistry.markSuperseded(prior.id);
      const current = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@stale-occupant-rig"));
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?")
        .run("claude_id", "22222222-2222-4222-8222-222222222222", "detached", current.id);

      const res = await app.request(entryPoint === "cli" ? "/api/up" : `/api/rigs/${rig.id}/up`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "stale-occupant-rig", plan: true }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.snapshot).toBeNull();
      expect(body.wouldCaptureCurrentState).toBe(true);
      expect(body.nodes).toEqual([
        expect.objectContaining({
          logicalId: "dev.impl",
          intendedAction: "resume-original",
        }),
      ]);
    });

    it("plans from current state when the same occupant row has a newer native resume identity", async () => {
      const rig = rigRepo.createRig("stale-native-identity-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
      insertStartupContextRow(db, node.id);

      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@stale-native-identity-rig"));
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?")
        .run("claude_id", "11111111-1111-4111-8111-111111111111", "running", session.id);
      snapshotCapture.captureSnapshot(rig.id, "auto-periodic");

      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?")
        .run("claude_id", "22222222-2222-4222-8222-222222222222", "detached", session.id);

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "stale-native-identity-rig", plan: true }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.snapshot).toBeNull();
      expect(body.wouldCaptureCurrentState).toBe(true);
      expect(body.nodes).toEqual([
        expect.objectContaining({
          logicalId: "dev.impl",
          intendedAction: "resume-original",
        }),
      ]);
    });
  });

  // OPR.0.3.4.9 — Option Y: auto-periodic co-equal with auto-pre-down in restore selection.
  describe("OPR.0.3.4.9 Option Y restore selection via /api/up", () => {
    it("stale auto-pre-down + newer auto-periodic -> restores from auto-periodic", async () => {
      const rig = rigRepo.createRig("option-y-rig");
      rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      // Wait a tick so created_at differs
      await new Promise((r) => setTimeout(r, 10));
      snapshotCapture.captureSnapshot(rig.id, "auto-periodic");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "option-y-rig" }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.status).toBe("restored");
      expect(body.snapshotKind).toBe("auto-periodic");
    });

    it("fresher auto-pre-down + older auto-periodic -> restores from auto-pre-down", async () => {
      const rig = rigRepo.createRig("option-y-rig2");
      rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
      snapshotCapture.captureSnapshot(rig.id, "auto-periodic");
      await new Promise((r) => setTimeout(r, 10));
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "option-y-rig2" }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.snapshotKind).toBe("auto-pre-down");
    });
  });

  // OPR.0.3.4.4 — `--plan` must be READ-ONLY on the rig_name restore path.
  // The rig_name branch early-returned BEFORE the bootstrap plan gate, so
  // `rig up --existing <rig> --plan` mutated (recreated sessions, flipped
  // detached->running). These tests pin the daemon-level gate.
  describe("OPR.0.3.4.4 --plan read-only restore gate (rig_name path)", () => {
    function snapshotOf(db_: Database.Database, table: string): unknown[] {
      return db_.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
    }

    // OF-163 / hc-w7: adoption is gone, so a seat whose row is origin=claimed and detached is planned like any other
    // detached seat: no reattach forecast, no adopted-session refusal, whether or not it is listed --fresh.
    it.each([[undefined], [["worker"]]] as const)("plan:true with freshLogicalIds %s plans a claimed-origin detached seat without a reattach", async (fresh) => {
      const rig = rigRepo.createRig("plan-adopted-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName("worker@plan-adopted-rig"));
      db.prepare("UPDATE sessions SET origin = 'claimed', status = 'running' WHERE id = ?").run(sess.id);
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "worker@plan-adopted-rig", tmuxPane: "%3" });
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      forceSessionStatus(sessionRegistry, sess.id, "detached");
      // The session is live and carries the seat's marker: the plan used to read that as a reattach. It must not now.
      Object.assign(tmuxAdapter, { hasSession: () => Promise.resolve(true), readSessionOption: () => Promise.resolve({ ok: true as const, value: node.id }) });

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "plan-adopted-rig", plan: true, ...(fresh ? { freshLogicalIds: fresh } : {}) }),
      });

      expect(res.status).toBe(200);
      const seat = requirePresent((await jsonBody(res)).nodes[0]);
      expect(seat.reattach).toBeUndefined();
      expect(seat.wouldRefuse ?? "").not.toContain("adopted");
      expect(seat.reason ?? "").not.toContain("adopted");
    });

    it("plan:true returns a read-only preview: restore() NOT called, zero session/snapshot mutation", async () => {
      const rig = rigRepo.createRig("plan-ro-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName("worker@plan-ro-rig"));
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?")
        .run("claude_name", "tok-1", "running", sess.id);
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      forceSessionStatus(sessionRegistry, sess.id, "detached");
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");
      const sessionsBefore = snapshotOf(db, "sessions");
      const snapshotsBefore = snapshotOf(db, "snapshots");
      const bindingsBefore = snapshotOf(db, "bindings");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "plan-ro-rig", plan: true }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.status).toBe("plan");
      expect(body.mode).toBe("restore");
      expect(body.mutated).toBe(false);
      // Useful preview: per-seat intended action, derived from resume state.
      expect(body.nodes).toHaveLength(1);
      expect(requirePresent(body.nodes[0]).logicalId).toBe("worker");
      expect(requirePresent(body.nodes[0]).intendedAction).toBe("resume-original");
      expect(body.snapshot).not.toBeNull();
      expect(body.wouldCaptureCurrentState).toBe(false);
      // THE gate: no restore mutation of any kind.
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(snapshotOf(db, "sessions")).toEqual(sessionsBefore);
      expect(snapshotOf(db, "snapshots")).toEqual(snapshotsBefore);
      expect(snapshotOf(db, "bindings")).toEqual(bindingsBefore);
    });

    it("plan:true previews awaiting-decision for a recorded-source/no-token seat (forecasts the slice-02 stop)", async () => {
      const rig = rigRepo.createRig("plan-ad-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName("worker@plan-ad-rig"));
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = NULL, status = ? WHERE id = ?")
        .run("claude_name", "running", sess.id);
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      forceSessionStatus(sessionRegistry, sess.id, "detached");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "plan-ad-rig", plan: true }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(requirePresent(body.nodes[0]).intendedAction).toBe("awaiting-decision");
      expect(requirePresent(body.nodes[0]).reason).toContain("no usable native resume identity");
    });

    it("plan:true + freshLogicalIds previews fresh-primed for the listed RESUMABLE seat (operation-B honesty), zero mutation", async () => {
      // Guard BLOCKING a23009d8: a token-resumable seat listed in --fresh
      // must preview what apply would DO (deliberate fresh-prime), not what
      // the token alone suggests (resume-original).
      const rig = rigRepo.createRig("plan-fresh-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName("worker@plan-fresh-rig"));
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?")
        .run("claude_name", "tok-1", "running", sess.id);
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      forceSessionStatus(sessionRegistry, sess.id, "detached");
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");
      const sessionsBefore = snapshotOf(db, "sessions");
      const snapshotsBefore = snapshotOf(db, "snapshots");
      const bindingsBefore = snapshotOf(db, "bindings");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "plan-fresh-rig", plan: true, freshLogicalIds: ["worker"] }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.status).toBe("plan");
      expect(requirePresent(body.nodes[0]).logicalId).toBe("worker");
      expect(requirePresent(body.nodes[0]).intendedAction).toBe("fresh-primed");
      expect(requirePresent(body.nodes[0]).reason).toContain("--fresh");
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(snapshotOf(db, "sessions")).toEqual(sessionsBefore);
      expect(snapshotOf(db, "snapshots")).toEqual(snapshotsBefore);
      expect(snapshotOf(db, "bindings")).toEqual(bindingsBefore);
    });

    it("plan:true + freshLogicalIds leaves UNLISTED seats forecast from their resume state", async () => {
      const rig = rigRepo.createRig("plan-fresh-mixed");
      const nodeA = rigRepo.addNode(rig.id, mintLogicalId("worker-a"), { role: "worker", runtime: "claude-code" });
      const nodeB = rigRepo.addNode(rig.id, mintLogicalId("worker-b"), { role: "worker", runtime: "claude-code" });
      for (const [node, name] of [[nodeA, "worker-a"], [nodeB, "worker-b"]] as const) {
        const sess = sessionRegistry.registerSession(node.id, mintSessionName(`${name}@plan-fresh-mixed`));
        db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, status = ? WHERE id = ?")
          .run("claude_name", "tok-1", "running", sess.id);
      }
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      db.prepare("UPDATE sessions SET status = 'detached' WHERE node_id IN (?, ?)").run(nodeA.id, nodeB.id);

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "plan-fresh-mixed", plan: true, freshLogicalIds: ["worker-b"] }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      const byId = Object.fromEntries(body.nodes.map((n) => [n.logicalId, n.intendedAction]));
      expect(byId["worker-a"]).toBe("resume-original");
      expect(byId["worker-b"]).toBe("fresh-primed");
    });

    it("plan:true with no usable snapshot reports wouldCaptureCurrentState WITHOUT capturing", async () => {
      const rig = rigRepo.createRig("plan-rehydrate-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@plan-rehydrate-rig"));
      forceSessionStatus(sessionRegistry, session.id, "stopped");
      forceStartupStatus(sessionRegistry, session.id, "failed");
      insertStartupContextRow(db, node.id);
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "plan-rehydrate-rig", plan: true }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.status).toBe("plan");
      expect(body.snapshot).toBeNull();
      expect(body.wouldCaptureCurrentState).toBe(true);
      // The auto-rehydrate capture is a mutation; plan must NOT perform it.
      const rows = db.prepare("SELECT COUNT(*) as c FROM snapshots WHERE rig_id = ?").get(rig.id) as { c: number };
      expect(rows.c).toBe(0);
      expect(restoreSpy).not.toHaveBeenCalled();
    });

    it("plan:true with no usable snapshot and ineligible state still 404s (same as apply)", async () => {
      rigRepo.createRig("plan-no-snap");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "plan-no-snap", plan: true }),
      });

      expect(res.status).toBe(404);
      expect((await jsonBody(res)).code).toBe("no_snapshot");
    });

    it("APPLY regression: plan absent still restores (restore() called once)", async () => {
      const rig = rigRepo.createRig("plan-apply-rig");
      rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker" });
      snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      const restoreSpy = vi.spyOn(restoreOrchestrator, "restore");

      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: "plan-apply-rig" }),
      });

      expect(res.status).toBe(200);
      const body = await jsonBody(res);
      expect(body.status).toBe("restored");
      expect(restoreSpy).toHaveBeenCalledTimes(1);
    });
  });

  // Agent Starter v1 vertical M2 R2 — POST /api/up end-to-end proof for starter_ref.
  //
  // These tests exercise the full apply path through the route. The positive
  // case proves STARTER artifacts reach the startup-orchestrator (verified
  // via `node_startup_context.resolved_files_json` SQLite roundtrip — the
  // same persistence boundary asserted in agent-starter-instantiator.test.ts,
  // but here driven through the HTTP layer). The failed-scan negative
  // proves credential-bearing registry entries refuse the launch with a
  // clear failure and no completed startup_context (load-bearing
  // credential-safety contract). Schema-composition negatives
  // (fork+starter_ref, terminal+starter_ref) remain plan-mode tests since
  // they reject upfront.
  describe("M2 R2: POST /api/up with starter_ref (end-to-end)", () => {
    let specDir: string;
    let registryDir: string;
    let app2: ReturnType<typeof createTestApp>["app"];
    let setup2: ReturnType<typeof createTestApp>;
    let db2: Database.Database;

    beforeEach(() => {
      specDir = fs.mkdtempSync(path.join(os.tmpdir(), "up-route-starter-"));
      registryDir = fs.mkdtempSync(path.join(os.tmpdir(), "up-route-registry-"));

      // Real agent.yaml fixture so apply-mode agent_ref resolution succeeds.
      const agentDir = path.join(specDir, "agents", "impl");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "agent.yaml"),
        `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n`,
      );

      db2 = createFullTestDb();
      const realRouterFsOps = {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        readHead: (p: string, n: number) => {
          const buf = Buffer.alloc(n);
          const fd = fs.openSync(p, "r");
          try { fs.readSync(fd, buf, 0, n, 0); } finally { fs.closeSync(fd); }
          return buf;
        },
      };
      const realInstantiatorFsOps = {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      };
      setup2 = createTestApp(db2, {
        upRouterFsOps: realRouterFsOps,
        podInstantiatorFsOps: realInstantiatorFsOps,
      });
      app2 = setup2.app;
      process.env["OPENRIG_AGENT_STARTER_ROOT"] = registryDir;
    });

    afterEach(() => {
      delete process.env["OPENRIG_AGENT_STARTER_ROOT"];
      db2.close();
      fs.rmSync(specDir, { recursive: true, force: true });
      fs.rmSync(registryDir, { recursive: true, force: true });
    });

    function writeSpec(name: string, body: string): string {
      const p = path.join(specDir, name);
      fs.writeFileSync(p, body, "utf-8");
      return p;
    }

    function writeRegistryEntry(name: string, body: string): void {
      fs.writeFileSync(path.join(registryDir, `${name}.yaml`), body, "utf-8");
    }

    const CLEAN_REGISTRY_BODY = `draft: false
starter_id: route-fixture
runtime: claude-code
manifest_id: openrig-builder-base
manifest_version: "0.2"
session_source:
  mode: fork
  ref:
    kind: native_id
    value: "fx"
captured_at: 2026-05-01T00:00:00Z
captured_by: fixture
ready_check_evidence: ../evidence/fixture.md
status: captured
state: 2-named
`;

    const CRED_REGISTRY_BODY = `draft: false
starter_id: route-fixture-mal
runtime: claude-code
manifest_id: openrig-builder-base
manifest_version: "0.2"
session_source:
  mode: fork
  ref:
    kind: native_id
    value: "fx"
captured_at: 2026-05-01T00:00:00Z
captured_by: fixture
ready_check_evidence: ../evidence/fixture.md
status: captured
state: 2-named
api_key: example-not-real
`;

    it("end-to-end positive: apply-mode POST /api/up resolves starter and STARTER reaches orchestrator (DB roundtrip)", async () => {
      writeRegistryEntry("route-fixture", CLEAN_REGISTRY_BODY);
      const yaml = `version: "0.2"
name: starter-route-positive
pods:
  - id: dev
    label: Development
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: claude-code
        cwd: .
        starter_ref:
          name: route-fixture
    edges: []
edges: []
`;
      const specPath = writeSpec("starter-route-positive.yaml", yaml);

      const res = await app2.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: specPath }),
      });
      const body = await jsonBody(res);
      // Apply mode: 201 completed (or 200 partial if another stage flakes,
      // but the import_rig stage MUST be ok and a rigId MUST be returned).
      expect(body.rigId, JSON.stringify(body)).toBeDefined();

      // Look up the impl node and read its node_startup_context row to
      // verify the STARTER layer survived the persistence boundary
      // (startup-orchestrator.ts:293-301 SQLite write).
      const rig = setup2.rigRepo.getRig(body.rigId);
      expect(rig).not.toBeNull();
      const dbNode = requirePresent(rig).nodes.find((n) => n.logicalId === "dev.impl");
      expect(dbNode).toBeDefined();

      const row = db2
        .prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id = ?")
        .get(requirePresent(dbNode).id) as { resolved_files_json: string } | undefined;
      expect(row, "expected node_startup_context row to exist after route apply").toBeDefined();
      const persisted = JSON.parse(requirePresent(row).resolved_files_json) as {
        path: string;
        ownerRoot: string;
        appliesOn: string[];
        deliveryHint: string;
      }[];
      expect(persisted.length).toBeGreaterThan(0);
      // STARTER layer at index 0 — registry-rooted, fresh_start, guidance_merge.
      expect(requirePresent(persisted[0]).ownerRoot).toBe(registryDir);
      expect(requirePresent(persisted[0]).path).toBe("route-fixture.yaml");
      expect(requirePresent(persisted[0]).appliesOn).toEqual(["fresh_start"]);
      expect(requirePresent(persisted[0]).deliveryHint).toBe("guidance_merge");
    });

    it("end-to-end negative: credential-bearing registry entry → launch fails with clear error and NO startup_context row", async () => {
      writeRegistryEntry("route-fixture-mal", CRED_REGISTRY_BODY);
      const yaml = `version: "0.2"
name: starter-route-failed-scan
pods:
  - id: dev
    label: Development
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: claude-code
        cwd: .
        starter_ref:
          name: route-fixture-mal
    edges: []
edges: []
`;
      const specPath = writeSpec("starter-route-failed-scan.yaml", yaml);

      const res = await app2.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: specPath }),
      });
      const body = await jsonBody(res);
      // Credential-scan failure surfaces as a node-level launch failure.
      // The instantiator returns a NodeOutcome with status="failed" and
      // error mentioning "Agent Starter resolver failed" — this propagates
      // up as a partial/failed bootstrap. The route returns non-2xx.
      expect(res.status).not.toBe(201);
      const errStr = JSON.stringify(body);
      expect(errStr).toMatch(/Agent Starter resolver failed|credential/i);

      // The rigId may or may not have been created depending on
      // partial-failure policy; the load-bearing assertion is that NO
      // node_startup_context row was persisted (the launch aborted
      // before startup-orchestrator.startNode wrote the SQLite row).
      const startupRows = db2
        .prepare("SELECT COUNT(*) as cnt FROM node_startup_context")
        .get() as { cnt: number };
      expect(startupRows.cnt).toBe(0);
    });

    it("rejects fork + starter_ref composition with 400 (terminal-equivalent route surface)", async () => {
      const yaml = `version: "0.2"
name: starter-fork-reject
pods:
  - id: dev
    label: Development
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: claude-code
        cwd: .
        starter_ref:
          name: openrig-builder-base--claude-code
        session_source:
          mode: fork
          ref:
            kind: native_id
            value: some-id
    edges: []
edges: []
`;
      const specPath = writeSpec("starter-fork-reject.yaml", yaml);

      const res = await app2.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: specPath, plan: true }),
      });
      // Pod-aware composition rule (validateStarterRef in rigspec-schema)
      // rejects fork+starter_ref, so the upRouter does NOT classify the
      // YAML as a valid pod-aware rig_spec. The route returns 400.
      // (Pre-existing UX caveat: the error message bubbles from the
      // legacy fallthrough, not from the pod-aware validator — but the
      // contract behavior of REJECTING the spec is what M2 requires.)
      expect(res.status).toBe(400);
      const body = await jsonBody(res);
      expect(body.error).toContain("not a valid rig spec");
    });

    it("rejects terminal + starter_ref composition with 400", async () => {
      const yaml = `version: "0.2"
name: starter-terminal-reject
pods:
  - id: dev
    label: Development
    members:
      - id: t1
        agent_ref: local:agents/t1
        profile: default
        runtime: terminal
        cwd: .
        starter_ref:
          name: openrig-builder-base--claude-code
    edges: []
edges: []
`;
      const specPath = writeSpec("starter-terminal-reject.yaml", yaml);

      const res = await app2.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: specPath, plan: true }),
      });
      // Pod-aware composition rule rejects terminal+starter_ref. Route
      // returns 400 (same caveat as the fork case above re: error
      // message provenance — the contract behavior of rejection is what
      // M2 requires).
      expect(res.status).toBe(400);
      const body = await jsonBody(res);
      expect(body.error).toContain("not a valid rig spec");
    });
  });

  // --- Conveyor-Trust Minimal Fix (OPR.0.3.2.CT) — guard verdict
  //     qitem-20260518082933 BLOCKER 2: HG-4 route response shape must
  //     be pinned by tests. buildAttentionResponse is the pure
  //     helper that constructs the 3-part error from a bootstrap
  //     result with a blocked/attention_required import_rig stage; the
  //     route returns 409 with that body. These tests pin the shape
  //     without needing the full daemon harness.

  describe("OPR.0.3.2.CT BLOCKER-2: HG-4 3-part error shape", () => {
    it("returns null when no import_rig stage is blocked/attention_required (normal partial path)", () => {
      const result = {
        rigId: mintRigId("rig-1"),
        stages: [
          { stage: "resolve_spec", status: "ok" },
          { stage: "import_rig", status: "ok", detail: { rigId: mintRigId("rig-1"), nodes: [] } },
        ],
      };
      expect(buildAttentionResponse(result)).toBeNull();
    });

    it("returns null on a 'failed' import_rig stage (no attention_required code)", () => {
      const result = {
        rigId: mintRigId("rig-1"),
        stages: [
          { stage: "import_rig", status: "failed", detail: { code: "instantiate_error" } },
        ],
      };
      expect(buildAttentionResponse(result)).toBeNull();
    });

    it("HG-4: blocked + attention_required stage → fact/consequence/action with attentionNodes", () => {
      const result = {
        rigId: mintRigId("rig-conveyor-1"),
        stages: [
          {
            stage: "import_rig",
            status: "blocked",
            detail: {
              code: "attention_required",
              message: "1 node requires attention before becoming interactive (rig parked, NOT failed; approve and resume to proceed).",
              attentionNodes: [
                { logicalId: "dev.impl", sessionName: "dev-impl@conveyor", evidence: "trust prompt", reason: "trust_gate" },
              ],
            },
          },
        ],
      };
      const r = buildAttentionResponse(result);
      expect(r).not.toBeNull();
      expect(requirePresent(r).error.fact).toMatch(/requires attention/i);
      expect(requirePresent(r).error.consequence).toMatch(/rig-conveyor-1/);
      expect(requirePresent(r).error.consequence).toMatch(/rig ps/);
      expect(requirePresent(r).error.consequence).toMatch(/attention_required/);
      expect(requirePresent(r).error.action).toContain("tmux attach -t \\=dev-impl@conveyor");
      expect(requirePresent(r).error.action).not.toMatch(/rig setup --cwd/);
      // Singular phrasing for a 1-node case
      expect(requirePresent(r).error.action).toMatch(/^Inspect the affected session/);
      expect(requirePresent(r).attentionNodes).toHaveLength(1);
      expect(requirePresent(requirePresent(r).attentionNodes[0]).logicalId).toBe("dev.impl");
    });

    it("HG-4: multi-node action message uses plural phrasing + lists multiple tmux attach hints", () => {
      const result = {
        rigId: mintRigId("rig-conveyor-2"),
        stages: [
          {
            stage: "import_rig",
            status: "blocked",
            detail: {
              code: "attention_required",
              message: "3 nodes require attention before becoming interactive.",
              attentionNodes: [
                { logicalId: "dev.impl", sessionName: "dev-impl@conveyor", reason: "trust_gate" },
                { logicalId: "dev.qa", sessionName: "dev-qa@conveyor", reason: "trust_gate" },
                { logicalId: "dev.review", sessionName: "dev-review@conveyor", reason: "trust_gate" },
              ],
            },
          },
        ],
      };
      const r = buildAttentionResponse(result);
      expect(r).not.toBeNull();
      // Plural phrasing
      expect(requirePresent(r).error.action).toMatch(/^Inspect each affected session/);
      // First 3 hints listed
      expect(requirePresent(r).error.action).toContain("tmux attach -t \\=dev-impl@conveyor");
      expect(requirePresent(r).error.action).toContain("tmux attach -t \\=dev-qa@conveyor");
      expect(requirePresent(r).error.action).toContain("tmux attach -t \\=dev-review@conveyor");
      expect(requirePresent(r).attentionNodes).toHaveLength(3);
    });

    it("HG-4: the attach hint comes from the caller's resolver, so an hc seat is not told to use tmux", () => {
      const result = {
        rigId: mintRigId("rig-hc-1"),
        stages: [{
          stage: "import_rig",
          status: "blocked",
          detail: {
            code: "attention_required",
            message: "2 nodes require attention before becoming interactive.",
            attentionNodes: [
              { logicalId: "dev.a", sessionName: "dev-a@hc-rig", reason: "startup_timeout" },
              { logicalId: "dev.b", sessionName: "dev-b@hc-rig", reason: "startup_timeout" },
            ],
          },
        }],
      };
      const r = buildAttentionResponse(result, (name) => (name === "dev-a@hc-rig" ? "hc attach -- s-aaaa" : null));
      expect(requirePresent(r).error.action).toContain("hc attach -- s-aaaa");
      expect(requirePresent(r).error.action).not.toMatch(/tmux/);
      // A seat the resolver cannot name gets no invented hint; with none left the advice falls back to `rig ps`.
      const none = buildAttentionResponse(result, () => null);
      expect(requirePresent(none).error.action).toContain("see `rig ps`");
      expect(requirePresent(none).error.action).not.toMatch(/tmux/);
    });

    it("HG-4: multi-node action message points to attentionNodes when attach hints are abbreviated", () => {
      const result = {
        rigId: mintRigId("rig-conveyor-4"),
        stages: [
          {
            stage: "import_rig",
            status: "blocked",
            detail: {
              code: "attention_required",
              message: "4 nodes require attention before becoming interactive.",
              attentionNodes: [
                { logicalId: "intake.lead", sessionName: "intake-lead@conveyor", reason: "trust_gate" },
                { logicalId: "plan.planner", sessionName: "plan-planner@conveyor", reason: "trust_gate" },
                { logicalId: "build.builder", sessionName: "build-builder@conveyor", reason: "trust_gate" },
                { logicalId: "review.reviewer", sessionName: "review-reviewer@conveyor", reason: "trust_gate" },
              ],
            },
          },
        ],
      };
      const r = buildAttentionResponse(result);
      expect(r).not.toBeNull();
      expect(requirePresent(r).error.action).toMatch(/^Inspect each affected session listed in attentionNodes/);
      expect(requirePresent(r).error.action).toContain("tmux attach -t \\=intake-lead@conveyor");
      expect(requirePresent(r).error.action).toContain("tmux attach -t \\=plan-planner@conveyor");
      expect(requirePresent(r).error.action).toContain("tmux attach -t \\=build-builder@conveyor");
      expect(requirePresent(r).error.action).toContain("plus 1 more listed in attentionNodes");
      expect(requirePresent(r).error.action).not.toContain("review-reviewer@conveyor");
      expect(requirePresent(r).attentionNodes).toHaveLength(4);
    });

    it("HG-4: when no sessionName is present on any node, action falls back to 'see rig ps' (defense)", () => {
      const result = {
        rigId: mintRigId("rig-conveyor-3"),
        stages: [
          {
            stage: "import_rig",
            status: "blocked",
            detail: {
              code: "attention_required",
              message: "1 node requires attention.",
              attentionNodes: [
                { logicalId: "dev.impl", sessionName: "", reason: "trust_gate" },
              ],
            },
          },
        ],
      };
      const r = buildAttentionResponse(result);
      expect(requirePresent(r).error.action).toContain("see `rig ps`");
    });

    it("HG-4: result without rigId still produces a valid response (defense)", () => {
      const result = {
        stages: [
          {
            stage: "import_rig",
            status: "blocked",
            detail: {
              code: "attention_required",
              message: "1 node requires attention.",
              attentionNodes: [
                { logicalId: "dev.impl", sessionName: "dev-impl@x", reason: "trust_gate" },
              ],
            },
          },
        ],
      };
      const r = buildAttentionResponse(result);
      expect(r).not.toBeNull();
      expect(requirePresent(r).error.consequence).toContain("(rigId unavailable)");
    });
  });

  // OPR.0.3.2.CT — route-level POST /api/up discriminator
  //
  // Guard re-verify (qitem-20260518083805) BLOCKER: the prior
  // forward-fix added pure helper tests on buildAttentionResponse,
  // but those would still pass even if the route stopped calling
  // the helper or dropped 409. This test exercises the real route
  // by stubbing bootstrapOrchestrator.bootstrap with a
  // partial+blocked+attention result; it fails red if up.ts returns
  // 200 (normal partial path) or 201 (completed path) instead of
  // 409 with a 3-part body.
  describe("project rig resume-or-fresh (route-level)", () => {
    it.each([[{ onExisting: "fresh" }, "fresh"], [{ onExisting: "resume" }, undefined], [{}, undefined]] as const)(
      "forwards only onExisting fresh to the orchestrator: %j", async (extra, expected) => {
        db.close();
        const freshDb = createFullTestDb();
        const setup = createTestApp(freshDb, {
          upRouterFsOps: {
            exists: (p: string) => fs.existsSync(p),
            readFile: (p: string) => fs.readFileSync(p, "utf-8"),
            readHead: (p: string, n: number) => {
              const fd = fs.openSync(p, "r");
              try { const buf = Buffer.alloc(n); return buf.subarray(0, fs.readSync(fd, buf, 0, n, 0)); } finally { fs.closeSync(fd); }
            },
          },
        });
        const specPath = path.join(tmpDir, "project-rig-route-spec.yaml");
        fs.writeFileSync(specPath, `version: "0.2"\nname: team\nproject_rig: true\npods: [{id: dev, label: Dev, members: [{id: shell, agent_ref: "builtin:terminal", runtime: terminal, profile: none, cwd: .}], edges: []}]\nedges: []\n`);
        const seen: Parameters<typeof orch.bootstrap>[0][] = [];
        const orch = setup.bootstrapOrchestrator;
        orch.bootstrap = (opts) => {
          seen.push(opts);
          return Promise.resolve(stubOf<Awaited<ReturnType<typeof orch.bootstrap>>>({ runId: "r", status: "failed", stages: [{ stage: "resolve_spec", status: "failed", detail: { code: "project_rig_exists", rigName: "eztrack" } }], errors: ["exists"], warnings: [] }));
        };
        orch.release = () => undefined;
        try {
          const res = await setup.app.request("/api/up", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sourceRef: specPath, cwdOverride: "/p/eztrack", ...extra }),
          });
          expect(res.status).toBe(409);
          expect((await jsonBody(res)).code).toBe("project_rig_exists");
          expect(seen).toHaveLength(1);
          expect(requirePresent(seen[0]).onExisting).toBe(expected);
        } finally {
          freshDb.close();
          db = stubOf<Database.Database>({ close: () => db });
        }
      });
  });

  describe("OPR.0.3.2.CT BLOCKER-2 (route-level): POST /api/up surfaces 409 with 3-part body on attention_required partial", () => {
    it.each([
      { host: "tmux" as const, attach: /tmux attach -t \\=dev-impl@conveyor-attention-route-test/ },
      { host: "hc" as const, attach: /hc attach -- s-[0-9a-f]{24}/ },
    ])("attention_required partial on a $host host → 409 with error.fact / error.consequence / error.action / attentionNodes", async ({ host, attach }) => {
      // Build a fresh app instance so we can monkey-patch the
      // orchestrator without leaking state into other tests.
      db.close();
      const freshDb = createFullTestDb();
      // Use real-fs upRouter so the spec file we write is resolvable.
      const setup = createTestApp(freshDb, {
        upRouterFsOps: {
          exists: (p: string) => fs.existsSync(p),
          readFile: (p: string) => fs.readFileSync(p, "utf-8"),
          readHead: (p: string, n: number) => {
            const fd = fs.openSync(p, "r");
            try {
              const buf = Buffer.alloc(n);
              const bytes = fs.readSync(fd, buf, 0, n, 0);
              return buf.subarray(0, bytes);
            } finally {
              fs.closeSync(fd);
            }
          },
        },
      });
      const freshApp = setup.app;
      const bootstrapOrch = setup.bootstrapOrchestrator;
      // The host kind the route reads from its adapter decides how an unbound seat is told to attach.
      Object.defineProperty(setup.tmuxAdapter, "hostKind", { value: host });

      // Write a valid pod spec file so the route's pre-bootstrap
      // resolution path succeeds and reaches the bootstrap() call.
      const podSpecYaml = `
version: "0.2"
name: conveyor-attention-route-test
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`.trim();
      const specPath = path.join(tmpDir, "attention-route-spec.yaml");
      fs.writeFileSync(specPath, podSpecYaml);

      // Stub the orchestrator's bootstrap to emit the
      // partial+blocked+attention shape we expect from a real
      // trust-gated launch. The route MUST translate this to 409.
      const stubResult = {
        runId: "run-stub-1",
        status: "partial" as const,
        rigId: mintRigId("rig-stub-1"),
        stages: [
          { stage: "resolve_spec" as const, status: "ok" as const, detail: {} },
          {
            stage: "import_rig" as const,
            status: "blocked" as const,
            detail: {
              code: "attention_required",
              message: "1 node requires attention before becoming interactive (rig parked, NOT failed; approve and resume to proceed).",
              rigId: "rig-stub-1",
              specName: "conveyor-attention-route-test",
              nodes: [{ logicalId: "dev.impl", status: "attention_required" as const, sessionName: "dev-impl@conveyor-attention-route-test", evidence: "trust prompt" }],
              attentionNodes: [
                { logicalId: "dev.impl", sessionName: "dev-impl@conveyor-attention-route-test", evidence: "trust prompt", reason: "trust_gate" },
              ],
              // workspaces-o9o.89: the seats' redacted pane tails ride the stage detail of the response.
              paneTails: [{ logicalId: "dev.impl", paneTail: "ROUTE-PANE-TAIL-SENTINEL" }],
            },
          },
        ],
        errors: ["1 node requires attention before becoming interactive (rig parked, NOT failed; approve and resume to proceed)."],
        warnings: [],
      };
      const origBootstrap = bootstrapOrch.bootstrap.bind(bootstrapOrch);
      bootstrapOrch.bootstrap = () => Promise.resolve(stubResult);
      // Also stub release() so we don't try to release an unknown
      // sourceRef key in the orchestrator's internal map.
      const origRelease = bootstrapOrch.release.bind(bootstrapOrch);
      bootstrapOrch.release = () => undefined;

      try {
        const res = await freshApp.request("/api/up", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourceRef: specPath }),
        });

        // BLOCKER-2 from re-verify: route MUST return 409 (not 200
        // partial-success, not 201 completed).
        expect(res.status).toBe(409);
        const body = await jsonBody<Attention409Body>(res);
        // HG-4 3-part error shape.
        expect(body.error).toBeDefined();
        expect(body.error.fact).toMatch(/require[s]? attention/i);
        expect(body.error.consequence).toMatch(/rig-stub-1/);
        expect(body.error.consequence).toMatch(/rig ps/);
        expect(body.error.action).toMatch(attach);
        if (host === "hc") expect(body.error.action).not.toMatch(/tmux/);
        expect(body.error.action).not.toMatch(/rig setup --cwd/);
        // attentionNodes array carried through to operator
        expect(body.attentionNodes).toBeInstanceOf(Array);
        expect(body.attentionNodes).toHaveLength(1);
        expect(requirePresent(body.attentionNodes[0]).logicalId).toBe("dev.impl");
        // workspaces-o9o.89: the 409 body keeps the stage detail's pane tails (the CLI prints them from there),
        // and the tail is not copied into the error triple or the attention nodes.
        const importStage = body.stages.find((s) => s.stage === "import_rig");
        expect(importStage?.detail.paneTails).toEqual([{ logicalId: "dev.impl", paneTail: "ROUTE-PANE-TAIL-SENTINEL" }]);
        expect(JSON.stringify(body.error)).not.toContain("ROUTE-PANE-TAIL-SENTINEL");
        expect(JSON.stringify(body.attentionNodes)).not.toContain("ROUTE-PANE-TAIL-SENTINEL");
        // The bootstrap's partial result still carries the rigId
        // for `rig ps` lookups
        expect(body.rigId).toBe("rig-stub-1");
        // status remains "partial" so downstream tooling can branch
        expect(body.status).toBe("partial");
      } finally {
        bootstrapOrch.bootstrap = origBootstrap;
        bootstrapOrch.release = origRelease;
        freshDb.close();
      }
      // Restore db so afterEach's close() doesn't double-close —
      // but afterEach closes the original `db` which we already
      // closed above. Replace it with a no-op stub for the rest of
      // teardown.
      db = stubOf<Database.Database>({ close: () => db });
    });
  });

  // --- OPR.0.3.2.22 Bug 1 BONUS — import_rig stage failures with known codes
  //     (cycle_error, preflight_failed, validation_failed, service_boot_failed)
  //     surface as HTTP 4xx with the code at the TOP LEVEL of the response
  //     body. CLI up.ts:208-227 already branches on res.data["code"] for
  //     these codes — the daemon just has to put the code where the CLI
  //     looks, instead of leaving operators staring at a bare 500 with the
  //     real cause buried in stages[N].detail.code.
  //
  //     The conveyor delegates_to cycle (f3449baf already on main) is the
  //     direct manifestation reported by the openrig-comms hero-flow
  //     dogfood. This regression also pins the more general contract.
  describe("OPR.0.3.2.22 Bug 1 BONUS: import_rig stage failures map to HTTP 4xx with top-level code", () => {
    let specDir: string;
    let app3: ReturnType<typeof createTestApp>["app"];
    let db3: Database.Database;

    beforeEach(() => {
      specDir = fs.mkdtempSync(path.join(os.tmpdir(), "up-route-import-rig-fail-"));

      for (const name of ["builder", "reviewer"]) {
        const agentDir = path.join(specDir, "agents", name);
        fs.mkdirSync(agentDir, { recursive: true });
        fs.writeFileSync(
          path.join(agentDir, "agent.yaml"),
          `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n`,
        );
      }

      db3 = createFullTestDb();
      const realRouterFsOps = {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        readHead: (p: string, n: number) => {
          const buf = Buffer.alloc(n);
          const fd = fs.openSync(p, "r");
          try { fs.readSync(fd, buf, 0, n, 0); } finally { fs.closeSync(fd); }
          return buf;
        },
      };
      const realInstantiatorFsOps = {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      };
      const setup3 = createTestApp(db3, {
        upRouterFsOps: realRouterFsOps,
        podInstantiatorFsOps: realInstantiatorFsOps,
      });
      app3 = setup3.app;
    });

    afterEach(() => {
      db3.close();
      fs.rmSync(specDir, { recursive: true, force: true });
    });

    it("apply-mode delegates_to cycle returns HTTP 400 with code=cycle_error at top level", async () => {
      const yaml = `version: "0.2"
name: cycle-bug-rig
pods:
  - id: build
    label: Build
    members:
      - id: builder
        agent_ref: local:agents/builder
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
  - id: review
    label: Review
    members:
      - id: reviewer
        agent_ref: local:agents/reviewer
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges:
  - from: build.builder
    to: review.reviewer
    kind: delegates_to
  - from: review.reviewer
    to: build.builder
    kind: delegates_to
`;
      const specPath = path.join(specDir, "cycle.yaml");
      fs.writeFileSync(specPath, yaml, "utf-8");

      const res = await app3.request("/api/up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceRef: specPath }),
      });

      const bodyForDebug = await res.clone().json();
      expect(res.status, `expected 400 for import_rig cycle_error, got ${String(res.status)} with body ${JSON.stringify(bodyForDebug)}`).toBe(400);
      const body = await res.json() as { code?: string; stages?: { stage: string; status: string; detail?: { code?: string } }[] };

      // The load-bearing fix: code surfaces at TOP LEVEL where CLI looks.
      expect(body.code, `expected top-level code=cycle_error, got body=${JSON.stringify(body)}`).toBe("cycle_error");

      // Provenance discriminator — proves the code came from import_rig stage
      // (not a resolve_spec misclassification that the existing 400-mapping
      // path was already handling).
      const importRigStage = (body.stages ?? []).find((s) => s.stage === "import_rig");
      expect(importRigStage, `expected import_rig stage in body.stages, got ${JSON.stringify(body.stages)}`).toBeDefined();
      expect(requirePresent(importRigStage).status).toBe("failed");
      expect(requirePresent(importRigStage).detail?.code).toBe("cycle_error");
    });
  });
});
