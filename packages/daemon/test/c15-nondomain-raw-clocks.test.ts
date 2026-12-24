// workspaces-43k2.76.15 (C15): non-domain raw clocks across 25 daemon adapter / db / middleware / route files.
//
// Proves three layers:
//   1. Behavioral fake-clock proofs for all 25 converted non-domain targets, including explicit
//      wall-vs-monotonic divergence proofs for the 3 mixed wall/elapsed adapters
//      (HcCapture, HeldSends, HcIdentity).
//   2. TypeScript AST census over all 25 source files (24 whole-file + 1 split-shared hc-capture.ts
//      exempting only capturePanesContent's documented C1 overload `now?: () => Date`) with positive controls.
//   3. Top-level AST composition-root wiring checks across startup.ts (all 15 construction/call sites +
//      DaemonOptions.preMigrationBackupClock), server.ts (all 4 sites), and all coupled roots.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { AgyRuntimeAdapter, type AgyAdapterFsOps, type AgyTmuxSurface } from "../src/adapters/agy-runtime-adapter.js";
import { AGY_STATUS_STALE_MS, agySeatPaths, parseAgyLaunchState, parseAgyStatusState } from "../src/adapters/agy-protocol.js";
import { codexSeatGate } from "../src/adapters/codex-seat-gate.js";
import { timestampDaemonOutput } from "../src/adapters/daemon-log-timestamps.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { HcCapture, type ModeSource } from "../src/adapters/hc-capture.js";
import { HC_GENERATION, type HcHello, type HcTerminal } from "../src/adapters/hc-client.js";
import { HcCoreWatch } from "../src/adapters/hc-core-watch.js";
import { HcDelivery, type HcSubmitter } from "../src/adapters/hc-delivery.js";
import { HeldSends } from "../src/adapters/hc-held-sends.js";
import { SEAT_LABEL, hcTerminalName } from "../src/adapters/hc-host.js";
import { HcIdentity } from "../src/adapters/hc-identity.js";
import { createSeatTerminalStatusReader } from "../src/adapters/hc-seat-terminal-status.js";
import { HC_TESTED_VERSION } from "../src/adapters/hc-version.js";
import { hookSeatGate } from "../src/adapters/hook-seat-gate.js";
import { HookSeenStore, seatGateFolder, seatGateRoot } from "../src/adapters/hook-seen-store.js";
import {
  PI_SIDECAR_ALIVE_WINDOW_MS,
  parsePiRunnerState,
  piSeatPaths,
  type PiRunnerState,
} from "../src/adapters/pi-runner-protocol.js";
import { prepareRunnerSidecar, RunnerCore, type RunnerIo } from "../src/adapters/pi-runner.js";
import { PiRuntimeAdapter, type PiAdapterFsOps } from "../src/adapters/pi-runtime-adapter.js";
import {
  createPiTuiActivitySyncState,
  syncPiTuiActivityLog,
} from "../src/adapters/pi-tui-runner.js";
import { createSeatSelfReportReader } from "../src/adapters/runner-self-report.js";
import { piSeatRunner } from "../src/adapters/runner-seat-files.js";
import { RuntimeSeatPorts } from "../src/adapters/runtime-seat-ports.js";
import { ClaudeSeatHop, type HopGuard, type HopRows } from "../src/adapters/seat-hops.js";
import { seatMarkerKey } from "../src/adapters/seat-gate-marker.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { SqlitePiUsage } from "../src/adapters/sqlite-pi-usage.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteRigTopologyFacts } from "../src/adapters/sqlite-rig-topology-facts.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteTelemetryHistoryFacts } from "../src/adapters/sqlite-telemetry-history-facts.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { executeStubScript, type StubRunnerIO } from "../src/adapters/stub-runner.js";
import { DEFAULT_STUB_SCRIPT } from "../src/adapters/stub-script.js";
import { UnrepresentedSeatPromptNotifier } from "../src/adapters/unrepresented-seat-prompt-notice.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb, SqliteBusyCounter } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { validateGraph } from "../src/domain/edg/edg-validator.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { MODEL_ERROR_LOOP_THRESHOLD } from "../src/domain/model-error-loop-rule.js";
import type { MonotonicClock } from "../src/domain/monotonic-clock.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { inventoryOfLiveRigs } from "../src/domain/seat-lost-health.js";
import { messageId, type MessageId } from "../src/domain/seat-messaging/ports.js";
import type { SeatTasks } from "../src/domain/seat-tasks/seat-tasks.js";
import { UNREPRESENTED_SEAT_PROMPT_TAG } from "../src/domain/seat-tasks/unrepresented-seat-prompt.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf, parseInstant, timeTextOf, type Clock, type Instant } from "../src/domain/time-values.js";
import type { EdgGraphSnapshotWire } from "../src/edg-surface.js";
import { browserBoundary } from "../src/middleware/browser-boundary.js";
import { createSlowOpRequestMiddleware } from "../src/middleware/slow-op-request.js";
import { graphRoutes } from "../src/routes/graphs.js";
import { telemetryRoutes } from "../src/routes/telemetry.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { FakeHc, terminal } from "./helpers/hc-fake-client.js";
import { must } from "./helpers/must.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

const SRC_ROOT = fileURLToPath(new URL("../src/", import.meta.url));

function createFakeWallClock(initialIso: string): {
  readonly clock: Clock;
  set(iso: string): void;
  advanceMs(deltaMs: number): Instant;
  current(): Instant;
} {
  let current: Instant = parseInstant(initialIso);
  return {
    clock: { now: () => current },
    set(iso: string): void {
      current = parseInstant(iso);
    },
    advanceMs(deltaMs: number): Instant {
      current = instantOf(new Date(Date.parse(current) + deltaMs));
      return current;
    },
    current: () => current,
  };
}

function createFakeMonotonicClock(initialMs: number): {
  readonly clock: MonotonicClock;
  set(ms: number): void;
  advanceMs(deltaMs: number): number;
  current(): number;
} {
  let nowMs = initialMs;
  return {
    clock: { nowMs: () => nowMs },
    set(ms: number): void {
      nowMs = ms;
    },
    advanceMs(deltaMs: number): number {
      nowMs += deltaMs;
      return nowMs;
    },
    current: () => nowMs,
  };
}

function writeSeenRecordFile(
  root: string,
  seat: string,
  marker: { id: string; nonce: string },
  record: {
    recordedAt: string;
    via?: "hook" | "transcript";
    agentPid?: number | null;
    transcriptPath?: string | null;
    durable?: boolean;
    bodySha256?: string;
  },
): void {
  const seatDir = join(root, seatGateFolder(seat));
  const seenDir = join(seatDir, "seen");
  mkdirSync(seenDir, { recursive: true });
  writeFileSync(join(seatDir, "gate.json"), JSON.stringify({ version: 3 }));
  const fileName = createHash("sha256").update(seatMarkerKey(marker)).digest("hex");
  writeFileSync(
    join(seenDir, fileName),
    JSON.stringify({
      id: marker.id,
      nonce: marker.nonce,
      recordedAt: record.recordedAt,
      via: record.via ?? "hook",
      agentPid: record.agentPid ?? null,
      transcriptPath: record.transcriptPath ?? null,
      durable: record.durable ?? false,
      ...(record.bodySha256 !== undefined ? { bodySha256: record.bodySha256 } : {}),
    }),
  );
}

