import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqlitePsProjectionFacts } from "../src/adapters/sqlite-ps-projection-facts.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// workspaces-neg — a seat stopped on a permission prompt (or any other input request) is something that needs the human.
// The Feed (GET /api/attention) must carry it as an action, from the same rule the rig attention count uses
// (ps-projection: the arbitrated needs-input answer first, the hook store's fresh needs_input when that answer is null),
// so the Feed, the seat detail and the rig table never disagree about the same seat.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { attentionRoutes } from "../src/routes/attention.js";
import { SqliteAttentionBoard } from "../src/adapters/sqlite-attention-board.js";
import type { AttentionRead } from "../src/attention-surface.js";
import type { RigEvent } from "../src/domain/rig-event-types.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";

import { seatsWaitingOnInput } from "../src/domain/seats-waiting-on-input.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import { activityTimeOf, instantOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

interface SeatStateDouble {
  getSeatActivity: () => null;
  getSeatStateBySession: (sessionName: string) => unknown;
}

describe("GET /api/attention: seats waiting on input", () => {
  let db: Database.Database;
  let eventBus: EventBus;
  let store: AgentActivityStore;
  let seatStates: Map<string, unknown>;
  let seatActivity: SeatStateDouble;
  let wire: { seatActivity: boolean; agentActivity: boolean };

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    eventBus = new EventBus(new SqliteRigEventLog(db));
    store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    seatStates = new Map();
    seatActivity = { getSeatActivity: () => null, getSeatStateBySession: (s) => seatStates.get(s) ?? null };
    wire = { seatActivity: true, agentActivity: true };
  });
  afterEach(() => db.close());

  function app(): (item?: string) => Promise<AttentionRead> {
    const queue = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const a: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    a.use("*", async (c, next) => {
      c.set("queueRepo", queue);
      c.set("attentionBoard", new SqliteAttentionBoard(db));
      c.set("seatInventory", inventoryOver(db));
      if (wire.seatActivity) c.set("seatActivityService", seatActivity);
      if (wire.agentActivity) c.set("agentActivityStore", store);
      // No workspace configured: the project sources report themselves unavailable, which these rows do not read.
      c.set("settingsStore", { resolveOne: () => ({ value: "/nonexistent-neg-workspace/workspace.yaml" }) });
      await next();
    });
    a.route("/api/attention", attentionRoutes());
    return async (item) => {
      const res = await a.request(`/api/attention${item ? `?item=${encodeURIComponent(item)}` : ""}`);
      return (await res.json()) as AttentionRead;
    };
  }

  function seat(rig: string, logicalId: string, status = "running", runtime = "stub", startup = "ready"): { rigId: string; nodeId: string; session: string } {
    const rigId = `rig-${rig}`;
    if (!db.prepare("SELECT 1 FROM rigs WHERE id = ?").get(rigId)) db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rigId, rig);
    const nodeId = `node-${rig}-${logicalId}`;
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run(nodeId, rigId, logicalId, runtime);
    const session = `${logicalId.replace(".", "-")}@${rig}`;
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES (?, ?, ?, ?, ?, datetime('now'))")
      .run(`s-${nodeId}`, nodeId, session, status, startup);
    return { rigId, nodeId, session };
  }

  function hook(s: { rigId: string; nodeId: string; session: string }, state: "needs_input" | "running" | "idle", reason: string, eventAt = new Date().toISOString(), runtime = "stub"): void {
    const event: RigEvent = {
      type: "agent.activity", rigId: mintRigId(s.rigId), nodeId: mintNodeId(s.nodeId), sessionName: s.session, runtime,
      activity: { state, reason, evidenceSource: "runtime_hook", sampledAt: activityTimeOf(eventAt), eventAt: activityTimeOf(eventAt), evidence: reason, fallback: false, stale: false },
    };
    eventBus.emit(event);
  }

  const seatItems = (read: AttentionRead) => read.items.filter((i) => i.id.startsWith("seat:"));
  // verify-screen N1: the route pushes its "seats" source as available before its loop, so a failure inside the loop adds a second,
  // unavailable entry; every entry is read, never only the first.
  const seatsSourceAvailable = (read: AttentionRead) => {
    const entries = read.sources.filter((s) => s.source === "seats");
    return entries.length > 0 && entries.every((s) => s.state === "available");
  };

  it("a seat whose fresh hook says it waits on a permission prompt is one action item, with its seat, reason and how to answer", async () => {
    const qa = seat("acme-team", "verify.qa");
    const ops = seat("acme-team", "verify.ops");
    hook(qa, "needs_input", "permission_prompt");
    hook(ops, "running", "UserPromptSubmit");
    const read = app();
    const all = await read();
    expect(seatItems(all).map((i) => i.id)).toEqual([`seat:${qa.nodeId}`]);
    const item = must(seatItems(all)[0]);
    expect(item).toMatchObject({ kind: "action", scope: "rig acme-team", project: null, recipient: null });
    expect(item.summary).toBe("verify-qa@acme-team needs input: permission prompt"); // workspaces-9cx: the reason in words
    expect(item.at).not.toBeNull();
    expect(all.sources.find((s) => s.source === "seats")?.state).toBe("available");
    const detail = (await read(`seat:${qa.nodeId}`)).detail;
    expect(detail?.item.id).toBe(`seat:${qa.nodeId}`);
    const lines = detail?.lines.join("\n") ?? "";
    expect(lines).toContain("Seat: verify-qa@acme-team");
    expect(lines).toContain("Reason: permission prompt");
    expect(lines).toContain("Inspect: rig capture verify-qa@acme-team");
  });

  it("verify-screen F1: a launch held short of ready is listed as blocked, with its error and fix, even when its runtime also reports needs_input", async () => {
    const held = seat("acme-team", "verify.qa", "running", "stub", "attention_required");
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'node.startup_failed', ?, datetime('now'))")
      .run(held.rigId, held.nodeId, JSON.stringify({ error: "the runner never reported ready. Fix: rig seat launch verify-qa@acme-team --fresh" }));
    hook(held, "needs_input", "permission_prompt");
    const read = app();
    const items = seatItems(await read());
    expect(items.map((i) => i.id)).toEqual([`seat:${held.nodeId}`]);
    expect(items[0]).toMatchObject({ kind: "action", urgency: "blocked" });
    expect(must(items[0]).summary).toBe("verify-qa@acme-team launch is blocked: the runner never reported ready. Fix: rig seat launch verify-qa@acme-team --fresh");
    expect(must(items[0]).summary).not.toContain("needs input");
    const lines = (await read(`seat:${held.nodeId}`)).detail?.lines.join("\n") ?? "";
    expect(lines).toContain("Error: the runner never reported ready. Fix: rig seat launch verify-qa@acme-team --fresh");
    expect(lines).not.toContain("Reason: permission prompt");
  });

  it("a launch held short of ready with no recorded error is still blocked, saying no error was recorded", async () => {
    const held = seat("acme-team", "verify.qa", "running", "stub", "attention_required");
    const items = seatItems(await app()());
    expect(items.map((i) => [i.id, i.urgency, i.summary])).toEqual([[`seat:${held.nodeId}`, "blocked", "verify-qa@acme-team launch is blocked: the launch did not complete; no error was recorded"]]);
  });

  it("CoS extension of F1: a failed launch whose runtime reports needs_input is listed as failed, with its error", async () => {
    const failed = seat("acme-team", "verify.qa", "running", "stub", "failed");
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'node.startup_failed', ?, datetime('now'))")
      .run(failed.rigId, failed.nodeId, JSON.stringify({ error: "launch exited 1" }));
    hook(failed, "needs_input", "permission_prompt");
    const items = seatItems(await app()());
    expect(items.map((i) => [i.urgency, i.summary])).toEqual([["failed", "verify-qa@acme-team launch failed: launch exited 1"]]);
  });

  function verdict(s: { nodeId: string; session: string }, kind: "mismatch" | "pane_missing", reason: "process_identity_mismatch" | "session_missing"): void {
    new SeededSeatIdentityStore(db).upsert({ nodeId: mintNodeId(s.nodeId), verdict: kind, evidenceSource: kind === "mismatch" ? "pane_process" : "tmux_session", reason,
      evidence: { registeredPane: null, observedPid: null, observedCommand: null, matchedLayer: null }, sessionName: s.session, observedAt: instantOf(new Date(Date.now() + 1000)) });
  }

  // workspaces-0yz3: the Feed takes its order from the seat's served status (seat-status.ts), which reads the RECORDED startup status as the rig table
  // does since workspaces-k3qe. A running seat whose pane fails the identity check is served startupStatus attention_required (the down-rank), but its launch
  // did complete, so it is attention-required, not a blocked launch. Before this the Feed read the down-ranked value and said blocked, against the table.
  it("a running seat whose identity check reads mismatch is attention-required, as the rig table says (not a blocked launch)", async () => {
    const odd = seat("acme-team", "verify.qa");
    verdict(odd, "mismatch", "process_identity_mismatch");
    hook(odd, "needs_input", "permission_prompt");
    const items = seatItems(await app()());
    expect(items.map((i) => i.urgency)).toEqual(["attention-required"]);
  });

  it("CoS extension of F1: a seat whose lifecycle is attention_required (a restore left it so) that reports needs_input is listed as needing attention", async () => {
    const restored = seat("acme-team", "verify.qa");
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'restore.outcome_reconciled', ?, datetime('now'))")
      .run(restored.rigId, restored.nodeId, JSON.stringify({ rigId: restored.rigId, nodeId: restored.nodeId, from: "failed", to: "attention_required" }));
    hook(restored, "needs_input", "permission_prompt");
    const items = seatItems(await app()());
    // workspaces-4qqc: the reason reads in words, attention_required as "needs you" (CoS ruling), in the summary and the detail.
    expect(items.map((i) => [i.urgency, i.summary])).toEqual([["attention-required", "verify-qa@acme-team needs attention: its lifecycle state says it needs you"]]);
    const lines = (await app()(`seat:${restored.nodeId}`)).detail?.lines ?? [];
    expect(lines).toContain("State: its lifecycle state says it needs you");
    expect(lines).toContain("Decided by: the seat's lifecycle state (needs you)");
    expect(lines.join("\n")).not.toContain("attention_required");
  });

  it("workspaces-4qqc: a launch held short of ready says why in words: its startup status needs you, never attention_required", async () => {
    const held = seat("acme-team", "verify.qa", "running", "stub", "attention_required");
    hook(held, "needs_input", "permission_prompt");
    const items = seatItems(await app()());
    expect(items.map((i) => i.urgency)).toEqual(["blocked"]);
    const lines = (await app()(`seat:${held.nodeId}`)).detail?.lines ?? [];
    expect(lines).toContain("Decided by: the seat's startup status (needs you)");
    expect([items[0]?.summary ?? "", ...lines].join("\n")).not.toContain("attention_required");
  });

  it("workspaces-4qqc: a seat its identity check downranks gives the verdict and its reason in words", () => {
    // Through the route the inventory serves such a seat's startup status as attention_required (the down-rank), and the Feed reads the recorded
    // one (workspaces-0yz3), so the mismatch row above is attention-required too; this drives the ranking directly with a pane_missing verdict.
    const odd = seat("acme-team", "verify.qa");
    verdict(odd, "pane_missing", "process_identity_mismatch");
    const entry = inventoryOver(db).ofRig(mintRigId(odd.rigId)).find((n) => n.nodeId === odd.nodeId);
    expect(entry?.identityVerdict?.verdict, "premise: the inventory serves the verdict").toBe("pane_missing");
    const [waiting] = seatsWaitingOnInput([{ ...must(entry), startupStatus: "ready" }], {}, new Date());
    expect([waiting?.kind, waiting?.reason]).toEqual(["attention-required", "its identity check reads pane missing (process identity mismatch)"]);
    expect(waiting?.decidedBy).toBe("the seat's identity verdict");
  });

  // workspaces-0yz3: a model-error row names the loop's line and carries no launch error, whatever latestError the entry holds.
  it("0yz3: a model-error row carries no latestError even when the seat has one", () => {
    const looping = seat("acme-team", "verify.qa");
    const entry = inventoryOver(db).ofRig(mintRigId(looping.rigId)).find((n) => n.nodeId === looping.nodeId);
    const [waiting] = seatsWaitingOnInput([{ ...must(entry), latestError: "an old launch error" }], { modelErrorLoop: () => ({ line: "looping on model errors" }) }, new Date());
    expect([waiting?.kind, waiting?.latestError, waiting?.reason]).toEqual(["model-error", null, "looping on model errors"]);
  });

  // workspaces-0yz3 F1 (verify-screen, CoS ruling): a seat the daemon holds is never dropped from the Feed. The status's own Feed kind is used where it has one;
  // otherwise the seat is listed as held with its held reason. A seat stopped on purpose is still not listed (the table's order, as at the base).
  describe("0yz3 F1: a held seat is never dropped from the Feed", () => {
    const REASON = "waiting for operator";
    let entry: NodeInventoryEntry;
    beforeEach(() => {
      const s0 = seat("acme-team", "lab.research", "exited");
      verdict(s0, "pane_missing", "session_missing");
      entry = must(inventoryOver(db).ofRig(mintRigId(s0.rigId)).find((n) => n.nodeId === s0.nodeId));
    });
    const feedOf = (over: Partial<NodeInventoryEntry>) => seatsWaitingOnInput([{ ...entry, heldReason: REASON, ...over }], {}, new Date()).map((w) => [w.kind, w.reason]);
    const rows: [string, Partial<NodeInventoryEntry>, string][] = [
      ["session failed", { sessionStatus: "failed" }, "held"],
      ["session stopped", { sessionStatus: "stopped" }, "held"],
      ["failed launch, session detached and confirmed missing", { startupStatus: "failed", storedStartupStatus: "failed", sessionStatus: "detached" }, "held"],
      ["blocked launch, session detached and confirmed missing", { startupStatus: "attention_required", storedStartupStatus: "attention_required", sessionStatus: "detached" }, "held"],
      ["session detached and confirmed missing", { sessionStatus: "detached" }, "held"],
      // controls: where the status has its own Feed kind, that kind is used
      ["failed launch, session exited", { startupStatus: "failed", storedStartupStatus: "failed" }, "failed"],
      ["blocked launch, session exited", { startupStatus: "attention_required", storedStartupStatus: "attention_required" }, "launch-blocked"],
      ["lifecycle attention_required, session exited", { lifecycleState: "attention_required" }, "held"],
    ];
    for (const [name, over, kind] of rows) {
      it(`${name} is listed as ${kind}`, () => {
        const listed = feedOf(over);
        expect(listed.map(([k]) => k), name).toEqual([kind]);
      });
    }
    it("a held seat falling back to held carries the held reason, not the status's own reason", () => {
      expect(feedOf({ sessionStatus: "failed" })).toEqual([["held", REASON]]);
    });
    it("a held seat falling back to held says which fact decided it", () => {
      const [w] = seatsWaitingOnInput([{ ...entry, heldReason: REASON, sessionStatus: "failed" }], {}, new Date());
      expect(w?.decidedBy).toBe("the seat's held reason (a node.held event)");
    });
    it("a held seat stopped on purpose is still not listed; a detached seat with no hold is still not listed", () => {
      expect(feedOf({ intentionallyStopped: true, sessionStatus: "failed" })).toEqual([]);
      expect(feedOf({ heldReason: null, sessionStatus: "detached" })).toEqual([]);
    });
  });

  it("verify-screen (2nd review): a seat stopped on purpose (rig down) is not listed, however fresh its last needs_input hook", async () => {
    const stopped = seat("acme-team", "verify.qa", "exited");
    db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE node_id = ?").run(stopped.nodeId);
    hook(stopped, "needs_input", "permission_prompt");
    expect(inventoryOver(db).ofRig(mintRigId(stopped.rigId)).find((n) => n.nodeId === stopped.nodeId)?.intentionallyStopped, "premise: the daemon serves the stop mark").toBe(true);
    const read = await app()();
    expect(seatItems(read)).toEqual([]);
    expect(seatsSourceAvailable(read), "not listed because it ranks first, not because the source failed").toBe(true);
  });

  it("verify-screen N2: a seat stopped on purpose ranks above a launch held short of ready (the table's order): not listed, even with a fresh hook", async () => {
    const stopped = seat("acme-team", "verify.qa", "exited", "stub", "attention_required");
    db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE node_id = ?").run(stopped.nodeId);
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'node.startup_failed', ?, datetime('now'))")
      .run(stopped.rigId, stopped.nodeId, JSON.stringify({ error: "the runner never reported ready" }));
    hook(stopped, "needs_input", "permission_prompt");
    const node = inventoryOver(db).ofRig(mintRigId(stopped.rigId)).find((n) => n.nodeId === stopped.nodeId);
    expect([node?.intentionallyStopped, node?.startupStatus], "premise: stopped and held at once").toEqual([true, "attention_required"]);
    const read = await app()();
    expect(seatItems(read)).toEqual([]);
    expect(seatsSourceAvailable(read)).toBe(true);
  });

  it("a seat the table reads detached (its session confirmed missing) is not listed, whatever its last hook said", async () => {
    const gone = seat("acme-team", "verify.qa");
    verdict(gone, "pane_missing", "session_missing");
    hook(gone, "needs_input", "permission_prompt");
    const read = await app()();
    expect(seatItems(read)).toEqual([]);
    expect(seatsSourceAvailable(read), "not listed because it ranks first, not because the source failed").toBe(true);
  });

  it("the arbitrated answer counts on its own: a hook-silent seat the oracle holds at a prompt is an item", async () => {
    const qa = seat("acme-team", "verify.qa", "running", "claude-code");
    seatStates.set(qa.session, {
      seatNodeId: qa.nodeId, activity: "idle-at-prompt", needsInput: { count: 1, reason: "selection_prompt" },
      needsInputEvidence: { rung: "needs-input-chrome", observedAt: new Date().toISOString() },
      decidedBy: "needs-input-chrome", seq: 1, changedAt: new Date().toISOString(), rungs: [], lastSwap: null,
    });
    const items = seatItems(await app()());
    expect(items.map((i) => i.id)).toEqual([`seat:${qa.nodeId}`]);
    expect(must(items[0]).summary).toBe("verify-qa@acme-team needs input: selection prompt");
  });

  it("an authoritative observed clear wins over a needs_input hook, and a stale hook is not an item", async () => {
    const cleared = seat("acme-team", "verify.qa", "running", "claude-code");
    hook(cleared, "needs_input", "permission_prompt", new Date().toISOString(), "claude-code");
    seatStates.set(cleared.session, {
      seatNodeId: cleared.nodeId, activity: "working", needsInput: { count: 0, reason: null },
      needsInputEvidence: { rung: "lifecycle-hooks", observedAt: new Date().toISOString() },
      decidedBy: "lifecycle-hooks", seq: 2, changedAt: new Date().toISOString(), rungs: [], lastSwap: null,
    });
    const stale = seat("acme-team", "verify.sec");
    hook(stale, "needs_input", "permission_prompt", new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
    expect(seatItems(await app()())).toEqual([]);
  });

  it("a seat of an archived rig is not a seat item", async () => {
    const archived = seat("old-team", "verify.qa");
    db.prepare("UPDATE rigs SET archived_at = datetime('now') WHERE id = ?").run(archived.rigId);
    hook(archived, "needs_input", "permission_prompt");
    expect(seatItems(await app()())).toEqual([]);
  });

  it("the Feed and the rig attention count agree on the same seats", async () => {
    const a = seat("acme-team", "verify.qa");
    const b = seat("acme-team", "verify.screen", "running", "codex");
    const c = seat("acme-team", "verify.ops");
    hook(a, "needs_input", "permission_prompt");
    hook(b, "needs_input", "PermissionRequest", new Date().toISOString(), "codex");
    hook(c, "idle", "Stop");
    const feed = seatItems(await app()()).length;
    // No arbitrated state is set in this row, so the rig count reads the same hook store the Feed does.
    const ps = new PsProjectionService({ now: () => Date.now(), facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db), agentActivity: store }).getEntries();
    expect(feed).toBe(2);
    expect(must(ps.find((e) => e.name === "acme-team")).attentionCount).toBe(feed);
  });

  it("with neither activity source wired the seats source says it is unavailable, never an empty all-clear", async () => {
    wire = { seatActivity: false, agentActivity: false };
    const read = await app()();
    expect(seatItems(read)).toEqual([]);
    expect(read.sources.find((s) => s.source === "seats")?.state).toBe("unavailable");
  });

  function hold(s: { rigId: string; nodeId: string }, reason: string): void {
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.held', ?)")
      .run(s.rigId, s.nodeId, JSON.stringify({ type: "node.held", reason }));
  }

  it("5pis: a held seat (node.held, non-running) is listed as held with its reason, the row the table counts but the Feed dropped", async () => {
    const held = seat("acme-team", "lab.research", "exited");
    hold(held, "waiting for operator");
    expect(inventoryOver(db).ofRig(mintRigId(held.rigId)).find((n) => n.nodeId === held.nodeId)?.heldReason, "premise: the daemon serves the held reason").toBe("waiting for operator");
    const read = await app()();
    const items = seatItems(read);
    expect(items.map((i) => [i.id, i.urgency, i.summary])).toEqual([[`seat:${held.nodeId}`, "held", "lab-research@acme-team is held: waiting for operator"]]);
    expect(seatsSourceAvailable(read)).toBe(true);
    const lines = (await app()(`seat:${held.nodeId}`)).detail?.lines.join("\n") ?? "";
    expect(lines).toContain("State: waiting for operator");
    expect(lines).toContain("Inspect: rig capture lab-research@acme-team");
  });

  it("5pis: a held seat whose session is also confirmed missing (detached) is still listed as held, not dropped as detached", async () => {
    const held = seat("acme-team", "lab.research");
    verdict(held, "pane_missing", "session_missing");
    hold(held, "waiting for operator");
    const node = inventoryOver(db).ofRig(mintRigId(held.rigId)).find((n) => n.nodeId === held.nodeId);
    expect([node?.sessionStatus, node?.heldReason], "premise: detached AND held at once").toEqual(["detached", "waiting for operator"]);
    const items = seatItems(await app()());
    expect(items.map((i) => [i.id, i.urgency])).toEqual([[`seat:${held.nodeId}`, "held"]]);
  });

  it("5pis: a seat stopped on purpose ranks above held (the table's order): a held-and-stopped seat is not listed", async () => {
    const stopped = seat("acme-team", "lab.research", "exited");
    db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE node_id = ?").run(stopped.nodeId);
    hold(stopped, "waiting for operator");
    const node = inventoryOver(db).ofRig(mintRigId(stopped.rigId)).find((n) => n.nodeId === stopped.nodeId);
    expect([node?.intentionallyStopped, node?.heldReason], "premise: stopped and held at once").toEqual([true, "waiting for operator"]);
    const read = await app()();
    expect(seatItems(read)).toEqual([]);
    expect(seatsSourceAvailable(read)).toBe(true);
  });

  it("5pis: the Feed and the rig attention count agree on a held seat (seatNeedsAttention already counts heldReason)", async () => {
    const held = seat("acme-team", "lab.research", "exited");
    hold(held, "waiting for operator");
    const feed = seatItems(await app()()).length;
    const ps = new PsProjectionService({ now: () => Date.now(), facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db), agentActivity: store }).getEntries();
    expect(feed).toBe(1);
    expect(must(ps.find((e) => e.name === "acme-team")).attentionCount).toBe(feed);
  });

  // workspaces-yt0e: the rig attention count is the Feed's own predicate (seat-status.ts seatAttentionKind), so the census classes where the count's
  // old boolean said yes and the Feed (and the table) said no now agree. One row per class; each would read [0, 1] at the base.
  const countAndFeed = async (): Promise<[number, number]> => [seatItems(await app()()).length,
    must(new PsProjectionService({ now: () => Date.now(), facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db), agentActivity: store }).getEntries().find((e) => e.name === "acme-team")).attentionCount];
  const failLaunch = (s: { rigId: string; nodeId: string }): void => {
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'node.startup_failed', ?)").run(s.rigId, s.nodeId, JSON.stringify({ type: "node.startup_failed", error: "spawn failed" }));
  };

  it("yt0e class A: a seat stopped on purpose after a failed launch, its hook still at a prompt, is counted by neither the Feed nor the rig count", async () => {
    const s = seat("acme-team", "lab.research", "exited", "stub", "failed");
    db.prepare("UPDATE sessions SET intentionally_stopped = 1 WHERE node_id = ?").run(s.nodeId);
    failLaunch(s);
    hook(s, "needs_input", "permission_prompt");
    const node = inventoryOver(db).ofRig(mintRigId(s.rigId)).find((n) => n.nodeId === s.nodeId);
    expect([node?.intentionallyStopped, node?.startupStatus, node?.latestError], "premise: stopped, failed launch, error recorded").toEqual([true, "failed", "spawn failed"]);
    expect(await countAndFeed()).toEqual([0, 0]);
  });

  it("yt0e class B: a failed launch whose session is confirmed missing (detached, not held), its hook still at a prompt, is counted by neither", async () => {
    const s = seat("acme-team", "lab.research", "running", "stub", "failed");
    verdict(s, "pane_missing", "session_missing");
    hook(s, "needs_input", "permission_prompt");
    const node = inventoryOver(db).ofRig(mintRigId(s.rigId)).find((n) => n.nodeId === s.nodeId);
    expect([node?.sessionStatus, node?.startupStatus, node?.heldReason], "premise: detached, failed launch, not held").toEqual(["detached", "failed", null]);
    expect(await countAndFeed()).toEqual([0, 0]);
  });

  it("yt0e class C: a pending launch that carries an earlier recorded launch error, and nothing else, is counted by neither", async () => {
    const s = seat("acme-team", "lab.research", "running", "stub", "pending");
    failLaunch(s);
    const node = inventoryOver(db).ofRig(mintRigId(s.rigId)).find((n) => n.nodeId === s.nodeId);
    expect([node?.startupStatus, node?.latestError, node?.heldReason], "premise: pending launch, error recorded, not held").toEqual(["pending", "spawn failed", null]);
    expect(await countAndFeed()).toEqual([0, 0]);
  });

  it("yt0e: a held seat with no session name is counted, though the Feed has no address to list it under (the stated difference)", async () => {
    seat("acme-team", "verify.qa", "exited");
    // A seat that never got a session row has no session name (sessions.session_name is NOT NULL).
    const s = { rigId: "rig-acme-team", nodeId: "node-acme-team-lab.research" };
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, 'stub')").run(s.nodeId, s.rigId, "lab.research");
    hold(s, "waiting for operator");
    const node = inventoryOver(db).ofRig(mintRigId(s.rigId)).find((n) => n.nodeId === s.nodeId);
    expect([node?.canonicalSessionName ?? null, node?.heldReason], "premise: unnamed and held").toEqual([null, "waiting for operator"]);
    expect(await countAndFeed()).toEqual([0, 1]);
  });

  it("icgv: a running Pi seat looping on model errors (OF-286) is listed as model-error with its line, the row the count had but the Feed dropped", async () => {
    const s = seat("acme-team", "verify.qa", "running", "pi");
    const loop = { count: 3, total: 11, since: new Date(Date.now() - 52 * 60_000).toISOString(), lastAt: new Date(Date.now() - 3 * 60_000).toISOString(), lastError: "terminated" };
    store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus, modelErrorLoop: (sess, rt) => (sess === s.session && rt === "pi" ? loop : null) });
    const read = await app()();
    const items = seatItems(read);
    expect(items.map((i) => [i.id, i.urgency]), "listed as model-error").toEqual([[`seat:${s.nodeId}`, "model-error"]]);
    expect(must(items[0]).summary).toMatch(/^verify-qa@acme-team is looping on model errors: 11 failed requests since /);
    expect(must(items[0]).summary).toContain('last "terminated"');
    expect(seatsSourceAvailable(read)).toBe(true);
    // same count/Feed agreement held closed, now for model-error
    const ps = new PsProjectionService({ now: () => Date.now(), facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db), agentActivity: store }).getEntries();
    expect(must(ps.find((e) => e.name === "acme-team")).attentionCount).toBe(items.length);
  });

  it("icgv: a running CLAUDE seat is never a model-error item (the loop is Pi/OMP only), and a non-running Pi seat is not read for it", async () => {
    seat("acme-team", "verify.qa", "running", "claude-code"); // running, but claude: modelErrorLoopFor guards pi/omp
    seat("acme-team", "verify.ops", "exited", "pi"); // pi, but not running: the running guard skips it
    const loop = { count: 3, total: 3, since: new Date().toISOString(), lastAt: new Date().toISOString(), lastError: "429" };
    store = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus, modelErrorLoop: () => loop });
    expect(seatItems(await app()())).toEqual([]);
  });
});
