import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-pocg.8 F5: the PL-007 rule "an explicit target_repo must name a repo declared by the SOURCE rig's workspace", pinned through the
// three route paths that apply it directly (create, handoff, handoff-and-complete) BEFORE it moves into the domain. queue-cross-host-target-repo.test.ts
// pins the order against the cross-host forward and queue-cross-host-handoff.test.ts the self-forward retry; these rows pin the exact refusal, every
// pass-through, and which rig governs.
import { describe, it, expect, afterEach } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { sourceWorkspacesFromRigs } from "../src/domain/queue/queue-target-repo.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

type Workspaces = Record<string, { id: string; repos: string[] | null }[]>;

function harness(workspaces: Workspaces, opts: { withoutRigRepo?: boolean } = {}) {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const composedRigRepo = composeRigRepository(db);
  // workspaces-pocg.34 F602: the rule is the queue's, so the queue gets the rigs' workspaces (as startup wires it); without them nothing is declared.
  const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, ...(opts.withoutRigRepo ? {} : { sourceWorkspaces: sourceWorkspacesFromRigs(composedRigRepo.repository) }) });
  if (!opts.withoutRigRepo) {
    for (const [name, list] of Object.entries(workspaces)) {
      for (const entry of list) {
        const rig = composedRigRepo.repository.createRig(name);
        if (entry.repos !== null) {
          composedRigRepo.connection.setRigWorkspace(rig.id, {
            workspaceRoot: "/tmp/ws",
            repos: entry.repos.map((repoName) => ({ name: repoName, path: `/tmp/ws/${repoName}`, kind: "project" })),
          });
        }
      }
    }
  }
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus", bus);
    c.set("queueRepo", repo);
    if (!opts.withoutRigRepo) {
      c.set("rigRepo", composedRigRepo.repository);
    }
    await next();
  });
  app.route("/api/queue", queueRoutes());
  const post = (path: string, body: { sourceSession?: string; fromSession?: string; [key: string]: unknown }) => {
    const sender = body.sourceSession ?? body.fromSession;
    return app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...(sender ? { "X-OpenRig-Session": sender } : {}) }, body: JSON.stringify(body) });
  };
  const rows = () => (db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c;
  const stateOf = (id: string) => (db.prepare("SELECT state FROM queue_items WHERE qitem_id = ?").get(id) as { state: string }).state;
  return { db, repo, post, rows, stateOf };
}

const show = async (r: Response) => ({ status: r.status, body: await r.json() });
const REFUSAL = (rigName: string, repos: string[], bad: string) => ({
  error: "unknown_target_repo",
  message: `target_repo "${bad}" does not match any repo in rig ${rigName}'s workspace; check rig whoami --full --json | jq .workspace.repos to see declared repos`,
  rigName, knownRepos: repos,
});

