import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { writeSeatBinding } from "../src/adapters/sqlite-seat-binding.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { seatId } from "../src/domain/seat/seat.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";

function source(path: string): string {
  return readFileSync(resolve(import.meta.dirname, path), "utf8");
}

describe("S20 P5 current-occupant observer contract", () => {
  it("has one generation mint definition, two reservation callers, two injectors, and one faithful relay", () => {
    const registry = source("../src/domain/session-registry.ts");
    const launcher = source("../src/domain/node-launcher.ts");
    const handover = source("../src/domain/seat-handover-service.ts");
    const successor = source("../src/domain/successor-session-launcher.ts");
    const relay = source("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");

    // workspaces-sl1: the reservation is the node's in-flight launch, so it names the node
    // U12c-6c: the registry no longer reserves; the one mint is the launch ledger's service (domain/launch-ledger.ts).
    expect(registry).not.toMatch(/reserveOccupantGeneration/);
    expect(source("../src/domain/launch-ledger.ts").match(/^ {2}reserve\(seat: NodeId\): string \| null \{/gm)).toHaveLength(1);
    expect(launcher.match(/launchGenerations\.reserve\(node\.id\)/g)).toHaveLength(1);
    expect(handover.match(/launchGenerations\.reserve\(node\.id\)/g)).toHaveLength(1);
    expect(launcher).toMatch(/OPENRIG_OCCUPANT_GENERATION:\s*occupantGeneration/);
    expect(successor).toMatch(/OPENRIG_OCCUPANT_GENERATION:\s*input\.occupantGeneration/);
    expect(relay).toMatch(/const generation = firstString\(env\["OPENRIG_OCCUPANT_GENERATION"\]/);
    expect(relay).toMatch(/generation,/);
  });

  it("persists the successor pane at commit and the reconciler rereads that canonical column", async () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const rigRepo = composeRigRepository(db).repository;
      const registry = new SessionRegistry(new SqliteSessionRecords(db));
      const seatWriter = new SqliteSeatWriter(db, registry);
      const runningSeats = new SqliteSeatIdentityRunningSeats(db);

      const rig = rigRepo.createRig("s20-contract");
      const logical = mintLogicalId("dev.impl");
      const node = rigRepo.addNode(rig.id, logical, { runtime: "terminal", cwd: "/tmp" });
      const name = mintSessionName("dev-impl@s20-contract");
      const session = registry.registerSession(node.id, name);
      registry.transition(session.id, "running");

      // Initial binding on predecessor pane %1, then successor commit overwrites it with %9.
      writeSeatBinding(db, node.id, { attachmentType: "tmux", tmuxSession: name, tmuxWindow: "0", tmuxPane: "%1" });
      writeSeatBinding(db, node.id, { attachmentType: "tmux", tmuxSession: name, tmuxWindow: "0", tmuxPane: "%9" });

      const tmuxRow = db.prepare("SELECT attachment_type, tmux_pane, terminal_address FROM bindings WHERE node_id = ?").get(node.id);
      expect(tmuxRow).toEqual({ attachment_type: "tmux", tmux_pane: "%9", terminal_address: null });
      expect(runningSeats.listRunningSeats().map((r) => r.tmuxPane)).toEqual(["%9"]);

      const probedPanes: string[] = [];
      const tmuxReconciler = new SeatIdentityReconciler({ clock: c1SystemClock,
        runningSeats,
        seatWriter,
        host: { hostKind: () => "tmux" },
        tmux: {
          listSessions: () => Promise.resolve([{ name, windows: 1, created: "2026-12-07T00:00:00Z", attached: false }]),
          getPanePid: (pane) => { probedPanes.push(pane); return Promise.resolve(4242); },
          getPaneCommand: () => Promise.resolve("zsh"),
        },
      });
      await tmuxReconciler.reconcileAll();
      expect(probedPanes).toEqual(["%9"]);
      expect(db.prepare("SELECT registered_pane FROM seat_identity_verdicts WHERE node_id = ?").get(node.id)).toEqual({
        registered_pane: "%9",
      });

      // SeatWriter.replaceBinding on hc moves the canonical pane to terminal_address and clears tmux_pane.
      const hcWritten = seatWriter.replaceBinding(seatId(rig.id, logical), {
        attachmentKind: "hc",
        tmuxSession: name,
        tmuxWindow: null,
        tmuxPane: null,
        terminalAddress: "t12",
        externalSessionName: null,
      });
      expect(hcWritten).toEqual({ kind: "done" });
      const hcRow = db.prepare("SELECT attachment_type, tmux_pane, terminal_address FROM bindings WHERE node_id = ?").get(node.id);
      expect(hcRow).toEqual({ attachment_type: "hc", tmux_pane: null, terminal_address: "t12" });
      expect(runningSeats.listRunningSeats().map((r) => r.tmuxPane)).toEqual(["t12"]);

      probedPanes.length = 0;
      const hcReconciler = new SeatIdentityReconciler({ clock: c1SystemClock,
        runningSeats,
        seatWriter,
        host: { hostKind: () => "hc" },
        tmux: {
          listSessions: () => Promise.resolve([{ name, windows: 1, created: "2026-12-07T00:00:00Z", attached: false }]),
          getPanePid: (pane) => { probedPanes.push(pane); return Promise.resolve(5151); },
          getPaneCommand: () => Promise.resolve("zsh"),
        },
      });
      await hcReconciler.reconcileAll();
      expect(probedPanes).toEqual(["t12"]);
      expect(db.prepare("SELECT registered_pane FROM seat_identity_verdicts WHERE node_id = ?").get(node.id)).toEqual({
        registered_pane: "t12",
      });
    } finally {
      db.close();
    }
  });
});
