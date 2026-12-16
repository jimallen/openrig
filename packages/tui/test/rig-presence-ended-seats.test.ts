// workspaces-qtwx, through the real hydrate path: the daemon's own /api/rigs/summary (an in-process daemon app) read by the TUI's
// DaemonClient and hydrateSnapshot, drawn by renderScreen. A rig whose agent seats all ended (a failed launch, a detached seat)
// is marked not live (the rig glyph, dim), never "?" (presence unknown). "?" stays for a seat whose state the daemon cannot tell.
import { describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "../../daemon/test/helpers/test-app.js";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { logicalId as mintLogicalId } from "../../daemon/src/domain/logical-id.js";
import { forceSessionStatus } from "../../daemon/test/helpers/force-session-status.js";
import { forceStartupStatus } from "../../daemon/test/helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../../daemon/src/domain/session-name.js";

describe("workspaces-qtwx: the Explorer marks a rig of ended seats not live, through the real summary", () => {
  it.each([[140, 42], [80, 24]])("failed and detached rigs read the dim rig glyph, an unknown seat's rig reads '?', at %ix%i", async (cols, rows) => {
    const db = createFullTestDb();
    try {
      const { app, rigRepo, sessionRegistry } = createTestApp(db);
      const rigWith = (name: string, status: string, startup?: "attention_required") => {
        const rig = rigRepo.createRig(name);
        const node = rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "codex" });
        const session = sessionRegistry.registerSession(node.id, mintSessionName(`dev-worker@${name}`));
        forceSessionStatus(sessionRegistry, session.id, status);
        if (startup) forceStartupStatus(sessionRegistry, session.id, startup);
      };
      rigWith("failed-launch", "failed", "attention_required");
      rigWith("detached-seat", "detached");
      rigWith("unknown-seat", "unknown");
      rigWith("live-seat", "running");
      const fetchImpl: typeof fetch = async (input, init) => {
        const u = new URL(input instanceof Request ? input.url : input);
        return app.request(u.pathname + u.search, init);
      };
      const client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl });
      let snap = emptySnapshot();
      const view = createViewState({ instanceId: "fixture", getSnapshot: () => snap });
      snap = await hydrateSnapshot(client, undefined, null, null, null, view.get());

      const host = snap.hosts[0];
      if (!host) throw new Error("Expected local host");
      expect(host.reachable).toBe(true);
      const served = Object.fromEntries(host.rigs.map((r) => [r.name, r.hasLiveAgents]));
      expect(served).toEqual({ "failed-launch": false, "detached-seat": false, "unknown-seat": null, "live-seat": true });

      const screen = renderScreen(view.get(), snap, { cols, rows });
      const line = (name: string) => {
        const row = screen.explorerRows.find((r) => r.key === `rig:${host.name}/${name}`);
        expect(row, `${name} in the Explorer`).toBeDefined();
        if (!row) throw new Error(`Expected ${name} in the Explorer`);
        const rendered = screen.lines[row.y - 1];
        if (rendered === undefined) throw new Error(`Expected rendered line for ${name}`);
        return rendered.slice(0, screen.explorerWidth); // the Explorer column only, not the content pane
      };
      for (const name of ["failed-launch", "detached-seat", "live-seat"]) {
        expect(line(name), name).toContain("▦");
        expect(line(name), name).not.toContain("?");
      }
      expect(line("unknown-seat")).toContain("?");
      expect(line("unknown-seat")).not.toContain("▦");
    } finally { db.close(); }
  });
});
