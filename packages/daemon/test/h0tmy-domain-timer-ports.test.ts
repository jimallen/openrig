// workspaces-h0tmy: HEX-005 domain timer ports (94vtc F219, F220, F221).
// Deterministic tests (zero real sleeps, zero cast escapes) proving:
//   - F219: StartupOrchestrator.waitForReady uses its injected `sleep` port (never raw setTimeout).
//   - F220: MessagePump.awaitReceived uses injected `sleep` and start/stop uses injected `timers` (never raw setTimeout/setInterval).
//   - F221: TranscriptRotator encapsulates all rotation state per instance and schedules activity-hint,
//           capture-result, and step timers strictly through its injected TimerPort with configurable deadlines.
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import type { SeatMessages } from "../src/domain/seat-messaging/message-store.js";
import type { HeldMessages, SeatDirectory, SeatMessagingPorts, SenderReturn } from "../src/domain/seat-messaging/pump-ports.js";
import type { NodeBinding, ReadinessResult, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { TranscriptRotator, type TranscriptHost } from "../src/domain/transcript-rotation.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import type { TranscriptFiles } from "../src/domain/transcript-files.js";
import type { LoopYield } from "../src/domain/loop-yield.js";
import type { TimerHandle, TimerPort } from "../src/domain/timer-edge.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";

const opened: Database.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) {
    if (db.open) db.close();
  }
});

interface ScheduledTimer {
  readonly kind: "defer" | "repeat";
  readonly ms: number;
  readonly fn: () => void;
  cancelled: boolean;
}

function createFakeTimerPort() {
  const scheduled: ScheduledTimer[] = [];
  const port: TimerPort = {
    defer(fn: () => void, ms: number): TimerHandle {
      const entry: ScheduledTimer = { kind: "defer", ms, fn, cancelled: false };
      scheduled.push(entry);
      return { cancel: () => { entry.cancelled = true; } };
    },
    repeat(fn: () => void, ms: number): TimerHandle {
      const entry: ScheduledTimer = { kind: "repeat", ms, fn, cancelled: false };
      scheduled.push(entry);
      return { cancel: () => { entry.cancelled = true; } };
    },
  };
  return { port, scheduled };
}

function createInMemoryTranscriptFiles(): { files: TranscriptFiles; store: Map<string, string> } {
  const store: Map<string, string> = new Map();
  const files: TranscriptFiles = {
    exists: (p) => store.has(p),
    stat: (p) => {
      const text = store.get(p);
      if (text === undefined) throw new Error(`ENOENT: ${p}`);
      return { size: Buffer.byteLength(text, "utf8"), mtimeMs: 1_700_000_000_000 };
    },
    makeFolder: () => undefined,
    append: (p, text) => {
      store.set(p, (store.get(p) ?? "") + text);
    },
    readText: (p) => {
      const text = store.get(p);
      if (text === undefined) throw new Error(`ENOENT: ${p}`);
      return text;
    },
    write: (p, content) => { store.set(p, content); },
    rename: (from, to) => {
      const text = store.get(from);
      if (text === undefined) throw new Error(`ENOENT: ${from}`);
      store.delete(from);
      store.set(to, text);
    },
    openRead: (p) => {
      const text = store.get(p);
      if (text === undefined) throw new Error(`ENOENT: ${p}`);
      const buf = Buffer.from(text, "utf8");
      return {
        size: () => buf.length,
        read: (target, offset, length, position) => {
          if (position >= buf.length) return 0;
          const end = Math.min(buf.length, position + length);
          return buf.copy(target, offset, position, end);
        },
        close: () => undefined,
      };
    },
  };
  return { files, store };
}

