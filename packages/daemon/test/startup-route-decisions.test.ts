// workspaces-pocg.8 F1: the decision tree of POST /api/startup/:rigId/:logicalId, pinned through the HTTP route BEFORE it moves into
// the domain. startup-route.test.ts pins the fresh, unprobeable-pane, transport, prerequisite, resume and lock branches; these rows pin
// the rest, so the move can be shown to change no status, code or message.
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { startupRevision } from "../src/adapters/sqlite-seat-consent-reader.js";
import { defaultProbeRuntimes } from "../src/domain/kernel-boot.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import type { TmuxPane } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { CLAUDE_BYPASS_CONSENT } from "./fixtures/claude-bypass-consent.js";
import { must } from "./helpers/must.js";
/** A stand-in result that names only the fields the route reads, typed as the real method's result so a misspelt field is a compile error. */
function standIn<T>(fields: Partial<T>): T { return fields as T; }
type Continued = Awaited<ReturnType<SeatLifecycleService["continueFreshStartup"]>>;
type Fresh = Awaited<ReturnType<SeatLifecycleService["launchFresh"]>>;
type Bound = Awaited<ReturnType<PodRigInstantiator["launchBinding"]>>;
type Single = Awaited<ReturnType<RestoreOrchestrator["launchSingleNode"]>>;
/** A value an async fake answers with, without an async function that never awaits. */
const later = <T,>(value: T): Promise<T> => Promise.resolve(value);
function asRecord(value: unknown): Record<string, unknown> { return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {}; }
const paneOf = (id: string): TmuxPane => ({ id, index: 0, cwd: "/", width: 80, height: 24, active: true });
vi.mock("../src/domain/kernel-boot.js", async (original) => ({ ...await original<typeof import("../src/domain/kernel-boot.js")>(), defaultProbeRuntimes: vi.fn(() => later({ codex: "ok", claudeCode: "ok" })) }));