async function waitUntil(check: () => boolean, what: string, ms = 3_000): Promise<void> {
  const bound = waitBound(ms);
  while (!check()) {
    if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ============================================================================
// 1. Behavioral fake-clock proofs across all 25 converted .15 targets
// ============================================================================

describe("C15 behavioral fake-clock proofs across all 25 converted non-domain files", () => {
  it("1. adapters/hc-capture.ts: HcCapture uses MonotonicClock for mode-cache TTL (ignoring +60m wall jump) and wall Clock for capturePanesContent timestamps", async () => {
    const wall = createFakeWallClock("2026-08-01T08:00:00.000Z");
    const mono = createFakeMonotonicClock(10_000);
    let modeProbes = 0;

    const hc = new FakeHc({
      "terminal.read": () => ({ text: "screen line", complete: true, how: "history" }),
    });
    const modes: ModeSource = {
      modesOf: () => {
        modeProbes += 1;
        return Promise.resolve({ altScreen: false, mouse: false });
      },
    };
    const capture = new HcCapture(hc, {
      monotonicClock: mono.clock,
      modes,
      ttl: { safeMs: 5_000, unsafeMs: 60_000, unknownMs: 2_000 },
    });

    // First read probes modes once.
    expect(await capture.capturePaneContent("t1", 20)).toBe("screen line\n");
    expect(modeProbes).toBe(1);

    // Wall-vs-monotonic divergence A: +60m wall jump while monotonic advances only 4s (< 5s safeMs) -> cache hit.
    wall.advanceMs(60 * 60_000);
    mono.advanceMs(4_000);
    expect(await capture.capturePaneContent("t1", 20)).toBe("screen line\n");
    expect(modeProbes).toBe(1);

    // Wall-vs-monotonic divergence B: wall frozen while monotonic crosses 5s safeMs -> cache expires and re-probes.
    mono.advanceMs(2_000);
    expect(await capture.capturePaneContent("t1", 20)).toBe("screen line\n");
    expect(modeProbes).toBe(2);

    // C1 capturePanesContent timestamp comes from the passed wall Clock.
    const batch = must(await capture.capturePanesContent(["t1"], 20, wall.clock));
    expect(must(batch.get("t1")).capturedAt.toISOString()).toBe(wall.current());
  });

  it("2. adapters/hc-core-watch.ts: HcCoreWatch stamps heardAt() from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-01T10:00:00.000Z");
    const dir = mkdtempSync(join(tmpdir(), "c15-hcw-"));
    const socketPath = join(dir, "core.sock");
    const connections: Socket[] = [];
    let server: Server | null = null;
    let watch: HcCoreWatch | null = null;

    const helloReply: HcHello = {
      generation: HC_GENERATION,
      version: HC_TESTED_VERSION,
      core: { id: "c15-core-1", name: "c15" },
      framed: false,
      methods: [],
      features: [],
    };

    try {
      server = createServer((socket) => {
        connections.push(socket);
        socket.setEncoding("utf8");
        let buffer = "";
        socket.on("error", () => undefined);
        socket.on("data", (chunk: string) => {
          buffer += chunk;
          for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
            const parsed: unknown = JSON.parse(buffer.slice(0, end));
            buffer = buffer.slice(end + 1);
            if (!isPlainRecord(parsed) || typeof parsed["method"] !== "string" || !("id" in parsed)) continue;
            if (parsed["method"] === "hello") {
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: parsed["id"], result: helloReply })}\n`);
            } else if (parsed["method"] === "events.subscribe") {
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: parsed["id"], result: { seq: 1, terminals: [] } })}\n`);
            }
          }
        });
      });
      await new Promise<void>((resolve) => { must(server).listen(socketPath, resolve); });

      watch = new HcCoreWatch({
        socketPath,
        clock: wall.clock,
        reconnectDelaysMs: [20],
        heartbeatTimeoutMs: 5_000,
        helloTimeoutMs: 2_000,
      });

      expect(await watch.start()).toBe("streaming");
      expect(watch.heardAt()).toBe(Date.parse("2026-08-01T10:00:00.000Z"));

      // Advance fake wall clock and push a heartbeat line -> heardAt reflects the new Clock reading.
      wall.set("2026-08-01T10:00:45.000Z");
      for (const sock of connections) {
        if (!sock.destroyed) sock.write(`${JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: {} })}\n`);
      }
      await waitUntil(() => watch?.heardAt() === Date.parse("2026-08-01T10:00:45.000Z"), "updated heardAt");
      expect(watch.heardAt()).toBe(Date.parse("2026-08-01T10:00:45.000Z"));
    } finally {
      watch?.stop();
      for (const sock of connections) sock.destroy();
      await new Promise<void>((resolve) => {
        if (server) server.close(() => { resolve(); });
        else resolve();
      });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("3. adapters/hc-delivery.ts: HcDelivery stamps sendStartedAtMs and computes coreStartedAt from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-02T12:00:00.000Z");
    const t0Ms = Date.parse("2026-08-02T12:00:00.000Z");
    let uptimeMs = 120_000;

    const liveTerminal: HcTerminal = terminal({
      address: "t4",
      name: hcTerminalName("qa@rig"),
      state: "live",
      turn: 0,
      reported: true,
      status: { state: "idle" },
    });
    const hc = new FakeHc({
      "terminal.get": () => liveTerminal,
      "terminal.read": () => ({ text: "READY\n", complete: true, how: "screen" }),
      "server.status": () => ({ uptime_ms: uptimeMs }),
    });
    const submitter: HcSubmitter = {
      submitText: () => Promise.resolve({ ok: false, code: "delivery_outcome_unknown", message: "timed out" }),
    };

    const delivery = new HcDelivery(hc, submitter, { clock: wall.clock });
    const first = await delivery.deliver("qa@rig", "hello", { token: "tok-c15", pasteEchoes: true });
    expect(first.state).toBe("waiting");
    if (first.state !== "waiting") return;
    expect(first.pending.sendStartedAtMs).toBe(t0Ms);

    // Core uptime 120s at T0 + 60s -> coreStartedAt = T0 - 60s (before send) -> still waiting.
    wall.advanceMs(60_000);
    uptimeMs = 120_000;
    const stillQueued = await delivery.verify(first.pending);
    expect(stillQueued.state).toBe("waiting");

    // Core uptime 5s at T0 + 60s -> coreStartedAt = T0 + 55s (strictly after send + margin) -> send_gone!
    uptimeMs = 5_000;
    const gone = await delivery.verify(first.pending);
    expect(gone.state).toBe("not_delivered");
    if (gone.state === "not_delivered") {
      expect(gone.reason).toBe("core_restarted_send_gone");
      expect(gone.code).toBe("send_gone");
    }
  });

  it("4. adapters/hc-held-sends.ts: HeldSends stamps public sinceMs/atMs from wall Clock and prunes KEEP_ENDED_MS strictly via MonotonicClock (divergence proof)", () => {
    const wall = createFakeWallClock("2026-08-03T08:00:00.000Z");
    const mono = createFakeMonotonicClock(10_000);
    const held = new HeldSends(wall.clock, mono.clock);

    const first = must(held.begin());
    first.hold.onHold?.();
    expect(held.state(first.id)).toEqual({ kind: "open", sinceMs: Date.parse("2026-08-03T08:00:00.000Z") });

    wall.advanceMs(5_000);
    mono.advanceMs(5_000);
    first.hold.onEnd({ kind: "cap" });
    expect(held.state(first.id)).toEqual({
      kind: "ended",
      end: { kind: "cap" },
      atMs: Date.parse("2026-08-03T08:00:05.000Z"),
    });

    // Wall-vs-monotonic divergence A: +60m wall jump while monotonic advances only 10m (< 15m KEEP_ENDED_MS) -> MUST NOT prune.
    wall.advanceMs(60 * 60_000);
    mono.advanceMs(10 * 60_000);
    const probeA = must(held.begin());
    held.release(probeA.id);
    expect(held.state(first.id).kind).toBe("ended");

    // Wall-vs-monotonic divergence B: wall frozen while monotonic crosses 15m KEEP_ENDED_MS (total 16m) -> MUST prune.
    mono.advanceMs(6 * 60_000);
    const probeB = must(held.begin());
    held.release(probeB.id);
    expect(held.state(first.id)).toEqual({ kind: "unknown" });
  });

  it("5. adapters/hc-identity.ts: HcIdentity stamps snapshot.at from wall Clock and gates maxAgeMs cache strictly via MonotonicClock (divergence proof)", async () => {
    const wall = createFakeWallClock("2026-08-04T09:00:00.000Z");
    const mono = createFakeMonotonicClock(20_000);
    const hc = new FakeHc({
      "terminal.list": () => ({
        terminals: [terminal({ address: "t1", labels: { [SEAT_LABEL]: "qa@rig" } })],
      }),
    });
    const identity = new HcIdentity(hc, { clock: wall.clock, monotonicClock: mono.clock });

    const snap1 = must(await identity.readSessionWindowSnapshot(10_000));
    expect(snap1.at).toBe(Date.parse("2026-08-04T09:00:00.000Z"));
    expect(hc.count("terminal.list")).toBe(1);

    // Wall-vs-monotonic divergence A: +60m wall jump while monotonic advances only 5s (< 10s maxAgeMs) -> cache reused.
    wall.advanceMs(60 * 60_000);
    mono.advanceMs(5_000);
    const snap2 = must(await identity.readSessionWindowSnapshot(10_000));
    expect(hc.count("terminal.list")).toBe(1);
    expect(snap2.at).toBe(snap1.at);

    // Wall-vs-monotonic divergence B: wall frozen while monotonic reaches 10s maxAgeMs -> cache expires and re-reads with current wall time.
    mono.advanceMs(5_000);
    const snap3 = must(await identity.readSessionWindowSnapshot(10_000));
    expect(hc.count("terminal.list")).toBe(2);
    expect(snap3.at).toBe(Date.parse(wall.current()));
  });

  it("6. adapters/hc-seat-terminal-status.ts: createSeatTerminalStatusReader bounds cache TTL strictly via injected MonotonicClock", async () => {
    const mono = createFakeMonotonicClock(1_000);
    let currentState = "working";
    const hc = new FakeHc({
      "terminal.get": () => terminal({ state: "live", status: { state: currentState }, status_ms: 999_000 }),
    });
    const readStatus = createSeatTerminalStatusReader(hc, { clock: mono.clock, cacheMs: 5_000 });

    const first = must(await readStatus("dev@rig"));
    expect(first.status).toBe("working");
    expect(hc.count("terminal.get")).toBe(1);

    // Inside cacheMs -> returns cached reading without querying hc.
    currentState = "idle";
    mono.advanceMs(4_999);
    const cached = must(await readStatus("dev@rig"));
    expect(cached.status).toBe("working");
    expect(hc.count("terminal.get")).toBe(1);

    // Reaching cacheMs -> expires and re-reads.
    mono.advanceMs(1);
    const refreshed = must(await readStatus("dev@rig"));
    expect(refreshed.status).toBe("idle");
    expect(hc.count("terminal.get")).toBe(2);
  });

  it("7. adapters/hook-seat-gate.ts: hookSeatGate computes unconfirmed-body ageMs from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-05T10:00:00.000Z");
    const dir = mkdtempSync(join(tmpdir(), "c15-hook-gate-"));
    try {
      const store = new HookSeenStore(dir, wall.clock);
      const id = messageId("msg-hook-1");
      const marker = { id, nonce: "0123456789abcdef" };
      writeSeenRecordFile(dir, "dev@rig", marker, {
        recordedAt: "2026-08-05T10:00:00.000Z",
        bodySha256: "a".repeat(64),
      });

      const gate = hookSeatGate({
        store,
        nonceOf: () => marker.nonce,
        transcriptsOf: () => ["/mem/transcript.jsonl"],
        fileIncludes: () => Promise.resolve(false),
        bodyOnFile: () => Promise.resolve(false),
        bodyGraceMs: 10_000,
        clock: wall.clock,
      });

      // Within grace window (5s < 10s) -> unavailable/body_unconfirmed.
      wall.advanceMs(5_000);
      expect(await gate.lookup("dev@rig", id)).toEqual({ kind: "unavailable", cause: "body_unconfirmed" });

      // Past grace window (10.001s > 10s) -> clears stale record and returns not_seen.
      wall.advanceMs(5_001);
      expect(await gate.lookup("dev@rig", id)).toEqual({ kind: "not_seen" });
      expect(store.read("dev@rig", marker)).toEqual({ kind: "not_seen" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("8. adapters/hook-seen-store.ts: HookSeenStore stamps recordedAt/gaveUp.at and prunes using injected wall Clock", () => {
    const wall = createFakeWallClock("2026-08-05T12:00:00.000Z");
    const dir = mkdtempSync(join(tmpdir(), "c15-hook-seen-"));
    try {
      const store = new HookSeenStore(dir, wall.clock);
      const m1 = { id: "m1", nonce: "n1" };
      const m2 = { id: "m2", nonce: "n2" };

      store.markReceived("dev@rig", m1);
      const read1 = store.read("dev@rig", m1);
      expect(read1.kind).toBe("seen");
      if (read1.kind === "seen") {
        expect(read1.record.recordedAt).toBe("2026-08-05T12:00:00.000Z");
      }

      store.giveUp("dev@rig", m2);
      expect(store.gaveUp(60_000)).toEqual([{ seat: "dev@rig", id: "m2", at: "2026-08-05T12:00:00.000Z" }]);

      // Advance past 60s window -> gaveUp prunes m2 and prune() prunes m1.
      wall.advanceMs(61_000);
      expect(store.gaveUp(60_000)).toEqual([]);

      const pruned = store.prune("dev@rig", {
        activeTranscripts: new Set(),
        presentKeys: new Set(),
        isMessageOpen: () => false,
        retentionMs: 60_000,
      });
      expect(pruned).toEqual([m1]);
      expect(store.read("dev@rig", m1)).toEqual({ kind: "not_seen" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("9. adapters/codex-seat-gate.ts: codexSeatGate forwards wall Clock into hookSeatGate for body-grace age decisions", async () => {
    const wall = createFakeWallClock("2026-08-05T14:00:00.000Z");
    const dir = mkdtempSync(join(tmpdir(), "c15-codex-gate-"));
    try {
      const rolloutPath = join(dir, "rollout.jsonl");
      writeFileSync(rolloutPath, "");
      const store = new HookSeenStore(dir, wall.clock);
      const id = messageId("msg-codex-1");
      const marker = { id, nonce: "fedcba9876543210" };
      writeSeenRecordFile(dir, "codex@rig", marker, {
        recordedAt: "2026-08-05T14:00:00.000Z",
        bodySha256: "b".repeat(64),
      });

      const gate = codexSeatGate({
        store,
        nonceOf: () => marker.nonce,
        rolloutPathOf: () => rolloutPath,
        bodyGraceMs: 5_000,
        clock: wall.clock,
      });

      wall.advanceMs(2_000);
      expect(await gate.lookup("codex@rig", id)).toEqual({ kind: "unavailable", cause: "body_unconfirmed" });

      wall.advanceMs(3_001);
      expect(await gate.lookup("codex@rig", id)).toEqual({ kind: "not_seen" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("10. adapters/seat-hops.ts: ClaudeSeatHop records recordSocketWrite and startNoSocketWait timestamps from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-05T16:00:00.000Z");
    const socketWrites: { id: MessageId; atMs: number }[] = [];
    const noSocketStarts: Map<MessageId, number> = new Map();
    const inlinePartsMarked: { id: MessageId; parts: number }[] = [];
    let socketEligible = true;
    const seatNode = mintNodeId("node-claude-1");

    const rows: HopRows = {
      nonceOf: () => "0123456789abcdef",
      senderOf: () => "cos@rig",
      lastSocketWriteMs: (id) => socketWrites.find((w) => w.id === id)?.atMs ?? null,
      recordSocketWrite: (id, atMs) => { socketWrites.push({ id, atMs }); },
      startNoSocketWait: (id, atMs) => {
        const existing = noSocketStarts.get(id);
        if (existing !== undefined) return existing;
        noSocketStarts.set(id, atMs);
        return atMs;
      },
      clearNoSocketWait: (id) => { noSocketStarts.delete(id); },
      partsOf: (id) => inlinePartsMarked.find((p) => p.id === id)?.parts ?? null,
      markParts: () => undefined,
      markInlineParts: (id, parts) => { inlinePartsMarked.push({ id, parts }); },
    };
    const guard: HopGuard = {
      target: (session) => ({ nodeId: seatNode, session, occupant: null, pane: "t1" }),
      operation: (_name, fn) => fn(),
    };
    const hc = new FakeHc({
      "terminal.get": () => terminal({
        address: "t1",
        state: "live",
        status: { state: "idle" },
        foreground: { pid: 100, name: "claude", argv: ["claude"], cwd: "/w" },
      }),
      "terminal.read": () => ({ text: "❯ \n────────────────────\n", complete: true, how: "screen" }),
    });

    const hop = new ClaudeSeatHop({
      rows,
      guard,
      client: hc,
      input: {
        submitText: () => Promise.resolve({ ok: true }),
        sendKeys: () => Promise.resolve({ ok: true }),
      },
      eligibility: () => Promise.resolve(
        socketEligible
          ? {
            ok: true,
            nodeId: seatNode,
            endpoint: {
              nodeId: seatNode,
              sessionName: mintSessionName("claude@rig"),
              generation: "gen-1",
              socketPath: "/tmp/s1",
              transcriptPath: null,
              claudePid: 100,
              execPath: "/usr/bin/claude",
              claudeVersion: "2.1.314",
              probeResult: "ok",
              registeredAt: timeTextOf("2026-08-05T16:00:00.000Z"),
            },
          }
          : { ok: false, reason: "no_socket" },
      ),
      writeToSeat: () => Promise.resolve("all"),
      clock: wall.clock,
      inlineAfterMs: 10_000,
    });

    // (a) Socket path stamps recordSocketWrite with fake Clock.
    const shortId = messageId("msg-hop-short");
    const shortRes = await hop.attempt({
      ids: [shortId],
      seat: "claude@rig",
      body: "hello",
      messageClass: "content",
      lane: 2,
    });
    expect(shortRes).toEqual({ kind: "sent" });
    expect(socketWrites).toEqual([{ id: shortId, atMs: Date.parse("2026-08-05T16:00:00.000Z") }]);

    // (b) Long message without socket records startNoSocketWait from fake Clock and cuts inline parts once inlineAfterMs elapses.
    socketEligible = false;
    const longId = messageId("msg-hop-long");
    const longBody = `${"word ".repeat(260)}end`;
    wall.set("2026-08-05T16:01:00.000Z");
    const paused = await hop.attempt({
      ids: [longId],
      seat: "claude@rig",
      body: longBody,
      messageClass: "content",
      lane: 2,
    });
    expect(paused).toEqual({ kind: "paused", reason: "long_no_socket", socketRefusal: "no_socket" });
    expect(noSocketStarts.get(longId)).toBe(Date.parse("2026-08-05T16:01:00.000Z"));
    expect(inlinePartsMarked).toEqual([]);

    // Advance fake wall clock by inlineAfterMs (10s) -> cuts inline parts and pastes part 1.
    wall.advanceMs(10_000);
    const cutAndSent = await hop.attempt({
      ids: [longId],
      seat: "claude@rig",
      body: longBody,
      messageClass: "content",
      lane: 2,
    });
    expect(cutAndSent).toEqual({ kind: "sent" });
    expect(inlinePartsMarked).toHaveLength(1);
    expect(must(inlinePartsMarked[0]).id).toBe(longId);
    expect(must(inlinePartsMarked[0]).parts).toBeGreaterThanOrEqual(2);
  });

  it("11. adapters/runtime-seat-ports.ts: RuntimeSeatPorts forwards wall Clock into composed seat gates", async () => {
    const wall = createFakeWallClock("2026-08-05T18:00:00.000Z");
    const db = createDb();
    const home = mkdtempSync(join(tmpdir(), "c15-rsp-"));
    try {
      migrate(db, ALL_MIGRATIONS);
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = rigs.createRig("r-c15");
      const node = rigs.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "codex" });
      const seat = "dev@r-c15";
      seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(db)), node.id, { attachmentType: "hc", tmuxSession: seat });

      const rollout = join(home, "rollout.jsonl");
      writeFileSync(rollout, "");
      const gateRoot = seatGateRoot(home);
      const hookStore = new HookSeenStore(gateRoot, wall.clock);
      const id = messageId("msg-rsp-1");
      const marker = { id, nonce: "0123456789abcdef" };
      writeSeenRecordFile(gateRoot, seat, marker, {
        recordedAt: "2026-08-05T18:00:00.000Z",
        bodySha256: "c".repeat(64),
      });

      const msgStore = new MessageStore(db);
      const rows: HopRows & { nonceOf(msgId: MessageId): string | null } = {
        nonceOf: () => marker.nonce,
        senderOf: (msgId) => msgStore.senderOf(msgId),
        lastSocketWriteMs: (msgId) => msgStore.lastSocketWriteMs(msgId),
        recordSocketWrite: (msgId, atMs) => { msgStore.recordSocketWrite(msgId, atMs); },
        startNoSocketWait: (msgId, atMs) => msgStore.startNoSocketWait(msgId, atMs),
        clearNoSocketWait: (msgId) => { msgStore.clearNoSocketWait(msgId); },
        partsOf: (msgId) => msgStore.partsOf(msgId),
        markParts: (msgId, parts) => { msgStore.markParts(msgId, parts); },
        markInlineParts: (msgId, parts) => { msgStore.markInlineParts(msgId, parts); },
      };

      const ports = new RuntimeSeatPorts({
        db,
        eventLog: new SqliteRigEventLog(db),
        rows,
        hookStore,
        stateRoots: { pi: join(home, "pi") },
        piRunner: piSeatRunner,
        client: new FakeHc({}),
        input: { submitText: () => Promise.resolve({ ok: true }), sendKeys: () => Promise.resolve({ ok: true }) },
        guard: { target: (s) => ({ nodeId: node.id, session: s, occupant: null, pane: null }), operation: (_n, fn) => fn() },
        inbox: () => ({
          eligibility: () => Promise.resolve({ ok: false, reason: "no_socket" }),
          writeToSeat: () => Promise.resolve("none"),
          transcriptOf: () => null,
        }),
        fileIncludes: () => Promise.resolve(false),
        rolloutOf: () => rollout, rolloutOfThread: () => ({ kind: "absent" as const }),
        bodyGraceMs: 5_000,
        clock: wall.clock,
      });

      const gate = must(ports.gateFor(seat));
      wall.advanceMs(2_000);
      expect(await gate.lookup(seat, id)).toEqual({ kind: "unavailable", cause: "body_unconfirmed" });

      wall.advanceMs(3_001);
      expect(await gate.lookup(seat, id)).toEqual({ kind: "not_seen" });
    } finally {
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("12. adapters/runner-self-report.ts: createSeatSelfReportReader evaluates Pi, Agy, and Codex freshness against injected wall Clock", () => {
    const wall = createFakeWallClock("2026-08-06T09:00:00.000Z");
    const t0Ms = Date.parse("2026-08-06T09:00:00.000Z");
    const piNode = mintNodeId("node-pi-sr");
    const agyNode = mintNodeId("node-agy-sr");
    const codexNode = mintNodeId("node-codex-sr");
    const openrigHome = "/mem/openrig";

    const piPath = piSeatPaths(join(openrigHome, "state", "pi"), "pi@rig").runnerStatePath;
    const agyPaths = agySeatPaths(join(openrigHome, "state", "agy"), "agy@rig");
    const files: Map<string, string> = new Map([
      [
        piPath,
        JSON.stringify({
          ready: true,
          busy: true,
          launchId: "l-pi",
          updatedAt: "2026-08-06T09:00:00.000Z",
          aliveAt: "2026-08-06T09:00:00.000Z",
        }),
      ],
      [
        agyPaths.launchPath,
        JSON.stringify({ version: 1, sessionName: "agy@rig", launchId: "l-agy", startedAt: "2026-08-06T09:00:00.000Z" }),
      ],
      [
        agyPaths.statusPath,
        JSON.stringify({
          version: 1,
          sessionName: "agy@rig",
          launchId: "l-agy",
          ready: true,
          pending: false,
          state: "idle",
          updatedAt: "2026-08-06T09:00:00.000Z",
          statusUpdatedAt: t0Ms,
        }),
      ],
    ]);
    const codexNowMs: number[] = [];

    const reader = createSeatSelfReportReader({
      openrigHome,
      runtimeOf: (id) => (id === piNode ? "pi" : id === agyNode ? "agy" : id === codexNode ? "codex" : null),
      readFile: (p) => {
        const content = files.get(p);
        if (content === undefined) throw new Error(`ENOENT: ${p}`);
        return content;
      },
      claude: () => null,
      codex: (sessionName, seatNodeId, nowMs) => {
        codexNowMs.push(nowMs);
        return {
          seatNodeId,
          sessionName,
          rung: "self-report",
          sourceId: "codex:hc-status",
          seq: nowMs,
          observedAt: new Date(nowMs).toISOString(),
          activity: "idle-at-prompt",
        };
      },
      clock: wall.clock,
    });

    expect(reader("pi@rig", piNode)).toMatchObject({ activity: "working", seq: t0Ms });
    expect(reader("agy@rig", agyNode)).toMatchObject({ activity: "idle-at-prompt", seq: t0Ms });
    expect(reader("codex@rig", codexNode)).toMatchObject({ activity: "idle-at-prompt", seq: t0Ms });
    expect(codexNowMs).toEqual([t0Ms]);

    // Advance past PI_SIDECAR_ALIVE_WINDOW_MS -> Pi sidecar turns unknown, Agy stays fresh.
    wall.advanceMs(PI_SIDECAR_ALIVE_WINDOW_MS + 1_000);
    expect(reader("pi@rig", piNode)).toMatchObject({ activity: "unknown", observedAt: wall.current() });
    expect(reader("agy@rig", agyNode)).toMatchObject({ activity: "idle-at-prompt" });

    // Advance past AGY_STATUS_STALE_MS -> Agy sidecar turns unknown.
    wall.advanceMs(AGY_STATUS_STALE_MS + 1_000);
    expect(reader("agy@rig", agyNode)).toMatchObject({ activity: "unknown", observedAt: wall.current() });
  });

  it("13. adapters/agy-runtime-adapter.ts: AgyRuntimeAdapter stamps launch.json and pending status.json from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-06T11:00:00.000Z");
    const files: Map<string, string> = new Map();
    const fsOps: AgyAdapterFsOps = {
      readFile: (p) => {
        const v = files.get(p);
        if (v === undefined) throw new Error(`ENOENT: ${p}`);
        return v;
      },
      writeFile: (p, c) => { files.set(p, c); },
      exists: (p) => files.has(p) || [...files.keys()].some((k) => k.startsWith(`${p}/`)),
      mkdirp: () => undefined,
      readdir: () => [],
      listFiles: () => [],
    };
    const tmux: AgyTmuxSurface = {
      sendShellCommand: () => Promise.resolve({ ok: true }),
      hasSession: () => Promise.resolve(true),
      getPaneCommand: () => Promise.resolve("agy"),
      capturePaneContent: () => Promise.resolve("? for shortcuts   auto · Gemini 4 Neon · high"),
    };
    const stateRoot = "/mem/state/agy";
    const session = mintSessionName("agy-c15@openrig");
    const adapter = new AgyRuntimeAdapter({
      tmux,
      fsOps,
      stateRoot,
      statusHookPath: "/mem/agy-status-hook.mjs",
      perSeatHome: false,
      newLaunchId: () => "launch-agy-c15",
      clock: wall.clock,
      sleep: () => Promise.resolve(),
      readinessAttempts: 2,
    });
    const binding: NodeBinding = {
      id: "b-agy-c15",
      nodeId: mintNodeId("node-agy-c15"),
      tmuxSession: session,
      tmuxWindow: null,
      tmuxPane: null,
      updatedAt: timeTextOf("2026-08-06T11:00:00.000Z"),
      cwd: "/work/repo",
    };

    const result = await adapter.launchHarness(binding, { name: session });
    expect(result.ok).toBe(true);

    const paths = agySeatPaths(stateRoot, session);
    const launchState = must(parseAgyLaunchState(must(files.get(paths.launchPath))));
    const statusState = must(parseAgyStatusState(must(files.get(paths.statusPath))));
    expect(launchState.startedAt).toBe("2026-08-06T11:00:00.000Z");
    expect(statusState.updatedAt).toBe("2026-08-06T11:00:00.000Z");
    expect(statusState.statusUpdatedAt).toBe(Date.parse("2026-08-06T11:00:00.000Z"));
  });

  it("14. adapters/pi-runtime-adapter.ts: PiRuntimeAdapter stamps pending sidecar/sampledAt and judges piSidecarAlive from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-06T13:00:00.000Z");
    const mono = createFakeMonotonicClock(1_000);
    const files: Map<string, string> = new Map();
    const fsOps: PiAdapterFsOps = {
      readFile: (p) => {
        const v = files.get(p);
        if (v === undefined) throw new Error(`ENOENT: ${p}`);
        return v;
      },
      writeFile: (p, c) => { files.set(p, c); },
      exists: (p) => files.has(p),
      mkdirp: () => undefined,
    };
    const stateRoot = "/mem/state/pi";
    const session = mintSessionName("pi-c15@openrig");
    const sessionFile = "/mem/state/pi/pi-c15@openrig/sessions/s1.jsonl";
    files.set(sessionFile, "{\"type\":\"session\"}\n");

    const hcAdapter = new HcAdapter(
      new FakeHc({
        "terminal.get": () => terminal({ state: "live" }),
      }),
      { clock: wall.clock, monotonicClock: mono.clock },
    );

    const adapter = new PiRuntimeAdapter({
      tmux: hcAdapter,
      fsOps,
      stateRoot,
      runnerEntryPath: "/mem/pi-runner.js",
      newLaunchId: () => "launch-pi-c15",
      clock: wall.clock,
      sleep: () => Promise.resolve(),
    });

    // Write a live ready sidecar at T0.
    const { runnerStatePath } = piSeatPaths(stateRoot, session);
    files.set(
      runnerStatePath,
      JSON.stringify({
        ready: true,
        busy: true,
        launchId: "launch-pi-c15",
        sessionFile,
        updatedAt: "2026-08-06T13:00:00.000Z",
        aliveAt: "2026-08-06T13:00:00.000Z",
      }),
    );

    // Within alive window -> sendReadiness stamps sampledAt from fake Clock and readLiveIdentity reports alive: true.
    wall.set("2026-08-06T13:01:00.000Z");
    const ready = await adapter.sendReadiness({ sessionName: session, nodeId: mintNodeId("n-pi") });
    expect(ready).toMatchObject({ state: "running", sampledAt: "2026-08-06T13:01:00.000Z" });
    expect(adapter.readLiveIdentity(session)?.alive).toBe(true);

    // Past alive window -> sendReadiness returns null and readLiveIdentity reports alive: false.
    wall.advanceMs(PI_SIDECAR_ALIVE_WINDOW_MS + 1_000);
    expect(await adapter.sendReadiness({ sessionName: session, nodeId: mintNodeId("n-pi") })).toBeNull();
    expect(adapter.readLiveIdentity(session)?.alive).toBe(false);
  });

  it("15. adapters/pi-runner.ts: prepareRunnerSidecar and RunnerCore stamp sidecar, aliveAt, modelErrorLoop, and exit timestamps from injected wall Clock", () => {
    const wall = createFakeWallClock("2026-08-06T15:00:00.000Z");
    const files: Map<string, string> = new Map();
    prepareRunnerSidecar(
      {
        readFile: (p) => must(files.get(p)),
        writeFile: (p, c) => { files.set(p, c); },
        exists: (p) => files.has(p),
      },
      "/mem/runner-state.json",
      "launch-pr-1",
      false,
      wall.clock,
    );
    const pending = must(parsePiRunnerState(must(files.get("/mem/runner-state.json"))));
    expect(pending.updatedAt).toBe("2026-08-06T15:00:00.000Z");

    const sidecars: PiRunnerState[] = [];
    const activities: Record<string, unknown>[] = [];
    const io: RunnerIo = {
      sendRpc: () => undefined,
      mirrorLine: () => undefined,
      mirrorAppend: () => undefined,
      postActivity: (payload) => { activities.push(payload); },
      writeSidecar: (state) => { sidecars.push(state); },
      clock: wall.clock,
    };

    const core = new RunnerCore(io, { sessionName: "pi@rig", launchId: "launch-pr-1" });
    core.start();
    core.handlePiLine(JSON.stringify({
      type: "response",
      id: "pi-runner-get-state",
      success: true,
      data: { sessionFile: "/mem/s.jsonl", sessionId: "sid-1" },
    }));
    expect(must(sidecars[sidecars.length - 1]).updatedAt).toBe("2026-08-06T15:00:00.000Z");
    expect(must(sidecars[sidecars.length - 1]).aliveAt).toBe("2026-08-06T15:00:00.000Z");

    // Trigger modelErrorLoop across advancing fake wall timestamps.
    const firstErrAt = wall.advanceMs(5_000);
    let lastErrAt = firstErrAt;
    for (let i = 0; i < MODEL_ERROR_LOOP_THRESHOLD; i += 1) {
      if (i > 0) lastErrAt = wall.advanceMs(5_000);
      core.handlePiLine(JSON.stringify({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "503 upstream failure" },
      }));
    }
    const loopSidecar = must(sidecars[sidecars.length - 1]);
    expect(loopSidecar.modelErrorLoop?.since).toBe(firstErrAt);
    expect(loopSidecar.modelErrorLoop?.lastAt).toBe(lastErrAt);

    // Exit stamps exited.at and Stop activity occurredAt from fake Clock.
    const exitAt = wall.advanceMs(10_000);
    core.handlePiExit(1);
    expect(must(sidecars[sidecars.length - 1]).exited).toEqual({ code: 1, at: exitAt });
    expect(must(activities[activities.length - 1])["occurredAt"]).toBe(exitAt);
  });

  it("16. adapters/stub-runner.ts: executeStubScript stamps UserPromptSubmit and Stop activity payloads from StubRunnerIO.clock", () => {
    const wall = createFakeWallClock("2026-08-06T17:00:00.000Z");
    const posted: Record<string, unknown>[] = [];
    const io: StubRunnerIO = {
      mirrorLine: () => undefined,
      fireCompaction: () => ({ markerPath: "/mem/m", marker: {} }),
      fireRestore: () => ({ markerPath: "/mem/m", delivered: false, additionalContext: null }),
      postActivity: (payload) => {
        posted.push(payload);
        wall.advanceMs(2_000);
      },
      die: () => undefined,
      clock: wall.clock,
    };

    executeStubScript(DEFAULT_STUB_SCRIPT, io, { sessionName: "stub@rig" });
    expect(posted).toHaveLength(2);
    expect(must(posted[0])["hookEvent"]).toBe("UserPromptSubmit");
    expect(must(posted[0])["occurredAt"]).toBe("2026-08-06T17:00:00.000Z");
    expect(must(posted[1])["hookEvent"]).toBe("Stop");
    expect(must(posted[1])["occurredAt"]).toBe("2026-08-06T17:00:02.000Z");
  });

  it("17. adapters/pi-tui-runner.ts: syncPiTuiActivityLog stamps fallback occurredAt from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-06T19:00:00.000Z");
    const dir = mkdtempSync(join(tmpdir(), "c15-pi-tui-"));
    try {
      const logPath = join(dir, "tui-activity.jsonl");
      writeFileSync(logPath, `${JSON.stringify({ launchId: "tui-l1", hookEvent: "active", subtype: "turn" })}\n`);
      const posted: Record<string, unknown>[] = [];
      const count = await syncPiTuiActivityLog({
        activityLogPath: logPath,
        launchId: "tui-l1",
        sessionName: "pi-tui@rig",
        syncState: createPiTuiActivitySyncState(),
        postActivity: (payload) => {
          posted.push(payload);
          return Promise.resolve(true);
        },
        clock: wall.clock,
      });

      expect(count).toBe(1);
      expect(must(posted[0])["occurredAt"]).toBe("2026-08-06T19:00:00.000Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("18. adapters/daemon-log-timestamps.ts: timestampDaemonOutput prefixes stdout and stderr lines from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-06T21:00:00.000Z");
    const chunks: Buffer[] = [];
    const makeSink = (): Writable => new Writable({
      write(chunk: unknown, _encoding, done) {
        if (!Buffer.isBuffer(chunk)) { done(new Error("expected Buffer")); return; }
        chunks.push(chunk);
        done();
      },
    });
    const stdout = makeSink();
    const stderr = makeSink();
    timestampDaemonOutput(stdout, stderr, wall.clock);

    stdout.write("first line\n");
    wall.advanceMs(5_000);
    await new Promise<void>((resolve, reject) => {
      stderr.write("second line\n", (err) => { if (err) reject(err); else resolve(); });
    });

    expect(Buffer.concat(chunks).toString("utf8")).toBe(
      "2026-08-06T21:00:00.000Z first line\n2026-08-06T21:00:05.000Z second line\n",
    );
  });

  it("19. adapters/sqlite-watchdog-jobs.ts: SqliteWatchdogJobs stamps registered_at from injected wall Clock", () => {
    const wall = createFakeWallClock("2026-08-07T07:00:00.000Z");
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const repo = new SqliteWatchdogJobs(db, wall.clock);
      const job = repo.register({
        policy: "periodic-reminder",
        specYaml: "policy: periodic-reminder\ntarget: dev@rig\ninterval_seconds: 60\ncontext:\n  target:\n    session: dev@rig\n  message: ping\n",
        targetSession: "dev@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });

      expect(job.registeredAtText).toBe("2026-08-07T07:00:00.000Z");
      expect(repo.registeredAtOf(job.jobId)?.text).toBe("2026-08-07T07:00:00.000Z");
    } finally {
      db.close();
    }
  });

  it("20. adapters/unrepresented-seat-prompt-notice.ts: UnrepresentedSeatPromptNotifier drives sweep timing from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-07T10:00:00.000Z");
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const sessions = new SessionRegistry(new SqliteSessionRecords(db));
      const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: wall.clock, monotonicClock: createFakeMonotonicClock(0).clock, validateRig: () => true });
      const rig = rigs.createRig("r-unrep");
      const cos = rigs.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
      const cosSess = sessions.registerSession(cos.id, mintSessionName("exec-cos@r-unrep"));
      forceSessionStatus(sessions, cosSess.id, "running");
      forceStartupStatus(sessions, cosSess.id, "ready", "2026-08-07T08:00:00.000Z");

      const dev = rigs.addNode(rig.id, mintLogicalId("build.dev"), { runtime: "claude-code" });
      const devSess = sessions.registerSession(dev.id, mintSessionName("build-dev@r-unrep"));
      forceSessionStatus(sessions, devSess.id, "running");
      forceStartupStatus(sessions, devSess.id, "ready", "2026-08-07T08:00:00.000Z");
      rigs.addEdge(rig.id, cos.id, dev.id, "delegates_to");

      const emptyTracker: SeatTasks = {
        source: "command",
        tasksRepresenting: () => Promise.resolve({ kind: "known", tasks: [] }),
      };
      const logs: string[] = [];
      const notifier = new UnrepresentedSeatPromptNotifier({
        topology: new SqliteRigTopologyFacts(db),
        queue: {
          create: (input) => queue.create(input),
          getById: (id) => queue.getById(id),
          list: (opts) => queue.list(opts),
          listTransitions: (id) => queue.listTransitions(id),
          update: (input) => queue.update(input),
        },
        inventory: () => inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)),
        sources: () => [emptyTracker],
        config: () => ({ minutes: 30 }),
        clock: wall.clock,
        log: (line) => { logs.push(line); },
      });

      // Tick 1 at T0 starts the unrepresented spell; nothing filed yet.
      await notifier.tick();
      expect(queue.list({ tag: UNREPRESENTED_SEAT_PROMPT_TAG })).toHaveLength(0);

      // Tick 2 at T0 + 29m -> still below 30m threshold.
      wall.advanceMs(29 * 60_000);
      await notifier.tick();
      expect(queue.list({ tag: UNREPRESENTED_SEAT_PROMPT_TAG })).toHaveLength(0);

      // Tick 3 at T0 + 30m -> files prompt stamped with the fake T0 spell start.
      wall.advanceMs(60_000);
      await notifier.tick();
      const prompts = queue.list({ tag: UNREPRESENTED_SEAT_PROMPT_TAG });
      expect(prompts).toHaveLength(1);
      expect(logs.some((line) => line.includes("since 2026-08-07T10:00:00.000Z"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("21. db/connection.ts: SqliteBusyCounter stamps lastAt from injected wall Clock", () => {
    const wall = createFakeWallClock("2026-08-07T15:00:00.000Z");
    const counter = new SqliteBusyCounter(wall.clock);
    expect(counter.snapshot()).toEqual({ count: 0, lastAt: null });

    counter.record();
    expect(counter.snapshot()).toEqual({ count: 1, lastAt: "2026-08-07T15:00:00.000Z" });

    wall.advanceMs(12_000);
    counter.record();
    expect(counter.snapshot()).toEqual({ count: 2, lastAt: "2026-08-07T15:00:12.000Z" });
  });

  it("22. middleware/browser-boundary.ts: browserBoundary gates rediscovery cooldown strictly via injected MonotonicClock", async () => {
    const mono = createFakeMonotonicClock(1_000);
    let discoverCalls = 0;
    let discoveredNames: string[] = [];

    const app = new Hono();
    app.use(
      "/api/*",
      browserBoundary({
        webUiEnabled: false,
        hostName: () => "box.local",
        discoverSelfNames: () => {
          discoverCalls += 1;
          return Promise.resolve(discoveredNames);
        },
        rediscoverAfterMs: 10_000,
        warn: () => undefined,
        clock: mono.clock,
      }),
    );
    app.get("/api/ping", (c) => c.json({ ok: true }));

    // Let initial eager discovery finish at mono = 1_000.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(discoverCalls).toBe(1);

    // Within 10s monotonic cooldown -> refuses unknown name without re-running discovery.
    discoveredNames = ["box.tailnet.ts.net"];
    mono.advanceMs(5_000);
    const blocked = await app.request("/api/ping", { headers: { Host: "box.tailnet.ts.net:7433" } });
    expect(blocked.status).toBe(403);
    expect(discoverCalls).toBe(1);

    // Crossing 10s monotonic cooldown -> triggers rediscovery and allows the newly discovered host.
    mono.advanceMs(5_000);
    const allowed = await app.request("/api/ping", { headers: { Host: "box.tailnet.ts.net:7433" } });
    expect(allowed.status).toBe(200);
    expect(discoverCalls).toBe(2);
  });

  it("23. middleware/slow-op-request.ts: createSlowOpRequestMiddleware measures request durationMs strictly from injected MonotonicClock", async () => {
    const mono = createFakeMonotonicClock(5_000);
    const recorded: { site: string; durationMs: number }[] = [];
    const app = new Hono();
    app.use("*", createSlowOpRequestMiddleware({ recordRequest: (site, durationMs) => { recorded.push({ site, durationMs }); } }, mono.clock));
    app.get("/probe", (c) => {
      mono.advanceMs(37);
      return c.json({ ok: true });
    });

    const res = await app.request("/probe");
    expect(res.status).toBe(200);
    expect(recorded).toEqual([{ site: "GET /probe", durationMs: 37 }]);
  });

  it("24. routes/graphs.ts: graphRoutes evaluates summary window against injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-08T10:30:00.000Z");
    const db = createFullTestDb();
    try {
      const app = new Hono();
      app.route("/api/graphs", graphRoutes(new SqliteEdgGraphStore(db), { clock: wall.clock }));

      const raw = { version: 1, graph_id: "g-c15", nodes: [{ id: "n", kind: "exec", argv: ["true"] }] };
      const checked = validateGraph(raw);
      expect(checked.ok).toBe(true);
      if (!checked.ok) return;

      const snapshot: EdgGraphSnapshotWire = {
        graph: {
          graphId: "g-c15",
          graphHash: checked.spec.graphHash,
          scope: "in_seat",
          rigId: "r-c15",
          ownerSession: "dev@r-c15",
          workflowInstanceId: null,
          rootQitemId: null,
          specJson: JSON.stringify(raw),
          status: "completed",
          createdAt: "2026-08-08T10:00:00.000Z",
          updatedAt: "2026-08-08T10:00:00.000Z",
        },
        executions: [
          {
            executionId: "ex-1",
            graphId: "g-c15",
            nodeId: "n",
            attempt: 1,
            status: "ok",
            exitCode: 0,
            stdoutTail: "",
            stderrTail: "",
            spillPath: null,
            receiptHash: "a".repeat(64),
            startedAt: "2026-08-08T10:00:00.000Z",
            finishedAt: "2026-08-08T10:00:01.000Z",
          },
        ],
        certificates: [],
      };
      const recRes = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(snapshot),
      });
      expect(recRes.status).toBe(200);

      // At 10:30 with window_hours=1 -> graph at 10:00 is inside window and window.since is clock.now() - 1h.
      const inside: unknown = await (await app.request("/api/graphs/summary?window_hours=1")).json();
      expect(inside).toMatchObject({
        graphs: 1,
        window: { since: "2026-08-08T09:30:00.000Z", until: null, windowHours: 1 },
      });

      // Advance fake wall clock to 12:00 -> graph at 10:00 falls outside the 1h window.
      wall.set("2026-08-08T12:00:00.000Z");
      const outside: unknown = await (await app.request("/api/graphs/summary?window_hours=1")).json();
      expect(outside).toMatchObject({
        graphs: 0,
        window: { since: "2026-08-08T11:00:00.000Z", until: null, windowHours: 1 },
      });
    } finally {
      db.close();
    }
  });

  it("25. routes/telemetry.ts: telemetryRoutes stamps observedAt and evaluates usage windows from injected wall Clock", async () => {
    const wall = createFakeWallClock("2026-08-08T10:30:00.000Z");
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const samples = new SqliteUsageSamples(db);
      samples.appendContextSample(
        {
          nodeId: mintNodeId("n-tel"),
          seatSession: "dev@r-tel",
          source: "claude_statusline_json",
          sampledAt: timeTextOf("2026-08-08T10:00:00.000Z"),
          totalInputTokens: 100_000,
          totalOutputTokens: 0,
          usedPercentage: 10,
        },
        parseInstant("2026-08-08T10:00:00.000Z"),
      );
      samples.appendContextSample(
        {
          nodeId: mintNodeId("n-tel"),
          seatSession: "dev@r-tel",
          source: "claude_statusline_json",
          sampledAt: timeTextOf("2026-08-08T10:20:00.000Z"),
          totalInputTokens: 300_000,
          totalOutputTokens: 0,
          usedPercentage: 25,
        },
        parseInstant("2026-08-08T10:20:00.000Z"),
      );

      const app = new Hono();
      app.route(
        "/api/telemetry",
        telemetryRoutes({
          history: () => new SqliteTelemetryHistoryFacts(db),
          usageSamples: () => new SqliteUsageSamples(db),
          piUsage: () => new SqlitePiUsage(db),
          source: { hostId: "host-c15", bootEpoch: "boot-c15" },
          clock: wall.clock,
        }),
      );

      // /v1/events stamps observedAt from fake Clock.
      const eventsPage: unknown = await (await app.request("/api/telemetry/v1/events")).json();
      expect(eventsPage).toMatchObject({ observedAt: "2026-08-08T10:30:00.000Z" });

      // /usage/top?window_hours=1 includes samples at 10:00..10:20 when Clock is 10:30.
      const topInside: unknown = await (await app.request("/api/telemetry/usage/top?window_hours=1")).json();
      expect(topInside).toMatchObject({ totalRankedSeats: 1 });

      // Advance fake Clock to 13:00 -> observedAt updates and samples drop outside the 1h window.
      wall.set("2026-08-08T13:00:00.000Z");
      const eventsLater: unknown = await (await app.request("/api/telemetry/v1/events")).json();
      expect(eventsLater).toMatchObject({ observedAt: "2026-08-08T13:00:00.000Z" });

      const topOutside: unknown = await (await app.request("/api/telemetry/usage/top?window_hours=1")).json();
      expect(topOutside).toMatchObject({ totalRankedSeats: 0 });
    } finally {
      db.close();
    }
  });
});

