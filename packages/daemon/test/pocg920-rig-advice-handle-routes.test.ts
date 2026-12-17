// workspaces-pocg.9.20 (folds in workspaces-dx1r): every route that previews a restore names the rig in its advice through
// rigAdviceHandle on the rig repository port (OF-135): the rig's name when no other unarchived rig shares it, its id when one
// does. Six route sites build that preview: GET /api/rigs/:id/status, POST /api/rigs/:id/launch-plan, POST /api/rigs/:id/up
// (plan), GET /api/startup/:rigId, POST /api/startup/:rigId/:logicalId (resume) and POST /api/up (an existing rig, by id, plan).
// Each row reaches one site over HTTP with a seat restore would stop for a decision (no occupant at capture, an earlier occupant
// left a token), whose advice is `rig seat launch '<seat>@<handle>' --fresh`.
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { startupRevision } from "../src/adapters/sqlite-seat-consent-reader.js";
import { defaultProbeRuntimes } from "../src/domain/kernel-boot.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";
vi.mock("../src/domain/kernel-boot.js", async (original) => ({ ...await original<typeof import("../src/domain/kernel-boot.js")>(), defaultProbeRuntimes: vi.fn(() => Promise.resolve({ codex: "ok", claudeCode: "ok" })) }));

let db: Database.Database;
afterEach(() => { vi.restoreAllMocks(); db.close(); });

const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Rig "team" with one stopped seat whose snapshot recorded no occupant while an earlier occupant left a token. `shared`: a second
 *  unarchived rig is also named "team", so the name alone no longer reaches this rig. */
function fixture(shared: boolean) {
  db = createFullTestDb();
  const setup = createTestApp(db);
  vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "ok", claudeCode: "ok" });
  setup.tmuxAdapter.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const rig = setup.rigRepo.createRig("team");
  const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal" });
  db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'terminal')").run(node.id);
  const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@team"));
  db.prepare("UPDATE sessions SET resume_type = 'claude_session_id', resume_token = 'earlier-token' WHERE id = ?").run(session.id);
  forceSessionStatus(setup.sessionRegistry, session.id, "exited");
  const full = must(setup.rigRepo.getRig(rig.id));
  setup.snapshotRepo.createSnapshot(rig.id, "auto-pre-down", {
    rig: full.rig, nodes: full.nodes, edges: full.edges, sessions: setup.sessionRegistry.getSessionsForRig(rig.id), checkpoints: {},
    activeSessionIdByNode: { [node.id]: null }, activeOccupantsByNode: { [node.id]: { kind: "absent" } },
  });
  if (shared) setup.rigRepo.createRig("team");
  const seat = must(full.nodes.find((n) => n.id === node.id));
  return { app: setup.app, rigId: rig.id, seat };
}

type Fixture = ReturnType<typeof fixture>;
const SITES: [string, (f: Fixture) => Response | Promise<Response>][] = [
  ["GET /api/rigs/:id/status (routes/rigs.ts)", (f) => f.app.request(`/api/rigs/${f.rigId}/status`)],
  ["POST /api/rigs/:id/launch-plan (routes/rigs.ts)", (f) => f.app.request(`/api/rigs/${f.rigId}/launch-plan`, json({}))],
  ["POST /api/rigs/:id/up with plan (routes/rigs.ts)", (f) => f.app.request(`/api/rigs/${f.rigId}/up`, json({ plan: true }))],
  ["GET /api/startup/:rigId (routes/startup.ts)", (f) => f.app.request(`/api/startup/${f.rigId}`)],
  ["POST /api/startup/:rigId/:logicalId resume (routes/startup.ts resumeOf)", (f) => f.app.request(`/api/startup/${f.rigId}/dev.impl`, json({ action: "resume", revision: startupRevision(db, f.seat) }))],
  ["POST /api/up, an existing rig by id, plan (routes/up.ts restoreByRigId)", (f) => f.app.request("/api/up", json({ sourceRef: f.rigId, plan: true }))],
];

describe("pocg.9.20: each restore-preview route names the rig in its advice through the repository's rigAdviceHandle", () => {
  describe.each(SITES)("%s", (_site, call) => {
    it("names the rig by its name when no other unarchived rig shares it, not by its id", async () => {
      const f = fixture(false);
      const text = await (await call(f)).text();
      expect(text).toContain("rig seat launch 'dev.impl@team' --fresh");
      expect(text).not.toContain(`dev.impl@${f.rigId}`);
    });

    it("names the rig by its id when another unarchived rig shares its name", async () => {
      const f = fixture(true);
      const text = await (await call(f)).text();
      expect(text).toContain(`rig seat launch 'dev.impl@${f.rigId}' --fresh`);
      expect(text).not.toContain("dev.impl@team'");
    });
  });
});
