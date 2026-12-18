import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { FarSeatDirectory } from "../src/domain/seat-messaging/far-daemon.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { instantOf } from "../src/domain/time-values.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { PREVIOUS_OCCUPANT_LABEL } from "../src/domain/seat-messaging/message-label.js";
import { messageId, type GateLookup, type LastHop, type LastHopResult, type SeatGate, type SeatMessage } from "../src/domain/seat-messaging/ports.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { seatId } from "../src/domain/seat/seat.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

// "Deliver, labelled" is about the CONVERSATION: a message is labelled when the agent that reads it is not the one it was sent to. A generation
// is minted at every launch (a restart still supersedes lifecycle text), but a launch that resumes the saved conversation continues it: the
// message is for the same agent, and a label would tell it otherwise (review of 84a26669, F1). The production path registers sessions with no
// native session id, so every relaunch here goes through registerSession and launchNode, never through mintOccupantTenure with a native id.
const SEAT = "dev-impl@r01";

/** The launcher's tmux, with every call succeeding and nothing running. An instance of the class (so its type is honest), its methods replaced. */
function mockTmux(): TmuxAdapter {
  return Object.assign(Object.create(TmuxAdapter.prototype) as TmuxAdapter, {
    freshManaged: new Set<string>(),
    createSession: () => Promise.resolve({ ok: true as const }), killSession: () => Promise.resolve({ ok: true as const }), listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]), hasSession: () => Promise.resolve(false), sendText: () => Promise.resolve({ ok: true as const }), sendKeys: () => Promise.resolve({ ok: true as const }),
  });
}
class StubGate implements SeatGate {
  readonly version = 3;
  lookup(): Promise<GateLookup> { return Promise.resolve({ kind: "not_seen" }); }
}
class StubHop implements LastHop {
  readonly calls: SeatMessage[] = [];
  attempt(message: SeatMessage): Promise<LastHopResult> { this.calls.push(message); return Promise.resolve({ kind: "sent" }); }
}