// ============================================================================
// 2. TypeScript AST census over all 25 .15 non-domain files + positive controls
// ============================================================================

type ClockViolationKind =
  | "ambient_new_date"
  | "ambient_date_now_call"
  | "date_now_reference"
  | "raw_clock_callback"
  | "custom_clock_now_port";

interface ClockViolation {
  readonly file: string;
  readonly line: number;
  readonly kind: ClockViolationKind;
  readonly snippet: string;
}

function containsZeroArgFunctionType(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return false;
  if (ts.isParenthesizedTypeNode(typeNode)) return containsZeroArgFunctionType(typeNode.type);
  if (ts.isFunctionTypeNode(typeNode)) return typeNode.parameters.length === 0;
  if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
    return typeNode.types.some(containsZeroArgFunctionType);
  }
  return false;
}

function isZeroArgFunctionExpr(expr: ts.Expression | undefined): boolean {
  if (!expr) return false;
  if (ts.isParenthesizedExpression(expr)) return isZeroArgFunctionExpr(expr.expression);
  return (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) && expr.parameters.length === 0;
}

/** True when `{ now: () => ... }` directly implements a `Clock`-typed variable declaration (e.g. `const stubClock: Clock = { now: () => ... }`). */
function isClockPortLiteralNow(node: ts.PropertyAssignment): boolean {
  if (!ts.isObjectLiteralExpression(node.parent)) return false;
  const owner = node.parent.parent;
  if (!ts.isVariableDeclaration(owner) || !owner.type) return false;
  return ts.isTypeReferenceNode(owner.type) && ts.isIdentifier(owner.type.typeName) && owner.type.typeName.text === "Clock";
}

