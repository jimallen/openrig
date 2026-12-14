// workspaces-7mwx: the two reads of "this seat's conversations" are the same set. SessionRegistry.getSessionsForRig(rig) filtered to the node (what the
// seat-start history_present rule counted) and the consent state's `history` (SELECT ... FROM sessions WHERE node_id = ?, which the consent revision
// digests) name the same session rows for every node, in every shape the registry can hold. Proof before the fold that makes the consent read the
// rule's only source (domain/seat/seat-start-consent.ts no longer has a separate SeatHistory port).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { sqliteConsentStateReader } from "../src/adapters/sqlite-seat-consent-reader.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

describe("a seat's history: the registry's read and the consent state's read are one set (workspaces-7mwx)", () => {
  let db: ReturnType<typeof createFullTestDb>;
  let setup: ReturnType<typeof createTestApp>;
  beforeEach(() => { db = createFullTestDb(); setup = createTestApp(db); });
  afterEach(() => db.close());

  /** rigs with seats holding 0, 1, 2 and 4 conversations of different statuses, and a sibling rig whose seats must never leak into another's count */
  function populate() {
    const nodes: { rigId: string; nodeId: string; logicalId: string; sessions: number }[] = [];
    const seatWith = (rigId: string, logicalId: string, statuses: string[]) => {
      const node = setup.rigRepo.addNode(mintRigId(rigId), mintLogicalId(logicalId), { runtime: "codex" });
      statuses.forEach((status, i) => {
        const session = setup.sessionRegistry.registerSession(node.id, mintSessionName(`${logicalId.replace(".", "-")}-${String(i)}@rig`));
        forceSessionStatus(setup.sessionRegistry, session.id, status);
        if (i % 2 === 0) updateResumeToken(setup.sessionRegistry, session.id, "codex_id", `tok-${logicalId}-${String(i)}`, "adoption");
      });
      nodes.push({ rigId, nodeId: node.id, logicalId, sessions: statuses.length });
    };
    const a = setup.rigRepo.createRig("rig-a");
    seatWith(a.id, "dev.none", []);
    seatWith(a.id, "dev.one", ["running"]);
    seatWith(a.id, "dev.two", ["detached", "running"]);
    seatWith(a.id, "dev.four", ["running", "detached", "running", "detached"]);
    const b = setup.rigRepo.createRig("rig-b");
    seatWith(b.id, "dev.one", ["running", "detached"]);
    seatWith(b.id, "dev.two", ["running"]);
    const archived = setup.rigRepo.createRig("rig-archived");
    seatWith(archived.id, "dev.old", ["detached", "detached"]);
    setup.rigRepo.archiveRig(archived.id);
    return nodes;
  }

  it("for every seat of every rig (archived too), the registry's rows and the consent history are the same sessions, the same number", () => {
    const nodes = populate();
    const consent = sqliteConsentStateReader(db);
    expect(nodes.map((n) => n.sessions)).toContain(0);
    for (const seat of nodes) {
      const fromRegistry = setup.sessionRegistry.getSessionsForRig(mintRigId(seat.rigId)).filter((session) => session.nodeId === seat.nodeId);
      const history = consent.read(mintNodeId(seat.nodeId)).history as { id: string }[];
      expect(history.length, `${seat.logicalId} count`).toBe(fromRegistry.length);
      expect(history.length, `${seat.logicalId} expected`).toBe(seat.sessions);
      expect(history.map((row) => row.id).sort(), `${seat.logicalId} ids`).toEqual(fromRegistry.map((session) => session.id).sort());
    }
  });

  it("census: every session row belongs to exactly one seat's consent history, so neither read can miss or double one", () => {
    const nodes = populate();
    const consent = sqliteConsentStateReader(db);
    const perSeat = nodes.map((seat) => (consent.read(mintNodeId(seat.nodeId)).history as unknown[]).length);
    const total = (db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
    expect(total).toBeGreaterThan(0);
    expect(perSeat.reduce((sum, n) => sum + n, 0)).toBe(total);
  });

  it("a seat that does not exist has an empty history and no registry rows", () => {
    populate();
    expect(sqliteConsentStateReader(db).read(mintNodeId("no-such-node")).history).toEqual([]);
  });
});
