// workspaces-sue — the TUI's run ▸ is POST /api/rigs/:rigId/nodes/:logicalId/launch. For a seat stopped with `rig seat stop` in a
// rig that was never taken down, there is no rig snapshot (only rig down takes one), and the route answered 404 no_usable_snapshot
// (build-ux, .workspaces/build-ux/daw-proof/probe-stopped.json). CoS ruling (option A): with no usable snapshot the route takes one of
// the rig as it is now, as the startup route already does (auto-rehydrate), and restores only the target seat from it: a seat that
// can resume resumes, one that cannot gets the same decision rig down's snapshot gives it (409 awaiting-decision naming
// `rig seat launch ... --fresh`). A conversation is never replaced without an explicit --fresh, and the rig's other seats are not
// touched. The tmux double records every terminal effect.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

const databases: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const RIG = "stopped-review";

function fixture(opts: { workerToken?: boolean } = {}) {
  const db = createFullTestDb(); databases.push(db);
  const live = new Set<string>();
  // The terminal effects the rows assert on, kept as plain mocks (not read back off the adapter).
  const effects = {
    createSession: vi.fn((name: string) => { live.add(name); return Promise.resolve({ ok: true as const }); }),
    killSession: vi.fn((name: string) => { live.delete(name); return Promise.resolve({ ok: true as const }); }),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
  };
  const tmux = tmuxStub({
    hasSession: vi.fn((name: string) => Promise.resolve(live.has(name))),
    probeSession: vi.fn((name: string) => Promise.resolve(({ state: live.has(name) ? "present" as const : "absent" as const }))),
    createSession: effects.createSession,
    killSession: effects.killSession,
    listSessions: vi.fn(() => Promise.resolve([...live].map((name) => ({ name, windows: 1, attached: false, created: "" })))),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([{ id: "%fixture", index: 0, cwd: "/tmp", width: 80, height: 24, active: true }])),
    getPanePid: vi.fn(() => Promise.resolve(100)),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    capturePaneContent: vi.fn(() => Promise.resolve("Claude Code\n❯")),
    sendText: effects.sendText,
    sendKeys: effects.sendKeys,
    setSessionOption: vi.fn(() => Promise.resolve(({ ok: true as const }))),
  });
  const setup = createTestApp(db, { tmux, wireRuntimeAdapters: true });
  const { rigRepo, sessionRegistry } = setup;
  const rig = rigRepo.createRig(RIG);
  db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod", rig.id, "Review");
  const seat = (logicalId: string, status: string) => {
    const node = rigRepo.addNode(rig.id, mintLogicalId(logicalId), { runtime: "claude-code", podId: "pod", cwd: "/tmp" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
    const name = `${logicalId.replace(".", "-")}@${RIG}`;
    const row = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, row.id, status);
    forceStartupStatus(sessionRegistry, row.id, "ready");
    if (logicalId !== "dev.worker" || opts.workerToken !== false) updateResumeToken(sessionRegistry, row.id, "claude_id", logicalId === "dev.worker" ? "00000000-0000-4000-8000-000000000005" : "00000000-0000-4000-8000-000000000006", "hook");
    if (status === "running") live.add(name);
    return { node, row, name };
  };
  const worker = seat("dev.worker", "running");
  const other = seat("dev.other", "running");
  const launch = () => setup.app.request(`/api/rigs/${rig.id}/nodes/${encodeURIComponent("dev.worker")}/launch`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  const post = (path: string, body: unknown = {}) => setup.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { ...setup, db, tmux, effects, rig, worker, other, live, launch, post };
}

describe("run ▸ for a seat stopped with rig seat stop, in a rig never taken down (workspaces-sue)", () => {
  it("reaches the seat's restore decision instead of 404 no_usable_snapshot, and touches no other seat", async () => {
    const h = fixture();
    const stopped = await h.post(`/api/seat/stop/${encodeURIComponent(h.worker.name)}`, { reason: "workspaces-sue fixture" });
    expect(stopped.status, "premise: rig seat stop's route stopped the seat").toBe(200);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE rig_id = ?").get(h.rig.id), "premise: no rig snapshot").toEqual({ n: 0 });
    const otherBefore = h.db.prepare("SELECT * FROM sessions WHERE node_id = ?").all(h.other.node.id);
    const sessionsBefore = h.db.prepare("SELECT * FROM sessions ORDER BY id").all();
    const eventsBefore = (h.db.prepare("SELECT MAX(seq) AS seq FROM events").get() as { seq: number }).seq;
    h.effects.killSession.mockClear(); h.effects.sendText.mockClear(); h.effects.sendKeys.mockClear();

    const res = await h.launch();
    const body = await res.json() as { ok: boolean; code?: string; error?: string };
    expect(body.code).not.toBe("no_usable_snapshot");
    expect(res.status).toBe(409);
    expect(body).toMatchObject({ ok: false, code: "awaiting-decision" });
    expect(body.error).toContain(`rig seat launch '${"dev.worker"}@${RIG}' --fresh --reason`);
    // No conversation is replaced, and the other running seat is exactly as it was.
    expect(JSON.stringify(h.effects.createSession.mock.calls)).not.toContain(h.worker.name);
    expect(h.effects.killSession).not.toHaveBeenCalled();
    expect(JSON.stringify([h.effects.sendText.mock.calls, h.effects.sendKeys.mock.calls])).not.toContain("dev-other");
    expect(h.live.has(h.other.name)).toBe(true);
    expect(h.db.prepare("SELECT * FROM sessions WHERE node_id = ?").all(h.other.node.id)).toEqual(otherBefore);
    // What the capture and the refused restore wrote: no session row changed; new events are the snapshot's and restore's own.
    expect(h.db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
    const written = (h.db.prepare("SELECT type FROM events WHERE seq > ? ORDER BY seq").all(eventsBefore) as Array<{ type: string }>).map((e) => e.type);
    expect(written).toContain("snapshot.created");
    expect(written.every((type) => type.startsWith("snapshot.") || type.startsWith("restore."))).toBe(true);
  });

  it("a stopped seat whose resume token was never captured starts fresh, as restore does for it under #1141 (201 fresh-primed)", async () => {
    const h = fixture({ workerToken: false });
    await h.post(`/api/seat/stop/${encodeURIComponent(h.worker.name)}`, { reason: "workspaces-sue fixture" });
    h.effects.createSession.mockClear();
    const res = await h.launch();
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ ok: true, launched: [{ logicalId: "dev.worker", status: "fresh-primed" }] });
    expect(JSON.stringify(h.effects.createSession.mock.calls)).toContain(h.worker.name);
    expect(h.live.has(h.other.name), "the other seat is untouched").toBe(true);
  });

  it("a seat whose runner exited on its own (no stop) is handled the same: the decision, never a 404", async () => {
    const h = fixture();
    h.db.prepare("UPDATE sessions SET status = 'exited' WHERE id = ?").run(h.worker.row.id);
    h.live.delete(h.worker.name);
    const res = await h.launch();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "awaiting-decision" });
    expect(h.live.has(h.other.name)).toBe(true);
  });

  it("the snapshot it takes is the rig as it is now (auto-rehydrate), recorded once, and a second run ▸ reuses it", async () => {
    const h = fixture();
    await h.post(`/api/seat/stop/${encodeURIComponent(h.worker.name)}`, { reason: "workspaces-sue fixture" });
    await h.launch();
    const snaps = h.db.prepare("SELECT kind FROM snapshots WHERE rig_id = ?").all(h.rig.id);
    expect(snaps).toEqual([{ kind: "auto-rehydrate" }]);
    await h.launch();
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE rig_id = ?").get(h.rig.id)).toEqual({ n: 1 });
  });

  it("a seat that never ran is refused for having no history, even beside seats that have one, and nothing is captured", async () => {
    const h = fixture();
    const fresh = h.rigRepo.addNode(h.rig.id, mintLogicalId("dev.fresh"), { runtime: "claude-code", podId: "pod", cwd: "/tmp" });
    h.db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(fresh.id);
    const res = await h.app.request(`/api/rigs/${h.rig.id}/nodes/${encodeURIComponent("dev.fresh")}/launch`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "startup_source_unavailable", message: expect.stringContaining("rig has no persisted sessions to rehydrate") as unknown });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE rig_id = ?").get(h.rig.id)).toEqual({ n: 0 });
    expect(h.effects.createSession).not.toHaveBeenCalled();
  });

  it("a snapshotId the caller names is still the one used, never replaced by a fresh capture", async () => {
    const h = fixture();
    const res = await h.app.request(`/api/rigs/${h.rig.id}/nodes/${encodeURIComponent("dev.worker")}/launch`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ snapshotId: "no-such-snapshot" }),
    });
    expect(res.status).not.toBe(201);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE rig_id = ?").get(h.rig.id)).toEqual({ n: 0 });
  });
});