function scanRawClockViolations(
  fileLabel: string,
  sourceText: string,
  shouldExempt?: (node: ts.Node) => boolean,
): { readonly violations: ClockViolation[]; readonly exemptedCount: number } {
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true);
  const violations: ClockViolation[] = [];
  let exemptedCount = 0;

  const record = (node: ts.Node, kind: ClockViolationKind): void => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push({
      file: fileLabel,
      line: pos.line + 1,
      kind,
      snippet: node.getText(sf).replace(/\s+/g, " ").slice(0, 80),
    });
  };

  const visit = (node: ts.Node): void => {
    if (shouldExempt?.(node)) {
      exemptedCount += 1;
      return;
    }

    // 1. 0-arg `new Date()`
    if (
      ts.isNewExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "Date"
      && (!node.arguments || node.arguments.length === 0)
    ) {
      record(node, "ambient_new_date");
    }

    // 2. `Date.now()` call AND bare `Date.now` function reference (`?? Date.now`, `= Date.now`)
    if (
      ts.isPropertyAccessExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "Date"
      && node.name.text === "now"
    ) {
      if (ts.isCallExpression(node.parent) && node.parent.expression === node) {
        record(node.parent, "ambient_date_now_call");
      } else {
        record(node, "date_now_reference");
      }
    }

    // 3. Raw zero-arg `now` / `clock` callback properties, parameters, or assignments
    if (ts.isPropertySignature(node) && ts.isIdentifier(node.name) && (node.name.text === "now" || node.name.text === "clock")) {
      if (containsZeroArgFunctionType(node.type)) {
        record(node, "raw_clock_callback");
      }
    }
    if (ts.isPropertyDeclaration(node) && ts.isIdentifier(node.name) && (node.name.text === "now" || node.name.text === "clock")) {
      if (containsZeroArgFunctionType(node.type) || isZeroArgFunctionExpr(node.initializer)) {
        record(node, "raw_clock_callback");
      }
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && (node.name.text === "now" || node.name.text === "clock")) {
      if (containsZeroArgFunctionType(node.type) || isZeroArgFunctionExpr(node.initializer)) {
        record(node, "raw_clock_callback");
      }
    }
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && (node.name.text === "now" || node.name.text === "clock")) {
      if (isZeroArgFunctionExpr(node.initializer) && !(node.name.text === "now" && isClockPortLiteralNow(node))) {
        record(node, "raw_clock_callback");
      }
    }

    // 4. Duplicate custom clock port signatures (`interface BadClock { now(): Date; }`)
    if (ts.isMethodSignature(node) && ts.isIdentifier(node.name) && node.name.text === "now" && node.parameters.length === 0) {
      record(node, "custom_clock_now_port");
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { violations, exemptedCount };
}

