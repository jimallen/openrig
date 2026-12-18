import { clockFromDate } from "./helpers/clock-from-date.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, probeSessionActivity } from "../src/domain/session-transport.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import {
  CaptureObserver,
  DEFAULT_OBSERVER_CAPACITY,
  DEFAULT_DRAIN_BATCH,
  hashSentText,
  type CaptureObserverSink,
  type Observation,
  type ObservationInput,
} from "../src/domain/capture-observer.js";
import type { SessionProbe, TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
import { parseInstant } from "../src/domain/time-values.js";
/**
 * 0.6.0 S01/S02 P2 — read-only capture observer.
 * Contract: evidence/offline-contract-s01-s02-dev60/CONTRACT.md rev 2.2 §1.5 and
 * HOOK-SEAM-AGREEMENT.md (with dev50-guard's 03:03Z source qualifications).
 * Real SessionTransport / probeSessionActivity / SeatDeliveryGuard with an injected
 * terminal; in-memory SQLite; no tmux, network, provider or daemon startup.
 */

type Capture = (target: string, lines?: number) => Promise<string | null>;

function terminal(opts?: { capture?: Capture; sendText?: (t: string, text: string) => Promise<TmuxResult>; guard?: SeatDeliveryGuard }) {
  const calls = { capture: 0, sendText: [] as string[], sendKeys: 0 };
  const adapter = stubOf<TmuxAdapter>({
    hasSession: () => Promise.resolve(true),
    probeSession: () => Promise.resolve({ state: "present" as const }),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: async (t: string, text: string) => {
      calls.sendText.push(text);
      return opts?.sendText ? opts.sendText(t, text) : { ok: true as const };
    },
    get submitInput() { return submitAlias(this); },
    sendKeys: () => { calls.sendKeys++; return Promise.resolve({ ok: true as const }); },
    capturePaneContent: async (t: string, lines?: number) => {
      calls.capture++;
      return opts?.capture ? opts.capture(t, lines) : "idle\n❯ ";
    },
    getPaneCommand: () => Promise.resolve(null),
    deliveryGuard: opts?.guard,
  });
  return { adapter, calls };
}

describe("S01/S02 P2 capture observer", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessions: SessionRegistry;
  let clock: number;
  let occupant: string;
  const now = () => new Date(clock);

  function seed(pane = "%7") {
    const rig = rigRepo.createRig("obs-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "codex" });
    const s = sessions.registerSession(node.id, mintSessionName("dev-impl@obs-rig"));
    forceSessionStatus(sessions, s.id, "running");
    seedSeatBinding(sessions, node.id, { tmuxSession: "dev-impl@obs-rig", tmuxPane: pane });
    // registerSession mints the first occupant tenure; read the real one back.
    occupant = (db.prepare(`SELECT generation_uuid AS g FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1`)
      .get(node.id) as { g: string }).g;
    return node;
  }

  function transport(adapter: TmuxAdapter, captureObserver?: CaptureObserverSink) {
    return new SessionTransport({ wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessions), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessions.sessionRecords, tmuxAdapter: adapter, clock: clockFromDate(now), sleep: async () => { await Promise.resolve(); }, captureObserver });
  }

  async function drainAll(o: CaptureObserver): Promise<Observation[]> {
    const out: Observation[] = [];
    while (o.stats().queued > 0) await o.drain((batch) => { out.push(...batch); });
    return out;
  }
  /** An ordinary send first runs its readiness probe (its own probe_activity observation). */
  async function sendObs(o: CaptureObserver): Promise<Observation[]> {
    return (await drainAll(o)).filter((x) => x.seam === "send_verify");
  }

  beforeEach(() => {
    clock = Date.parse("2026-09-27T03:00:00.000Z");
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessions = new SessionRegistry(new SqliteSessionRecords(db));
  });
  afterEach(() => db.close());

  describe("send_verify seam", () => {
    it("records both captures, frozen entry binding, sent hash and the regex verdict", async () => {
      const node = seed();
      let n = 0;
      // 20-line calls are the readiness probe; 30-line calls are the verify pre/post captures.
      const t = terminal({ capture: (_t, lines) => Promise.resolve((lines === 20 ? "idle\n❯ " : ++n === 1 ? "before\n❯ " : "before\nhello world\n❯ ")) });
      const o = new CaptureObserver();
      const result = await transport(t.adapter, o).send("dev-impl@obs-rig", "hello world", { verify: true });
      expect(result.outcome).toBe("delivered");
      const [obs] = await sendObs(o);
      expect(obs).toMatchObject({
        seam: "send_verify",
        binding: { sessionName: "dev-impl@obs-rig", nodeId: node.id, occupant, pane: "%7" },
        runtime: "codex",
        sentHash: hashSentText(must(t.calls.sendText[0])),
        pre: { state: "captured", content: "before\n❯ " },
        post: { state: "captured", content: "before\nhello world\n❯ " },
        regexResult: { ok: true, outcome: "delivered", verified: true },
      });
      expect(must(obs).seq).toBe(2); // seq 1 is this send's readiness probe
      expect(typeof must(obs).attemptId).toBe("string");
      expect(Object.isFrozen(obs)).toBe(true);
      expect(Object.isFrozen(must(obs).binding)).toBe(true);
    });

    it("null capture is unavailable(empty_or_failed); a thrown capture is capture_error", async () => {
      seed();
      let n = 0;
      const t = terminal({ capture: (_t, lines) => { if (lines === 20) return Promise.resolve("idle\n❯ "); if (++n === 1) return Promise.resolve(null); return Promise.reject(new Error("tmux gone")); } });
      const o = new CaptureObserver();
      const result = await transport(t.adapter, o).send("dev-impl@obs-rig", "x", { verify: true });
      expect(result.outcome).toBe("rendered-unconfirmed");
      const [obs] = await sendObs(o);
      expect(must(obs).pre).toMatchObject({ state: "unavailable", cause: "empty_or_failed" });
      expect(must(obs).post).toMatchObject({ state: "unavailable", cause: "capture_error" });
      expect(o.stats().missingCaptures).toBe(2); // the probe's capture succeeded
    });

    it("without verify both slots are not_requested and no verdict is invented", async () => {
      seed();
      const t = terminal();
      const o = new CaptureObserver();
      await transport(t.adapter, o).send("dev-impl@obs-rig", "x");
      const [obs] = await sendObs(o);
      expect(must(obs).pre).toEqual({ state: "not_requested" });
      expect(must(obs).post).toEqual({ state: "not_requested" });
      expect(must(obs).regexResult).toEqual({ ok: true });
      expect(t.calls.capture).toBe(1); // only the pre-existing readiness-probe capture; P2 adds none
    });

    it("a failed paste leaves the post capture not_reached", async () => {
      seed();
      const t = terminal({ sendText: () => Promise.resolve(({ ok: false, code: "x", message: "boom" }) as TmuxResult) });
      const o = new CaptureObserver();
      const result = await transport(t.adapter, o).send("dev-impl@obs-rig", "x", { verify: true });
      expect(result.reason).toBe("send_failed");
      const [obs] = await sendObs(o);
      expect(must(obs).pre.state).toBe("captured");
      expect(must(obs).post).toEqual({ state: "not_reached" });
      expect(must(obs).regexResult).toMatchObject({ ok: false, outcome: "failed", reason: "send_failed" });
      expect(o.stats().notReachedCaptures).toBe(1);
    });

    it("identity is frozen at attempt entry even if the binding changes mid-send", async () => {
      const node = seed("%7");
      const t = terminal({
        sendText: () => { seedSeatBinding(sessions, node.id, { tmuxPane: "%99" }); return Promise.resolve({ ok: true as const }); },
      });
      const o = new CaptureObserver();
      await transport(t.adapter, o).send("dev-impl@obs-rig", "x", { verify: true });
      const [obs] = await sendObs(o);
      expect(must(obs).binding.pane).toBe("%7");
    });

    it.each([undefined, 100])("readiness probes carry the send-entry binding after a rebind (wait=%s)", async (waitForIdleMs) => {
      const node = seed();
      const t = terminal({ capture: () => {
        seedSeatBinding(sessions, node.id, { tmuxPane: "%99" });
        return Promise.resolve("idle\n❯ ");
      } });
      const o = new CaptureObserver();
      await transport(t.adapter, o).send("dev-impl@obs-rig", "x", { waitForIdleMs });
      const [probe, send] = await drainAll(o);
      const expected = { sessionName: "dev-impl@obs-rig", nodeId: node.id, occupant, pane: "%7" };
      expect(must(probe).binding).toEqual(expected);
      expect(must(send).binding).toEqual(expected);
    });

    it("capture sequence and time survive sends completing in reverse order", async () => {
      seed();
      let release!: () => void;
      let started!: () => void;
      let verifyCalls = 0;
      const postStarted: Promise<void> = new Promise((r) => { started = r; });
      const t = terminal({ capture: async (_target, lines) => {
        clock += 1000;
        if (lines === 30 && ++verifyCalls === 1) {
          return "before\n❯ ";
        }
        if (lines === 30 && verifyCalls === 2) {
          return new Promise<string>((r) => { release = () => { r("after\n❯ "); }; started(); });
        }
        return "idle\n❯ ";
      } });
      const o = new CaptureObserver();
      const tr = transport(t.adapter, o);
      const first = tr.send("dev-impl@obs-rig", "first", { verify: true });
      await postStarted;
      await tr.send("dev-impl@obs-rig", "second", { verify: true });
      release();
      await first;
      const [secondRaw, earlierRaw] = await sendObs(o);
      const second = must(secondRaw);
      const earlier = must(earlierRaw);
      expect(earlier.sentHash).toBe(hashSentText(must(t.calls.sendText[0])));
      expect(second.seq).toBeLessThan(earlier.seq);
      expect(earlier.pre).toHaveProperty("captureSeq", expect.any(Number));
      if (earlier.pre.state !== "captured" || earlier.post.state !== "captured" || second.pre.state !== "captured") throw Error("missing capture");
      expect(earlier.pre.captureSeq).toBeLessThan(earlier.post.captureSeq);
      expect(earlier.post.captureSeq).toBeLessThan(second.pre.captureSeq);
      expect(Date.parse(earlier.pre.capturedAt)).toBeLessThan(Date.parse(earlier.completedAt));
    });

    it("a historical session row does not label the current binding's pane/occupant", async () => {
      const node = seed("%7");
      const old = sessions.registerSession(node.id, mintSessionName("dev-impl-old@obs-rig"));
      forceSessionStatus(sessions, old.id, "running");
      const o = new CaptureObserver();
      // The node's binding still names dev-impl@obs-rig; sending to the OLD name must not borrow it.
      await transport(terminal().adapter, o).send("dev-impl-old@obs-rig", "x");
      const [obs] = await sendObs(o);
      expect(must(obs).binding).toMatchObject({ sessionName: "dev-impl-old@obs-rig", pane: null, occupant: null });
    });
  });

  describe("observer can never alter the transport", () => {
    const input = (i: number): ObservationInput => ({
      seam: "probe_activity", attemptId: `bounded-${String(i)}`,
      binding: { sessionName: "s", nodeId: null, occupant: null, pane: null },
      runtime: null, sentHash: null, pre: { state: "not_requested" }, post: { state: "not_reached" },
      regexResult: {}, completedAt: "t",
    });

    it("invalid capacity and drain sizes cannot disable finite bounds or strand the queue", async () => {
      for (const capacity of [NaN, Infinity, -1, 0, 0.5]) {
        const o = new CaptureObserver({ capacity });
        for (let i = 0; i < DEFAULT_OBSERVER_CAPACITY + 1; i++) o.record(input(i));
        expect(o.stats()).toMatchObject({ queued: DEFAULT_OBSERVER_CAPACITY, dropped: 1 });
        expect(await o.drain(() => { return; }, NaN)).toBe(DEFAULT_DRAIN_BATCH);
        expect(await o.drain(() => { return; }, Infinity)).toBe(DEFAULT_DRAIN_BATCH);
      }
    });

    it("consumer mutation cannot erase or inflate batch accounting", async () => {
      const o = new CaptureObserver();
      o.record(input(1)); o.record(input(2));
      expect(await o.drain((batch) => {
        expect(() => { (batch as Observation[]).length = 0; }).toThrow();
      })).toBe(2);
      expect(o.stats()).toMatchObject({ drained: 2, queued: 0, consumerFailures: 0 });
    });

    it("overflow still counts missing/not-requested/not-reached slots", () => {
      const o = new CaptureObserver({ capacity: 1 });
      o.record(input(1));
      o.record({ ...input(2), pre: { state: "unavailable", cause: "empty_or_failed", capturedAt: "t", captureSeq: 1 } });
      expect(o.stats()).toMatchObject({ recorded: 1, dropped: 1, missingCaptures: 1, notRequestedCaptures: 1, notReachedCaptures: 2 });
    });
    async function run(sink?: CaptureObserverSink) {
      seed();
      let n = 0;
      const t = terminal({ capture: () => Promise.resolve((++n % 2 === 1 ? "a\n❯ " : "a\nhi\n❯ ")) });
      const result = await transport(t.adapter, sink).send("dev-impl@obs-rig", "hi", { verify: true });
      return { result, calls: t.calls };
    }

    it("a throwing sink, a full buffer and no observer all give identical results and terminal calls", async () => {
      const baseline = await run(undefined);
      db.close(); db = createDb(); migrate(db, ALL_MIGRATIONS); rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); sessions = new SessionRegistry(new SqliteSessionRecords(db));
      const throwing = await run({ record: () => { throw new Error("sink exploded"); } });
      db.close(); db = createDb(); migrate(db, ALL_MIGRATIONS); rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); sessions = new SessionRegistry(new SqliteSessionRecords(db));
      const full = new CaptureObserver({ capacity: 1 });
      full.record({ seam: "probe_activity", attemptId: "fill", binding: { sessionName: "x", nodeId: null, occupant: null, pane: null },
        runtime: null, sentHash: null, pre: { state: "not_requested" }, post: { state: "not_requested" }, regexResult: {}, completedAt: "t" });
      const saturated = await run(full);
      for (const other of [throwing, saturated]) {
        expect(other.result).toEqual(baseline.result);
        expect(other.calls).toEqual(baseline.calls);
      }
      expect(full.stats()).toMatchObject({ recorded: 1, dropped: 2, queued: 1 }); // probe + send both dropped
    });

    it("a slow or failing consumer never blocks recording and nothing is replayed", async () => {
      seed();
      const o = new CaptureObserver();
      const tr = transport(terminal().adapter, o);
      await tr.send("dev-impl@obs-rig", "one"); // seq 1 probe, 2 send
      let release!: () => void;
      const slow = o.drain(() => new Promise<void>((r) => { release = r; }));
      expect(await o.drain(() => { return; })).toBe(0); // concurrent drain refused, not awaited
      await tr.send("dev-impl@obs-rig", "two"); // seq 3, 4: recording continues while the consumer is stuck
      expect(o.stats().queued).toBe(2);
      release();
      expect(await slow).toBe(2);
      expect(await o.drain(() => { throw new Error("consumer down"); })).toBe(0);
      expect(o.stats()).toMatchObject({ drained: 2, consumerFailures: 1, consumerFailedObservations: 2, queued: 0 });
      await tr.send("dev-impl@obs-rig", "three");
      const later = await drainAll(o);
      expect(later.map((x) => x.seq)).toEqual([5, 6]); // the failed batch (3, 4) is not replayed
    });

    it("sequence numbers are ordered across observations", async () => {
      seed();
      const o = new CaptureObserver();
      const tr = transport(terminal().adapter, o);
      for (const text of ["a", "b", "c"]) await tr.send("dev-impl@obs-rig", text);
      const all = await drainAll(o);
      expect(all.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(all.map((x) => x.seam)).toEqual(["probe_activity", "send_verify", "probe_activity", "send_verify", "probe_activity", "send_verify"]);
      // The readiness probe is its own attempt; it never borrows the send's identity.
      expect(new Set(all.map((x) => x.attemptId)).size).toBe(6);
    });
  });

  describe("probe_activity seam", () => {
    it("timestamps an unbound probe from the supplied clock", async () => {
      const activity = await probeSessionActivity({ host: fixedHostEnvironment(), sessionName: null, runtime: "codex", attachmentType: "tmux", tmuxAdapter: terminal().adapter,
        clock: { now: () => parseInstant("2001-02-03T04:05:06.000Z") } });
      expect(activity.sampledAt).toBe("2001-02-03T04:05:06.000Z");
    });

    it("records the supplied clock time when a pane capture completes", async () => {
      const o = new CaptureObserver();
      await probeSessionActivity({ host: fixedHostEnvironment(), sessionName: "s@r", runtime: "codex", attachmentType: "tmux", tmuxAdapter: terminal().adapter,
        captureObserver: o, clock: { now: () => parseInstant("2001-02-03T04:05:06.000Z") } });
      const [obs] = await drainAll(o);
      expect(must(obs).pre).toMatchObject({ state: "captured", capturedAt: "2001-02-03T04:05:06.000Z" });
    });

    it("records the supplied clock time when a pane capture fails", async () => {
      const o = new CaptureObserver();
      await probeSessionActivity({ host: fixedHostEnvironment(), sessionName: "s@r", runtime: "codex", attachmentType: "tmux",
        tmuxAdapter: terminal({ capture: () => Promise.reject(new Error("gone")) }).adapter,
        captureObserver: o, clock: { now: () => parseInstant("2001-02-03T04:05:06.000Z") } });
      const [obs] = await drainAll(o);
      expect(must(obs).pre).toMatchObject({ state: "unavailable", cause: "capture_error", capturedAt: "2001-02-03T04:05:06.000Z" });
    });

    it("timestamps the styled Claude recheck when that capture returns", async () => {
      const o = new CaptureObserver();
      const border = "─".repeat(60);
      const layout = (prompt: string) => ["● Ready.", "", border, prompt, border, "  ⏵⏵ accept edits on (shift+tab to cycle)"].join("\n");
      let captures = 0;
      const adapter = terminal({ capture: () => Promise.resolve(++captures === 1 ? layout("❯\u00a0suggestion") : layout("❯\u00a0\x1b[2msuggestion\x1b[0m")) }).adapter;
      let tick = 0;
      await probeSessionActivity({ host: fixedHostEnvironment(), sessionName: "s@r", runtime: "claude-code", attachmentType: "tmux", tmuxAdapter: adapter,
        captureObserver: o, clock: { now: () => parseInstant(`2001-02-03T04:05:0${String(tick++)}.000Z`) } });
      const [obs] = await drainAll(o);
      expect(captures).toBe(2);
      expect(must(obs).pre).toMatchObject({ state: "captured", capturedAt: "2001-02-03T04:05:02.000Z" });
    });

    it("records the supplied clock time when probe observation completes", async () => {
      const o = new CaptureObserver();
      await probeSessionActivity({ host: fixedHostEnvironment(), sessionName: "s@r", runtime: "codex", attachmentType: "tmux", tmuxAdapter: terminal().adapter,
        captureObserver: o, clock: { now: () => parseInstant("2001-02-03T04:05:06.000Z") } });
      const [obs] = await drainAll(o);
      expect(must(obs).completedAt).toBe("2001-02-03T04:05:06.000Z");
    });

    it("snapshots caller identity before the first await, not after capture", async () => {
      const o = new CaptureObserver();
      let release!: () => void;
      const t = terminal();
      t.adapter.probeSession = () => new Promise<SessionProbe>((r) => { release = () => { r({ state: "present" }); }; });
      const binding = { nodeId: mintNodeId("original"), occupant: "original-occupant", pane: "%7" };
      const pending = probeSessionActivity({ clock: systemClock, host: fixedHostEnvironment(), sessionName: "s@r", runtime: "codex", attachmentType: "tmux", tmuxAdapter: t.adapter, captureObserver: o, binding });
      binding.nodeId = mintNodeId("successor"); binding.occupant = "successor-occupant"; binding.pane = "%99";
      release();
      await pending;
      const [obs] = await drainAll(o);
      expect(must(obs).binding).toEqual({ sessionName: "s@r", nodeId: mintNodeId("original"), occupant: "original-occupant", pane: "%7" });
    });
    it("records captured, null and thrown captures with the classification verdict", async () => {
      const o = new CaptureObserver();
      const probe = (capture: Capture) =>
        probeSessionActivity({ clock: systemClock, host: fixedHostEnvironment(), sessionName: "s@r", runtime: "codex", attachmentType: "tmux", tmuxAdapter: terminal({ capture }).adapter, captureObserver: o });
      const idle = await probe(() => Promise.resolve("x\n❯ "));
      await probe(() => Promise.resolve(null));
      const failed = await probe(() => { return Promise.reject(new Error("gone")); });
      const [a, b, c] = await drainAll(o);
      expect(a).toMatchObject({ seam: "probe_activity", pre: { state: "captured" }, post: { state: "not_requested" }, regexResult: { state: idle.state } });
      expect(must(b).pre).toMatchObject({ state: "unavailable", cause: "empty_or_failed" });
      expect(must(c).pre).toMatchObject({ state: "unavailable", cause: "capture_error" });
      expect(must(c).regexResult).toEqual({ state: failed.state, reason: "capture_failed" });
    });

    it("with no observer the probe result is unchanged", async () => {
      const args = { sessionName: "s@r", runtime: "codex", attachmentType: "tmux" as const, now: new Date(0) };
      const plain = await probeSessionActivity({ clock: systemClock, host: fixedHostEnvironment(), ...args, tmuxAdapter: terminal().adapter });
      const observed = await probeSessionActivity({ clock: systemClock, host: fixedHostEnvironment(), ...args, tmuxAdapter: terminal().adapter, captureObserver: { record: () => { throw new Error("x"); } } });
      expect(observed).toEqual(plain);
    });
  });

  describe("retained_no_write seam", () => {
    it("records the guard's bound target after a real retention, and never as delivery", async () => {
      const node = seed();
      const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      await guard.set(node.id, true, "tester", "protect draft");
      const t = terminal({ guard });
      const o = new CaptureObserver();
      const result = await transport(t.adapter, o).send("dev-impl@obs-rig", "held text", { deliveryId: "d-1", actorSession: "orch@r" });
      expect(result.outcome).toBe("retained");
      expect(t.calls.sendText).toHaveLength(0);
      const [obs] = await drainAll(o);
      expect(obs).toMatchObject({
        seam: "retained_no_write",
        binding: { sessionName: "dev-impl@obs-rig", nodeId: node.id, occupant, pane: "%7" },
        sentHash: hashSentText("held text"),
        pre: { state: "not_requested" },
        post: { state: "not_requested" },
        regexResult: { outcome: "retained" },
      });
      expect(t.calls.capture).toBe(0);
      // A readback of the same retained id is not a new retention.
      await transport(t.adapter, o).send("dev-impl@obs-rig", "held text", { deliveryId: "d-1", actorSession: "orch@r" });
      expect(o.stats().recorded).toBe(1);
    });

    it("a submit-only refusal under the guard is not a retained event", async () => {
      const node = seed();
      const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      await guard.set(node.id, true, "tester", "protect draft");
      const o = new CaptureObserver();
      const result = await transport(terminal({ guard }).adapter, o).send("dev-impl@obs-rig", "", { submitOnly: true });
      expect(result.reason).toBe("typing_guard_enabled");
      expect(o.stats().recorded).toBe(0);
    });
  });

});