describe("startup POST decision tree (workspaces-pocg.8 F1 characterization)", () => {
  let db: ReturnType<typeof createFullTestDb>;
  let setup: ReturnType<typeof createTestApp>;
  beforeEach(() => { db = createFullTestDb(); setup = createTestApp(db); vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "ok", claudeCode: "ok" }); });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  function seat(opts: { runtime?: string; rigName?: string; history?: boolean; logicalId?: string } = {}) {
    const rig = setup.rigRepo.createRig(opts.rigName ?? "selected");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId(opts.logicalId ?? "operator.agent"), { runtime: opts.runtime ?? "codex", model: "configured-model" });
    const session = opts.history === false ? null : setup.sessionRegistry.registerSession(node.id, mintSessionName(`operator-agent@${opts.rigName ?? "selected"}`));
    if (session) seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%1" });
    setup.tmuxAdapter.probeSession = vi.fn(() => later({ state: "absent" as const }));
    return { rig, node: must(must(setup.rigRepo.getRig(rig.id)).nodes.find((n) => n.id === node.id)), session };
  }
  function post(rigId: string, body: Record<string, unknown>, logicalId = "operator.agent") {
    return setup.app.request(`/api/startup/${rigId}/${logicalId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }
  const show = async (r: Response) => ({ status: r.status, body: asRecord(await r.json()) });

  it("a seat or rig that is gone is 404, with the seat message", async () => {
    const { rig } = seat();
    expect(await show(await post(rig.id, { action: "fresh", revision: "x" }, "no.such"))).toEqual({ status: 404, body: { ok: false, message: "Selected seat is no longer available." } });
    expect(await show(await post("no-such-rig", { action: "fresh", revision: "x" }))).toEqual({ status: 404, body: { ok: false, message: "Selected seat is no longer available." } });
  });

  it("an unknown action, or a revision that is not a string, is 400 before anything is read", async () => {
    const { rig, node } = seat();
    const message = "A named action and current seat revision are required.";
    expect(await show(await post(rig.id, { action: "reboot", revision: startupRevision(db, node) }))).toEqual({ status: 400, body: { ok: false, message } });
    expect(await show(await post(rig.id, { action: "fresh" }))).toEqual({ status: 400, body: { ok: false, message } });
    expect(await show(await post(rig.id, { action: "fresh", revision: 7 }))).toEqual({ status: 400, body: { ok: false, message } });
  });

  it("continue hands the observed session to the lifecycle service and maps ok to 200, not ok to 409", async () => {
    const { rig, node } = seat();
    const cont = vi.spyOn(SeatLifecycleService.prototype, "continueFreshStartup");
    const continued = standIn<Continued>({ ok: true, startupStatus: "ready" });
    cont.mockResolvedValueOnce(continued);
    expect(await show(await post(rig.id, { action: "continue", revision: startupRevision(db, node) }))).toEqual({ status: 200, body: { ok: true, startupStatus: "ready" } });
    expect(cont).toHaveBeenCalledWith("operator-agent@selected");
    cont.mockResolvedValueOnce(standIn<Continued>({ ok: false, code: "continuation_unavailable", message: "fixture refuses" }));
    expect(await show(await post(rig.id, { action: "continue", revision: startupRevision(db, node) }))).toEqual({ status: 409, body: { ok: false, code: "continuation_unavailable", message: "fixture refuses" } });
  });

  it("a terminal probe failure from continue or fresh goes out as the unchanged wire code tmux_probe_failed (workspaces-19wdz)", async () => {
    const { rig, node } = seat();
    vi.spyOn(SeatLifecycleService.prototype, "continueFreshStartup").mockResolvedValueOnce(standIn<Continued>({ ok: false, code: "terminal_probe_failed", message: "probe" }));
    expect(await show(await post(rig.id, { action: "continue", revision: startupRevision(db, node) }))).toEqual({ status: 409, body: { ok: false, code: "tmux_probe_failed", message: "probe" } });
    vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockResolvedValueOnce(standIn<Fresh>({ ok: false, code: "terminal_probe_failed", message: "probe" }));
    expect(await show(await post(rig.id, { action: "fresh", revision: startupRevision(db, node) }))).toEqual({ status: 409, body: { ok: false, code: "tmux_probe_failed", message: "probe" } });
  });

  it("a live terminal seat is reported running with 200 and nothing is launched, whatever the action", async () => {
    const { rig, node } = seat({ runtime: "terminal" });
    setup.tmuxAdapter.probeSession = vi.fn(() => later({ state: "present" as const }));
    setup.tmuxAdapter.listPanes = vi.fn(() => later([paneOf("%1")]));
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    for (const action of ["fresh", "start", "resume"]) {
      expect(await show(await post(rig.id, { action, revision: startupRevision(db, node) })), action).toEqual({ status: 200,
        body: { ok: true, code: "running", message: "Terminal is available", sessionName: "operator-agent@selected" } });
    }
    expect(launch).not.toHaveBeenCalled();
  });

  it("a present pane that is not the seat's runtime is attention_required (409), and is never replaced", async () => {
    const { rig, node } = seat();
    setup.tmuxAdapter.probeSession = vi.fn(() => later({ state: "present" as const }));
    setup.tmuxAdapter.listPanes = vi.fn(() => later([paneOf("%1")]));
    setup.tmuxAdapter.getPaneCommand = vi.fn(() => later("bash"));
    setup.tmuxAdapter.capturePaneContent = vi.fn(() => later("$ "));
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const r = await show(await post(rig.id, { action: "fresh", revision: startupRevision(db, node) }));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ ok: false, code: "attention_required", sessionName: "operator-agent@selected" });
    expect(typeof r.body["message"]).toBe("string");
    expect(launch).not.toHaveBeenCalled();
  });

  it("does not report an unobserved Claude launch running through GET or POST startup", async () => {
    const { rig, node } = seat({ runtime: "claude-code" });
    setup.tmuxAdapter.probeSession = vi.fn(() => later({ state: "present" as const }));
    setup.tmuxAdapter.listPanes = vi.fn(() => later([paneOf("%1")]));
    setup.tmuxAdapter.getPaneCommand = vi.fn(() => later("claude"));
    setup.tmuxAdapter.capturePaneScreen = vi.fn(() => later(CLAUDE_BYPASS_CONSENT));
    setup.tmuxAdapter.capturePaneContent = vi.fn(() => later(CLAUDE_BYPASS_CONSENT));
    setup.tmuxAdapter.launchAnchor = vi.fn(() => "/tmp/current-launch.sh");
    setup.tmuxAdapter.launchScreenReset = vi.fn(() => true);
    setup.tmuxAdapter.launchScriptConsumed = vi.fn(() => later(true));
    setup.tmuxAdapter.launchModeTransition = vi.fn(() => later(false));
    const readback = await setup.app.request(`/api/startup/${rig.id}`);
    expect(((await readback.json()) as { seats: unknown[] }).seats[0]).toMatchObject({ observed: { state: "attention_required" } });
    const response = await show(await post(rig.id, { action: "fresh", revision: startupRevision(db, node) }));
    expect(response).toMatchObject({ status: 409, body: { ok: false, code: "attention_required" } });
  });

  it("a seat with two panes is unverified (409): the seat pane is ambiguous", async () => {
    const { rig, node } = seat();
    setup.tmuxAdapter.probeSession = vi.fn(() => later({ state: "present" as const }));
    setup.tmuxAdapter.listPanes = vi.fn(() => later([paneOf("%1"), paneOf("%2")]));
    const r = await show(await post(rig.id, { action: "start", revision: startupRevision(db, node) }));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ ok: false, code: "unverified" });
    expect(String(r.body["message"])).toContain("ambiguous");
  });

  it("an unavailable terminal server blocks fresh but lets start and resume go on to the later checks", async () => {
    const { rig, node } = seat();
    setup.tmuxAdapter.probeSession = vi.fn(() => later({ state: "transport_unavailable" as const, cause: "no server" }));
    const fresh = await show(await post(rig.id, { action: "fresh", revision: startupRevision(db, node) }));
    expect(fresh).toMatchObject({ status: 409, body: { code: "transport_unavailable" } });
    // start with prior history gets past the observation and stops at the history rule
    const start = await show(await post(rig.id, { action: "start", revision: startupRevision(db, node) }));
    expect(start).toMatchObject({ status: 409, body: { code: "history_present" } });
  });

  it("start on a seat with prior history is refused with history_present, and nothing is launched", async () => {
    const { rig, node } = seat();
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const r = await show(await post(rig.id, { action: "start", revision: startupRevision(db, node) }));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ ok: false, code: "history_present", message: "This seat has prior history. Choose resume, or explicitly confirm a fresh conversation." });
    expect(launch).not.toHaveBeenCalled();
  });

  it("only the selected seat's own history counts: a sibling's conversations do not make start history_present", async () => {
    const { rig, node } = seat({ history: false });
    const other = setup.rigRepo.addNode(rig.id, mintLogicalId("operator.sibling"), { runtime: "codex", model: "m" });
    setup.sessionRegistry.registerSession(other.id, mintSessionName("operator-sibling@selected"));
    const fresh = must(must(setup.rigRepo.getRig(rig.id)).nodes.find((n) => n.id === node.id));
    const r = await show(await post(rig.id, { action: "start", revision: startupRevision(db, fresh) }));
    expect(r.body["code"]).not.toBe("history_present");
  });

  it("a seat that changes while the prerequisites are checked is selection_changed, with its own message", async () => {
    const { rig, node } = seat();
    vi.mocked(defaultProbeRuntimes).mockImplementation(() => { db.prepare("UPDATE nodes SET model = ? WHERE id = ?").run("changed-during-probe", node.id); return later({ codex: "ok", claudeCode: "ok" }); });
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const r = await show(await post(rig.id, { action: "fresh", revision: startupRevision(db, node) }));
    expect(r).toEqual({ status: 409, body: { ok: false, code: "selection_changed", message: "The seat changed while prerequisites were checked. Refresh before making a new decision." } });
    expect(launch).not.toHaveBeenCalled();
  });

  it("a terminal-runtime seat skips the provider prerequisite check", async () => {
    const { rig, node } = seat({ runtime: "terminal" });
    vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "unavailable", claudeCode: "unavailable" });
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockResolvedValue(standIn<Fresh>({ ok: true }));
    const r = await show(await post(rig.id, { action: "fresh", revision: startupRevision(db, node) }));
    expect(r.status).toBe(200);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("a successful fresh launch captures the rehydrate snapshot; a refused one does not", async () => {
    const { rig, node } = seat();
    const capture = vi.spyOn(setup.snapshotCapture, "captureSnapshot");
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    launch.mockResolvedValueOnce(standIn<Fresh>({ ok: false, code: "startup_context_missing" }));
    expect(await show(await post(rig.id, { action: "fresh", revision: startupRevision(db, node) }))).toEqual({ status: 409, body: { ok: false, code: "startup_context_missing" } });
    expect(capture).not.toHaveBeenCalled();
    launch.mockResolvedValueOnce(standIn<Fresh>({ ok: true, status: "ready" }));
    expect(await show(await post(rig.id, { action: "fresh", revision: startupRevision(db, node) }))).toEqual({ status: 200, body: { ok: true, status: "ready" } });
    expect(capture).toHaveBeenCalledWith(rig.id, "auto-rehydrate", expect.anything());
  });

  it("a never-occupied kernel seat whose runtime differs from the installed definition is refused, and launchBinding is not called", async () => {
    const { rig, node } = seat({ rigName: "kernel", runtime: "claude-code", history: false, logicalId: "operator.agent" });
    db.prepare("UPDATE nodes SET agent_ref = ? WHERE id = ?").run("local:somewhere-else", node.id);
    const bind = vi.spyOn(PodRigInstantiator.prototype, "launchBinding");
    const fresh = must(must(setup.rigRepo.getRig(rig.id)).nodes[0]);
    const r = await show(await post(rig.id, { action: "start", revision: startupRevision(db, fresh) }));
    expect(r.status).toBe(409);
    expect(r.body["ok"]).toBe(false);
    expect(r.body["message"]).toContain("differs from the installed definition");
    expect(bind).not.toHaveBeenCalled();
  });

  it("an unoccupied non-kernel seat with no session history cannot be captured: 409 startup_source_unavailable, nothing launched", async () => {
    const { rig, node } = seat({ history: false });
    const launch = vi.spyOn(RestoreOrchestrator.prototype, "launchSingleNode");
    const r = await show(await post(rig.id, { action: "start", revision: startupRevision(db, node) }));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ ok: false, code: "startup_source_unavailable" });
    expect(typeof r.body["message"]).toBe("string");
    expect(launch).not.toHaveBeenCalled();
  });

  it("a never-occupied kernel seat that matches the installed definition is launched through the instantiator, and is ok only when it ends running", async () => {
    const { rig, node } = seat({ rigName: "kernel", runtime: "claude-code", history: false, logicalId: "operator.agent" });
    db.prepare("UPDATE nodes SET agent_ref = ? WHERE id = ?").run("local:agents/operator/agent", node.id);
    const fresh = must(must(setup.rigRepo.getRig(rig.id)).nodes[0]);
    const bind = vi.spyOn(PodRigInstantiator.prototype, "launchBinding").mockResolvedValue(standIn<Bound>({ status: "launched" }));
    const r = await show(await post(rig.id, { action: "start", revision: startupRevision(db, fresh) }));
    expect(bind).toHaveBeenCalledTimes(1);
    expect(must(bind.mock.calls[0])[0]).toMatchObject({ rigId: rig.id, qualifiedId: "operator.agent", nodeId: node.id });
    // the pane is still absent after the launch, so the seat did not come up: not ok, with the observed detail
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ ok: false, status: "launched", freshAllowed: false, observed: { state: "stopped" }, message: "No live terminal" });
  });

  // N1 (verify-screen review of 719c11013): the TUI reads freshAllowed on a refused resume to decide whether to offer a fresh start.
  describe("a resume the plan cannot do says whether a fresh start would help (freshAllowed)", () => {
    function withSnapshotNoToken(continuity: "restoring" | null, token: boolean) {
      const { rig, node, session } = seat();
      db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES ('pod-1', ?, 'operator', 'Operator')").run(rig.id);
      db.prepare("UPDATE nodes SET pod_id = 'pod-1' WHERE id = ?").run(node.id);
      if (session) {
        forceSessionStatus(setup.sessionRegistry, session.id, "running");
        if (token) updateResumeToken(setup.sessionRegistry, session.id, "codex_id", "tok-1", "adoption");
      }
      setup.snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      if (continuity) db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES ('pod-1', ?, ?)").run(node.id, continuity);
      return { rig, fresh: must(must(setup.rigRepo.getRig(rig.id)).nodes[0]) };
    }

    it("a seat with no resumable token needs a fresh start: freshAllowed is true, and nothing is launched", async () => {
      const { rig, fresh } = withSnapshotNoToken(null, false);
      const launch = vi.spyOn(RestoreOrchestrator.prototype, "launchSingleNode");
      const r = await show(await post(rig.id, { action: "resume", revision: startupRevision(db, fresh) }));
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ ok: false, code: "resume_unavailable", freshAllowed: true });
      expect(launch).not.toHaveBeenCalled();
    });

    it("a seat that restore skips needs nothing: freshAllowed is false", async () => {
      const { rig, fresh } = withSnapshotNoToken("restoring", true);
      const r = await show(await post(rig.id, { action: "resume", revision: startupRevision(db, fresh) }));
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ ok: false, code: "resume_unavailable", freshAllowed: false });
    });
  });

  it("the launch outcome of a resume is mapped: resumed is 200 with the resume message, an error outcome is 409 with its error", async () => {
    const { rig, node } = seat();
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES ('pod-1', ?, 'operator', 'Operator')").run(rig.id);
    db.prepare("UPDATE nodes SET pod_id = 'pod-1' WHERE id = ?").run(node.id);
    const session = must(setup.sessionRegistry.getSessionsForRig(rig.id)[0]);
    forceSessionStatus(setup.sessionRegistry, session.id, "running");
    updateResumeToken(setup.sessionRegistry, session.id, "codex_id", "tok-1", "adoption");
    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    const fresh = must(must(setup.rigRepo.getRig(rig.id)).nodes[0]);
    const launch = vi.spyOn(RestoreOrchestrator.prototype, "launchSingleNode");
    launch.mockResolvedValueOnce(standIn<Single>({ ok: true, launched: [{ nodeId: node.id, logicalId: node.logicalId, status: "resumed" }] }));
    const ok = await show(await post(rig.id, { action: "resume", revision: startupRevision(db, fresh) }));
    expect(ok.status).toBe(200);
    expect(launch.mock.calls[0]?.[2]?.snapshotId).toBe(snapshot.id);
    expect(ok.body).toMatchObject({ ok: true, code: "resumed", message: "Previous conversation resumed." });
    launch.mockResolvedValueOnce(standIn<Single>({ ok: false, launched: [{ nodeId: node.id, logicalId: node.logicalId, status: "failed", error: "fixture error" }] }));
    const bad = await show(await post(rig.id, { action: "resume", revision: startupRevision(db, fresh) }));
    expect(bad.status).toBe(409);
    expect(bad.body).toMatchObject({ ok: false, code: "failed", message: "fixture error" });
    launch.mockResolvedValueOnce(standIn<Single>({ ok: true }));
    const bare = await show(await post(rig.id, { action: "resume", revision: startupRevision(db, fresh) }));
    expect(bare.status).toBe(200);
    expect(bare.body).toMatchObject({ ok: true, message: "Seat launch reconciled." });
  });
});