const WHOLE_C15_NONDOMAIN_FILES: readonly string[] = [
  "adapters/hc-capture.ts",
  "adapters/hc-core-watch.ts",
  "adapters/hc-delivery.ts",
  "adapters/hc-held-sends.ts",
  "adapters/hc-identity.ts",
  "adapters/hc-seat-terminal-status.ts",
  "adapters/hook-seat-gate.ts",
  "adapters/hook-seen-store.ts",
  "adapters/codex-seat-gate.ts",
  "adapters/seat-hops.ts",
  "adapters/runtime-seat-ports.ts",
  "adapters/runner-self-report.ts",
  "adapters/agy-runtime-adapter.ts",
  "adapters/pi-runtime-adapter.ts",
  "adapters/pi-runner.ts",
  "adapters/stub-runner.ts",
  "adapters/pi-tui-runner.ts",
  "adapters/daemon-log-timestamps.ts",
  "adapters/sqlite-watchdog-jobs.ts",
  "adapters/unrepresented-seat-prompt-notice.ts",
  "db/connection.ts",
  "middleware/browser-boundary.ts",
  "middleware/slow-op-request.ts",
  "routes/graphs.ts",
  "routes/telemetry.ts",
];

describe("C15 TypeScript AST census over all 25 non-domain targets (with positive controls)", () => {
  it("positive control: catches every forbidden raw-clock pattern while allowing Clock / MonotonicClock / 1-arg Date / Date.parse", () => {
    const badSnippet = [
      "export function bad(opts: { now?: () => Date; clock?: () => number }) {",
      "  const f1 = opts.clock ?? Date.now;",
      "  const f2 = Date.now;",
      "  const f3 = () => new Date();",
      "  const f4 = { now: () => Date.now() };",
      "  const t = Date.now();",
      "  return { f1, f2, f3, f4, t };",
      "}",
      "export interface BadClock { now(): Date; }",
    ].join("\n");

    const bad = scanRawClockViolations("synthetic-bad.ts", badSnippet).violations;
    expect(bad.some((v) => v.kind === "raw_clock_callback" && v.snippet.includes("now?: () => Date"))).toBe(true);
    expect(bad.some((v) => v.kind === "raw_clock_callback" && v.snippet.includes("clock?: () => number"))).toBe(true);
    expect(bad.some((v) => v.kind === "raw_clock_callback" && v.snippet.includes("now: () => Date.now()"))).toBe(true);
    expect(bad.filter((v) => v.kind === "date_now_reference")).toHaveLength(2);
    expect(bad.some((v) => v.kind === "ambient_new_date")).toBe(true);
    expect(bad.filter((v) => v.kind === "ambient_date_now_call")).toHaveLength(2);
    expect(bad.some((v) => v.kind === "custom_clock_now_port" && v.snippet.includes("now(): Date"))).toBe(true);

    const goodSnippet = [
      "import type { Clock } from './time-values.js';",
      "import type { MonotonicClock } from './monotonic-clock.js';",
      "export interface GoodPorts { readonly clock: Clock; readonly mono: MonotonicClock; }",
      "export function good(ports: GoodPorts): string {",
      "  const wrapped: Clock = { now: () => ports.clock.now() };",
      "  const ms = Date.parse(wrapped.now());",
      "  return new Date(ms + ports.mono.nowMs()).toISOString();",
      "}",
    ].join("\n");

    expect(scanRawClockViolations("synthetic-good.ts", goodSnippet).violations).toEqual([]);
  });

  it("zero ambient Date/Date.now, zero bare Date.now refs, zero raw clock callbacks, and zero custom now() ports across all 25 whole-file C15 non-domain targets (including adapters/hc-capture.ts now that C1 landed)", () => {
    const allViolations: ClockViolation[] = [];
    for (const relPath of WHOLE_C15_NONDOMAIN_FILES) {
      const text = readFileSync(join(SRC_ROOT, relPath), "utf8");
      const { violations } = scanRawClockViolations(relPath, text);
      allViolations.push(...violations);
    }
    expect(allViolations).toEqual([]);
  });
});