describe("PL-007 target_repo rule (workspaces-pocg.8 F5 characterization)", () => {
  let h: ReturnType<typeof harness> | undefined;
  afterEach(() => { h?.db.close(); h = undefined; });
  const WS: Workspaces = { "rig-a": [{ id: "a1", repos: ["repo-ok", "repo-two"] }] };

  describe("the refusal, on each path that applies the rule", () => {
    it("create: 400 with the code, the exact message, the rig and its declared repos; nothing is written", async () => {
      h = harness(WS);
      expect(await show(await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", targetRepo: "repo-BOGUS", nudge: false })))
        .toEqual({ status: 400, body: REFUSAL("rig-a", ["repo-ok", "repo-two"], "repo-BOGUS") });
      expect(h.rows()).toBe(0);
    });

    it.each(["handoff", "handoff-and-complete"] as const)("%s: the same 400, the source stays open and no successor is written", async (verb) => {
      h = harness(WS);
      await h.repo.create({ qitemId: qitemId("src"), sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "work", nudge: false });
      expect(await show(await h.post(`/api/queue/src/${verb}`, { fromSession: "dev@rig-a", toSession: "next@rig-a", targetRepo: "repo-BOGUS", nudge: false })))
        .toEqual({ status: 400, body: REFUSAL("rig-a", ["repo-ok", "repo-two"], "repo-BOGUS") });
      expect(h.rows()).toBe(1);
      expect(h.stateOf("src")).toBe("pending");
    });

    it("the rule reads the SOURCE session's rig, not the destination's", async () => {
      h = harness({ ...WS, "rig-b": [{ id: "b1", repos: ["only-b"] }] });
      expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "x", targetRepo: "only-b", nudge: false })).status).toBe(400);
      expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "x", targetRepo: "repo-ok", nudge: false })).status).toBe(201);
    });
  });

  describe("a declared repo is accepted on every path", () => {
    it("create, handoff and handoff-and-complete write the row with that targetRepo", async () => {
      h = harness(WS);
      expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", targetRepo: "repo-two", nudge: false })).status).toBe(201);
      await h.repo.create({ qitemId: qitemId("s1"), sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "w1", nudge: false });
      await h.repo.create({ qitemId: qitemId("s2"), sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "w2", nudge: false });
      expect((await h.post("/api/queue/s1/handoff", { fromSession: "dev@rig-a", toSession: "next@rig-a", targetRepo: "repo-ok", nudge: false })).status).toBe(201);
      expect((await h.post("/api/queue/s2/handoff-and-complete", { fromSession: "dev@rig-a", toSession: "next@rig-a", targetRepo: "repo-ok", nudge: false })).status).toBe(201);
      const targets = (h.db.prepare("SELECT target_repo AS t FROM queue_items WHERE target_repo IS NOT NULL ORDER BY ts_created, rowid").all() as { t: string }[]).map((r) => r.t);
      expect(targets).toEqual(["repo-two", "repo-ok", "repo-ok"]);
    });
  });

  describe("it passes through, as a free-form tag, when the source has no declared workspace", () => {
    const cases: [string, Workspaces, string][] = [
      ["a source session that is not a canonical seat name", { "rig-a": [{ id: "a1", repos: ["repo-ok"] }] }, "plainname"],
      ["a source rig this daemon does not know", { "rig-a": [{ id: "a1", repos: ["repo-ok"] }] }, "orch@rig-unknown"],
      ["a source rig with no workspace block", { "rig-a": [{ id: "a1", repos: null }] }, "orch@rig-a"],
    ];
    it.each(cases)("%s", async (_why, workspaces, source) => {
      h = harness(workspaces);
      expect((await h.post("/api/queue/create", { sourceSession: source, destinationSession: "dev@rig-a", body: "x", targetRepo: "anything-goes", nudge: false })).status).toBe(201);
    });

    it("a daemon with no rig repository", async () => {
      h = harness(WS, { withoutRigRepo: true });
      expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", targetRepo: "anything-goes", nudge: false })).status).toBe(201);
    });

    // CHANGED 2026-11-23 (verify-sec's F5 finding, CoS ruling): an empty string used to pass through here; it is now refused as an invalid value
    // (see queue-target-repo-invalid.test.ts). Absent and null are still never validated.
    it("an absent or null targetRepo is never validated", async () => {
      h = harness(WS);
      expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", nudge: false })).status).toBe(201);
      expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", targetRepo: null, nudge: false })).status).toBe(201);
    });
  });

  it("a workspace that declares no repos refuses every name (it is a declared workspace, not an absent one)", async () => {
    h = harness({ "rig-a": [{ id: "a1", repos: [] }] });
    expect(await show(await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", targetRepo: "anything", nudge: false })))
      .toEqual({ status: 400, body: REFUSAL("rig-a", [], "anything") });
  });

  // workspaces-1kzs3 (F510): canonical rig resolution never silently picks rigs[0] on ambiguous duplicate names;
  // an ambiguous rig name passes through rather than guessing one rig's workspace.
  it("when two unarchived rigs share a name, neither is guessed as governing (passes through)", async () => {
    h = harness({ "rig-a": [{ id: "first", repos: ["from-first"] }, { id: "second", repos: ["from-second"] }] });
    expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", targetRepo: "from-first", nudge: false })).status).toBe(201);
    expect((await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", body: "x", targetRepo: "from-second", nudge: false })).status).toBe(201);
  });

  it("an inherited targetRepo (handoff without an override) is not validated again", async () => {
    h = harness(WS);
    // The source row carries a repo rig-a does not declare. Since workspaces-pocg.34 F602 the queue refuses to author one, so the row is written
    // from a rig that declares no workspace; the handoff from rig-a then inherits a repo rig-a does not declare, and is not refused for it.
    await h.repo.create({ qitemId: qitemId("src"), sourceSession: "orch@rig-gone", destinationSession: "dev@rig-a", body: "work", targetRepo: "no-longer-declared", nudge: false });
    expect((await h.post("/api/queue/src/handoff", { fromSession: "dev@rig-a", toSession: "next@rig-a", nudge: false })).status).toBe(201);
  });

  it("the required fields are checked before the rule: a missing body is 'body is required' even with a bad targetRepo", async () => {
    h = harness(WS);
    expect(await show(await h.post("/api/queue/create", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-a", targetRepo: "repo-BOGUS", nudge: false })))
      .toEqual({ status: 400, body: { error: "body is required" } });
  });
});
