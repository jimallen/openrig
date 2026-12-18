// @gate-subprocess-targets: none
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import { logicalId } from "../src/domain/logical-id.js";
import { HC, PrivateCore } from "./hc-private-core.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

describe.skipIf(!HC)("node-id launch through a private hc core", () => {
  const core = new PrivateCore("node-id-launch");
  beforeAll(() => { core.start(); });
  afterAll(() => { core.stop(); });

  it("creates the resolved node's real private terminal", async () => {
    const db = createFullTestDb();
    try {
      const { app, rigRepo, sessionRegistry } = createTestApp(db, { tmux: new HcAdapter(core.client, { clock: systemClock, monotonicClock: nodeMonotonicClock }) });
      const rig = rigRepo.createRig("private-node-id");
      const node = rigRepo.addNode(rig.id, logicalId("worker"), { runtime: "terminal", cwd: core.root });
      const response = await app.request(`/api/rigs/${rig.id}/nodes/${node.id}/launch`, { method: "POST" });
      expect(response.status).toBe(201);
      const body = await response.json() as { sessionName: string };
      const terminal = await core.client.call<{ state: string }>("terminal.get", { terminal: hcTerminalName(body.sessionName) });
      expect(terminal.state).toBe("live");
      expect(sessionRegistry.getSessionsForRig(rig.id).map((session) => session.nodeId)).toEqual([node.id]);
    } finally { db.close(); }
  }, 30_000);
});
