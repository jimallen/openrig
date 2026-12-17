import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { clockFrom } from "./helpers/clock-from.js";
import { clockReading } from "./helpers/clock-reading.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { attachAgentActivity } from "../src/domain/node-inventory.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { sessionName } from "../src/domain/session-name.js";
import { logicalId } from "../src/domain/logical-id.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import { stubOf, tmuxStub } from "./helpers/tmux-stub.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { classifyPaneActivity, classifyStyledFrame, probeSessionActivity, SessionTransport } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { HealthPolicyStore } from "../src/domain/health/health-policy.js";
import { HealthDiagnosisService } from "../src/domain/health/health-diagnosis.js";
import { HealthProjectionService } from "../src/domain/health/health-detectors.js";
import { adaptQueueTransitionEvidence, boundHealthEvidence, deriveHealthSourceFreshness } from "../src/domain/health/health-projection.js";
import { nodeHealthPolicyFiles } from "../src/adapters/node-health-files.js";
import { delegatedPostureFixture } from "./helpers/delegated-posture.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { parseInstant, type Instant } from "../src/domain/time-values.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { runWorkflowBootSweep } from "../src/domain/workflow/workflow-boot-sweep.js";
import { WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS } from "../src/domain/workflow/workflow-deadline.js";
import { fixedHostEnvironment, testHostRegistryPath } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { must } from "./helpers/must.js";

const spec = `workflow:
  id: k0wy-staged
  version: 1
  entry:
    role: worker
  roles:
    worker:
      preferred_targets:
        - worker@test
  steps:
    - id: work
      actor_role: worker
      allowed_exits:
        - done
`;

const ACTIVE_UNPARSEABLE_PANE = ["✻ Onioning… (2m 38s · ↓ 10.9k tokens · thought for 8s)", "unparseable composer region", "⏵⏵ bypass permissions on (shift+tab to cycle)"].join("\n");

