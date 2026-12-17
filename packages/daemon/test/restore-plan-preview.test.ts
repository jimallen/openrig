import { describe, it, expect } from "vitest";
import { buildRestorePlanPreview, previewSessionRows, type PreviewSessionRow } from "../src/domain/restore-plan-preview.js";
import type { RigWithRelations, Rig } from "../src/domain/types.js";
import type { RestoreUsableSnapshot, SnapshotData } from "../src/domain/snapshot-repository.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";
import { usableSnapshot } from "./helpers/usable-snapshot.js";

type SnapshotSession = SnapshotData["sessions"][number];
type StartupCtxEntry = NonNullable<NonNullable<SnapshotData["nodeStartupContext"]>[string]>;
const snapSession = (r: PreviewSessionRow): SnapshotSession => Object(r) as SnapshotSession;

// OPR.0.4.3.20 FR-6 — restore-plan per-seat token state (read-only forecast).

function rigWith(nodes: { id: string; logicalId: string; runtime: string | null }[]): RigWithRelations {
  return stubOf<RigWithRelations>({
    rig: stubOf<Rig>({ id: mintRigId("rig-1"), name: "test-rig" }),
    nodes: nodes.map((n) => stubOf<RigWithRelations["nodes"][number]>({ id: mintNodeId(n.id), logicalId: mintLogicalId(n.logicalId), runtime: n.runtime, binding: null })),
    edges: [],
  });
}

function row(nodeId: string, over: Partial<PreviewSessionRow> = {}): PreviewSessionRow {
  return {
    nodeId: mintNodeId(nodeId),
    id: "s-" + nodeId,
    restorePolicy: "resume_if_possible",
    resumeType: "claude_id",
    resumeToken: "tok",
    resumeProvenance: "adoption",
    resumeLastVerified: null,
    resumeLastProbeStatus: null,
    status: "running",
    ...over,
  };
}

const NOW = Date.parse("2026-07-02T12:00:00Z");
const FRESH = "2026-07-02 11:59:00"; // 1 min ago (< 1h threshold)
const OLD = "2026-07-02 10:00:00";   // 2h ago (> 1h threshold)