const immediateLoopYield: LoopYield = {
  yieldToLoop: () => Promise.resolve(),
};

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe("workspaces-h0tmy: HEX-005 domain timer ports (F219, F220, F221)", () => {
  it("F219: StartupOrchestrator.waitForReady routes backoff and timeout delays through injected sleep (never raw setTimeout)", async () => {
    const db = createFullTestDb();
    opened.push(db);
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("f219-rig");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const eventBus = new EventBus(new SqliteRigEventLog(db));

    let monoMs = 0;
    const sleeps: number[] = [];
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

    const tmux = stubOf<TmuxAdapter>({
      hasSession: vi.fn(() => Promise.resolve(true)),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      capturePaneContent: vi.fn(() => Promise.resolve("ready")),
    });

    const orchestrator = composeStartupOrchestrator(composedRig, {
      db,
      clock: { now: () => instantOf(new Date(1_700_000_000_000 + monoMs)) },
      monotonicClock: { nowMs: () => monoMs },
      launchObservations: new SqliteAppliedLaunchObservations(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatHistory: testSeatHistory(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
      guardedRead: nodeGuardedReadOps,
      sleep: (ms: number) => {
        sleeps.push(ms);
        monoMs += ms;
        return Promise.resolve();
      },
    });

    const adapter = stubOf<RuntimeAdapter>({
      runtime: "claude-code",
      checkReady: vi.fn(() => Promise.resolve({ ready: false, reason: "still booting" })),
    });

    const binding: NodeBinding = {
      id: "bind-f219",
      nodeId: node.id,
      tmuxSession: mintSessionName("dev-impl@f219-rig"),
      tmuxWindow: "0",
      tmuxPane: "%1",
      updatedAt: timeTextOf("2023-11-14T22:13:20.000Z"),
      cwd: "/tmp",
    };

    const waitForReadyRaw: unknown = Reflect.get(orchestrator, "waitForReady");
    expect(typeof waitForReadyRaw).toBe("function");
    const callWaitForReady = (a: RuntimeAdapter, b: NodeBinding, t: number): Promise<ReadinessResult> => {
      if (typeof waitForReadyRaw !== "function") throw new Error("waitForReady missing");
      const out: unknown = Reflect.apply(waitForReadyRaw, orchestrator, [a, b, t]);
      return Promise.resolve(out).then((v): ReadinessResult => {
        if (typeof v !== "object" || v === null) throw new Error("unexpected readiness result");
        const ready: unknown = Reflect.get(v, "ready");
        if (typeof ready !== "boolean") throw new Error("unexpected readiness result");
        const reason: unknown = Reflect.get(v, "reason");
        return typeof reason === "string" ? { ready, reason } : { ready };
      });
    };

    // Case 1: deadline expiry exercises full 1s -> 2s -> 4s -> 8s -> 15s backoff via injected sleep, zero raw setTimeout.
    const timeoutRes = await callWaitForReady(adapter, binding, 30_000);
    expect(timeoutRes).toEqual({ ready: false, reason: "still booting" });
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 15000]);

    // Case 2: readiness succeeds on 3rd probe after [1000, 2000] sleeps.
    sleeps.length = 0;
    let calls = 0;
    const readyAdapter = stubOf<RuntimeAdapter>({
      runtime: "claude-code",
      checkReady: vi.fn(() => {
        calls += 1;
        return Promise.resolve(calls >= 3 ? { ready: true } : { ready: false, reason: "warming" });
      }),
    });
    const readyRes = await callWaitForReady(readyAdapter, binding, 30_000);
    expect(readyRes).toEqual({ ready: true });
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(sleeps).toEqual([1000, 2000]);

    // Case 3: uncoupled no-op sleep (frozen monotonic clock) still terminates at deadline via elapsed = Math.max(clockDelta, sleptMs).
    const uncoupledSleeps: number[] = [];
    const uncoupledOrch = composeStartupOrchestrator(composedRig, {
      db,
      clock: { now: () => instantOf(new Date(1_700_000_000_000)) },
      monotonicClock: { nowMs: () => 5_000 },
      launchObservations: new SqliteAppliedLaunchObservations(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatHistory: testSeatHistory(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
      guardedRead: nodeGuardedReadOps,
      sleep: (ms: number) => { uncoupledSleeps.push(ms); return Promise.resolve(); },
    });
    const uncoupledWaitRaw: unknown = Reflect.get(uncoupledOrch, "waitForReady");
    expect(typeof uncoupledWaitRaw).toBe("function");
    const uncoupledOut: unknown = typeof uncoupledWaitRaw === "function"
      ? await Promise.resolve(Reflect.apply(uncoupledWaitRaw, uncoupledOrch, [adapter, binding, 30_000]))
      : null;
    expect(uncoupledOut).toEqual({ ready: false, reason: "still booting" });
    expect(uncoupledSleeps).toEqual([1000, 2000, 4000, 8000, 15000]);
  });

  it("F220: MessagePump.awaitReceived routes polling through injected sleep and start/stop through injected timers", async () => {
    let nowMs = 1_700_000_000_000;
    const sleeps: number[] = [];
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const fakeTimers = createFakeTimerPort();

    let pollCount = 0;
    let flipAfter = Number.POSITIVE_INFINITY;
    const pump = new MessagePump({
      store: stubOf<SeatMessages>({
        outcomeOf: vi.fn((): "received" | "open" => {
          pollCount += 1;
          return pollCount >= flipAfter ? "received" : "open";
        }),
        seatsWithOpenMessages: vi.fn(() => []),
        listHeld: vi.fn(() => []),
        isOpen: true,
      }),
      ports: stubOf<SeatMessagingPorts>({}),
      directory: stubOf<SeatDirectory>({}),
      held: stubOf<HeldMessages>({}),
      senders: stubOf<SenderReturn>({}),
      clock: { now: () => instantOf(new Date(nowMs)) },
      sleep: (ms: number) => {
        sleeps.push(ms);
        nowMs += ms;
        return Promise.resolve();
      },
      timers: fakeTimers.port,
    });

    // Deadline expiry via injected sleep only.
    const expired = await pump.awaitReceived(messageId("msg-f220-expire"), 250);
    expect(expired).toBe("open");
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(sleeps).toEqual([100, 100, 50]);

    // Early receipt stops polling after 1 sleep.
    sleeps.length = 0;
    pollCount = 0;
    flipAfter = 2;
    const received = await pump.awaitReceived(messageId("msg-f220-recv"), 500);
    expect(received).toBe("received");
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(sleeps).toEqual([100]);

    // start() / stop() schedule & cancel via injected TimerPort (zero raw setInterval).
    pump.start();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    const repeats = fakeTimers.scheduled.filter((t) => t.kind === "repeat");
    expect(repeats).toHaveLength(1);
    expect(repeats[0]?.cancelled).toBe(false);
    pump.stop();
    expect(repeats[0]?.cancelled).toBe(true);

    // Uncoupled no-op sleep with frozen wall clock still terminates cleanly at waitMs.
    const uncoupledSleeps: number[] = [];
    const frozenPump = new MessagePump({
      store: stubOf<SeatMessages>({
        outcomeOf: vi.fn((): "open" => "open"),
        seatsWithOpenMessages: vi.fn(() => []),
        listHeld: vi.fn(() => []),
        isOpen: true,
      }),
      ports: stubOf<SeatMessagingPorts>({}),
      directory: stubOf<SeatDirectory>({}),
      held: stubOf<HeldMessages>({}),
      senders: stubOf<SenderReturn>({}),
      clock: { now: () => instantOf(new Date(1_700_000_000_000)) },
      sleep: (ms: number) => { uncoupledSleeps.push(ms); return Promise.resolve(); },
      timers: fakeTimers.port,
    });
    expect(await frozenPump.awaitReceived(messageId("msg-f220-frozen"), 250)).toBe("open");
    expect(uncoupledSleeps).toEqual([100, 100, 50]);
  });

  it("F221a: two concurrent TranscriptRotator instances run hermetically with fake TimerPorts and zero global bleed", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    const timersA = createFakeTimerPort();
    const timersB = createFakeTimerPort();
    const rotatorA = new TranscriptRotator({ timers: timersA.port });
    const rotatorB = new TranscriptRotator({ timers: timersB.port });

    const filesA = createInMemoryTranscriptFiles();
    const filesB = createInMemoryTranscriptFiles();
    const hostA: TranscriptHost = {
      capturePaneContent: vi.fn(() => Promise.resolve("pane-A-line\n")),
    };
    const hostB: TranscriptHost = {
      capturePaneContent: vi.fn(() => Promise.resolve("pane-B-line\n")),
    };

    const clockA = { now: () => instantOf(new Date(1_700_000_001_000)) };
    const clockB = { now: () => instantOf(new Date(1_700_000_002_000)) };

    rotatorA.startTranscriptRotation(
      filesA.files, hostA, "seat-a@rig", "/mem/a.log",
      { lines: 100, pollIntervalMs: 2000 }, immediateLoopYield, clockA, undefined,
      { pid: 101, now: () => 1_700_000_001_000 }, { nowMs: () => 10 },
    );
    rotatorB.startTranscriptRotation(
      filesB.files, hostB, "seat-b@rig", "/mem/b.log",
      { lines: 200, pollIntervalMs: 4000 }, immediateLoopYield, clockB, undefined,
      { pid: 202, now: () => 1_700_000_002_000 }, { nowMs: () => 20 },
    );
    await flushMicrotasks();

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // Completely isolated state between rotatorA and rotatorB (no global bleed, no clearAllTranscriptRotationsForTest needed).
    expect(rotatorA.getActiveCount()).toBe(1);
    expect(rotatorB.getActiveCount()).toBe(1);
    expect(rotatorA.getLastCaptureAt("seat-a@rig")).toBe(1_700_000_001_000);
    expect(rotatorA.getLastCaptureAt("seat-b@rig")).toBeUndefined();
    expect(rotatorB.getLastCaptureAt("seat-b@rig")).toBe(1_700_000_002_000);
    expect(rotatorB.getLastCaptureAt("seat-a@rig")).toBeUndefined();
    expect(rotatorA.getCaptureStats()).toMatchObject({ rotatingSeats: 1, captures: 1, lines: 100 });
    expect(rotatorB.getCaptureStats()).toMatchObject({ rotatingSeats: 1, captures: 1, lines: 200 });

    // TranscriptStore wired with rotatorA reads rotatorA's liveness hermetically, ignoring rotatorB.
    const storeA = new TranscriptStore({
      processIdentity: { pid: 101, now: () => 1_700_000_001_500 },
      files: filesA.files,
      transcriptsRoot: "/mem",
      loopYield: immediateLoopYield,
      monotonicClock: { nowMs: () => 10 },
      clock: clockA,
      rotator: rotatorA,
    });
    filesA.store.set(storeA.getTranscriptPath("rig", "seat-a@rig"), "pane-A-line\n");
    expect(storeA.getIngestHealth("rig", "seat-a@rig")).toEqual({
      state: "live",
      reason: "capture_fresh",
      lastCapturedAt: new Date(1_700_000_001_000).toISOString(),
    });

    // Stopping rotatorA leaves rotatorB untouched and cancels rotatorA's repeating handle.
    rotatorA.stop("seat-a@rig");
    expect(rotatorA.getActiveCount()).toBe(0);
    expect(rotatorB.getActiveCount()).toBe(1);
    expect(timersA.scheduled.filter((t) => t.kind === "repeat").every((t) => t.cancelled)).toBe(true);
    expect(timersB.scheduled.filter((t) => t.kind === "repeat").every((t) => !t.cancelled)).toBe(true);

    rotatorB.stopAll();
    expect(rotatorB.getActiveCount()).toBe(0);
    expect(timersB.scheduled.filter((t) => t.kind === "repeat").every((t) => t.cancelled)).toBe(true);
  });

  it("F221b: TranscriptRotator enforces configurable activityHintDeadlineMs and captureResultDeadlineMs via injected TimerPort", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const fakeTimers = createFakeTimerPort();
    const rotator = new TranscriptRotator({
      timers: fakeTimers.port,
      activityHintDeadlineMs: 17,
      captureResultDeadlineMs: 43,
    });

    const { files } = createInMemoryTranscriptFiles();
    // Both activity hint and pane capture stall indefinitely until fake deadline timers fire.
    const neverActivity: Promise<Map<string, number> | null> = new Promise(() => undefined);
    const neverCapture: Promise<string | null> = new Promise(() => undefined);
    const host: TranscriptHost = {
      readAllSessionWindowActivity: vi.fn(() => neverActivity),
      capturePaneContent: vi.fn(() => neverCapture),
    };

    rotator.startTranscriptRotation(
      files, host, "stalled@rig", "/mem/stalled.log",
      { lines: 50, pollIntervalMs: 2000 }, immediateLoopYield,
      { now: () => instantOf(new Date(1_700_000_000_000)) }, undefined,
      { pid: 303, now: () => 1_700_000_000_000 }, { nowMs: () => 0 },
    );
    await flushMicrotasks();

    // Activity hint deadline timer was scheduled with exact configured budget (17ms), not hardcoded 1000ms.
    const hintTimer = fakeTimers.scheduled.find((t) => t.kind === "defer" && t.ms === 17);
    expect(hintTimer).toBeDefined();
    expect(hintTimer?.cancelled).toBe(false);

    // Firing the activity-hint deadline unblocks the tick into capturePaneContent, which schedules captureResultDeadlineMs (43ms).
    hintTimer?.fn();
    await flushMicrotasks();

    const captureTimer = fakeTimers.scheduled.find((t) => t.kind === "defer" && t.ms === 43);
    expect(captureTimer).toBeDefined();
    expect(captureTimer?.cancelled).toBe(false);

    // Firing the capture-result deadline records the failure immediately without waiting 5000ms of real time.
    captureTimer?.fn();
    await flushMicrotasks();

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(rotator.getCaptureStats()).toMatchObject({
      rotatingSeats: 1,
      captures: 1,
      failures: 1,
      activityHintDeadlineMs: 17,
      captureResultDeadlineMs: 43,
    });
    expect(rotator.getLastCaptureAt("stalled@rig")).toBeUndefined();

    rotator.stopAll();
  });
});
