import { testPumpCustody } from "./helpers/pump-custody.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
// Which seats the pump serves: those that declared a gate at launch. fixture, terminal and stub seats have none, and a seat of a gated runtime
// on an older relay or runner stays as it was.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { HookSeenStore, seatGateFolder, seatGateRoot } from "../src/adapters/hook-seen-store.js";
import { buildPendingRunnerState, piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { CodexSeatHop, ClaudeSeatHop, PiSeatHop } from "../src/adapters/seat-hops.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { RuntimeSeatPorts } from "../src/adapters/runtime-seat-ports.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { piSeatRunner } from "../src/adapters/runner-seat-files.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { conversationId } from "../src/domain/seat-messaging/codex-seat-server.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe("the seats the pump serves", () => {
  let db: Database.Database;
  let home: string;
  let ports: RuntimeSeatPorts;
  let portsDeps: ConstructorParameters<typeof RuntimeSeatPorts>[0];
  let n = 0;
  const seat = (runtime: string) => {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig(`r${String(++n)}`);
    const node = rigs.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime });
    const name = `dev@r${String(n)}`;
    seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), node.id, { attachmentType: "hc", tmuxSession: name });
    return { name, rigId: rig.id };
  };
  const declareHook = (name: string) => {
    const dir = join(seatGateRoot(home), seatGateFolder(name));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "gate.json"), JSON.stringify({ version: 1 }));
  };
  const sidecar = (root: string, name: string, extra: Record<string, unknown>) => {
    const { runnerStatePath, seatRoot } = piSeatPaths(root, name);
    mkdirSync(seatRoot, { recursive: true });
    writeFileSync(runnerStatePath, JSON.stringify({ ready: true, updatedAt: "1970-01-01T00:00:00.000Z", ...extra }));
  };
  const roots = () => ({ pi: join(home, "pi"), omp: join(home, "omp") });

  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    home = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "ports-"));
    portsDeps = { eventLog: new SqliteRigEventLog(db), piRunner: piSeatRunner,
      db, rows: new MessageStore(db), hookStore: new HookSeenStore(seatGateRoot(home), systemClock), stateRoots: roots(), client: { call: () => Promise.reject(new Error("no core here")) },
      guard: { target: (name: string) => ({ nodeId: mintNodeId("n"), session: name, occupant: null, pane: null }), operation: (_n, fn) => fn() }, input: { submitText: () => Promise.resolve({ ok: true }), sendKeys: () => Promise.resolve({ ok: true }) },
      inbox: () => ({ eligibility: () => Promise.resolve({ ok: false, reason: "x" }), writeToSeat: () => Promise.resolve("none"), transcriptOf: () => null }), fileIncludes: () => Promise.resolve(false), rolloutOf: () => null, rolloutOfThread: () => ({ kind: "absent" as const }),
      clock: systemClock,
    };
    ports = new RuntimeSeatPorts(portsDeps);
  });
  afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

  it("refuses, at construction, an event log that writes through another connection than the ports' own", () => {
    const other = createDb();
    expect(() => new RuntimeSeatPorts({ ...portsDeps, eventLog: new SqliteRigEventLog(other) })).toThrow(/same database connection/);
    other.close();
  });

  it("a Claude or Codex seat is gated once its relay declared, and not before", () => {
    for (const [runtime, hop] of [["claude-code", ClaudeSeatHop], ["codex", CodexSeatHop]] as const) {
      const { name } = seat(runtime);
      expect(ports.gateFor(name)).toBeNull();
      expect(ports.hopFor(name)).toBeNull();
      declareHook(name);
      expect(ports.gateFor(name)?.version).toBe(3);
      expect(ports.hopFor(name)).toBeInstanceOf(hop);
    }
  });

  it("a removed node loses its runtime gate while its durable hook receipt remains", () => {
    const { name, rigId } = seat("codex");
    declareHook(name);
    const row = db.prepare("SELECT node_id AS id FROM bindings WHERE tmux_session = ?").get(name) as { id: string };
    const oldNode = mintNodeId(row.id);
    const marker = { id: messageId("receipt-before-replacement"), nonce: "0123456789abcdef" };
    portsDeps.hookStore.markReceived(name, marker);
    expect(ports.gateFor(name, targetNode.node(oldNode))).not.toBeNull();
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    rigs.deleteNode(oldNode);
    const successor = rigs.addNode(rigId, mintLogicalId("dev"), { role: "worker", runtime: "codex" });
    seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), successor.id, { attachmentType: "hc", tmuxSession: name });
    expect(portsDeps.hookStore.read(name, marker)).toMatchObject({ kind: "seen", record: { durable: true } });
    expect(ports.gateFor(name, targetNode.node(oldNode))).toBeNull();
  });

  it("routes a Codex message through the supplied seat socket and rollout reader", async () => {
    const name = seat("codex").name; declareHook(name);
    const rollout = join(home, "rollout.jsonl"); writeFileSync(rollout, "");
    const enqueue = vi.fn(() => Promise.resolve("written" as const));
    const socket = { look: vi.fn(() => Promise.resolve({ kind: "open" as const, conversation: { id: conversationId("t"), runningTurn: null, queued: [], atInputPoint: false } })),
      enqueue, steer: vi.fn(() => Promise.resolve("written" as const)) };
    const rows = new MessageStore(db); vi.spyOn(rows, "nonceOf").mockReturnValue("0123456789abcdef");
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", cols: 80, status: { state: "idle" }, foreground: { pid: 1, name: "codex", argv: ["codex"], cwd: "/w" } }
      : { text: "› Ask Codex to do anything\n\n  GPT-6-Sol default · /work\n" }) as T) };
    const paste = vi.fn(() => Promise.resolve({ ok: true as const }));
    ports = new RuntimeSeatPorts({ ...portsDeps, rows, client, guard: { ...portsDeps.guard, target: (session) => ({ nodeId: mintNodeId("n"), session, occupant: "generation-1", pane: null }) },
      input: { submitText: paste, sendKeys: paste }, codexSocket: socket, rolloutOf: () => rollout });
    expect(await must(ports.hopFor(name)).attempt({ ids: [messageId("m1")], seat: name, body: "hello", messageClass: "content", lane: 2 }, testPumpCustody([messageId("m1")]))).toEqual({ kind: "sent", delivery: { path: "native" } });
    expect(enqueue).toHaveBeenCalledOnce();
    expect(paste).not.toHaveBeenCalled();
  });

  it("8d24v: a Codex gate looks for the thread a record was left unsettled in, by the reader the ports were given", async () => {
    const name = seat("codex").name; declareHook(name);
    const rollout = join(home, "rollout.jsonl"); writeFileSync(rollout, "");
    const marker = { id: messageId("m1"), nonce: "0123456789abcdef" };
    const rows = new MessageStore(db); vi.spyOn(rows, "nonceOf").mockReturnValue(marker.nonce);
    mkdirSync(join(seatGateRoot(home), seatGateFolder(name), "seen"), { recursive: true });
    writeFileSync(join(seatGateRoot(home), seatGateFolder(name), "seen", createHash("sha256").update([marker.id, marker.nonce].join(":")).digest("hex")),
      JSON.stringify({ ...marker, recordedAt: "2031-06-01T00:00:00.000Z", via: "hook", agentPid: null, transcriptPath: null, durable: false, unsettledIn: "thread-1" }));
    const rolloutOfThread = vi.fn(() => ({ kind: "found" as const, rolloutPath: rollout }));
    ports = new RuntimeSeatPorts({ ...portsDeps, rows, rolloutOfThread });
    expect(await must(ports.gateFor(name)).lookup(name, marker.id)).toEqual({ kind: "not_seen" });
    expect(rolloutOfThread).toHaveBeenCalledExactlyOnceWith(name, "thread-1");
  });

  it("6lw1: a Claude seat's hop asks the composer-style reader the ports were given, for a draft, and pastes on a same-text suggestion", async () => {
    const name = seat("claude-code").name; declareHook(name);
    const rows = new MessageStore(db); vi.spyOn(rows, "nonceOf").mockReturnValue("0123456789abcdef");
    const client = { call: <T,>(method: string): Promise<T> => Promise.resolve((method === "terminal.get"
      ? { state: "live", cols: 80, status: { state: "idle" }, foreground: { pid: 1, name: "claude", argv: ["claude"], cwd: "/w" } }
      : { text: "❯ Try this\n──────────────\n" }) as T) };
    const paste = vi.fn(() => Promise.resolve({ ok: true as const }));
    const read = vi.fn(() => Promise.resolve({ kind: "read" as const, composer: "Try this", suggestion: true }));
    ports = new RuntimeSeatPorts({ ...portsDeps, rows, client, input: { submitText: paste, sendKeys: paste }, claudeComposerStyle: { read } });
    expect(await must(ports.hopFor(name)).attempt({ ids: [messageId("m1")], seat: name, body: "hello", messageClass: "content", lane: 2 }, testPumpCustody([messageId("m1")]))).toEqual({ kind: "sent" });
    expect(read).toHaveBeenCalledOnce();
    expect(paste).toHaveBeenCalledOnce();
  });

  it("a Pi seat is gated when its runner says it carries the gate, and not on an older runner", () => {
    for (const runtime of ["pi"] as const) {
      const { name } = seat(runtime);
      sidecar(roots()[runtime], name, {});
      expect(ports.gateFor(name)).toBeNull();
      sidecar(roots()[runtime], name, { seatGate: 1 });
      expect(ports.gateFor(name)?.version).toBe(1);
      expect(ports.hopFor(name)).toBeInstanceOf(PiSeatHop);
    }
  });

  // workspaces-d7l (verify-qa2): the launch writes this record before it types the runner's command, and this daemon's runner always carries
  // the gate. Ungated, an ordinary send in that window went straight to the pane, while the runner was not yet reading its input.
  it("d7l: a Pi seat whose launch is pending (the record the launch writes) is gated, so a send in that window goes to the pump", () => {
    for (const runtime of ["pi"] as const) {
      const { name } = seat(runtime);
      const { runnerStatePath, seatRoot } = piSeatPaths(roots()[runtime], name);
      mkdirSync(seatRoot, { recursive: true });
      writeFileSync(runnerStatePath, JSON.stringify(buildPendingRunnerState("l1", "1970-01-01T00:00:00.000Z", null)));
      expect(ports.gateFor(name)?.version, runtime).toBe(1);
      expect(ports.hopFor(name), runtime).toBeInstanceOf(PiSeatHop);
    }
  });

  it("every gate it hands out can actually be read: a message with no attempt yet is not_seen, never unavailable", async () => {
    const claude = seat("claude-code").name; declareHook(claude);
    const codex = seat("codex").name; declareHook(codex);
    const pi = seat("pi").name; sidecar(roots().pi, pi, { seatGate: 1 });
    writeFileSync(join(piSeatPaths(roots().pi, pi).seatRoot, "seat-gate.log"), "");
    for (const name of [claude, codex, pi]) await expect(must(ports.gateFor(name)).lookup(name, messageId("m1")), name).resolves.toEqual({ kind: "not_seen" });
  });

  it("fixture, terminal and stub seats are never gated, whatever files say", () => {
    for (const runtime of ["fixture", "terminal", "stub"]) {
      const { name } = seat(runtime);
      declareHook(name);
      sidecar(roots().pi, name, { seatGate: 1 });
      expect(ports.gateFor(name), runtime).toBeNull();
      expect(ports.hopFor(name), runtime).toBeNull();
    }
  });

  it("finds an unbound seat by its dashed logical id and rig, while honoring an explicit binding", () => {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("fallback");
    const node = rigs.addNode(rig.id, mintLogicalId("build.impl.alpha"), { role: "worker", runtime: "claude-code" });
    declareHook("build-impl-alpha@fallback");
    expect(ports.gateFor("build-impl-alpha@fallback")?.version).toBe(3);
    expect(ports.gateFor("build-impl-alpha@other")).toBeNull();
    seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), node.id, { attachmentType: "hc", tmuxSession: "custom@fallback" });
    declareHook("custom@fallback");
    expect(ports.gateFor("custom@fallback")?.version).toBe(3);
    expect(ports.gateFor("build-impl-alpha@fallback")).toBeNull();
  });

  it("uses the exact binding before a different unbound seat's derived alias", () => {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("sosy");
    const bound = rigs.addNode(rig.id, mintLogicalId("a.b.c"), { role: "worker", runtime: "codex" });
    const unbound = rigs.addNode(rig.id, mintLogicalId("a-b.c"), { role: "worker", runtime: "pi" });
    const name = "a-b-c@sosy";
    seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), bound.id, { attachmentType: "hc", tmuxSession: name });
    declareHook(name);
    expect(ports.hopFor(name)).toBeInstanceOf(CodexSeatHop);
    expect(ports.gateFor(name, targetNode.node(unbound.id))).toBeNull();
  });

  it("refuses an ambiguous unbound name while a recorded node keeps its gate", () => {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("sosy");
    const first = rigs.addNode(rig.id, mintLogicalId("a.b.c"), { role: "worker", runtime: "codex" });
    const second = rigs.addNode(rig.id, mintLogicalId("a-b.c"), { role: "worker", runtime: "codex" });
    const name = "a-b-c@sosy";
    declareHook(name);
    expect(ports.gateFor(name)).toBeNull();
    expect(ports.gateFor(name, targetNode.node(first.id))?.version).toBe(3);
    expect(ports.gateFor(name, targetNode.node(second.id))?.version).toBe(3);
  });

  it("a seat nobody knows is not gated; an archived rig's seat keeps its gate, because a record beats the seat's end", () => {
    expect(ports.gateFor("ghost@none")).toBeNull();
    const { name, rigId } = seat("claude-code");
    declareHook(name);
    db.prepare("UPDATE rigs SET archived_at = 'x' WHERE id = ?").run(rigId);
    expect(ports.gateFor(name)?.version).toBe(3);
    const node = db.prepare("SELECT node_id AS id FROM bindings WHERE tmux_session = ?").get(name) as { id: string };
    expect(ports.gateFor(name, targetNode.node(mintNodeId(node.id)))?.version).toBe(3);
  });

  it("a live seat beats an archived one of the same name, and two live ones prove nothing", () => {
    const old = seat("fixture");
    db.prepare("UPDATE rigs SET archived_at = 'x' WHERE id = ?").run(old.rigId);
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const node = rigs.addNode(rigs.createRig("fresh").id, mintLogicalId("dev"), { role: "worker", runtime: "codex" });
    seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), node.id, { attachmentType: "hc", tmuxSession: old.name });
    declareHook(old.name);
    expect(ports.gateFor(old.name)?.version).toBe(3);
    const other = rigs.addNode(rigs.createRig("twin").id, mintLogicalId("dev"), { role: "worker", runtime: "codex" });
    seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), other.id, { attachmentType: "hc", tmuxSession: old.name });
    expect(ports.gateFor(old.name)).toBeNull();
  });

  it.each(["claude-code", "codex", "pi"] as const)("selects the recorded %s node even when another node has the name", (runtime) => {
    const original = seat(runtime);
    const own = db.prepare("SELECT node_id AS id FROM bindings WHERE tmux_session = ?").get(original.name) as { id: string };
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const other = rigs.addNode(original.rigId, mintLogicalId("other"), { role: "worker", runtime: "fixture" });
    seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), other.id, { attachmentType: "hc", tmuxSession: original.name });
    declareHook(original.name); sidecar(roots().pi, original.name, { seatGate: 1 });
    expect(ports.gateFor(original.name)).toBeNull();
    const target = targetNode.node(mintNodeId(own.id));
    expect(ports.gateFor(original.name, target)).not.toBeNull();
    expect(ports.hopFor(original.name, target)).toBeInstanceOf(runtime === "pi" ? PiSeatHop : runtime === "codex" ? CodexSeatHop : ClaudeSeatHop);
    expect(ports.gateFor(original.name, targetNode.node(other.id))).toBeNull();
  });
});
