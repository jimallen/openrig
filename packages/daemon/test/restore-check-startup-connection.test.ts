import { expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { logicalId } from "../src/domain/logical-id.js";
import { must } from "./helpers/must.js";

it("the real daemon restore-check reads startup facts from its own store", async () => {
  const previous = process.env["OPENRIG_NO_KERNEL"];
  process.env["OPENRIG_NO_KERNEL"] = "1";
  const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: (cmd) => cmd.includes("has-session") ? Promise.reject(new Error("can't find session")) : Promise.resolve("") });
  try {
    const rig = daemon.deps.rigRepo.createRig("bundle-wiring");
    expect(daemon.deps.restoreOrchestrator.orchestrator.startupStore.rigNames.nameOf(rig.id)).toBe("bundle-wiring");
    const node = daemon.deps.rigRepo.addNode(rig.id, logicalId("seat"), { runtime: "claude-code" });
    daemon.db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
    const session = daemon.deps.sessionRegistry.registerSession(node.id, sessionName("seat@bundle-wiring"));
    forceSessionStatus(daemon.deps.sessionRegistry, session.id, "exited");
    updateResumeToken(daemon.deps.sessionRegistry, session.id, "claude_session_id", "native-uuid");
    const current = must(daemon.deps.rigRepo.getRig(rig.id));
    const sessions = daemon.deps.sessionRegistry.getSessionsForRig(rig.id);
    daemon.deps.snapshotRepo.createSnapshot(rig.id, "auto-pre-down", {
      rig: current.rig, nodes: current.nodes, edges: current.edges, sessions, checkpoints: {},
      activeSessionIdByNode: Object.fromEntries(sessions.map((entry) => [entry.nodeId, entry.id])),
    });
    const inventory = vi.spyOn(daemon.deps.seatInventory, "ofRig");
    const read = vi.spyOn(daemon.deps.restoreOrchestrator.orchestrator.startupStore.startupRecords, "launchContext");
    const res = await daemon.app.request("/api/restore-check?rig=bundle-wiring&fresh=seat&noQueue=true&noHooks=true");
    expect(res.status).toBe(200);
    expect(inventory).toHaveBeenCalledWith(rig.id);
    const projected = inventory.mock.results.flatMap((result) => result.type === "return" ? result.value : []);
    const oldMap = new Map((daemon.db.prepare("SELECT id, logical_id FROM nodes WHERE rig_id = ?").all(rig.id) as { id: string; logical_id: string }[]).map((row) => [row.logical_id, row.id]));
    expect(projected.length).toBeGreaterThan(0);
    for (const entry of projected) expect(entry.nodeId).toBe(oldMap.get(entry.logicalId) ?? null);
    expect(read).toHaveBeenCalledWith(node.id);
    expect(read).toHaveReturnedWith(expect.objectContaining({ kind: "readable", runtime: "claude-code", projectionEntries: [] }));
  } finally {
    daemon.db.close();
    if (previous === undefined) delete process.env["OPENRIG_NO_KERNEL"]; else process.env["OPENRIG_NO_KERNEL"] = previous;
  }
});