describe("workspaces-k0wy staged wake", () => {
  it("recognizes the recorded tall Claude draft", () => {
    // Claude 2.1.333 at 80x200, private synthetic draft; captured screen's last 50 rows.
    const pane = readFileSync(new URL("./fixtures/u05k-claude-tall-draft.txt", import.meta.url), "utf8");
    expect(classifyPaneActivity(pane)).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });
  it("keeps the styled tall capture as a draft rather than a faint suggestion", () => {
    const pane = readFileSync(new URL("./fixtures/u05k-claude-tall-draft.txt", import.meta.url), "utf8");
    const styled = classifyStyledFrame(pane);
    expect(styled.asIs).toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(styled.suggestion).toBeNull();
  });
  it.each([["", "agent_idle", "idle_status_bar"], ["hello", "attention", "prompt_draft"]] as const)("classifies a clipped 80x3 Claude prompt with %j", (input, state, reason) => {
    const pane = [`❯ ${input}`, "────────────────────────────────────────────────────────────────────────────────", "  ⏵⏵ accept edits on (shift+tab to cycle)"].join("\n");
    expect(classifyPaneActivity(pane)).toMatchObject({ state, reason });
  });
  it("keeps visible continuation after an empty clipped prompt as a draft", () => {
    const pane = ["❯ ", "continuation of unsent draft", "────────────────────", "  ⏵⏵ accept edits on (shift+tab to cycle)"].join("\n");
    expect(classifyPaneActivity(pane)).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });
  it("uses exactly 50 split rows when the upper frame crosses the window boundary", () => {
    const rows = ["────────────────────", "❯ ", ...Array<string>(46).fill(""), "────────────────────", "  ⏵⏵ accept edits on (shift+tab to cycle)"];
    expect(rows).toHaveLength(50);
    expect(classifyPaneActivity(rows.join("\n"))).toMatchObject({ state: "unknown", reason: "no_activity_signal" });
    expect(classifyPaneActivity([...rows, ""].join("\n"))).toMatchObject({ state: "agent_idle", reason: "idle_status_bar" });
  });
  it("protects a clipped frame even when its visible draft is blank", () => {
    const pane = [...Array<string>(50).fill(""), "────────────────────", "", "  ⏵⏵ accept edits on (shift+tab to cycle)"].join("\n");
    expect(classifyPaneActivity(pane)).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });
  it("protects a tall draft containing a border-looking line", () => {
    const pane = readFileSync(new URL("./fixtures/u05k-claude-tall-draft.txt", import.meta.url), "utf8");
    const lines = pane.split("\n");
    lines[3] = "────────────────────────────────────────────────────────────────────────────────";
    expect(classifyPaneActivity(lines.join("\n"))).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });
  it("protects a short capture whose Claude upper frame is missing", () => {
    const pane = ["partial content", "────────────────────", "  ⏵⏵ accept edits on (shift+tab to cycle)"].join("\n");
    expect(classifyPaneActivity(pane)).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });
  it("does not borrow a Codex shortcuts footer as a clipped Claude frame", () => {
    const pane = ["prior output", "────────────────────", "  ? for shortcuts · 2 shells"].join("\n");
    expect(classifyPaneActivity(pane).state).toBe("unknown");
  });
  it.each([["", "agent_idle", "idle_status_bar"], ["hello", "attention", "prompt_draft"]] as const)("keeps complete short Claude frame %j at %s", (input, state, reason) => {
    const frame = ["● Ready.", "────────────────────", `❯ ${input}`, "────────────────────", "  ⏵⏵ accept edits on (shift+tab to cycle)"].join("\n");
    expect(classifyPaneActivity(frame)).toMatchObject({ state, reason });
  });
  it("recognizes the recorded Claude pane with staged pasted text as a draft", () => {
    const pane = readFileSync(new URL("./fixtures/walk-staged-specimen/pane-single-piece-2.txt", import.meta.url), "utf8");
    expect(classifyPaneActivity(pane)).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });
  it("refuses an ambiguous Claude frame when the recorded input marker is missing", () => {
    const pane = readFileSync(new URL("./fixtures/walk-staged-specimen/pane-single-piece-2.txt", import.meta.url), "utf8");
    const damaged = pane.replace("❯ ", "");
    expect(damaged).not.toBe(pane);
    expect(classifyPaneActivity(damaged)).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it("does not borrow an old empty prompt across unrelated output to trust a mode footer", () => {
    const pane = ["❯ ", "unrelated output", "  ⏵⏵ bypass permissions on (shift+tab to cycle)"].join("\n");
    expect(classifyPaneActivity(pane).state).toBe("unknown");
  });

  it("does not infer composer safety from an active status when the composer is unparseable", () => {
    expect(classifyPaneActivity(ACTIVE_UNPARSEABLE_PANE).state).toBe("unknown");
  });

  it("an empty Claude composer needs exactly one live capture", async () => {
    const capture = vi.fn(() => Promise.resolve("❯ "));
    const tmux = tmuxStub({ probeSession: () => Promise.resolve({ state: "present" as const }), getPaneCommand: () => Promise.resolve("claude"), capturePaneContent: capture });
    const activity = await probeSessionActivity({ clock: systemClock, sessionName: "worker@test", runtime: "claude-code", attachmentType: "tmux", tmuxAdapter: tmux, host: fixedHostEnvironment() });
    expect(activity.state).toBe("idle");
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it.each(["./fixtures/walk-staged-specimen/pane-single-piece-2.txt", "./fixtures/u05k-claude-tall-draft.txt"])("the structural activity cache exposes %s as needing attention", async (fixture) => {
    const pane = readFileSync(new URL(fixture, import.meta.url), "utf8");
    const service = new SeatStructuralActivityService({ capturePaneContent: () => Promise.resolve(pane) }, systemClock);
    expect(await service.pollSeat(sessionName("worker@test"))).toMatchObject({ state: "attention", reason: "prompt_draft" });
    expect(service.getStructuralActivity(sessionName("worker@test"))).toMatchObject({ state: "attention", reason: "prompt_draft" });
  });

  it.each(["./fixtures/walk-staged-specimen/pane-single-piece-2.txt", "./fixtures/u05k-claude-tall-draft.txt"])("the node inventory live fallback exposes %s as needing input", async (fixture) => {
    const pane = readFileSync(new URL(fixture, import.meta.url), "utf8");
    let captures = 0;
    const tmux = tmuxStub({ probeSession: () => Promise.resolve({ state: "present" as const }), getPaneCommand: () => Promise.resolve("claude"),
      capturePaneContent: () => { captures++; return Promise.resolve(pane); } });
    const entries = [stubOf<NodeInventoryEntry>({ canonicalSessionName: sessionName("worker@test"), runtime: "claude-code", attachmentType: "tmux", logicalId: logicalId("worker") })];
    const rows = await attachAgentActivity(entries, { host: fixedHostEnvironment(), clock: systemClock, tmuxAdapter: tmux, captureFallback: true });
    expect(must(rows[0]).agentActivity).toMatchObject({ state: "needs_input", reason: "prompt_draft" });
    expect(captures).toBe(2);
  });

  it.each([
    ["STUCK boot sweep", "enter"], ["Mission Control resolution", "enter"], ["health re-presentation", "enter"],
    ["STUCK boot sweep", "paste"], ["Mission Control resolution", "paste"], ["health re-presentation", "paste"],
    ["STUCK boot sweep", "fresh-draft"], ["STUCK boot sweep", "fresh-empty"], ["STUCK boot sweep", "fresh-blind"], ["STUCK boot sweep", "fresh-active-unparseable"], ["STUCK boot sweep", "later-delivered"], ["STUCK boot sweep", "other-node-delivered"],
    ["STUCK boot sweep", "same-time-delivered"], ["STUCK boot sweep", "earlier-delivered"], ["STUCK boot sweep", "later-indeterminate"], ["STUCK boot sweep", "later-native"],
    ["two blind re-nudges", "enter"], ["refusals then delivered", "enter"], ["direct blind nudge", "enter"], ["different qitem same node", "enter"], ["first nudge", "first-draft"], ["first nudge", "first-empty"], ["first nudge", "first-blind"], ["first nudge", "first-active-unparseable"], ["first nudge", "first-blind-legacy"], ["first nudge", "first-blind-other-node"], ["first wake drain", "first-draft"], ["first wake drain", "first-empty"], ["first wake drain", "first-blind"], ["content message", "first-draft"], ["content message", "no-hook-tall-draft"], ["content message", "stale-tall-draft"], ["direct nudge", "first-draft"], ["direct nudge", "first-tall-draft"], ["direct nudge", "first-empty"], ["direct nudge", "no-hook-draft"], ["direct nudge", "no-hook-empty"], ["direct terminal nudge", "first-blind"], ["direct fake outcome", "first-fake-failed"], ["direct fake outcome", "first-fake-clear"],
  ] as const)("%s: repeat admission after %s", async (path, failedStage) => {
    const db = createDb();
    const dir = mkdtempSync(join(tmpdir(), "k0wy-private-"));
    try {
      migrate(db, ALL_MIGRATIONS);
      db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
        INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker');
        INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1');
        INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh');
        INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running');`);
      const tmux = new TmuxAdapter(() => Promise.resolve(""));
      tmux.deliveryGuard = composeSeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
      vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "present" });
      vi.spyOn(tmux, "getPaneCommand").mockResolvedValue("bash");
      const pastes: string[] = [];
      let pane = "";
      const capture = vi.spyOn(tmux, "capturePaneContent").mockImplementation(() => Promise.resolve(pane));
      const paste = vi.spyOn(tmux, "sendMessage").mockImplementation((_session, text) => {
        if (failedStage === "paste") return Promise.resolve({ ok: false, code: "paste_refused", message: "paste refused" });
        pastes.push(text); return Promise.resolve({ ok: true });
      });
      const enter = vi.spyOn(tmux, "submitInput").mockImplementation(() =>
        Promise.resolve(failedStage !== "paste" ? { ok: false, code: "enter_refused", message: "enter refused" } : { ok: true }));
      const sessionRecords = new SqliteSessionRecords(db);
      const bus = new EventBus(new SqliteRigEventLog(db));
      const agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: bus });
      const outboxPorts = testOutboxPorts(db);
      const fakeOutcome = path === "direct fake outcome"
        ? vi.spyOn(outboxPorts.outbox, "lastTypedOutcome").mockReturnValue(failedStage === "first-fake-failed" ? { detail: "submit_failed" } : null)
        : null;
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),
        seatWriter: new SqliteSeatWriter(db, new SessionRegistry(sessionRecords)), outboxPorts,
        host: fixedHostEnvironment(), tmuxAdapter: tmux, rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)),
        sessionRecords, agentActivityStore, sleep: () => Promise.resolve() });
      const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, transport,
        loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
      queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
      const watchdogJobsRepo = new SqliteWatchdogJobs(db, systemClock);
      const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES,
        db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo, watchdogJobsRepo });
      if (path === "first nudge" || path === "first wake drain" || path === "content message" || path === "direct nudge" || path === "direct terminal nudge" || path === "direct fake outcome") {
        if (failedStage.endsWith("tall-draft")) db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = 'a'").run();
        if (!failedStage.startsWith("no-hook")) {
          expect(agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "worker@test", hookEvent: "Stop", ...(failedStage === "stale-tall-draft" ? { occurredAt: new Date(Date.now() - 30_000).toISOString() } : {}) }).ok).toBe(true);
          expect(agentActivityStore.getLatestForNode({ sessionName: "worker@test", now: new Date() })).toMatchObject({ state: "idle", evidenceSource: "runtime_hook", stale: false });
        }
        pane = failedStage === "first-active-unparseable" ? ACTIVE_UNPARSEABLE_PANE : failedStage.endsWith("tall-draft") ? readFileSync(new URL("./fixtures/u05k-claude-tall-draft.txt", import.meta.url), "utf8") : failedStage.endsWith("draft") ? readFileSync(new URL("./fixtures/walk-staged-specimen/pane-single-piece-2.txt", import.meta.url), "utf8") : failedStage.endsWith("empty") ? "❯ " : "";
        enter.mockResolvedValue({ ok: true });
        if (failedStage === "first-blind-legacy" || failedStage === "first-blind-other-node") {
          db.prepare("INSERT INTO nodes(id,rig_id,logical_id) VALUES ('other','rig','other')").run();
          db.prepare(`INSERT INTO outbox_entries(outbox_id,sender_session,destination_session,body,ts_dispatched,delivery_state,delivery_path,ack_evidence,ack_detail,target_node_id,target_node_recorded)
            VALUES ('older-private','other@test','worker@test','private',?,'indeterminate','tmux','render_unconfirmed','submit_failed',?,?)`)
            .run(new Date().toISOString(), failedStage === "first-blind-legacy" ? null : "other", failedStage === "first-blind-legacy" ? 0 : 1);
        }
        if (path === "content message" || path === "direct nudge" || path === "direct terminal nudge" || path === "direct fake outcome") {
          if (path === "direct terminal nudge") db.prepare("UPDATE nodes SET runtime = 'terminal' WHERE id = 'a'").run();
          const result = await transport.send("worker@test", "private content", { messageClass: path === "content message" ? "content" : "nudge", deliveryId: "private-content" });
          if (failedStage.endsWith("tall-draft")) expect(pastes).toHaveLength(0);
          if (path === "content message" && failedStage.endsWith("tall-draft")) expect(result).toMatchObject({ ok: false, reason: "target_needs_input" });
          else if ((path === "direct nudge" && failedStage.endsWith("draft")) || failedStage === "first-fake-failed") expect(result).toMatchObject({ ok: false, sent: false, reason: "target_needs_input" });
          else expect(result.ok).toBe(true);
          if (fakeOutcome) expect(fakeOutcome).toHaveBeenCalledWith("a");
          if (path === "content message" && !failedStage.endsWith("tall-draft")) expect(capture).not.toHaveBeenCalled();
          if (path === "content message" && failedStage.endsWith("tall-draft")) expect(capture).toHaveBeenCalledTimes(2);
          if (path === "direct nudge" && failedStage === "first-tall-draft") expect(capture).toHaveBeenCalledTimes(2);
          if (path === "direct terminal nudge") expect(capture).toHaveBeenCalledTimes(1);
        } else {
          const item = await queueRepo.create({ sourceSession: "ops@test", destinationSession: "worker@test", body: "private item", nudge: path === "first wake drain" });
          if (path === "first nudge") await queueRepo.maybeNudge(item.qitemId, "worker@test", true, "ops@test");
          else await vi.waitFor(() => { expect(queueRepo.getById(item.qitemId)?.lastNudgeAttempt).not.toBeNull(); });
        }
      } else if (path === "health re-presentation") {
        let now = new Date().toISOString();
        const clock = { now: () => parseInstant(now) };
        const policy = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), nodeHealthPolicyFiles(dir), clock);
        const evidence = [adaptQueueTransitionEvidence({ transitionId: 1, qitemId: qitemId("lineage"), ts: now as Instant,
          state: "in-progress", actorSession: "worker@test", identityProvenance: "transport:v1" }, 0)];
        const observation = { kind: "coordination-lineage" as const, scope: { type: "rig" as const, rigId: rigId("rig") },
          episodeStartedAt: now, lastObservedAt: now, lineageId: qitemId("lineage"), coordinationTransitions: 257,
          productStateChanges: 0, boundedAuthority: false, reviewReturns: 0, candidateChanges: 0, newRiskClasses: 0,
          source: boundHealthEvidence(evidence, { source: "mixed", startedAt: now, endedAt: now, limit: 200, retentionSeconds: 86400 },
            deriveHealthSourceFreshness({ evaluatedAt: now, newestSourceAt: now, maxAgeSeconds: 600, available: true })) };
        const projection = new HealthProjectionService({ read: () => [observation] }, () => policy.read(), delegatedPostureFixture, clock);
        const service = new HealthDiagnosisService({ queue: queueRepo, projection, policy, clock, authority: () => [] });
        const settings = policy.read().policy;
        policy.apply({ ...settings, freshnessSeconds: 86400, diagnosis: { ...settings.diagnosis, enabled: true, owner: "worker@test", cooldownSeconds: 60 } }, "ops@test");
        const first = await service.evaluate("ops@test", true);
        const id = must(first.actions[0]).qitemId;
        await vi.waitFor(() => { expect(queueRepo.getById(id)?.lastNudgeWireResult).toContain(failedStage !== "paste" ? "not submitted (Enter failed)" : "paste refused"); });
        expect(pastes).toHaveLength(failedStage !== "paste" ? 1 : 0);
        enter.mockResolvedValue({ ok: true });
        paste.mockImplementation((_session, text) => { pastes.push(text); return Promise.resolve({ ok: true }); });
        now = new Date(Date.parse(now) + 61_000).toISOString();
        const again = await service.evaluate("ops@test", true);
        expect(again.actions[0]).toMatchObject({ action: "represent", qitemId: id });
      } else {
        const specPath = join(dir, "spec.yaml");
        writeFileSync(specPath, spec);
        const instance = await runtime.instantiate({ specPath, rootObjective: "private staged wake", createdBySession: "ops@test" });
        expect(pastes).toHaveLength(failedStage !== "paste" ? 1 : 0);
        expect(queueRepo.getById(instance.entryQitemId)?.lastNudgeWireResult).toContain(failedStage !== "paste" ? "not submitted (Enter failed)" : "paste refused");
        enter.mockResolvedValue({ ok: true });
        paste.mockImplementation((_session, text) => { pastes.push(text); return Promise.resolve({ ok: true }); });
        if (["later-delivered", "other-node-delivered", "same-time-delivered", "earlier-delivered", "later-indeterminate", "later-native"].includes(failedStage)) {
          const first = db.prepare("SELECT ts_dispatched FROM outbox_entries WHERE ack_detail = 'submit_failed'").get() as { ts_dispatched: string };
          const offset = failedStage === "same-time-delivered" ? 0 : failedStage === "earlier-delivered" ? -1000 : 1000;
          const at = new Date(Date.parse(first.ts_dispatched) + offset).toISOString();
          db.prepare("INSERT INTO nodes(id,rig_id,logical_id) VALUES ('other','rig','other')").run();
          const otherNode = failedStage === "other-node-delivered";
          const indeterminate = failedStage === "later-indeterminate";
          db.prepare(`INSERT INTO outbox_entries(outbox_id,sender_session,destination_session,body,ts_dispatched,delivery_state,delivered_at,delivery_path,ack_evidence,ack_detail,target_node_id,target_node_recorded)
            VALUES ('later-private','other@test',?,'private',?,?,?,?,?,?,?,1)`)
            .run(otherNode ? "other@test" : "worker@test", at, indeterminate ? "indeterminate" : "delivered", indeterminate ? null : at,
              failedStage === "later-native" ? "native" : "tmux", indeterminate ? "render_unconfirmed" : "render_verified", indeterminate ? "another outcome" : null, otherNode ? "other" : "a");
        }
        if (failedStage === "fresh-draft" || failedStage === "fresh-empty" || failedStage === "fresh-blind" || failedStage === "fresh-active-unparseable") {
          expect(agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "worker@test", hookEvent: "Stop" }).ok).toBe(true);
          expect(agentActivityStore.getLatestForNode({ sessionName: "worker@test", now: new Date() })).toMatchObject({ state: "idle", evidenceSource: "runtime_hook", stale: false });
          pane = failedStage === "fresh-draft"
            ? readFileSync(new URL("./fixtures/walk-staged-specimen/pane-single-piece-2.txt", import.meta.url), "utf8")
            : failedStage === "fresh-empty" ? "❯ " : failedStage === "fresh-active-unparseable" ? ACTIVE_UNPARSEABLE_PANE : "";

        }
        if (path === "STUCK boot sweep") {
          const past = new Date(Date.now() - (WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS + 120) * 1000).toISOString();
          db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, instance.entryQitemId);
          const result = await runWorkflowBootSweep({ clock: clockFrom(() => new Date()), instanceStore: runtime.instanceStore, queueRepo, watchdogJobsRepo });
          expect(result.stuckSurfaced).toBe(1);
        } else if (path === "direct blind nudge") {
          const result = await transport.send("worker@test", "private second nudge", { messageClass: "nudge", deliveryId: "private-second", actorSession: "different@test" });
          expect(result).toMatchObject({ ok: false, sent: false, reason: "target_needs_input", activity: { reason: "staged_text_unconfirmed" } });
          expect(result.error).toContain("could not be read");
        } else if (path === "different qitem same node") {
          const other = await queueRepo.create({ sourceSession: "other@test", destinationSession: "worker@test", body: "private second item", nudge: false });
          await queueRepo.maybeNudge(other.qitemId, "worker@test", true, "other@test");
        } else if (path === "two blind re-nudges" || path === "refusals then delivered") {
          await queueRepo.maybeNudge(instance.entryQitemId, "worker@test", true, "first@test");
          expect(pastes).toHaveLength(1);
          await queueRepo.maybeNudge(instance.entryQitemId, "worker@test", true, "second@test");
          if (path === "refusals then delivered") {
            expect(pastes).toHaveLength(1);
            const last = db.prepare("SELECT ts_dispatched FROM outbox_entries ORDER BY ts_dispatched DESC, rowid DESC LIMIT 1").get() as { ts_dispatched: string };
            const later = new Date(Date.parse(last.ts_dispatched) + 1000).toISOString();
            db.prepare(`INSERT INTO outbox_entries(outbox_id,sender_session,destination_session,body,ts_dispatched,delivery_state,delivered_at,delivery_path,ack_evidence,target_node_id,target_node_recorded)
              VALUES ('after-refusals','other@test','worker@test','private',?,'delivered',?,'tmux','render_verified','a',1)`).run(later, later);
            await queueRepo.maybeNudge(instance.entryQitemId, "worker@test", true, "third@test");
          }
        } else {
          queueRepo.claim({ qitemId: instance.entryQitemId, destinationSession: "worker@test" });
          queueRepo.update({ qitemId: instance.entryQitemId, actorSession: "worker@test", state: "blocked", blockedOn: "human@kernel",
            summary: "Choose a direction", evidenceRef: "private/options.md" });
          const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
          const contract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog }), queueRepo });
          await contract.act({ verb: "resolve", qitemId: instance.entryQitemId, actorSession: "human@kernel", decision: "private decision" });
          expect(queueRepo.getById(instance.entryQitemId)?.state).toBe("in-progress");
          expect(queueRepo.transitionLog.listForQitem(instance.entryQitemId).some((entry) => entry.transitionNote === "private decision")).toBe(true);
        }
      }
      expect(pastes).toHaveLength(path === "content message" && !failedStage.endsWith("tall-draft") ? 1 : failedStage === "fresh-draft" ? 1 : failedStage === "first-fake-failed" || failedStage.endsWith("draft") ? 0 : ["fresh-empty", "later-delivered", "same-time-delivered", "later-indeterminate"].includes(failedStage) || path === "refusals then delivered" ? 2 : 1);
      if (path !== "content message" && ["enter", "fresh-draft", "fresh-blind", "fresh-active-unparseable", "other-node-delivered", "earlier-delivered", "later-native", "first-draft", "first-tall-draft", "no-hook-draft", "first-fake-failed"].includes(failedStage)) {
        const refusals = db.prepare("SELECT COUNT(*) AS n FROM outbox_entries WHERE ack_detail = 'target_needs_input'").get() as { n: number };
        expect(refusals.n).toBe(path === "two blind re-nudges" || path === "refusals then delivered" ? 2 : 1);
      }
    } finally {
      vi.restoreAllMocks();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