// ============================================================================
// 3. Top-level AST composition-root wiring verification
// ============================================================================

function parseSource(relPath: string): ts.SourceFile {
  const fullPath = join(SRC_ROOT, relPath);
  return ts.createSourceFile(fullPath, readFileSync(fullPath, "utf8"), ts.ScriptTarget.Latest, true);
}

function unwrapExpr(expr: ts.Expression | undefined): ts.Expression | undefined {
  let cur = expr;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function getTopLevelObjectProp(obj: ts.ObjectLiteralExpression, propName: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && propertyNameText(prop.name) === propName) {
      return prop.initializer;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name;
    }
  }
  return undefined;
}

function isIdentifier(expr: ts.Expression | undefined, expected: string): boolean {
  const unwrapped = unwrapExpr(expr);
  return unwrapped !== undefined && ts.isIdentifier(unwrapped) && unwrapped.text === expected;
}

function isPropAccess(expr: ts.Expression | undefined, objectIdent: string, propIdent: string): boolean {
  const unwrapped = unwrapExpr(expr);
  return (
    unwrapped !== undefined
    && ts.isPropertyAccessExpression(unwrapped)
    && isIdentifier(unwrapped.expression, objectIdent)
    && unwrapped.name.text === propIdent
  );
}

function findNewCalls(sf: ts.SourceFile, className: string): ts.NewExpression[] {
  const found: ts.NewExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === className) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function findDirectCalls(sf: ts.SourceFile, fnName: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === fnName) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function expectObjectArgClock(
  call: ts.NewExpression | ts.CallExpression,
  argIndex: number,
  propName: string,
  expectedIdent: string,
  label: string,
): void {
  const arg = call.arguments?.[argIndex];
  expect(arg !== undefined && ts.isObjectLiteralExpression(arg), `${label}: arg[${String(argIndex)}] must be an object literal`).toBe(true);
  if (arg && ts.isObjectLiteralExpression(arg)) {
    const val = getTopLevelObjectProp(arg, propName);
    expect(isIdentifier(val, expectedIdent), `${label}: top-level '${propName}' must be '${expectedIdent}'`).toBe(true);
  }
}

