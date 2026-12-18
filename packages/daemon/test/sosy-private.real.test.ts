// @gate-subprocess-targets: packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs, packages/daemon/src/adapters/pi-runner.ts, packages/daemon/test/helpers/delivery-daemon.ts, packages/daemon/test/helpers/delivery-relay-delay.cjs, packages/daemon/test/helpers/delivery-relay-pause.cjs, packages/daemon/test/helpers/delivery_seat.py
import { mkdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HC } from "./hc-private-core.js";
import { createDeliveryReviewHarness } from "./helpers/delivery-review-harness.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { classifyDestination, terminalTransportFor } from "../src/domain/gateway/destination-resolver.js";
import { must } from "./helpers/must.js";

describe.skipIf(!HC)("multi-dot names through the private daemon", () => {
  const { HOME, fixture, daemon, hopSaw, http } = createDeliveryReviewHarness("sosy");
  it("uses the recorded name, then the unique derived name, and names a collision", async () => {
    const s = fixture();
    const rig = must(s.name.split("@")[1]);
    s.withDb((db) => {
      db.prepare("UPDATE nodes SET logical_id = ? WHERE id = ?").run("bound.x.y", s.nodeId);
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)").run("sosy-unbound", s.rigId, "a.b.c", "codex");
    });
    mkdirSync(HOME, { recursive: true });
    daemon(s);
    await hopSaw(s, "booted");
    const request = (name: string) => http(s, `/api/seat/held-messages/${encodeURIComponent(name)}`);
    expect(request(s.name).status).toBe(200);
    expect(request(`a-b.c@${rig}`).status).toBe(200);
    const boundAlias = request(`bound-x.y@${rig}`);
    expect(boundAlias.status).toBeGreaterThanOrEqual(400);
    expect(boundAlias.status).toBeLessThan(500);
  }, 120_000);
  it("reports a colliding all-dot name as ambiguous through the private daemon", async () => {
    const s = fixture();
    const rig = must(s.name.split("@")[1]);
    s.withDb((db) => {
      const insert = db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)");
      insert.run("sosy-first", s.rigId, "a.b.c", "codex");
      insert.run("sosy-second", s.rigId, "a-b.c", "codex");
    });
    mkdirSync(HOME, { recursive: true });
    daemon(s);
    await hopSaw(s, "booted");
    const ambiguous = http(s, `/api/seat/held-messages/${encodeURIComponent(`a-b-c@${rig}`)}`);
    expect(ambiguous.status).toBe(400);
    expect(ambiguous.text.toLowerCase()).toContain("ambiguous");
  }, 120_000);

  it("keeps a bound collision on the pane path and refuses queue admission", async () => {
    const s = fixture();
    const rig = must(s.name.split("@")[1]);
    const name = `a-b-c@${rig}`;
    s.withDb((db) => {
      const insert = db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES (?, ?, ?, ?)");
      insert.run("sosy-pane", s.rigId, "a.b.c", "codex");
      insert.run("sosy-paneless", s.rigId, "a-b.c", "codex");
      const bind = db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES (?, ?, ?, ?)");
      bind.run("sosy-pane-binding", "sosy-pane", name, "hc");
      bind.run("sosy-paneless-binding", "sosy-paneless", name, "external_cli");
      const reader = new SqliteSeatReader(db);
      const entities = [{ entityId: "a-b-c", class: "human" as const, displayName: "Alias", address: "a-b-c@external", connectorBindings: [], prefs: { deliveryClass: "A" as const } }];
      expect(classifyDestination(name, { entities, hasTerminalTransport: (dest) => terminalTransportFor(dest, reader) })).toEqual({ class: "pane-bound" });
    });
    mkdirSync(HOME, { recursive: true });
    daemon(s);
    await hopSaw(s, "booted");
    const result = http(s, "/api/queue/outbox/record", { destinationSession: name, body: "collision" });
    expect(result.status).toBe(409);
    expect(JSON.parse(result.text)).toMatchObject({ reason: "seat_identity_ambiguous" });
  }, 120_000);
});