describe("FR-6 restore-plan token state", () => {
  it.each([
    ["claude-code", "claude_id", false, "resume-original"],
    ["claude-code", "claude_name", false, "resume-original"],
    ["codex", "codex_id", false, "resume-original"],
    ["codex", "codex_last", false, "resume-original"],
    ["pi", "pi_session_file", false, "resume-original"],
    ["omp", "omp_session_file", false, "awaiting-decision"],
    ["pda", "pda_id", false, "awaiting-decision"],
    ["stub", "stub_id", false, "resume-original"],
    ["stub", "stub_session", false, "resume-original"],
    ["claude-code", "codex_id", false, "resume-original"],
    ["codex", "claude_id", false, "resume-original"],
    ["pi", "omp_session_file", false, "resume-original"],
    ["omp", "pi_session_file", false, "awaiting-decision"],
    ["omp", "omp_session_file", true, "awaiting-decision"],
    ["pda", "pda_id", true, "awaiting-decision"],
    ["claude-code", "codex_id", true, "fresh-primed"],
  ])("forecasts %s with %s and fresh=%s as %s", (runtime, resumeType, fresh, action) => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime }]);
    const forecast = buildRestorePlanPreview(rig, null, [row("n1", { resumeType })], fresh ? [mintLogicalId("a")] : undefined, NOW);
    expect(must(forecast.nodes[0]).intendedAction).toBe(action);
    if (runtime === "omp" || runtime === "pda") {
      expect(must(forecast.nodes[0]).reason).toBe(`Unsupported runtime '${runtime}' for a.`);
    }
  });

  it.each([false, true])("saved startup mismatch refuses even with fresh=%s", (fresh) => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const rows = [row("n1", { resumeType: "codex_id" })];
    const snapshot = stubOf<RestoreUsableSnapshot>({ id: "snap", kind: "manual", createdAt: timeTextOf("now"), data: stubOf<SnapshotData>({
      sessions: rows.map(snapSession), activeSessionIdByNode: { n1: "s-n1" },
      nodeStartupContext: { n1: stubOf<StartupCtxEntry>({ runtime: "codex" }) },
    }) });
    const result = must(buildRestorePlanPreview(rig, snapshot, rows, fresh ? [mintLogicalId("a")] : undefined, NOW).nodes[0]);
    expect(result.intendedAction).toBe("awaiting-decision");
    expect(result.reason).toBe("No session was started for this seat. Restore a snapshot whose saved startup runtime matches the seat's current runtime.");
  });

  it.each([undefined, null, { runtime: null }, { runtime: "claude-code" }])("does not refuse legacy token with missing, unknown, or matching startup context: %j", (context) => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const rows = [row("n1", { resumeType: "codex_id" })];
    const snapshot = usableSnapshot({
      id: "snap", rigId: mintRigId("rig-1"), kind: "manual", status: "complete", createdAt: timeTextOf("now"),
      data: {
        rig: { id: mintRigId("rig-1") },
        nodes: [{ id: "n1", logicalId: "a", runtime: "claude-code" }],
        edges: [],
        sessions: rows.map((r) => ({ ...r, sessionName: "r01-a" })),
        checkpoints: {},
        activeSessionIdByNode: { n1: "s-n1" },
        nodeStartupContext: { n1: context },
      },
    });
    expect(must(buildRestorePlanPreview(rig, snapshot, rows, undefined, NOW).nodes[0]).intendedAction).toBe("resume-original");
  });

  it.each([
    [false, false, "tok"], [true, false, "tok"],
    [false, true, "tok"], [true, true, "tok"],
    [false, false, null], [true, false, null],
    [false, true, null], [true, true, null],
  ])("regrown snapshot history stays visible and mismatch is not fresh-able: fresh=%s legacy=%s token=%s", (fresh, legacy, token) => {
    const rig = rigWith([{ id: "new-node", logicalId: "a", runtime: "codex" }]);
    const rows = [row("old-node", { resumeToken: token })];
    const data = stubOf<SnapshotData>({
      nodes: [stubOf<SnapshotData["nodes"][number]>({ id: mintNodeId("old-node"), logicalId: mintLogicalId("a"), runtime: "claude-code" })],
      sessions: rows.map(snapSession),
      nodeStartupContext: { "old-node": stubOf<StartupCtxEntry>({ runtime: "claude-code" }) },
      ...(legacy ? {} : { activeSessionIdByNode: { "old-node": "s-old-node" } }),
    });
    const snapshot = stubOf<RestoreUsableSnapshot>({ id: "snap", kind: "manual", createdAt: timeTextOf("now"), data });
    expect(buildRestorePlanPreview(rig, snapshot, rows, fresh ? [mintLogicalId("a")] : undefined, NOW).nodes[0]).toMatchObject({
      hasHistory: true, intendedAction: "awaiting-decision", freshRequired: false,
    });
  });

  it.each([false, true])("same-ID mismatch does not suggest fresh for a missing token, fresh=%s", (fresh) => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "codex" }]);
    const rows = [row("n1", { resumeToken: null })];
    const snapshot = stubOf<RestoreUsableSnapshot>({ id: "snap", kind: "manual", createdAt: timeTextOf("now"), data: stubOf<SnapshotData>({
      sessions: rows.map(snapSession), nodeStartupContext: { n1: stubOf<StartupCtxEntry>({ runtime: "claude-code" }) },
    }) });
    expect(buildRestorePlanPreview(rig, snapshot, rows, fresh ? [mintLogicalId("a")] : undefined, NOW).nodes[0]).toMatchObject({
      hasHistory: true, tokenState: "missing", intendedAction: "awaiting-decision", freshRequired: false,
    });
  });

  it("presents a never-occupied current seat as new, without a history warning", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "codex" }]);
    const result = must(buildRestorePlanPreview(rig, null, [], undefined, NOW).nodes[0]);
    expect(result).toMatchObject({ hasHistory: false, intendedAction: "fresh-primed" });
    expect(result.reason).toBeUndefined();
  });
  it("honors explicit snapshot occupant state over the legacy relation", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const rows = [row("n1")];
    const snapshot = stubOf<RestoreUsableSnapshot>({ id: "snap", kind: "manual", createdAt: timeTextOf("now"), data: stubOf<SnapshotData>({
      sessions: rows.map(snapSession), activeSessionIdByNode: { n1: "s-n1" },
      activeOccupantsByNode: { n1: { kind: "ambiguous", candidateIds: ["s-n1", "other"] } },
    }) });
    const result = must(buildRestorePlanPreview(rig, snapshot, rows, undefined, NOW).nodes[0]);
    expect(result.intendedAction).toBe("awaiting-decision");
    expect(result.freshRequired).toBe(false);
    expect(result.reason).toContain("multiple live occupant");
  });
  // OF-44: with no snapshot the plan forecasts the auto-rehydrate capture, whose occupant relation ignores superseded rows. The
  // gate must be handed that occupant: left to resolve the rows itself it counts the superseded row and calls the seat ambiguous.
  it("no snapshot: a superseded row beside the one detached occupant does not make the seat ambiguous", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const rows = [row("n1", { id: "s-old", status: "superseded", resumeToken: "old" }), row("n1", { id: "s-new", status: "detached" })];
    const seat = must(buildRestorePlanPreview(rig, null, rows, undefined, NOW).nodes[0]);
    expect(seat).toMatchObject({ intendedAction: "resume-original", occupantSessionId: "s-new" });
    expect(seat.restoreStatus).toBeUndefined();
  });
  it("missing: no token → freshRequired, --fresh would be needed", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeToken: null, resumeType: null, resumeProvenance: null })], undefined, NOW);
    expect(must(p.nodes[0]).tokenState).toBe("missing");
    expect(must(p.nodes[0]).freshRequired).toBe(true);
    expect(p.mutated).toBe(false);
  });

  it("unverified: a present token that was never probed", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: null, resumeLastProbeStatus: null })], undefined, NOW);
    expect(must(p.nodes[0]).tokenState).toBe("unverified");
    expect(must(p.nodes[0]).freshRequired).toBe(false);
  });

  // OF-162: an id whose conversation Claude never persisted (no first message submitted) is not "present".
  it("unverified: probe unproven, even with a verified stamp left on the row", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    for (const resumeLastVerified of [null, FRESH]) {
      const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified, resumeLastProbeStatus: "unproven" })], undefined, NOW);
      expect(must(p.nodes[0]).tokenState).toBe("unverified");
    }
  });

  it("present: probe resumable + verified within the freshness threshold", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: FRESH, resumeLastProbeStatus: "resumable" })], undefined, NOW);
    expect(must(p.nodes[0]).tokenState).toBe("present");
    expect(must(p.nodes[0]).provenance).toBe("adoption");
    expect(must(p.nodes[0]).lastVerified).toBe(FRESH);
    expect(must(p.nodes[0]).runtimePrompt).toMatch(/Claude session picker/);
  });

  // THE survival-critical case (§2.4): a present token whose last probe returned
  // not_resumable (e.g. a rolled Claude adoption token FR-4 leaves present) MUST
  // render `stale`, NEVER `missing` or only `--fresh required`.
  it("stale (failed probe): present + not_resumable renders STALE, not missing", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: FRESH, resumeLastProbeStatus: "not_resumable" })], undefined, NOW);
    expect(must(p.nodes[0]).tokenState).toBe("stale");
    expect(must(p.nodes[0]).tokenState).not.toBe("missing");
    expect(must(p.nodes[0]).freshRequired).toBe(false); // still has a token to try
  });

  it("stale (age): a resumable token verified past the threshold renders STALE", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: OLD, resumeLastProbeStatus: "resumable" })], undefined, NOW);
    expect(must(p.nodes[0]).tokenState).toBe("stale");
  });

  it("stale (age): an already-zoned ISO last-verified stamp is aged too, not skipped as unparseable", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: "2026-07-02T10:00:00.000Z", resumeLastProbeStatus: "resumable" })], undefined, NOW);
    expect(must(p.nodes[0]).tokenState).toBe("stale");
  });

  it("codex runtime prompt surfaced for a resumable Codex seat", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "codex" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeType: "codex_id", resumeLastProbeStatus: "resumable", resumeLastVerified: FRESH })], undefined, NOW);
    expect(must(p.nodes[0]).runtimePrompt).toMatch(/Codex auth/);
  });

  it("read-only: mutated stays false across all seat states", () => {
    const rig = rigWith([
      { id: "n1", logicalId: "a", runtime: "claude-code" },
      { id: "n2", logicalId: "b", runtime: "codex" },
    ]);
    const p = buildRestorePlanPreview(rig, null, [
      row("n1", { resumeToken: null }),
      row("n2", { resumeLastProbeStatus: "not_resumable" }),
    ], undefined, NOW);
    expect(p.mutated).toBe(false);
    expect(p.nodes).toHaveLength(2);
  });

  it("degrades: a snapshot session serialized pre-45 (no freshness fields) → unverified, no crash", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    // Simulate an old snapshot row lacking the FR-6 fields entirely.
    const legacy = stubOf<PreviewSessionRow>({ nodeId: mintNodeId("n1"), id: "s-n1", restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: "tok", status: "running" });
    const p = buildRestorePlanPreview(rig, null, [legacy], undefined, NOW);
    expect(must(p.nodes[0]).tokenState).toBe("unverified");
  });
});