describe("C15 top-level AST composition-root wiring verification", () => {
  it("startup.ts wires systemClock/nodeMonotonicClock at all 15 C15 sites and exposes preMigrationBackupClock (not preMigrationBackupNow)", () => {
    const sf = parseSource("startup.ts");

    // DaemonOptions interface: preMigrationBackupClock present, preMigrationBackupNow absent.
    let foundDaemonOptions = false;
    let hasPreMigrationBackupClock = false;
    let hasPreMigrationBackupNow = false;
    for (const stmt of sf.statements) {
      if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === "DaemonOptions") {
        foundDaemonOptions = true;
        for (const member of stmt.members) {
          if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) {
            if (member.name.text === "preMigrationBackupClock") hasPreMigrationBackupClock = true;
            if (member.name.text === "preMigrationBackupNow") hasPreMigrationBackupNow = true;
          }
        }
      }
    }
    expect(foundDaemonOptions).toBe(true);
    expect(hasPreMigrationBackupClock).toBe(true);
    expect(hasPreMigrationBackupNow).toBe(false);

    let totalVerifiedSites = 0;

    // 1. new SqliteBusyCounter(systemClock)
    const busyCalls = findNewCalls(sf, "SqliteBusyCounter");
    expect(busyCalls).toHaveLength(1);
    expect(isIdentifier(must(busyCalls[0]).arguments?.[0], "systemClock")).toBe(true);
    totalVerifiedSites += busyCalls.length;

    // 2. new SqliteWatchdogJobs(db, systemClock, ...)
    const wdCalls = findNewCalls(sf, "SqliteWatchdogJobs");
    expect(wdCalls).toHaveLength(1);
    expect(isIdentifier(must(wdCalls[0]).arguments?.[1], "systemClock")).toBe(true);
    totalVerifiedSites += wdCalls.length;

    // 3. new HcAdapter(hcClient, { ..., clock: systemClock, monotonicClock: nodeMonotonicClock })
    const hcAdapterCalls = findNewCalls(sf, "HcAdapter");
    expect(hcAdapterCalls).toHaveLength(1);
    expectObjectArgClock(must(hcAdapterCalls[0]), 1, "clock", "systemClock", "startup.ts:HcAdapter.clock");
    expectObjectArgClock(must(hcAdapterCalls[0]), 1, "monotonicClock", "nodeMonotonicClock", "startup.ts:HcAdapter.monotonicClock");
    totalVerifiedSites += hcAdapterCalls.length;

    // 4. new HcDelivery(hcAdapter.client, hcAdapter, { clock: systemClock })
    const hcDeliveryCalls = findNewCalls(sf, "HcDelivery");
    expect(hcDeliveryCalls).toHaveLength(1);
    expectObjectArgClock(must(hcDeliveryCalls[0]), 2, "clock", "systemClock", "startup.ts:HcDelivery.clock");
    totalVerifiedSites += hcDeliveryCalls.length;

    // 5. createSeatTerminalStatusReader(hcClient, { clock: nodeMonotonicClock })
    const termStatusCalls = findDirectCalls(sf, "createSeatTerminalStatusReader");
    expect(termStatusCalls).toHaveLength(1);
    expectObjectArgClock(must(termStatusCalls[0]), 1, "clock", "nodeMonotonicClock", "startup.ts:createSeatTerminalStatusReader");
    totalVerifiedSites += termStatusCalls.length;

    // 6. createSeatSelfReportReader({ ..., clock: systemClock })
    const selfReportCalls = findDirectCalls(sf, "createSeatSelfReportReader");
    expect(selfReportCalls).toHaveLength(1);
    expectObjectArgClock(must(selfReportCalls[0]), 0, "clock", "systemClock", "startup.ts:createSeatSelfReportReader");
    totalVerifiedSites += selfReportCalls.length;

    // 7-10. Single-object-arg constructors with clock: systemClock
    const objectArgConstructors: readonly string[] = [
      "PiRuntimeAdapter",
      "AgyRuntimeAdapter",
      "RuntimeSeatPorts",
      "UnrepresentedSeatPromptNotifier",
    ];
    for (const className of objectArgConstructors) {
      const calls = findNewCalls(sf, className);
      expect(calls, `startup.ts: expected 1 new ${className} site`).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 0, "clock", "systemClock", `startup.ts:${className}`);
      totalVerifiedSites += calls.length;
    }

    // 11-15. All 5 new HookSeenStore(..., systemClock) sites
    const seenStoreCalls = findNewCalls(sf, "HookSeenStore");
    expect(seenStoreCalls).toHaveLength(5);
    for (const [idx, call] of seenStoreCalls.entries()) {
      expect(isIdentifier(call.arguments?.[1], "systemClock"), `startup.ts:HookSeenStore#${String(idx + 1)}`).toBe(true);
    }
    totalVerifiedSites += seenStoreCalls.length;

    expect(totalVerifiedSites).toBe(15);
  });

  it("server.ts wires systemClock or nodeMonotonicClock directly at all 4 C15 middleware/route sites", () => {
    const sf = parseSource("server.ts");

    // 1. createSlowOpRequestMiddleware(deps.slowOpRecorder, nodeMonotonicClock)
    const slowOpCalls = findDirectCalls(sf, "createSlowOpRequestMiddleware");
    expect(slowOpCalls).toHaveLength(1);
    expect(isIdentifier(must(slowOpCalls[0]).arguments[1], "nodeMonotonicClock")).toBe(true);

    // 2. browserBoundary({ ..., clock: nodeMonotonicClock })
    const boundaryCalls = findDirectCalls(sf, "browserBoundary");
    expect(boundaryCalls).toHaveLength(1);
    expectObjectArgClock(must(boundaryCalls[0]), 0, "clock", "nodeMonotonicClock", "server.ts:browserBoundary");

    // 3. graphRoutes(..., { clock: systemClock, ... })
    const graphCalls = findDirectCalls(sf, "graphRoutes");
    expect(graphCalls).toHaveLength(1);
    expectObjectArgClock(must(graphCalls[0]), 1, "clock", "systemClock", "server.ts:graphRoutes");

    // 4. telemetryRoutes({ ..., clock: systemClock, ... })
    const telemetryCalls = findDirectCalls(sf, "telemetryRoutes");
    expect(telemetryCalls).toHaveLength(1);
    expectObjectArgClock(must(telemetryCalls[0]), 0, "clock", "systemClock", "server.ts:telemetryRoutes");
  });

  it("all 8 coupled roots wire systemClock/nodeMonotonicClock or forward options clocks", () => {
    // 1. daemon-logging-bootstrap.ts: timestampDaemonOutput(process.stdout, process.stderr, systemClock)
    {
      const sf = parseSource("daemon-logging-bootstrap.ts");
      const calls = findDirectCalls(sf, "timestampDaemonOutput");
      expect(calls).toHaveLength(1);
      expect(isIdentifier(must(calls[0]).arguments[2], "systemClock")).toBe(true);
    }

    // 2. adapters/sqlite-queue-ports.ts: new SqliteWatchdogJobs(db, systemClock)
    {
      const sf = parseSource("adapters/sqlite-queue-ports.ts");
      const calls = findNewCalls(sf, "SqliteWatchdogJobs");
      expect(calls).toHaveLength(1);
      expect(isIdentifier(must(calls[0]).arguments?.[1], "systemClock")).toBe(true);
    }

    // 3. adapters/hc-adapter.ts: forwards options.clock & options.monotonicClock to HcIdentity, and options.monotonicClock to HcCapture (C1 passes clock per capturePanesContent call)
    {
      const sf = parseSource("adapters/hc-adapter.ts");
      const idCalls = findNewCalls(sf, "HcIdentity");
      expect(idCalls).toHaveLength(1);
      const idArg = must(idCalls[0]).arguments?.[1];
      expect(idArg !== undefined && ts.isObjectLiteralExpression(idArg)).toBe(true);
      if (idArg && ts.isObjectLiteralExpression(idArg)) {
        expect(isPropAccess(getTopLevelObjectProp(idArg, "clock"), "options", "clock")).toBe(true);
        expect(isPropAccess(getTopLevelObjectProp(idArg, "monotonicClock"), "options", "monotonicClock")).toBe(true);
      }
      const capCalls = findNewCalls(sf, "HcCapture");
      expect(capCalls).toHaveLength(1);
      const capArg = must(capCalls[0]).arguments?.[1];
      expect(capArg !== undefined && ts.isObjectLiteralExpression(capArg)).toBe(true);
      if (capArg && ts.isObjectLiteralExpression(capArg)) {
        expect(isPropAccess(getTopLevelObjectProp(capArg, "monotonicClock"), "options", "monotonicClock")).toBe(true);
      }
    }

    // 4. adapters/hc-viewer.ts: new HcCapture(this.client, { monotonicClock: nodeMonotonicClock })
    {
      const sf = parseSource("adapters/hc-viewer.ts");
      const calls = findNewCalls(sf, "HcCapture");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 1, "monotonicClock", "nodeMonotonicClock", "hc-viewer.ts:HcCapture.monotonicClock");
    }

    // 5. adapters/hc-held-sends.ts: sharedHeldSends = new HeldSends(systemClock, nodeMonotonicClock)
    {
      const sf = parseSource("adapters/hc-held-sends.ts");
      const calls = findNewCalls(sf, "HeldSends");
      expect(calls).toHaveLength(1);
      expect(isIdentifier(must(calls[0]).arguments?.[0], "systemClock")).toBe(true);
      expect(isIdentifier(must(calls[0]).arguments?.[1], "nodeMonotonicClock")).toBe(true);
    }

    // 6. adapters/hc-core-watch.ts: connectHcCore constructs new HcCoreWatch({ ..., clock: systemClock })
    {
      const sf = parseSource("adapters/hc-core-watch.ts");
      const calls = findNewCalls(sf, "HcCoreWatch");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 0, "clock", "systemClock", "hc-core-watch.ts:HcCoreWatch");
    }

    // 7. adapters/pi-runner.ts: main() passes systemClock to prepareRunnerSidecar and wires RunnerIo.clock = systemClock
    {
      const sf = parseSource("adapters/pi-runner.ts");
      const prepCalls = findDirectCalls(sf, "prepareRunnerSidecar");
      expect(prepCalls).toHaveLength(1);
      expect(isIdentifier(must(prepCalls[0]).arguments[4], "systemClock")).toBe(true);

      let runnerIoClockWired = false;
      const visit = (node: ts.Node): void => {
        if (
          ts.isVariableDeclaration(node)
          && ts.isIdentifier(node.name)
          && node.name.text === "io"
          && node.type
          && ts.isTypeReferenceNode(node.type)
          && ts.isIdentifier(node.type.typeName)
          && node.type.typeName.text === "RunnerIo"
          && node.initializer
          && ts.isObjectLiteralExpression(node.initializer)
        ) {
          runnerIoClockWired = isIdentifier(getTopLevelObjectProp(node.initializer, "clock"), "systemClock");
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      expect(runnerIoClockWired).toBe(true);
    }

    // 8. adapters/pi-tui-runner.ts: startPiTuiActivityRelay calls syncPiTuiActivityLog({ ..., clock: systemClock })
    {
      const sf = parseSource("adapters/pi-tui-runner.ts");
      const calls = findDirectCalls(sf, "syncPiTuiActivityLog");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 0, "clock", "systemClock", "pi-tui-runner.ts:syncPiTuiActivityLog");
    }
  });
});
