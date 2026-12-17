import { systemClock } from "../src/adapters/system-clock.js";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { startupRevision } from "../src/adapters/sqlite-seat-consent-reader.js";
import { bootKernelIfNeeded, defaultProbeRuntimes } from "../src/domain/kernel-boot.js";
import { nodeCredentialFileReader } from "../src/adapters/node-credential-file-reader.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { existsSync, readFileSync } from "node:fs";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fileURLToPath } from "node:url";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { nodeAuthProbe } from "../src/adapters/node-auth-probe.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
vi.mock("../src/domain/kernel-boot.js", async (original) => ({ ...await original<typeof import("../src/domain/kernel-boot.js")>(), defaultProbeRuntimes: vi.fn(() => Promise.resolve({ codex: "ok", claudeCode: "ok" })) }));

describe("startup consent and effect boundary", () => {
  let db: ReturnType<typeof createFullTestDb>;
  let setup: ReturnType<typeof createTestApp>;
  beforeEach(() => { db = createFullTestDb(); setup = createTestApp(db); vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "ok", claudeCode: "ok" }); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); db.close(); });
  function seat() {
    const rig = setup.rigRepo.createRig("selected");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), { runtime: "codex", model: "configured-model" });
    const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("operator-agent@selected"));
    seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%1" });
    setup.tmuxAdapter.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
    return { rig, node, session };
  }
  function post(rigId: string, revision: string, action = "fresh") {
    return setup.app.request(`/api/startup/${rigId}/operator.agent`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, revision }) });
  }
  it("prepares the installed kernel definition once without launching any occupant", async () => {
    vi.stubEnv("OPENRIG_WORKSPACE_ROOT", existingRigRoot("kernel-workspace")); // the kernel launches into workspace.root, which must exist (OF-63)
    setup = createTestApp(db, { podInstantiatorFsOps: { exists: existsSync, readFile: (path) => readFileSync(path, "utf8") } });
    const request = () => setup.app.request("/api/startup/kernel", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "codex" }) });
    const first = await request();
    const body = (await first.json()) as { ok: boolean; rigId: Parameters<typeof setup.rigRepo.getRig>[0] };
    expect(body).toMatchObject({ ok: true, rigId: expect.any(String) as unknown });
    expect(first.status).toBe(200);
    expect(must(setup.rigRepo.getRig(body.rigId)).nodes.map((node) => node.logicalId).sort())
      .toEqual(["advisor.lead", "operator.agent", "operator.human", "queue.worker"]);
    expect(setup.sessionRegistry.getSessionsForRig(body.rigId)).toEqual([]);
    expect(Reflect.get(setup.tmuxAdapter, "createSession")).not.toHaveBeenCalled();
    const second = await request();
    expect(await second.json()).toMatchObject({ ok: true, rigId: body.rigId, reused: true });
  });
  it("rejects a changed occupant or model before invoking fresh launch", async () => {
    const { rig, node } = seat(); const revision = startupRevision(db, node);
    db.prepare("UPDATE nodes SET model = ? WHERE id = ?").run("changed-model", node.id);
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const response = await post(rig.id, revision);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "selection_changed" });
    expect(launch).not.toHaveBeenCalled();
  });
  it("does not replace an unprobeable pane", async () => {
    const { rig, node } = seat();
    (Reflect.get(setup.tmuxAdapter, "probeSession") as ReturnType<typeof vi.fn<typeof setup.tmuxAdapter.probeSession>>).mockRejectedValue(new Error("tmux unavailable"));
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const response = await post(rig.id, startupRevision(db, node));
    expect(await response.json()).toMatchObject({ ok: false, code: "unverified" });
    expect(launch).not.toHaveBeenCalled();
  });
  it("checks provider prerequisite before fresh and keeps stored model/history", async () => {
    const { rig, node, session } = seat();
    vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "unavailable", claudeCode: "ok" });
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const response = await post(rig.id, startupRevision(db, node));
    expect(await response.json()).toMatchObject({ code: "provider_prerequisite", freshAllowed: false });
    expect(launch).not.toHaveBeenCalled();
    expect(must(must(setup.rigRepo.getRig(rig.id)).nodes[0]).model).toBe("configured-model");
    expect(setup.sessionRegistry.getSessionsForRig(rig.id).map((s) => s.id)).toEqual([session.id]);
    const readback = await setup.app.request(`/api/startup/${rig.id}`);
    expect(((await readback.json()) as { seats: unknown[] }).seats[0]).toMatchObject({ freshAllowed: false, prerequisite: expect.stringContaining("unauthenticated") as unknown });
  });
  it.each([
    ["codex", false], ["claude-code", false], ["terminal", true], [null, true], ["other-runtime", true],
  ])("previews runtime %s with the shared prerequisite rule", async (runtime, available) => {
    const { rig, node } = seat();
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, node.id);
    vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "unavailable", claudeCode: "unavailable" });
    const response = await setup.app.request(`/api/startup/${rig.id}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { seats: { runtime: string | null; freshAllowed: boolean; prerequisite?: string }[] };
    expect(body.seats[0]).toMatchObject({ runtime, freshAllowed: available });
    if (available) expect(body.seats[0]).not.toHaveProperty("prerequisite");
    else {
      if (typeof runtime !== "string") throw new Error("unavailable fixture runtime missing");
      expect(body.seats[0]?.prerequisite).toBe(`${runtime} is unavailable or unauthenticated. Repair it and retry; fresh history cannot repair this prerequisite.`);
    }
  });
  // workspaces-43k2.59 F401 (mutation survivors M6, M9): the route's wiring of the shared rules, not only the rules themselves.
  it.each([
    ["codex", { codex: "unavailable", claudeCode: "ok" }], ["claude-code", { codex: "ok", claudeCode: "unavailable" }],
  ] as const)("POST /kernel refuses %s when that runtime is unavailable, whatever the other runtime says", async (runtime, auth) => {
    vi.mocked(defaultProbeRuntimes).mockResolvedValue(auth);
    const response = await setup.app.request("/api/startup/kernel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "provider_prerequisite" });
  });
  it("a fresh start is offered only while the seat's pane is stopped, its runtime available", async () => {
    const { rig } = seat();
    const offered = async () => ((await (await setup.app.request(`/api/startup/${rig.id}`)).json()) as { seats: { freshAllowed: boolean; observed: { state: string } }[] }).seats[0];
    expect(await offered()).toMatchObject({ freshAllowed: true, observed: { state: "stopped" } });  // positive control: same seat, stopped
    (Reflect.get(setup.tmuxAdapter, "probeSession") as ReturnType<typeof vi.fn<typeof setup.tmuxAdapter.probeSession>>).mockRejectedValue(new Error("tmux unavailable"));
    expect(await offered()).toMatchObject({ freshAllowed: false, observed: { state: "unverified" } });
  });
  it("reports unavailable transport without authorizing fresh replacement", async () => {
    const { rig, node } = seat();
    (Reflect.get(setup.tmuxAdapter, "probeSession") as ReturnType<typeof vi.fn<typeof setup.tmuxAdapter.probeSession>>).mockResolvedValue({ state: "transport_unavailable", cause: "no server" });
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const response = await post(rig.id, startupRevision(db, node));
    expect(await response.json()).toMatchObject({ ok: false, code: "transport_unavailable" });
    expect(launch).not.toHaveBeenCalled();
  });
  // OF-44 N1: the TUI list (GET) and its resume action (POST) forecast from the same plan. A seat whose continuity is
  // 'restoring' is skipped by restore, so the action must not launch it as a resume (the GET already says fresh-primed).
  describe("resume of a seat with a resumable snapshot", () => {
    function resumableSeat(continuity: string | null) {
      const { rig, node, session } = seat();
      db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES ('pod-1', ?, 'operator', 'Operator')").run(rig.id);
      db.prepare("UPDATE nodes SET pod_id = 'pod-1' WHERE id = ?").run(node.id);
      forceSessionStatus(setup.sessionRegistry, session.id, "running");
      updateResumeToken(setup.sessionRegistry, session.id, "codex_id", "tok-1", "adoption");
      setup.snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
      if (continuity) db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES ('pod-1', ?, ?)").run(node.id, continuity);
      return Promise.resolve({ rig, node: must(must(setup.rigRepo.getRig(rig.id)).nodes[0]) });
    }
    it.each([["restoring", true], [null, false]])("continuity %s: resume is refused before launch = %s", async (continuity, refused) => {
      const { rig, node } = await resumableSeat(continuity);
      const { RestoreOrchestrator } = await import("../src/domain/restore-orchestrator.js");
      const launch = vi.spyOn(RestoreOrchestrator.prototype, "launchSingleNode").mockResolvedValue(stubOf({ ok: true as const, launched: [stubOf({ nodeId: node.id, logicalId: node.logicalId, status: "resumed" as const })] }));
      const response = await post(rig.id, startupRevision(db, node), "resume");
      const body = await response.json();
      if (refused) {
        expect(body).toMatchObject({ ok: false, code: "resume_unavailable" });
        expect(launch).not.toHaveBeenCalled();
      } else {
        expect(launch, JSON.stringify(body)).toHaveBeenCalledTimes(1);
      }
    });
  });
  it("serializes repeated fresh requests and passes exact scope to the existing lifecycle", async () => {
    const { rig, node } = seat(); const revision = startupRevision(db, node);
    type LaunchFreshResult = Awaited<ReturnType<SeatLifecycleService["launchFresh"]>>;
    let finish!: (value: LaunchFreshResult) => void;
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh").mockImplementation(() => new Promise<LaunchFreshResult>((resolve) => { finish = resolve; }));
    const first = post(rig.id, revision);
    await vi.waitFor(() => { expect(launch).toHaveBeenCalledTimes(1); });
    const second = await post(rig.id, revision);
    expect(await second.json()).toMatchObject({ code: "operation_in_progress" });
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ seatRef: "operator-agent@selected", fresh: true, stop: false, reason: expect.stringContaining(revision) as unknown }));
    // OF-38: this action cannot pass --startup-from, so a refusal must name the CLI command, not the flag.
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ storedEscape: "command" }));
    finish(stubOf<LaunchFreshResult>({ ok: false, code: "startup_context_missing", message: "fixture refuses launch" }));
    await first;
    expect(launch).toHaveBeenCalledTimes(1);
  });

  // workspaces-43k2.19: an archived rig runs nothing. The fresh action names the seat by its rig's NAME, and a name reaches only
  // unarchived rigs, so with a live same-name rig it would start that rig's seat; the route asks the domain rule first.
  it("refuses a seat of an archived rig with 409 rig_archived and launches nothing, even beside a live same-name rig", async () => {
    const { rig, node } = seat();
    const revision = startupRevision(db, node);
    expect(setup.rigRepo.archiveRig(rig.id)).toBe(true);
    const live = setup.rigRepo.createRig("selected");
    setup.rigRepo.addNode(live.id, mintLogicalId("operator.agent"), { runtime: "codex", model: "configured-model" });
    const launch = vi.spyOn(SeatLifecycleService.prototype, "launchFresh");
    const res = await post(rig.id, revision);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "rig_archived" });
    expect(launch).not.toHaveBeenCalled();
  });
});

// workspaces-egy6.9 (F011, HEX-003): one rule set for provisioning the kernel, entered by two doors.
describe("kernel provisioning: POST /api/startup/kernel and the daemon's auto-boot decide alike", () => {
  const specsDir = fileURLToPath(new URL("../specs", import.meta.url));
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  async function decide(live: number, archived: number) {
    const db = createFullTestDb();
    try {
      vi.stubEnv("OPENRIG_WORKSPACE_ROOT", existingRigRoot("kernel-workspace"));
      vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "ok", claudeCode: "ok" });
      const setup = createTestApp(db, { podInstantiatorFsOps: { exists: existsSync, readFile: (path) => readFileSync(path, "utf8") } });
      const liveIds = Array.from({ length: live }, () => setup.rigRepo.createRig("kernel").id);
      for (let i = 0; i < archived; i++) setup.rigRepo.archiveRig(setup.rigRepo.createRig("kernel").id);
      const bootstrap = vi.spyOn(setup.bootstrapOrchestrator, "bootstrap").mockResolvedValue({ runId: "r", status: "completed", stages: [], errors: [], warnings: [] });
      await bootKernelIfNeeded({ clock: systemClock, host: fixedHostEnvironment(), env: {}, files: nodeLifecycleFiles, credentialFiles: nodeCredentialFileReader, authStatus: nodeAuthProbe, rigRepo: setup.rigRepo,
        sessionRecords: setup.sessionRegistry.sessionRecords, eventBus: setup.eventBus, bootstrapOrchestrator: setup.bootstrapOrchestrator,
        specsDir, cwdOverride: specsDir, probeRuntimes: () => Promise.resolve({ claudeCode: "ok", codex: "ok" }), log: () => { return; }, degradedTimeoutMs: 0 });
      const response = await setup.app.request("/api/startup/kernel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime: "codex" }) });
      const body = await response.json() as Record<string, unknown>;
      const newRigId = body["reused"] === undefined ? body["rigId"] : undefined;
      const created = response.status === 200 && typeof newRigId === "string" ? setup.rigRepo.getRig(mintRigId(newRigId)) : null;
      return { liveIds, autoBootFired: bootstrap.mock.calls.length > 0, status: response.status, body,
        createdRuntimes: created ? Object.fromEntries(created.nodes.map((node) => [node.logicalId, node.runtime])) : null };
    } finally { db.close(); }
  }
  it.each([
    { live: 0, archived: 0, creates: true }, { live: 0, archived: 1, creates: true },
    { live: 1, archived: 0, creates: false }, { live: 1, archived: 1, creates: false },
    { live: 2, archived: 0, creates: false }, { live: 2, archived: 1, creates: false },
  ])("$live live and $archived archived kernel rigs: auto-boot fires = route creates = $creates", async ({ live, archived, creates }) => {
    const result = await decide(live, archived);
    expect(result.autoBootFired, JSON.stringify(result.body)).toBe(creates);
    if (live === 0) { expect(result.body["ok"]).toBe(true); expect(typeof result.body["rigId"]).toBe("string"); }
    if (live === 0) expect(result.body["reused"]).toBeUndefined();
    if (live === 0) expect(result.createdRuntimes).toEqual({ "advisor.lead": "codex", "operator.agent": "codex", "operator.human": "terminal", "queue.worker": "codex" });
    if (live === 1) expect(result.body).toMatchObject({ ok: true, reused: true, rigId: result.liveIds[0] });
    if (live >= 2) { expect(result.status).toBe(409); expect(result.body["ok"]).toBe(false); expect(String(result.body["message"])).toContain("More than one kernel"); }
  });
  describe("starting a never-occupied kernel seat", () => {
    const agentRef = "local:agents/operator/agent";
    async function start(runtime: string, ref: string, opts: { archived?: boolean } = {}) {
      const db = createFullTestDb();
      try {
        vi.stubEnv("OPENRIG_WORKSPACE_ROOT", existingRigRoot("kernel-workspace"));
        const setup = createTestApp(db);
        const rig = setup.rigRepo.createRig("kernel");
        const node = setup.rigRepo.addNode(rig.id, mintLogicalId("operator.agent"), { runtime, agentRef: ref });
        if (opts.archived) expect(setup.rigRepo.archiveRig(rig.id)).toBe(true);
        setup.tmuxAdapter.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
        const { PodRigInstantiator } = await import("../src/domain/rigspec-instantiator.js");
        const launch = vi.spyOn(PodRigInstantiator.prototype, "launchBinding").mockResolvedValue({ status: "failed", error: "fixture" });
        const response = await setup.app.request(`/api/startup/${rig.id}/operator.agent`, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "start", revision: startupRevision(db, node) }) });
        return { launch, body: await response.json() as Record<string, unknown> };
      } finally { db.close(); }
    }
    it.each(["codex", "claude-code"])("launches a %s seat that matches the definition its own runtime selects", async (runtime) => {
      const { launch, body } = await start(runtime, agentRef);
      expect(JSON.stringify(body)).not.toContain("differs from the installed definition");
      expect(launch).toHaveBeenCalledTimes(1);
    });
    it("refuses a seat whose agent differs from the installed definition, and launches nothing", async () => {
      const { launch, body } = await start("codex", "local:agents/operator/changed");
      expect(String(body["message"])).toContain("differs from the installed definition");
      expect(launch).not.toHaveBeenCalled();
    });
    // workspaces-43k2.19: a replaced kernel generation is archived; its seats are not started.
    it("refuses a seat of an archived kernel rig with rig_archived, and launches nothing", async () => {
      const { launch, body } = await start("codex", agentRef, { archived: true });
      expect(body).toMatchObject({ ok: false, code: "rig_archived" });
      expect(launch).not.toHaveBeenCalled();
    });
  });
});