describe("a relaunch of a seat: the generation always moves, the conversation moves only when the launch is not a resume", () => {
  let homes: string;
  let db: Database.Database;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;

  beforeAll(async () => {
    homes = await fs.mkdtemp(path.join(os.tmpdir(), "occ-conv-"));
    await fs.mkdir(path.join(homes, "codex"), { recursive: true });
    await fs.writeFile(path.join(homes, "codex", "auth.json"), "{}", { mode: 0o600 }); // o9o.151: Codex writes its login 0600; others-readable refuses the launch
    process.env["OPENRIG_HOME"] = path.join(homes, "openrig");
  });
  afterAll(async () => {
    delete process.env["OPENRIG_HOME"];
    await fs.rm(homes, { recursive: true, force: true });
  });
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); registry = new SessionRegistry(new SqliteSessionRecords(db)); });
  afterEach(() => db.close());

  const tenures = (nodeId: string) => db.prepare("SELECT generation_uuid AS generation, kind FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal").all(nodeId) as { generation: string; kind: string }[];
  const conversationOf = (seat: string): string | null => {
    const fate = new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(seat);
    return fate.kind === "live" ? (fate.conversation ?? null) : null;
  };
  const generationOf = (seat: string): string | null => {
    const fate = new DbSeatDirectory(db, new SqliteSessionRecords(db)).fate(seat);
    return fate.kind === "live" ? fate.occupantGeneration : null;
  };

  describe("SessionRegistry, as the launch paths call it (no native session id)", () => {
    let nodeId: string;
    beforeEach(() => { nodeId = rigRepo.addNode(rigRepo.createRig("r01").id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" }).id; });

    it("a launch is a new conversation by default, and each launch is a new generation", () => {
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT));
      const [first, second] = [conversationOf(SEAT), (registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT)), conversationOf(SEAT))];
      expect(tenures(nodeId)).toHaveLength(2);
      expect(second).not.toBe(first);
    });
    it("a launch that resumes continues the conversation: the generation still moves, the conversation does not", () => {
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT));
      const generation = generationOf(SEAT);
      const conversation = conversationOf(SEAT);
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT), "initial", null, false, true);
      expect(generationOf(SEAT)).not.toBe(generation);
      expect(conversationOf(SEAT)).toBe(conversation);
    });
    it("a resume keeps continuing across several launches, and a fresh one after them starts over", () => {
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT));
      const conversation = conversationOf(SEAT);
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT), "initial", null, false, true);
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT), "initial", null, false, true);
      expect(conversationOf(SEAT)).toBe(conversation);
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT), "fresh", null, true);
      expect(conversationOf(SEAT)).not.toBe(conversation);
    });
    it("a resume with nothing before it is a first launch", () => {
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT), "initial", null, false, true);
      expect(conversationOf(SEAT)).toBe(generationOf(SEAT));
    });
    it("a handover successor and an adopted session are new conversations", () => {
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT));
      const conversation = conversationOf(SEAT);
      registry.registerClaimedSession(mintNodeId(nodeId), SEAT, "handover");
      const afterHandover = conversationOf(SEAT);
      expect(afterHandover).not.toBe(conversation);
      registry.registerClaimedSession(mintNodeId(nodeId), SEAT, "adopt");
      expect(conversationOf(SEAT)).not.toBe(afterHandover);
    });
    it("a tenure written before conversations existed is its own conversation", () => {
      registry.registerSession(mintNodeId(nodeId), mintSessionName(SEAT));
      db.prepare("UPDATE occupant_tenures SET conversation_uuid = NULL WHERE node_id = ?").run(nodeId);
      expect(conversationOf(SEAT)).toBe(generationOf(SEAT));
    });
  });

  describe.each([["claude-code"], ["codex"], ["pi"]])("%s: launchNode, then the pump", (runtime) => {
    let rigId: string;
    let store: MessageStore;
    let hop: StubHop;
    let pump: MessagePump;
    let now: number;
    const launcher = () => composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, registry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), sessionEnv: { CODEX_HOME: path.join(homes, "codex") }, credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry: registry, sessionRecords: registry.sessionRecords, eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: mockTmux(), db });
    const bodies = () => hop.calls.map((c) => c.body);
    /** A relaunch: the seat's prior occupant is superseded and binding released (it went down) and launched again, the way restore and `rig seat launch --fresh` do it. */
    const relaunch = async (opts: { continuesConversation?: boolean; freshStart?: boolean; occupantKind?: "fresh" } = {}) => {
      new SqliteSeatWriter(db, registry).supersedeForFreshLaunch(seatId(mintRigId(rigId), mintLogicalId("dev.impl")), { clearBinding: true });
      const result = await launcher().launchNode(mintRigId(rigId), mintLogicalId("dev.impl"), { ...opts, sessionName: mintSessionName(SEAT) });
      expect(result.ok).toBe(true);
    };
    const send = (id: string) => store.accept({ messageClass: "content", id: messageId(id), seat: SEAT, sender: "lead@r01", body: `body of ${id}` }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));

    beforeEach(async () => {
      const rig = rigRepo.createRig("r01");
      rigId = rig.id;
      rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime });
      expect((await launcher().launchNode(mintRigId(rigId), mintLogicalId("dev.impl"), { sessionName: mintSessionName(SEAT) })).ok).toBe(true);
      store = new MessageStore(db);
      hop = new StubHop();
      now = 7_000_000;
      pump = new MessagePump({
        store, directory: new DbSeatDirectory(db, new SqliteSessionRecords(db)), held: { status: () => "held" }, senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) },
        clock: { now: () => instantOf(new Date(now)) }, log: () => undefined, ports: { gateFor: () => new StubGate(), hopFor: () => hop },
        sleep: nodeSleep,
        timers: nodeTimerPort,
      });
    });

    it("a waiting message is not labelled by a launch that resumes the conversation, and the generation did move", async () => {
      send("m1");
      await pump.tick();
      const generation = generationOf(SEAT);
      await relaunch({ continuesConversation: true });
      expect(generationOf(SEAT)).not.toBe(generation);
      now += 2 * 60_000;
      await pump.tick();
      expect(bodies()).toEqual(["body of m1", "body of m1"]);
      expect(db.prepare("SELECT message_previous_occupant AS p FROM outbox_entries WHERE outbox_id = 'm1'").get()).toEqual({ p: null });
    });
    it("a waiting message is labelled by a fresh launch (the proof: --fresh --stop --startup-from stored)", async () => {
      send("m1");
      await pump.tick();
      await relaunch({ freshStart: true, occupantKind: "fresh" });
      now += 2 * 60_000;
      await pump.tick();
      expect(bodies()).toEqual(["body of m1", `${PREVIOUS_OCCUPANT_LABEL} body of m1`]);
    });
    it("a waiting message is labelled by a launch that is not a resume, whatever its kind", async () => {
      send("m1");
      await relaunch();
      await pump.tick();
      expect(bodies()).toEqual([`${PREVIOUS_OCCUPANT_LABEL} body of m1`]);
    });
    it("a message waiting across a resume and then a fresh launch is labelled by the fresh launch alone", async () => {
      send("m1");
      await relaunch({ continuesConversation: true });
      await pump.tick();
      expect(bodies()).toEqual(["body of m1"]);
      await relaunch({ continuesConversation: true });
      now += 30 * 60_000;
      await pump.tick();
      expect(bodies()).toEqual(["body of m1", "body of m1"]);
      await relaunch({ freshStart: true, occupantKind: "fresh" });
      now += 30 * 60_000;
      await pump.tick();
      expect(bodies()).toEqual(["body of m1", "body of m1", `${PREVIOUS_OCCUPANT_LABEL} body of m1`]);
    });
    it("a message sent after a fresh launch, or after a resume of it, carries no label", async () => {
      await relaunch({ freshStart: true, occupantKind: "fresh" });
      await relaunch({ continuesConversation: true });
      send("m1");
      await pump.tick();
      expect(bodies()).toEqual(["body of m1"]);
    });
    it("a message sent after one resume still waits unlabelled across the next: its binding is the conversation, not the generation it was sent under", async () => {
      await relaunch({ continuesConversation: true });
      send("m1");
      await relaunch({ continuesConversation: true });
      await pump.tick();
      await relaunch({ continuesConversation: true });
      now += 30 * 60_000;
      await pump.tick();
      expect(bodies()).toEqual(["body of m1", "body of m1"]);
    });
    it("lifecycle text bound to the generation still ends at a resume: a restart supersedes it", async () => {
      const generation = must(generationOf(SEAT));
      store.accept({ id: messageId("life1"), seat: SEAT, sender: "lead@r01", body: "prep", messageClass: "lifecycle", occupantGeneration: generation }, targetNodeAtAdmission(new FarSeatDirectory(new DbSeatDirectory(db, new SqliteSessionRecords(db))), SEAT));
      await relaunch({ continuesConversation: true });
      await pump.tick();
      expect(bodies()).toEqual([]);
      expect(db.prepare("SELECT message_state AS s FROM outbox_entries WHERE outbox_id = 'life1'").get()).toEqual({ s: "undeliverable" });
    });
  });
});