// End-to-end LIVE path (the primary FR-6 survival proof): DB stamping → the live
// SELECT (previewSessionRows) → the plan surfaces stale-present, WHILE running.
describe("FR-6 live path — DB → previewSessionRows → plan state", () => {
  it("a present token marked not_resumable surfaces as STALE in the live plan (not missing)", () => {
    const db = createFullTestDb();
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", "t");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES (?,?,?,?,?)").run("n1", "rig-1", "a", "worker", "claude-code");
    const reg = new SessionRegistry(new SqliteSessionRecords(db));
    const s = reg.registerSession(mintNodeId("n1"), mintSessionName("r01-a"));
    forceSessionStatus(reg, s.id, "running");
    updateResumeToken(reg, s.id, "claude_id", "tok-1", "adoption"); // stamps verified + resumable
    reg.markResumeProbeResult(s.id, "not_resumable");              // mark stale, keep the token
    const rig = stubOf<RigWithRelations>({ rig: stubOf<Rig>({ id: mintRigId("rig-1"), name: "t" }), nodes: [stubOf<RigWithRelations["nodes"][number]>({ id: mintNodeId("n1"), logicalId: mintLogicalId("a"), runtime: "claude-code", binding: null })], edges: [] });
    const rows = previewSessionRows(new SqliteSessionRecords(db), rig, null);
    const r = must(rows.find((x) => x.nodeId === "n1"));
    // the live SELECT carries provenance + freshness columns from the DB
    expect(r.resumeToken).toBe("tok-1");
    expect(r.resumeProvenance).toBe("adoption");
    expect(r.resumeLastProbeStatus).toBe("not_resumable");
    expect(r.resumeLastVerified).not.toBeNull();
    // and the plan surfaces it as stale-present (survives, not nulled)
    const p = buildRestorePlanPreview(rig, null, rows, undefined, NOW);
    expect(must(p.nodes[0]).tokenState).toBe("stale");
    expect(p.mutated).toBe(false);
    db.close();
  });
});
