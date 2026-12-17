// workspaces-pocg.9.7.3.4 (U12c-6b-4): the startup route hands the auto-rehydrate capture the SessionRecords port, and the capture reads the
// seat's session history through it. A seat whose every session has ended (exited) has nothing live to rehydrate, yet it is the seat a
// relaunch is for: its history lets the capture proceed. A seat that never ran has no history and is refused for having none.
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

function fixture() {
  db = createFullTestDb();
  const setup = createTestApp(db);
  vi.mocked(defaultProbeRuntimes).mockResolvedValue({ codex: "ok", claudeCode: "ok" });
  setup.tmuxAdapter.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const rig = setup.rigRepo.createRig("history-rig");
  const seat = (logicalId: string, ran: boolean) => {
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId(logicalId), { runtime: "codex" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'codex')").run(node.id);
    if (ran) forceSessionStatus(setup.sessionRegistry, setup.sessionRegistry.registerSession(node.id, mintSessionName(`${logicalId.replace(".", "-")}@history-rig`)).id, "exited");
    return must(must(setup.rigRepo.getRig(rig.id)).nodes.find((n) => n.id === node.id));
  };
  const resume = (node: ReturnType<typeof seat>) => setup.app.request(`/api/startup/${rig.id}/${node.logicalId}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "resume", revision: startupRevision(db, node) }),
  });
  const snapshots = () => db.prepare("SELECT id FROM snapshots WHERE rig_id = ? AND kind = 'auto-rehydrate'").all(rig.id);
  return { seat, resume, snapshots };
}

describe("the startup route reads seat session history through the SessionRecords port", () => {
  it("a seat whose sessions have all exited is captured, not refused for having no persisted sessions", async () => {
    const h = fixture();
    const seat = h.seat("dev.impl", true);
    const res = await h.resume(seat);
    const body = await res.json() as { code?: string; message?: string };
    expect(body.code, JSON.stringify(body)).not.toBe("startup_source_unavailable");
    expect(h.snapshots()).toHaveLength(1);
  });

  it("a seat that never ran is refused for having no history, and nothing is captured", async () => {
    const h = fixture();
    const seat = h.seat("dev.never", false);
    const res = await h.resume(seat);
    expect(await res.json()).toMatchObject({ ok: false, code: "startup_source_unavailable" });
    expect(h.snapshots()).toHaveLength(0);
  });
});
