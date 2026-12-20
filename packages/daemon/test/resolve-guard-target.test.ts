import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { selectGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { must } from "./helpers/must.js";

/**
 * Regression harness for the 0.6.x launch-time failure observed in production:
 * relaunching a rig name that has EVER existed leaves stale node/binding rows
 * behind; resolveGuardTarget returned null on the ambiguity and every seat's
 * harness launch failed with "Cannot establish managed input target …".
 *
 * Proven pathologies (all on one machine, same day):
 *  A. a STOPPED rig kept a bound row for exec-cos@jims-team; the afternoon
 *     relaunch bound the same name again → two live-bound rows, resolver null.
 *  B. stale UNbound nodes (clause-5 derived-name fallback) from earlier same-name
 *     rigs outnumbered the fresh binding 6:1 → resolver null.
 *  C. archived rigs answered lookups at all.
 */
describe("resolveGuardTarget — stale-generation disambiguation", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  });
  afterEach(() => db.close());

  function seedRigWithBoundCos(name: string, opts: { sessionStatus: string; pane: string; archive?: boolean }) {
    const rig = rigRepo.createRig(name);
    const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { role: "coordinator", runtime: "claude-code" });
    db.prepare("INSERT INTO bindings (id, node_id, tmux_session, tmux_pane) VALUES (?, ?, ?, ?)")
      .run(`b-${node.id}`, node.id, "exec-cos@jims-team", opts.pane);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, ?)")
      .run(`s-${node.id}`, node.id, "exec-cos@jims-team", opts.sessionStatus);
    if (opts.archive) db.prepare("UPDATE rigs SET archived_at = datetime('now') WHERE id = ?").run(rig.id);
    return { rig, node };
  }

  function seedUnboundCos(name: string) {
    const rig = rigRepo.createRig(name);
    rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { role: "coordinator", runtime: "claude-code" });
    return rig;
  }

  it("prefers the binding whose session is RUNNING over a stopped rig's stale bound row (pathology A)", () => {
    seedRigWithBoundCos("jims-team", { sessionStatus: "stopped", pane: "%1" });
    const cur = seedRigWithBoundCos("jims-team", { sessionStatus: "running", pane: "%9" });

    const target = resolveGuardTarget(db, "exec-cos@jims-team");
    expect(target).not.toBeNull();
    expect(must(target).nodeId).toBe(cur.node.id);
    expect(must(target).pane).toBe("%9");
  });

  it("stale unbound same-name nodes cannot starve the fresh binding (pathology B)", () => {
    seedUnboundCos("jims-team");
    seedUnboundCos("jims-team");
    const cur = seedRigWithBoundCos("jims-team", { sessionStatus: "running", pane: "%9" });

    const target = resolveGuardTarget(db, "exec-cos@jims-team");
    expect(target).not.toBeNull();
    expect(must(target).nodeId).toBe(cur.node.id);
  });

  it("an archived rig resolves only as the sole match (#174)", () => {
    const old = seedRigWithBoundCos("jims-team", { sessionStatus: "running", pane: "%1", archive: true });
    expect(resolveGuardTarget(db, "exec-cos@jims-team")?.nodeId).toBe(old.node.id);
    seedRigWithBoundCos("jims-team", { sessionStatus: "running", pane: "%2", archive: true });
    expect(resolveGuardTarget(db, "exec-cos@jims-team")).toBeNull();
  });

  it("recycled pane ids across rigs do not starve the live binding (pathology D: pane %N reuse)", () => {
    // tmux pane ids are per-server and recycle: a stopped rig's binding can hold
    // the SAME '%3' as the live rig's fresh binding. The down/kill path observed
    // this live: 'Kill failed for session …' guard_target_unknown on a rig down
    // after a same-name relaunch.
    seedRigWithBoundCos("jims-team", { sessionStatus: "stopped", pane: "%3" });
    const cur = seedRigWithBoundCos("jims-team", { sessionStatus: "running", pane: "%3" });
    const target = resolveGuardTarget(db, "%3");
    expect(target).not.toBeNull();
    expect(must(target).nodeId).toBe(cur.node.id);
    expect(must(target).session).toBe("exec-cos@jims-team");
  });

  it("unknown names still resolve to null", () => {
    seedUnboundCos("jims-team");
    expect(resolveGuardTarget(db, "nobody@elsewhere")).toBeNull();
  });

  it("refuses inconsistent targets even when both rows have the requested node id", () => {
    const { rig, node } = seedRigWithBoundCos("jims-team", { sessionStatus: "running", pane: "%1" });
    const candidate = { nodeId: node.id, rigId: rig.id, logicalId: "exec.cos", session: "exec-cos@jims-team", pane: "%1", occupant: null, archivedAt: null, liveSessionId: "first" };
    expect(selectGuardTarget([candidate, { ...candidate, pane: "%2", liveSessionId: "second" }], node.id)).toBeNull();
  });

  it("refuses same-node rows whose session and pane agree but whose occupant differs (39r49 L551 M6)", () => {
    const { rig, node } = seedRigWithBoundCos("jims-team", { sessionStatus: "running", pane: "%1" });
    const candidate = { nodeId: node.id, rigId: rig.id, logicalId: "exec.cos", session: "exec-cos@jims-team", pane: "%1", occupant: "occupant-a", archivedAt: null, liveSessionId: "first" };
    expect(selectGuardTarget([candidate, { ...candidate, liveSessionId: "second" }], node.id)).toMatchObject({ nodeId: node.id, occupant: "occupant-a" });
    expect(selectGuardTarget([candidate, { ...candidate, occupant: "occupant-b", liveSessionId: "second" }], node.id)).toBeNull();
  });
});
