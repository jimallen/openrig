import { memoryWatchResult } from "./process-table-fixture.js";
import { UNAVAILABLE_PROCESS_TABLE } from "../src/domain/process-table.js";
// workspaces-43k2.76.14 (C14): unlisted raw clocks & duplicate clock ports across 24 daemon domain files
// (25 active clock sites + 1 dead field removal).
//
// Proves three layers:
//   1. Behavioral fake-clock proofs for every one of the 24 converted domain files (Clock / MonotonicClock).
//   2. TypeScript AST census over all 25 source files (23 whole-file + 2 split-shared in-scope symbols)
//      with positive controls verifying the scanner catches ambient new Date(), Date.now(), bare Date.now
//      references (`?? Date.now`, `= Date.now`), raw zero-arg clock callbacks, and custom now() port shapes.
//   3. Top-level AST composition-root wiring checks across all 19 startup.ts sites and all 14 coupled
//      adapters/routes.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ObjectStore } from "../src/domain/code-mode-exec/git-read/object-store.js";
import { GitReadError, type ZlibInflater } from "../src/domain/code-mode-exec/git-read/git-objects.js";
import type { GitReadBudget, RepositoryFiles } from "../src/domain/code-mode-exec/git-read/repository-files.js";
import { CodexThreadIdResolver, minTsOfProcessStartStamp } from "../src/domain/codex-thread-id.js";
import { listRecapChain, writeSeatRecap } from "../src/domain/context-packs/seat-recap-store.js";
import { EventLoopMonitor, LAST_TICK_STALE_MS, type EventLoopProbe } from "../src/domain/event-loop-monitor.js";
import { ChannelRecovery } from "../src/domain/gateway/slack/channel-recovery.js";
import { InboundRouter, type SlackEvent } from "../src/domain/gateway/slack/inbound.js";
import type { SlackTransport } from "../src/domain/gateway/slack/slack-api.js";
import {
  startSocketInbound,
  type ServerPing,
  type SocketInboundTimePort,
  type SocketInboundTimer,
  type WsLike,
} from "../src/domain/gateway/slack/socket-inbound.js";
import {
  ChannelCoverageStore,
  DeadLetterStore,
  SeenStore,
  slackTimestamp,
  type StateFsOps,
} from "../src/domain/gateway/slack/state-store.js";
import {
  EMPTY_INOTIFY_ALERT_STATE,
  HOST_INOTIFY_WATCH_TAG,
  INOTIFY_REMINDER_INTERVAL_MS,
  type InotifyAlertState,
} from "../src/domain/host-inotify-watch.js";
import { HostInotifyWatchService } from "../src/domain/host-inotify-watch-service.js";
import {
  EMPTY_HOST_MEMORY_ALERT_STATE,
  HOST_MEMORY_WATCH_TAG,
  type HostMemoryAlertState,
  type HostMemoryNotice,
  type HostMemoryWatchReport,
} from "../src/domain/host-memory-watch.js";
import { HostMemoryWatchService } from "../src/domain/host-memory-watch-service.js";
import { HostReadinessService, type HostReadinessIo, type SeatShellProbeTerminal } from "../src/domain/host-readiness.js";
import type { HttpHostEntry, RemoteDaemonClient } from "../src/domain/hosts/ports.js";
import { logicalId } from "../src/domain/logical-id.js";
import { MODEL_ERROR_LOOP_THRESHOLD } from "../src/domain/model-error-loop-rule.js";
import { ModelErrorLoopState } from "../src/domain/model-error-loop-state.js";
import type { MonotonicClock } from "../src/domain/monotonic-clock.js";
import { nodeId } from "../src/domain/node-id.js";
import { ClaudePermissionModeCache } from "../src/domain/permission-drift-observer.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { credentialTaint, piCredentialEvidenceWith } from "../src/domain/provider/pi/pi-credential-gate.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { PRESENT_MEMO_TTL_MS, paneForegroundState, type PresentMemo } from "../src/domain/resume-settle.js";
import { rigId } from "../src/domain/rig-id.js";
import { BlockedSeatNotices, type BlockedSeatNote } from "../src/domain/seat-messaging/blocked-seat-notice.js";
import { FarDaemons, farSeatName, MESSAGING_CAPABILITY, RemoteDaemonGate } from "../src/domain/seat-messaging/far-daemon.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import {
  MESSAGE_LANES,
  type AcceptedMessage,
  type OpenSeatSummary,
  type SeatMessages,
  type StoredMessage,
} from "../src/domain/seat-messaging/message-store.js";
import { issuePumpCustody, messageId, type GateLookup, type MessageId, type SeatGate } from "../src/domain/seat-messaging/ports.js";
import type { SeatDirectory } from "../src/domain/seat-messaging/pump-ports.js";
import { RetiredReceiptJudge, type RetiredTargetReceiptQuery } from "../src/domain/seat-messaging/retired-target-receipts.js";
import { RunnerHeldEscalations, type RunnerHeldEscalationNote } from "../src/domain/seat-messaging/runner-held-escalation.js";
import { SEEN_RETENTION_MS } from "../src/domain/seat-messaging/seen-retention.js";
import type { ModelErrorLoopNoticeDeps } from "../src/domain/seat-model-error-loop-notice.js";
import {
  PendingRenewalSweep,
  requestPendingRenewal,
  waitingDetail,
  type PendingRenewal,
  type RenewalObservation,
} from "../src/domain/seat-pending-renewal.js";
import {
  SeatQuestionService,
  type SeatQuestionRepository,
  type SeatQuestionRow,
} from "../src/domain/seat-question-policy.js";
import { sessionName } from "../src/domain/session-name.js";
import { computeContextHealthSummary } from "../src/domain/steering/health-summary.js";
import { instantOf, parseInstant, storedTimeOf, type Clock, type Instant } from "../src/domain/time-values.js";
import { WorktreeSweepService, type SweepNotice } from "../src/domain/worktree-sweep-service.js";
import { catalogReadsOver } from "./helpers/catalog-repository-fake.js";
import { fakeTree } from "./helpers/catalog-tree-fake.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { fixedHostEnvironment, testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { FakeSeatRecapShelf } from "./helpers/seat-recap-fakes.js";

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

function createMemoryStateFs(): StateFsOps {
  const files: Map<string, string> = new Map();
  return {
    readFileSync(p: string): string {
      const value = files.get(p);
      if (value === undefined) throw new Error(`ENOENT: ${p}`);
      return value;
    },
    readFileIfPresent(p: string): string | null {
      return files.get(p) ?? null;
    },
    appendFileSync(p: string, data: string): void {
      files.set(p, (files.get(p) ?? "") + data);
    },
    writeFileSync(p: string, data: string): void {
      files.set(p, data);
    },
    rename(from: string, to: string): void {
      const value = files.get(from);
      if (value === undefined) throw new Error(`ENOENT: ${from}`);
      files.set(to, value);
      files.delete(from);
    },
    mkdirp(): void {
      /* in-memory */
    },
  };
}

function createNoopInboundRouter(fsops: StateFsOps): InboundRouter {
  const clock = createFakeWallClock("2026-01-01T00:00:00.000Z").clock;
  return new InboundRouter({
    queue: {
      createQitem: () => Promise.resolve(qitemId("qitem-1")),
    },
    seen: new SeenStore("/mem/seen.jsonl", fsops, clock),
    deadLetter: new DeadLetterStore<SlackEvent>("/mem/dl.jsonl", fsops, clock),
    destination: "operator@kernel",
    resolveSender: () => ({ admitted: true, source: "human@kernel" }),
  });
}

function createMemorySeatMessages(
  rowsById: Map<MessageId, StoredMessage>,
  hooks: {
    cancelled: { id: MessageId; reason: string; atIso: Instant; actor?: string | null }[];
    gateUnavailable: { id: MessageId; nextAttemptAtMs: number; reason?: string }[];
    undeliverable: { id: MessageId; reason: string; atIso: Instant }[];
  },
): SeatMessages {
  const firstOpenFor = (seat: string): StoredMessage | null => {
    for (const row of rowsById.values()) {
      if (row.seat === seat) return row;
    }
    return null;
  };
  return {
    isOpen: true,
    accept(input, target): AcceptedMessage {
      const stored: StoredMessage = {
        id: input.id,
        seat: input.seat,
        body: input.body,
        occupantGeneration: input.occupantGeneration ?? null,
        targetNode: target,
        guardNodeId: null,
        auditPointer: input.auditPointer ?? null,
        group: null,
        previousOccupant: null,
        redeliveryOf: null,
        pumpOwned: true,
        sender: input.sender,
        lane: input.lane ?? MESSAGE_LANES.content,
        messageClass: input.messageClass,
        urgency: input.urgency ?? "routine",
        state: "accepted",
        attempts: 0,
        nextAttemptAtMs: input.firstAttemptAtMs ?? null,
        pauseReason: null,
        lastRefusal: null,
        acceptedAt: parseInstant("2026-07-11T05:00:00.000Z"),
        acceptedAtText: "2026-07-11T05:00:00.000Z",
        parts: null,
        partsDone: 0,
      };
      rowsById.set(input.id, stored);
      return { ...stored, supersession: null };
    },
    seatsWithOpenMessages: () => [...new Set([...rowsById.values()].map((r) => r.seat))],
    headOf: firstOpenFor,
    urgentBehind: () => null,
    groupOf: (m) => [m],
    claimAttempts: (messages) => issuePumpCustody(messages.map((m) => m.id)),
    nonceOf: () => "nonce-1",
    isRedeliveryTo: () => false,
    actorSharesRigWith: () => false,
    openRedeliveries: () => [],
    senderOf: (id) => rowsById.get(id)?.sender ?? null,
    recordSocketWrite: () => undefined,
    markParts: () => undefined,
    partsOf: () => null,
    recordPartsDone: () => false,
    lastSocketWriteMs: () => null,
    reopenCleared: () => false,
    recordHopPause: () => undefined,
    recordGateUnavailable(id, nextAttemptAtMs, reason): void {
      hooks.gateUnavailable.push({ id, nextAttemptAtMs, ...(reason !== undefined ? { reason } : {}) });
    },
    releaseClaim: () => undefined,
    seatOf: (id) => rowsById.get(id)?.seat ?? null,
    recordLaneHeld: () => undefined,
    recordRefusal: () => undefined,
    recordUnknown: () => undefined,
    expireUnknown: () => false,
    recordSent: () => undefined,
    markPathUncertain: () => undefined,
    recordReceived: () => false,
    recordUndeliverable(id, reason, _returnQitem, atIso): boolean {
      hooks.undeliverable.push({ id, reason, atIso });
      rowsById.delete(id);
      return true;
    },
    cancel(id, reason, atIso, actor): boolean {
      hooks.cancelled.push({ id, reason, atIso, ...(actor !== undefined ? { actor } : {}) });
      return rowsById.delete(id);
    },
    outcomeOf: (id) => (rowsById.has(id) ? "open" : "undeliverable"),
    rebindToNewOccupant: () => false,
    moveToSuccessor: () => false,
    handOverFromRetiringOccupant: () => ({ carried: [], reissued: [] }),
    countTakenSince: () => 0,
    deliveredSinceUnpumped: () => [],
    listHeld: () => [],
    adoptHeld: () => false,
    adoptClaimed: () => undefined,
    openFor: () => null,
    openBySeat: () => [],
    sendersWaiting: () => [],
    openMessageIds: () => [],
    endedSince: () => ({ received: 0, returned: 0 }),
    unreturnedSince: () => [],
    unboundRemoteClosedSince: () => 0,
  };
}

// ============================================================================
// 1. Behavioral fake-clock proofs for all 24 converted domain files
// ============================================================================

describe("C14 behavioral fake-clock proofs across all 24 converted domain files", () => {
  it("1. domain/seat-question-policy.ts: SeatQuestionService honors fake Clock for askedAt, takenAt, markNoted, and markLogged", async () => {
    const wall = createFakeWallClock("2026-07-01T10:00:00.000Z");
    const mono = createFakeMonotonicClock(1_000);
    const rows: Map<string, SeatQuestionRow> = new Map();
    const notedAtCalls: Instant[] = [];
    const loggedAtCalls: Instant[] = [];
    const emitted: { type: string; takenAt?: string; askedAt?: string }[] = [];

    const store: SeatQuestionRepository = {
      get: (id) => rows.get(id) ?? null,
      insert(row): boolean {
        if (rows.has(row.id)) return false;
        rows.set(row.id, {
          id: row.id,
          rigId: row.rigId,
          nodeId: row.nodeId,
          sessionName: row.sessionName,
          generation: row.generation,
          state: row.state,
          toolInput: row.toolInput,
          askedAt: storedTimeOf(row.askedAt),
          dueAt: row.dueAt ? storedTimeOf(row.dueAt) : null,
          settledAt: null,
          loggedAt: null,
          notedAt: null,
          answers: null,
          note: row.note,
        });
        return true;
      },
      claimAutoAnswer(id, atIso, answers): boolean {
        const existing = rows.get(id);
        if (existing?.state !== "waiting") return false;
        rows.set(id, { ...existing, state: "answered_auto", settledAt: storedTimeOf(atIso), answers });
        return true;
      },
      settle: () => false,
      settleFromActivity: () => 0,
      asksFromCode: () => false,
      openUnanswered: () => [...rows.values()],
      markNoted(id, atIso): boolean {
        notedAtCalls.push(atIso);
        const existing = rows.get(id);
        if (!existing) return false;
        rows.set(id, { ...existing, notedAt: storedTimeOf(atIso) });
        return true;
      },
      markLogged(id, atIso): boolean {
        loggedAtCalls.push(atIso);
        const existing = rows.get(id);
        if (!existing) return false;
        rows.set(id, { ...existing, loggedAt: storedTimeOf(atIso) });
        return true;
      },
      autoAnsweredSince: () => [],
      rigWaitMinutes: () => 1,
    };

    const targetNode = nodeId("node-q1");
    const targetRig = rigId("rig-q1");
    const targetSession = sessionName("dev@rig-q1");
    const service = new SeatQuestionService({
      store,
      clock: wall.clock,
      monotonicClock: mono.clock,
      sleep: async () => {
        wall.set("2026-07-01T10:01:00.000Z");
        await Promise.resolve();
      },
      resolveSeat: () => ({ rigId: targetRig, nodeId: targetNode, sessionName: targetSession, runtime: "claude-code" }),
      stillAsking: () => true,
      recordAsking: () => undefined,
      emit: (event) => {
        emitted.push(event);
        wall.set("2026-07-01T10:01:06.000Z");
      },
      tell: async () => {
        wall.set("2026-07-01T10:01:05.000Z");
        await Promise.resolve();
      },
      howToOverride: () => "reply in thread",
      chunkMs: 120_000,
    });

    const reply = await service.wait({
      requestId: "req-fake-clock",
      sessionName: targetSession,
      nodeId: targetNode,
      generation: "gen-1",
      toolInput: {
        questions: [{ question: "Proceed?", options: [{ label: "Yes (Recommended)" }, { label: "No" }] }],
      },
      // Future hook timestamp gets clamped to clock.now() (T0)
      askedAtMs: Date.parse("2026-07-01T10:05:00.000Z"),
    });

    expect(reply.action).toBe("answer");
    const saved = must(rows.get(SeatQuestionService.rowId(targetNode, "req-fake-clock")));
    expect(saved.askedAt.text).toBe("2026-07-01T10:00:00.000Z");
    expect(saved.settledAt?.text).toBe("2026-07-01T10:01:00.000Z");
    expect(emitted).toEqual([
      expect.objectContaining({
        type: "seat.question_auto_answered",
        askedAt: "2026-07-01T10:00:00.000Z",
        takenAt: "2026-07-01T10:01:00.000Z",
      }),
    ]);
    expect(notedAtCalls).toEqual([parseInstant("2026-07-01T10:01:05.000Z")]);
    expect(loggedAtCalls).toEqual([parseInstant("2026-07-01T10:01:06.000Z")]);
  });

  it("2. domain/codex-thread-id.ts: CodexThreadIdResolver honors fake Clock for settled vs minTs epoch and MonotonicClock for unsettled cache TTL", async () => {
    const lstart = "Wed Jul 01 10:00:00 2026";
    const minTs = must(minTsOfProcessStartStamp(lstart));
    const wall = createFakeWallClock(instantOf(new Date(minTs * 1000 + 250)));
    const mono = createFakeMonotonicClock(10_000);
    let probeCalls = 0;

    const resolver = new CodexThreadIdResolver({
      host: fixedHostEnvironment({ homeDir: "/default-home", accountHomeDir: "/default-home" }),
      defaultHome: "/default-home",
      homeTtlMs: 5_000,
      clock: wall.clock,
      monotonicClock: mono.clock,
      resolveHomeDirByPid: () => {
        probeCalls += 1;
        return "/probed-home";
      },
      readFromLogs: (_pid, homeDir) => (homeDir === "/probed-home" ? "thread-probed" : undefined),
    });

    // Unsettled: started inside the ambiguous lstart second (< (minTs + 1) * 1000)
    expect(await resolver.resolve(101, lstart)).toBe("thread-probed");
    expect(probeCalls).toBe(1);

    // Within monotonic homeTtlMs: cached hit even if wall clock jumps +1 hour
    wall.advanceMs(60 * 60_000);
    mono.advanceMs(4_000);
    expect(await resolver.resolve(101, lstart)).toBe("thread-probed");
    expect(probeCalls).toBe(1);

    // Past monotonic homeTtlMs (with wall clock frozen): unsettled entry expires and re-probes
    mono.advanceMs(2_000);
    expect(await resolver.resolve(101, lstart)).toBe("thread-probed");
    expect(probeCalls).toBe(2);

    // Settled: probe starts strictly after (minTs + 1) * 1000 -> never expires even well past monotonic homeTtlMs
    wall.set(instantOf(new Date((minTs + 2) * 1000)));
    expect(await resolver.resolve(202, lstart)).toBe("thread-probed");
    expect(probeCalls).toBe(3);

    mono.advanceMs(60 * 60_000);
    expect(await resolver.resolve(202, lstart)).toBe("thread-probed");
    expect(probeCalls).toBe(3);
  });

  it("3. domain/context-packs/seat-recap-store.ts: writeSeatRecap stamps superseded archive filename from fake Clock", () => {
    const shelf = new FakeSeatRecapShelf();
    const wall = createFakeWallClock("2026-07-02T00:00:00.000Z");
    const seatDir = "/rigs/r1/seats/dev";

    writeSeatRecap(shelf, { seatDir, content: "# Decisions\nFirst recap.\n", clock: wall.clock });
    expect(listRecapChain(shelf, seatDir)).toEqual([]);

    const supersedeIso = "2026-07-02T12:34:56.789Z";
    wall.set(supersedeIso);
    writeSeatRecap(shelf, { seatDir, content: "# Decisions\nSecond recap.\n", clock: wall.clock });

    const chain = listRecapChain(shelf, seatDir);
    expect(chain).toHaveLength(1);
    const entry = must(chain[0]);
    const expectedMs = Date.parse(supersedeIso);
    expect(entry.supersededAtMs).toBe(expectedMs);
    expect(entry.path).toBe(`${seatDir}/recap-superseded/RECAP-${String(expectedMs).padStart(15, "0")}.md`);
  });

  it("4. domain/gateway/slack/channel-recovery.ts: ChannelRecovery uses fake Clock for initial cursor and lastScanAt", async () => {
    const fsops = createMemoryStateFs();
    const router = createNoopInboundRouter(fsops);
    const store = new ChannelCoverageStore("/mem/coverage.json", fsops);
    const wall = createFakeWallClock("2026-07-03T08:00:00.000Z");
    const mono = createFakeMonotonicClock(10_000);

    const transport: SlackTransport = {
      webhook: () => Promise.resolve({ ok: true, status: 200, errorBody: "" }),
      webApi: () => Promise.resolve({ ok: true, status: 200, json: { ok: true, messages: [], has_more: false }, grantedScopes: [] }),
      privateFile: () => Promise.resolve({ kind: "http", status: 404 }),
      upload: () => Promise.resolve({ ok: true, status: 200 }),
    };

    const recovery = new ChannelRecovery({
      channel: "C123",
      token: "xoxb-test",
      stateDir: "/mem",
      router,
      transport,
      store,
      clock: wall.clock,
      monotonicClock: mono.clock,
    });

    recovery.initialize();
    const initialFloor = slackTimestamp(BigInt(Date.parse("2026-07-03T08:00:00.000Z")) * 1000n);
    expect(recovery.status().coverage?.coverageStart).toBe(initialFloor);

    wall.set("2026-07-03T08:00:30.000Z");
    await recovery.run();
    const after = recovery.status();
    expect(after.lastScanAt).toBe("2026-07-03T08:00:30.000Z");
    expect(after.state).toBe("scanned");
    expect(after.coverage?.coveredThrough).toBe(
      slackTimestamp(BigInt(Date.parse("2026-07-03T08:00:25.000Z")) * 1000n),
    );
  });

  it("5. domain/gateway/slack/socket-inbound.ts: startSocketInbound honors SocketInboundTimePort.clock for stamp and lastServerPingAt", async () => {
    const fsops = createMemoryStateFs();
    const router = createNoopInboundRouter(fsops);
    const wall = createFakeWallClock("2026-07-04T09:00:00.000Z");
    const mono = createFakeMonotonicClock(10_000);

    let openedWs: WsLike | undefined;
    let resolveOpened: ((ws: WsLike) => void) | undefined;
    const wsOpened: Promise<WsLike> = new Promise((resolve) => {
      resolveOpened = resolve;
    });
    let pingListener: ((ping: ServerPing) => void) | undefined;

    const onServerPing = (onPing: (ping: ServerPing) => void): (() => void) => {
      pingListener = onPing;
      return () => {
        pingListener = undefined;
      };
    };
    const noopTimer: SocketInboundTimer = { cancel: () => undefined, unref: () => undefined };
    const time: SocketInboundTimePort = {
      clock: wall.clock,
      monotonicClock: mono.clock,
      defer: () => noopTimer,
      repeat: () => noopTimer,
    };
    const transport: SlackTransport = {
      webhook: () => Promise.resolve({ ok: true, status: 200, errorBody: "" }),
      webApi: () => Promise.resolve({ ok: true, status: 200, json: { ok: true, url: "wss://fake.slack.test/link" }, grantedScopes: [] }),
      privateFile: () => Promise.resolve({ kind: "http", status: 404 }),
      upload: () => Promise.resolve({ ok: true, status: 200 }),
    };

    const handle = startSocketInbound("xapp-test", router, {
      transport,
      time,
      socket: {
        open(): WsLike {
          const ws: WsLike = {
            send: () => undefined,
            close: () => undefined,
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
          };
          openedWs = ws;
          resolveOpened?.(ws);
          return ws;
        },
        onServerPing,
      },
      inboundMaxConnects: 1,
    });

    const ws = await wsOpened;
    expect(openedWs).toBe(ws);

    ws.onopen?.();
    expect(handle.status().connectedAt).toBe("2026-07-04T09:00:00.000Z");

    wall.set("2026-07-04T09:00:15.000Z");
    must(pingListener)({ kind: "socket", socket: ws });
    expect(handle.status().lastServerPingAt).toBe("2026-07-04T09:00:15.000Z");

    wall.set("2026-07-04T09:00:20.000Z");
    ws.onmessage?.({ data: JSON.stringify({ type: "hello", num_connections: 1 }) });
    expect(handle.status().lastEventAt).toBe("2026-07-04T09:00:20.000Z");

    handle.stop();
    await handle.done;
  });

  it("6. domain/host-inotify-watch-service.ts: HostInotifyWatchService stamps evidenceRef and alert ledger from fake Clock", async () => {
    const wall = createFakeWallClock("2026-07-05T11:00:00.000Z");
    let ledgerState: InotifyAlertState = EMPTY_INOTIFY_ALERT_STATE;
    const notices: HostMemoryNotice[] = [];

    const service = new HostInotifyWatchService({
      hostname: "host-a",
      reader: {
        read: () => Promise.resolve({ kind: "ok", maxUserWatches: 1_000, holders: [{ pid: 77, watches: 900 }], unreadableProcesses: 0 }),
      },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "none" }),
      },
      alertLedger: {
        read: () => ledgerState,
        write: (next) => { ledgerState = next; },
      },
      alertSink: {
        file: (notice) => {
          notices.push(notice);
          return Promise.resolve();
        },
      },
      defer: () => ({ cancel: () => undefined }),
      scheduleInterval: () => ({ cancel: () => undefined }),
      clock: wall.clock,
      log: () => undefined,
    });

    await service.runOnce();
    expect(notices).toHaveLength(1);
    expect(must(notices[0]).evidenceRef).toBe(`${HOST_INOTIFY_WATCH_TAG}:host-a:inotify_watches_critical:2026-07-05T11:00:00.000Z`);
    expect(ledgerState.lastAlertAtMs).toBe(Date.parse("2026-07-05T11:00:00.000Z"));

    // Reminder interval elapsed -> second notice stamped with new fake Clock reading
    const t2 = wall.advanceMs(INOTIFY_REMINDER_INTERVAL_MS);
    await service.runOnce();
    expect(notices).toHaveLength(2);
    expect(must(notices[1]).evidenceRef).toBe(`${HOST_INOTIFY_WATCH_TAG}:host-a:inotify_watches_critical:${t2}`);
    expect(ledgerState.lastAlertAtMs).toBe(Date.parse(t2));
  });

  it("7. domain/host-memory-watch-service.ts: HostMemoryWatchService stamps report, alert evidenceRef, and alert state from fake Clock", async () => {
    const wall = createFakeWallClock("2026-07-05T14:00:00.000Z");
    const mono = createFakeMonotonicClock(10_000);
    let alertState: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    const filed: HostMemoryNotice[] = [];
    const logged: HostMemoryWatchReport[] = [];

    const service = new HostMemoryWatchService({
      hostname: "host-mem",
      platform: "darwin",
      memoryReader: {
        read: () => Promise.resolve({
          ok: true,
          platform: "darwin",
          source: "fake",
          swapConfigured: true,
          swapTotalBytes: 10_000,
          swapUsedBytes: 9_000,
          swapFreeBytes: 1_000,
          swapUsedPct: 90,
          memTotalBytes: 100_000,
          memAvailableBytes: 20_000,
          freePct: 20,
          memoryPressureLevel: "warn",
          memoryPressureFreePct: null,
          linuxPsi: null,
        }),
      },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "none" }),
      },
      watchLog: {
        append: (report) => {
          logged.push(report);
          return Promise.resolve();
        },
      },
      alertLedger: {
        read: () => alertState,
        write: (next) => { alertState = next; },
      },
      alertSink: {
        file: (notice) => {
          filed.push(notice);
          return Promise.resolve();
        },
      },
      defer: () => ({ cancel: () => undefined }),
      scheduleInterval: () => ({ cancel: () => undefined }),
      clock: wall.clock,
      monotonicClock: mono.clock,
      log: () => undefined,
    });

    const outcome = await service.runOnce("hourly");
    expect(outcome.ran).toBe(true);
    if (outcome.ran) {
      expect(outcome.report.ts).toBe("2026-07-05T14:00:00.000Z");
    }
    expect(logged).toHaveLength(1);
    expect(alertState.swapHigh.active).toBe(true);
    expect(alertState.swapHigh.lastAlertAtMs).toBe(Date.parse("2026-07-05T14:00:00.000Z"));
    expect(filed.some((n) => n.evidenceRef === `${HOST_MEMORY_WATCH_TAG}:host-mem:swap_high:2026-07-05T14:00:00.000Z`)).toBe(true);
  });

  it("8. domain/host-readiness.ts: HostReadinessService uses HostReadinessIo.clock (MonotonicClock) for did_not_run timeout and waitedMs", async () => {
    const mono = createFakeMonotonicClock(10_000);
    const terminal: SeatShellProbeTerminal = {
      createProbeSession: () => Promise.resolve({ ok: true }),
      sendShellCommand: () => Promise.resolve({ ok: true }),
      capturePaneContent: () => Promise.resolve("oh-my-zsh update? [Y/n]"),
      killSession: () => Promise.resolve(),
    };
    const io: HostReadinessIo = {
      makeResultDir: () => "/mem/probe-dir",
      nonce: () => "0123456789abcdef",
      readText: () => null,
      removeDir: () => undefined,
      sleep: async () => {
        mono.advanceMs(2_500);
        await Promise.resolve();
      },
      clock: mono.clock,
      shell: () => "/bin/zsh",
      redact: (text) => text,
    };
    const service = new HostReadinessService({
      terminal,
      io,
      specSourceTrust: { roots: () => [] },
      pathJudgeIo: NODE_PATH_JUDGE_IO,
      catalogGitReads: catalogReadsOver({ root: null }),
      catalogTreeReads: fakeTree({}),
      homeDir: "/mem/home",
      seatRuntimeProbeOn: () => () => Promise.reject(new Error("unused")),
      daemonRuntimeProbe: () => Promise.reject(new Error("unused")),
      describeProbeFailure: () => ({ noSuchProgram: true, detail: "missing", executableMissing: true }),
      startMs: 5_000,
    });

    const outcome = await service.probeSeatShell();
    expect(outcome).toEqual({
      kind: "did_not_run",
      shell: "/bin/zsh",
      waitedMs: 5_000,
      paneTail: "oh-my-zsh update? [Y/n]",
    });
  });

  it("9. domain/event-loop-monitor.ts: EventLoopMonitor computes lastTickAgeMs from wall Clock independently of MonotonicClock", () => {
    const wall = createFakeWallClock("2026-07-06T00:00:00.000Z");
    const mono = createFakeMonotonicClock(1_000);
    const probe: EventLoopProbe = {
      start: () => undefined,
      stop: () => undefined,
      readDelay: () => ({ meanMs: 1, p99Ms: 2 }),
      readUtilization: () => 0.1,
    };

    const monitor = new EventLoopMonitor({
      probe,
      monotonicClock: mono.clock,
      clock: wall.clock,
      autoStart: false,
    });

    // Advance wall clock past LAST_TICK_STALE_MS while monotonicClock stays frozen
    wall.advanceMs(LAST_TICK_STALE_MS + 500);
    const stalled = monitor.snapshot();
    expect(stalled.lastTickAgeMs).toBe(LAST_TICK_STALE_MS + 500);
    expect(stalled.healthy).toBe(false);

    // Record tick, then advance monotonicClock only -> wall lastTickAgeMs remains 0
    monitor.recordTick();
    mono.advanceMs(10_000);
    const recovered = monitor.snapshot();
    expect(recovered.lastTickAgeMs).toBe(0);
    expect(recovered.healthy).toBe(true);
  });

  it("10. domain/model-error-loop-state.ts: ModelErrorLoopState stamps since, lastAt, and gaveUpAt from fake Clock", () => {
    const wall = createFakeWallClock("2026-07-06T02:00:00.000Z");
    const state = new ModelErrorLoopState(wall.clock);
    const firstIso = wall.current();
    let latestIso = firstIso;

    for (let i = 0; i < MODEL_ERROR_LOOP_THRESHOLD; i += 1) {
      if (i > 0) latestIso = wall.advanceMs(5_000);
      state.assistantMessageEnded("error", "503 upstream cut");
    }

    expect(state.current).not.toBeNull();
    expect(state.current?.since).toBe(firstIso);
    expect(state.current?.lastAt).toBe(latestIso);
    expect(state.current?.gaveUpAt).toBeUndefined();

    const gaveUpIso = wall.advanceMs(3_000);
    expect(state.runEnded()).toBe(true);
    expect(state.current?.gaveUpAt).toBe(gaveUpIso);
  });

  it("11. domain/permission-drift-observer.ts: ClaudePermissionModeCache enforces TTL via fake MonotonicClock", async () => {
    const mono = createFakeMonotonicClock(1_000);
    let loads = 0;
    const cache = new ClaudePermissionModeCache(
      () => {
        loads += 1;
        return Promise.resolve(["default", "plan"]);
      },
      mono.clock,
      5_000,
    );

    const flush = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

    cache.warm();
    await flush();
    expect(loads).toBe(1);

    // Before TTL expires -> no reload
    mono.set(5_999);
    expect(cache.read()).toEqual(["default", "plan"]);
    expect(loads).toBe(1);

    // At TTL boundary -> reloads
    mono.set(6_000);
    cache.read();
    await flush();
    expect(loads).toBe(2);
  });

  it("12. domain/process-census.ts: ProcessCensus enforces freshness window via fake MonotonicClock", async () => {
    const mono = createFakeMonotonicClock(500);
    let listCalls = 0;
    const census = new ProcessCensus({
      list: () => {
        listCalls += 1;
        return Promise.resolve([{ pid: 10, ppid: 1, args: "node", command: "node", startedAt: "Wed Jul 01 10:00:00 2026" }]);
      },
      freshnessMs: 2_000,
      clock: mono.clock,
    });

    await census.list();
    expect(listCalls).toBe(1);

    // Within freshnessMs (inclusive) -> cached
    mono.set(2_500);
    await census.list();
    expect(listCalls).toBe(1);

    // Past freshnessMs -> re-enumerates
    mono.set(2_501);
    await census.list();
    expect(listCalls).toBe(2);
  });

  it("13. domain/resume-settle.ts: paneForegroundState bounds memo.presentUntil TTL with fake MonotonicClock", async () => {
    const mono = createFakeMonotonicClock(1_000);
    const memo: PresentMemo = {};
    let listCalls = 0;

    const tmux = {
      getPaneCommand: () => Promise.resolve("zsh"),
      getPanePid: () => Promise.resolve(100),
    };
    const listProcesses = () => {
      listCalls += 1;
      return Promise.resolve([
        { pid: 100, ppid: 1, command: "zsh" },
        { pid: 101, ppid: 100, command: "claude --resume abc" },
      ]);
    };

    const first = await paneForegroundState("claude-code", {
      session: "dev@rig",
      tmux,
      listProcesses,
      memo,
      clock: mono.clock,
    });
    expect(first).toBe("runtime");
    expect(listCalls).toBe(1);
    expect(memo.presentUntil).toBe(1_000 + PRESENT_MEMO_TTL_MS);

    // Strictly before presentUntil -> memo hit without listing processes
    mono.set(1_000 + PRESENT_MEMO_TTL_MS - 1);
    expect(await paneForegroundState("claude-code", {
      session: "dev@rig",
      tmux,
      listProcesses,
      memo,
      clock: mono.clock,
    })).toBe("runtime");
    expect(listCalls).toBe(1);

    // At presentUntil -> memo expired, re-lists processes
    mono.set(1_000 + PRESENT_MEMO_TTL_MS);
    expect(await paneForegroundState("claude-code", {
      session: "dev@rig",
      tmux,
      listProcesses,
      memo,
      clock: mono.clock,
    })).toBe("runtime");
    expect(listCalls).toBe(2);
  });

  it("14. domain/seat-model-error-loop-notice.ts: unused ModelErrorLoopNoticeDeps.now field is absent (type + AST proof)", () => {
    type HasDeadNow = "now" extends keyof ModelErrorLoopNoticeDeps ? true : false;
    const hasDeadNow: HasDeadNow = false;
    expect(hasDeadNow).toBe(false);

    const filePath = join(SRC_ROOT, "domain/seat-model-error-loop-notice.ts");
    const sf = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true);
    let ifaceFound = false;
    const propNames: string[] = [];
    for (const stmt of sf.statements) {
      if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === "ModelErrorLoopNoticeDeps") {
        ifaceFound = true;
        for (const member of stmt.members) {
          if ((ts.isPropertySignature(member) || ts.isMethodSignature(member)) && ts.isIdentifier(member.name)) {
            propNames.push(member.name.text);
          }
        }
      }
    }
    expect(ifaceFound).toBe(true);
    expect(propNames).not.toContain("now");
    expect(propNames).not.toContain("clock");
  });

  it("15. domain/seat-pending-renewal.ts: requestPendingRenewal and PendingRenewalSweep stamp requestedAt, expireDue, defer, and claim from fake Clock", async () => {
    const wall = createFakeWallClock("2026-07-07T04:00:00.000Z");
    const created: PendingRenewal[] = [];

    const admitted = await requestPendingRenewal(
      {
        seatRef: "dev@rig",
        reason: "planned handover",
        source: null,
        operator: "jim",
        requestedBy: "cos@rig",
        dryRun: false,
        despite: [],
        withinMs: 60_000,
      },
      {
        preflight: () => Promise.resolve({
          ok: true,
          plan: {
            currentOccupant: "dev@rig",
            currentStatus: { sessionStatus: "running" },
            reason: "planned handover",
            operator: "jim",
          },
        }),
        create: (row) => { created.push(row); },
        clock: wall.clock,
        newId: () => "ren-1",
      },
    );

    expect(admitted.ok).toBe(true);
    if (admitted.ok) {
      expect(admitted.renewal.requestedAt).toBe("2026-07-07T04:00:00.000Z");
      expect(admitted.renewal.expiresAt).toBe("2026-07-07T04:01:00.000Z");
    }
    const row = must(created[0]);

    // Sweep path 1: defer stamps waitingDetail with fake Clock
    wall.set("2026-07-07T04:00:10.000Z");
    const expireCalls: string[] = [];
    const deferDetails: string[] = [];
    const claimCalls: string[] = [];
    let observeResult: RenewalObservation | null = null;

    const sweep = new PendingRenewalSweep({
      pending: () => [row],
      clock: wall.clock,
      expireDue: (now) => { expireCalls.push(now); },
      observe: () => Promise.resolve(observeResult),
      hold: () => Promise.resolve(null),
      claim: (_id, now) => {
        claimCalls.push(now);
        return true;
      },
      handover: async (_r, beforeCutover) => {
        wall.set("2026-07-07T04:00:25.000Z");
        const ok = await beforeCutover();
        return { ok };
      },
      defer: (_id, detail) => { deferDetails.push(detail); },
      failPending: () => undefined,
      finish: () => undefined,
    });

    await sweep.sweep();
    expect(expireCalls).toEqual(["2026-07-07T04:00:10.000Z"]);
    expect(deferDetails).toEqual([waitingDetail("2026-07-07T04:00:10.000Z", "the seat was not found running")]);

    // Sweep path 2: idle seat executes beforeCutover and claims at fake Clock timestamp
    wall.set("2026-07-07T04:00:20.000Z");
    observeResult = {
      facts: {
        seat: { sessionName: sessionName("dev@rig"), logicalId: logicalId("dev"), runtime: "claude-code", running: true },
        history: [{
          state: "idle",
          reason: "turn_ended",
          evidenceSource: "runtime_hook",
          sampledAt: parseInstant("2026-07-07T03:59:00.000Z"),
          eventAt: parseInstant("2026-07-07T03:59:00.000Z"),
          evidence: null,
          rawEvent: "Stop",
        }],
        ownedWork: 0,
        liveState: "idle",
        backgroundJobs: 0,
        orchestrator: null,
        now: new Date(Date.parse("2026-07-07T04:00:20.000Z")),
        thresholdMinutes: 10,
      },
      backgroundEvidence: "observed",
      historyProvenance: "resolved",
    };

    await sweep.sweep();
    expect(expireCalls).toEqual([
      "2026-07-07T04:00:10.000Z",
      "2026-07-07T04:00:20.000Z",
      "2026-07-07T04:00:25.000Z",
    ]);
    expect(claimCalls).toEqual(["2026-07-07T04:00:25.000Z"]);
  });

  it("16. domain/worktree-sweep-service.ts: WorktreeSweepService stamps notice evidenceRef and report body from fake Clock", async () => {
    const wall = createFakeWallClock("2026-07-08T15:00:00.000Z");
    const filed: SweepNotice[] = [];
    const targetRig = rigId("rig-wt");

    const service = new WorktreeSweepService({
      rigs: () => [{ rigId: targetRig, rigName: "alpha", seatCwds: ["/repo"] }],
      rig: () => ({ rigId: targetRig, rigName: "alpha", seatCwds: ["/repo"] }),
      liveSeats: () => ({ sessions: new Set(), nodeIds: new Set() }),
      existingSeats: () => ({ sessions: new Set(), nodeIds: new Set() }),
      inventory: {
        repoOf: () => Promise.reject(new Error("git unreadable")),
        list: () => Promise.resolve({ trees: [], rigWorktreeEntries: [] }),
      },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      assessRemoval: () => Promise.resolve([]),
      recipient: () => ({ ok: true, session: "cos@alpha", basis: "role" }),
      ledger: { lastFiled: () => null, record: () => undefined },
      file: (notice) => {
        filed.push(notice);
        return Promise.resolve();
      },
      subscribe: () => () => undefined,
      defer: () => ({ cancel: () => undefined }),
      clock: wall.clock,
      log: () => undefined,
    });

    const outcome = await service.sweepAndFile(targetRig, "restore");
    expect(outcome.filed).toBe(true);
    expect(filed).toHaveLength(1);
    expect(must(filed[0]).evidenceRef).toBe("worktree sweep of rig alpha after restore at 2026-07-08T15:00:00.000Z");
    expect(must(filed[0]).body).toContain("2026-07-08T15:00:00.000Z");
  });

  it("17. domain/seat-messaging/blocked-seat-notice.ts: BlockedSeatNotices compares oldestAcceptedAt age against fake Clock", async () => {
    const wall = createFakeWallClock("2026-07-09T10:00:00.000Z");
    const told: BlockedSeatNote[] = [];
    const seatSummary: OpenSeatSummary = {
      farUnboundCount: 0,
      seat: "dev@rig",
      open: 1,
      headId: "msg-blocked-1",
      headAcceptedAt: parseInstant("2026-07-09T09:59:10.000Z"),
      headAcceptedAtText: "2026-07-09T09:59:10.000Z",
      oldestAcceptedAt: parseInstant("2026-07-09T09:59:10.000Z"),
      oldestAcceptedAtText: "2026-07-09T09:59:10.000Z",
      attempts: 1,
      pauseReason: "seat_stopped",
      lastRefusal: null,
      state: "accepted",
    };

    const notices = new BlockedSeatNotices({
      store: {
        openBySeat: () => [seatSummary],
        sendersWaiting: () => ["cos@rig"],
      },
      teller: {
        tell: (note) => {
          told.push(note);
          return Promise.resolve();
        },
      },
      human: "human@kernel",
      afterMs: 60_000,
      clock: wall.clock,
    });

    // Age = 50s < 60s -> silent
    await notices.pass();
    expect(told).toHaveLength(0);

    // Advance 10s -> age = 60s >= 60s -> notifies sender and human
    wall.advanceMs(10_000);
    await notices.pass();
    expect(told.map((n) => n.destination)).toEqual(["cos@rig", "human@kernel"]);
  });

  it("18. domain/seat-messaging/far-daemon.ts: FarDaemons honors MonotonicClock TTL and RemoteDaemonGate honors Clock recordedAt", async () => {
    const mono = createFakeMonotonicClock(1_000);
    const wall = createFakeWallClock("2026-07-10T12:00:00.000Z");
    const host: HttpHostEntry = { id: "vps-b", transport: "http", url: "http://vps-b:7433" };
    let capabilityCalls = 0;

    const remoteDaemons: RemoteDaemonClient = {
      exchange(_h, op) {
        if (op.kind === "read-far-capability") {
          capabilityCalls += 1;
          return Promise.resolve({ ok: true, payload: { messaging: MESSAGING_CAPABILITY } });
        }
        if (op.kind === "read-far-row") {
          return Promise.resolve({ ok: true, payload: { state: "received" } });
        }
        return Promise.resolve({ ok: false, kind: "unreachable", diagnostic: "unexpected op" });
      },
    };

    const far = new FarDaemons({
      selfHost: () => "host-a",
      loadRegistry: () => ({ ok: true, registry: { hosts: [host] } }),
      credentialFiles: NO_CREDENTIAL_FILES,
      hostRegistryPath: testHostRegistryPath,
      remoteDaemons,
      clock: mono.clock,
      capabilityTtlMs: 10_000,
    });

    // FarDaemons capability TTL controlled by MonotonicClock
    expect(await far.capability("vps-b")).toBe("capable");
    expect(capabilityCalls).toBe(1);

    mono.set(10_999);
    expect(await far.capability("vps-b")).toBe("capable");
    expect(capabilityCalls).toBe(1);

    mono.set(11_000);
    expect(await far.capability("vps-b")).toBe("capable");
    expect(capabilityCalls).toBe(2);

    // RemoteDaemonGate recordedAt controlled by wall Clock
    const gate = new RemoteDaemonGate(far, wall.clock);
    const id = messageId("msg-far-1");
    const lookup = await gate.lookup(farSeatName("vps-b", "dev@rig"), id);
    expect(lookup).toEqual({
      kind: "seen",
      record: {
        id,
        recordedAt: parseInstant("2026-07-10T12:00:00.000Z"),
        recordedAtText: "2026-07-10T12:00:00.000Z",
        nonce: null,
        evidence: "far_received",
      },
    });
  });

  it("19. domain/seat-messaging/message-pump.ts: MessagePump uses fake Clock for cancel Instant, pause deadline, and undeliverable Instant", async () => {
    const wall = createFakeWallClock("2026-07-11T06:00:00.000Z");
    const rowsById: Map<MessageId, StoredMessage> = new Map();
    const cancelled: { id: MessageId; reason: string; atIso: Instant; actor?: string | null }[] = [];
    const gateUnavailable: { id: MessageId; nextAttemptAtMs: number; reason?: string }[] = [];
    const undeliverable: { id: MessageId; reason: string; atIso: Instant }[] = [];
    const hooks = { cancelled, gateUnavailable, undeliverable };
    const store = createMemorySeatMessages(rowsById, hooks);

    let gateLookup: GateLookup = { kind: "unavailable", cause: "offline" };
    const gate: SeatGate = {
      version: 1,
      lookup: () => Promise.resolve(gateLookup),
    };
    let seatFate: ReturnType<SeatDirectory["fate"]> = { kind: "live", occupantGeneration: "gen-1" };

    const pump = new MessagePump({
      store,
      ports: {
        gateFor: () => gate,
        hopFor: () => null,
      },
      directory: { fate: () => seatFate },
      held: { status: () => "held" },
      senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: "q-ret" }) },
      clock: wall.clock,
      timing: { pauseRecheckMs: 7_500 },
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });

    // 1) cancel stamps Instant from fake Clock
    const id1 = messageId("msg-cancel-1");
    store.accept({ id: id1, seat: "dev@rig", sender: "cos@rig", body: "hi", messageClass: "content" }, { kind: "unrecorded", reason: "test" });
    expect(pump.cancel(id1, "obsolete", "operator")).toBe(true);
    expect(hooks.cancelled).toEqual([
      { id: id1, reason: "obsolete", atIso: parseInstant("2026-07-11T06:00:00.000Z"), actor: "operator" },
    ]);

    // 2) unavailable gate schedules pauseRecheckMs deadline from fake Clock
    wall.set("2026-07-11T06:01:00.000Z");
    const id2 = messageId("msg-pause-1");
    store.accept({ id: id2, seat: "dev@rig", sender: "cos@rig", body: "hello", messageClass: "content" }, { kind: "unrecorded", reason: "test" });
    await pump.tick();
    expect(hooks.gateUnavailable).toEqual([
      { id: id2, nextAttemptAtMs: Date.parse("2026-07-11T06:01:00.000Z") + 7_500 },
    ]);

    // 3) gone seat records undeliverable with fake Clock Instant
    wall.set("2026-07-11T06:02:00.000Z");
    gateLookup = { kind: "not_seen" };
    seatFate = { kind: "gone", reason: "rig archived" };
    await pump.tick();
    expect(hooks.undeliverable).toEqual([
      { id: id2, reason: "rig archived", atIso: parseInstant("2026-07-11T06:02:00.000Z") },
    ]);
  });

  it("20. domain/seat-messaging/retired-target-receipts.ts: RetiredReceiptJudge evaluates admittedAt retention age against fake Clock", () => {
    const admittedIso = "2026-07-12T00:00:00.000Z";
    const wall = createFakeWallClock(instantOf(new Date(Date.parse(admittedIso) + SEEN_RETENTION_MS - 1_000)));
    const judge = new RetiredReceiptJudge(
      {
        evidenceOf: () => ({ kind: "not_found", unavailable: false, bodyUnconfirmed: false, piLogMissing: false }),
      },
      wall.clock,
    );
    const query: RetiredTargetReceiptQuery = {
      id: messageId("msg-retired-1"),
      seat: "dev@rig",
      nonce: "nonce-1",
      gateFamily: "hook",
      attempted: true,
      writeUncertain: false,
      admittedAt: parseInstant(admittedIso),
    };

    // Inside retention window -> provably absent
    expect(judge.receiptOf(query)).toEqual({ kind: "absent" });

    // At retention boundary (age === SEEN_RETENTION_MS) -> unknown
    wall.advanceMs(1_000);
    expect(judge.receiptOf(query)).toEqual({ kind: "unknown", cause: "insufficient_evidence" });

    // Before admittedAt (negative age) -> unknown
    wall.set("2026-07-11T23:59:59.000Z");
    expect(judge.receiptOf(query)).toEqual({ kind: "unknown", cause: "insufficient_evidence" });
  });

  it("21. domain/seat-messaging/runner-held-escalation.ts: RunnerHeldEscalations gates stage 1 & stage 2 age thresholds with fake Clock", async () => {
    const wall = createFakeWallClock("2026-07-13T00:00:09.999Z");
    const sent: RunnerHeldEscalationNote[] = [];
    const targetRig = rigId("rig-rh");

    const escalations = new RunnerHeldEscalations({
      store: {
        openBySeat: () => [{
          farUnboundCount: 0,
          seat: "dev@rig",
          open: 2,
          headId: "msg-rh-1",
          headAcceptedAt: parseInstant("2026-07-13T00:00:00.000Z"),
          headAcceptedAtText: "2026-07-13T00:00:00.000Z",
          oldestAcceptedAt: parseInstant("2026-07-13T00:00:00.000Z"),
          oldestAcceptedAtText: "2026-07-13T00:00:00.000Z",
          attempts: 1,
          pauseReason: "runner_held",
          lastRefusal: null,
          state: "accepted",
        }],
        openMessageIds: () => [messageId("msg-rh-1"), messageId("msg-rh-2")],
      },
      teller: {
        tell: (note) => {
          sent.push(note);
          return Promise.resolve();
        },
      },
      seatRef: () => ({ rigId: targetRig, logicalId: logicalId("dev") }),
      chiefOfStaff: () => ({ ok: true, nodeId: nodeId("node-cos"), logicalId: logicalId("cos"), session: "cos@rig", basis: "declared_role" }),
      human: "human@kernel",
      firstBoundMs: 10_000,
      secondBoundMs: 30_000,
      clock: wall.clock,
    });

    // 9,999ms < 10,000ms -> no escalation
    await escalations.pass();
    expect(sent).toHaveLength(0);

    // 10,000ms -> stage 1
    wall.advanceMs(1);
    await escalations.pass();
    expect(sent).toHaveLength(1);
    expect(must(sent[0]).stage).toBe(1);
    expect(must(sent[0]).ageMs).toBe(10_000);

    // 29,999ms -> still stage 1, no duplicate
    wall.advanceMs(19_999);
    await escalations.pass();
    expect(sent).toHaveLength(1);

    // 30,000ms -> stage 2
    wall.advanceMs(1);
    await escalations.pass();
    expect(sent).toHaveLength(2);
    expect(must(sent[1]).stage).toBe(2);
    expect(must(sent[1]).ageMs).toBe(30_000);
  });

  it("22. domain/provider/pi/pi-credential-gate.ts: piCredentialEvidenceWith stamps evidence.at and credentialTaint from fake Clock", () => {
    const iso = "2026-07-14T18:30:00.000Z";
    const wall = createFakeWallClock(iso);
    const evidence = piCredentialEvidenceWith({
      agentDir: "/mem/agent",
      cwd: "/mem/work",
      env: {},
      clock: wall.clock,
      statId: () => "absent",
      listDir: (dir) => (dir === "/mem/agent/extensions" ? ["custom.js"] : []),
      readMetadata: () => ({ kind: "absent" }),
    });

    expect(evidence.at).toBe(Date.parse(iso));
    const taint = credentialTaint(evidence);
    expect(taint?.sticky).toContain(iso);
  });

  it("23. domain/code-mode-exec/git-read/{repository-files,object-store}.ts: GitReadBudget.clock triggers git_budget_exceeded past deadlineMs", () => {
    const mono = createFakeMonotonicClock(1_000);
    const files: RepositoryFiles = {
      readGitFile: () => null,
      readGitRange: () => Buffer.alloc(0),
      gitFileSize: () => null,
      gitFileMtime: () => null,
      listGitDir: () => null,
    };
    const inflater: ZlibInflater = {
      inflate: () => ({ kind: "corrupt" }),
      inflatePrefix: () => ({ kind: "corrupt" }),
    };
    const budget: GitReadBudget = {
      maxObjectBytes: 1_024,
      maxDeltaDepth: 10,
      maxBytesRead: 4_096,
      deadlineMs: 1_500,
      clock: mono.clock,
    };
    const store = new ObjectStore(files, "sha1", budget, inflater);

    // At deadline (1500 <= 1500) -> allowed
    mono.set(1_500);
    expect(() => { store.charge(16); }).not.toThrow();

    // Past deadline (1501 > 1500) -> throws GitReadError git_budget_exceeded
    mono.set(1_501);
    let caught: unknown;
    try {
      store.charge(16);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GitReadError);
    if (caught instanceof GitReadError) {
      expect(caught.code).toBe("git_budget_exceeded");
      expect(caught.message).toContain("time budget");
    }
  });

  it("24. domain/steering/health-summary.ts: computeContextHealthSummary computes sample freshness from fake Clock", () => {
    const wall = createFakeWallClock("2026-07-15T12:05:00.000Z");
    const samples = {
      allCurrent: () => [{ usedPercentage: 85, sampledAt: storedTimeOf("2026-07-15T12:00:00.000Z") }],
    };

    // Age = 300s (exactly FRESHNESS_THRESHOLD_S) -> fresh
    const freshSummary = computeContextHealthSummary({ samples, clock: wall.clock });
    expect(freshSummary.byFreshness["fresh"]).toBe(1);
    expect(freshSummary.stale).toBe(0);

    // Age = 301s (> FRESHNESS_THRESHOLD_S) -> stale
    wall.advanceMs(1_000);
    const staleSummary = computeContextHealthSummary({ samples, clock: wall.clock });
    expect(staleSummary.byFreshness["stale"]).toBe(1);
    expect(staleSummary.stale).toBe(1);
  });
});

// ============================================================================
// 2. TypeScript AST census over all 24 .14 domain files (25 files total) + positive controls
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

function scanRawClockViolations(
  fileLabel: string,
  sourceText: string,
  includeSymbolNames?: ReadonlySet<string>,
): { readonly violations: ClockViolation[]; readonly matchedSymbols: ReadonlySet<string> } {
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true);
  const violations: ClockViolation[] = [];
  const matchedSymbols: Set<string> = new Set();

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
      if (isZeroArgFunctionExpr(node.initializer)) {
        record(node, "raw_clock_callback");
      }
    }

    // 4. Duplicate custom clock port signatures (`interface BadClock { now(): Date; }`, `ModelErrorLoopClock`)
    if (ts.isMethodSignature(node) && ts.isIdentifier(node.name) && node.name.text === "now" && node.parameters.length === 0) {
      record(node, "custom_clock_now_port");
    }
    if (
      (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node))
      && node.name.text === "ModelErrorLoopClock"
    ) {
      record(node, "custom_clock_now_port");
    }

    ts.forEachChild(node, visit);
  };

  if (!includeSymbolNames) {
    visit(sf);
  } else {
    for (const stmt of sf.statements) {
      if (
        (ts.isClassDeclaration(stmt)
          || ts.isInterfaceDeclaration(stmt)
          || ts.isTypeAliasDeclaration(stmt)
          || ts.isFunctionDeclaration(stmt))
        && stmt.name
        && includeSymbolNames.has(stmt.name.text)
      ) {
        matchedSymbols.add(stmt.name.text);
        visit(stmt);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && includeSymbolNames.has(decl.name.text)) {
            matchedSymbols.add(decl.name.text);
            visit(decl);
          }
        }
      }
    }
  }

  return { violations, matchedSymbols };
}

const WHOLE_C14_DOMAIN_FILES: readonly string[] = [
  "domain/codex-thread-id.ts",
  "domain/context-packs/seat-recap-store.ts",
  "domain/gateway/slack/channel-recovery.ts",
  "domain/gateway/slack/socket-inbound.ts",
  "domain/host-inotify-watch-service.ts",
  "domain/host-memory-watch-service.ts",
  "domain/host-readiness.ts",
  "domain/event-loop-monitor.ts",
  "domain/model-error-loop-state.ts",
  "domain/process-census.ts",
  "domain/resume-settle.ts",
  "domain/seat-model-error-loop-notice.ts",
  "domain/seat-pending-renewal.ts",
  "domain/worktree-sweep-service.ts",
  "domain/seat-messaging/blocked-seat-notice.ts",
  "domain/seat-messaging/far-daemon.ts",
  "domain/seat-messaging/message-pump.ts",
  "domain/seat-messaging/retired-target-receipts.ts",
  "domain/seat-messaging/runner-held-escalation.ts",
  "domain/provider/pi/pi-credential-gate.ts",
  "domain/code-mode-exec/git-read/repository-files.ts",
  "domain/code-mode-exec/git-read/object-store.ts",
  "domain/steering/health-summary.ts",
];

const SPLIT_SHARED_C14_FILES: readonly { readonly file: string; readonly symbols: readonly string[] }[] = [
  { file: "domain/seat-question-policy.ts", symbols: ["SeatQuestionServiceDeps", "SeatQuestionService"] },
  { file: "domain/permission-drift-observer.ts", symbols: ["ClaudePermissionModeCache"] },
];

describe("C14 TypeScript AST census over all 24 domain units (with positive controls)", () => {
  it("positive control: catches every forbidden raw-clock pattern while allowing Clock / MonotonicClock / 1-arg Date / Date.parse", () => {
    const badSnippet = [
      "export function bad(opts: { now?: () => Date; clock?: () => number }) {",
      "  const f1 = opts.clock ?? Date.now;",
      "  const f2 = Date.now;",
      "  const f3 = () => new Date();",
      "  const t = Date.now();",
      "  return { f1, f2, f3, t };",
      "}",
      "export interface BadClock { now(): Date; }",
    ].join("\n");

    const bad = scanRawClockViolations("synthetic-bad.ts", badSnippet).violations;
    expect(bad.some((v) => v.kind === "raw_clock_callback" && v.snippet.includes("now?: () => Date"))).toBe(true);
    expect(bad.some((v) => v.kind === "raw_clock_callback" && v.snippet.includes("clock?: () => number"))).toBe(true);
    expect(bad.filter((v) => v.kind === "date_now_reference")).toHaveLength(2);
    expect(bad.some((v) => v.kind === "ambient_new_date")).toBe(true);
    expect(bad.some((v) => v.kind === "ambient_date_now_call")).toBe(true);
    expect(bad.some((v) => v.kind === "custom_clock_now_port" && v.snippet.includes("now(): Date"))).toBe(true);

    const goodSnippet = [
      "import type { Clock } from './time-values.js';",
      "import type { MonotonicClock } from './monotonic-clock.js';",
      "export interface GoodPorts { readonly clock: Clock; readonly mono: MonotonicClock; }",
      "export function good(ports: GoodPorts): string {",
      "  const ms = Date.parse(ports.clock.now());",
      "  return new Date(ms + ports.mono.nowMs()).toISOString();",
      "}",
    ].join("\n");

    expect(scanRawClockViolations("synthetic-good.ts", goodSnippet).violations).toEqual([]);
  });

  it("zero ambient Date/Date.now, zero bare Date.now refs, zero raw clock callbacks, and zero custom now() ports across all 23 whole-file C14 domain files", () => {
    const allViolations: ClockViolation[] = [];
    for (const relPath of WHOLE_C14_DOMAIN_FILES) {
      const text = readFileSync(join(SRC_ROOT, relPath), "utf8");
      const { violations } = scanRawClockViolations(relPath, text);
      allViolations.push(...violations);
    }
    expect(allViolations).toEqual([]);
  });

  it("zero raw-clock violations inside the C14 in-scope symbols of the 2 split-shared domain files", () => {
    for (const entry of SPLIT_SHARED_C14_FILES) {
      const text = readFileSync(join(SRC_ROOT, entry.file), "utf8");
      const targetSymbols = new Set(entry.symbols);
      const { violations, matchedSymbols } = scanRawClockViolations(entry.file, text, targetSymbols);
      expect([...matchedSymbols].sort()).toEqual([...entry.symbols].sort());
      expect(violations).toEqual([]);
    }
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

function findMethodCalls(sf: ts.SourceFile, objectName: string, methodName: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === objectName
      && node.expression.name.text === methodName
    ) {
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

describe("C14 top-level AST composition-root wiring verification", () => {
  it("startup.ts wires systemClock or nodeMonotonicClock directly at all 19 C14 construction/call sites", () => {
    const sf = parseSource("startup.ts");

    const objectArgSites: readonly {
      readonly className: string;
      readonly expectedCount: number;
      readonly expectedClock: "systemClock" | "nodeMonotonicClock";
    }[] = [
      { className: "ProcessCensus", expectedCount: 3, expectedClock: "nodeMonotonicClock" },
      { className: "CodexThreadIdResolver", expectedCount: 2, expectedClock: "systemClock" },
      { className: "FarDaemons", expectedCount: 1, expectedClock: "nodeMonotonicClock" },
      { className: "ResumeMetadataRefresher", expectedCount: 1, expectedClock: "systemClock" },
      { className: "WorktreeSweepService", expectedCount: 1, expectedClock: "systemClock" },
      { className: "HostMemoryWatchService", expectedCount: 1, expectedClock: "systemClock" },
      { className: "HostInotifyWatchService", expectedCount: 1, expectedClock: "systemClock" },
      { className: "SeatQuestionService", expectedCount: 1, expectedClock: "systemClock" },
      { className: "MessagePump", expectedCount: 1, expectedClock: "systemClock" },
      { className: "BlockedSeatNotices", expectedCount: 1, expectedClock: "systemClock" },
      { className: "RunnerHeldEscalations", expectedCount: 1, expectedClock: "systemClock" },
      { className: "EventLoopMonitor", expectedCount: 1, expectedClock: "systemClock" },
    ];

    let totalVerifiedSites = 0;

    for (const site of objectArgSites) {
      const calls = findNewCalls(sf, site.className);
      expect(calls, `startup.ts: expected ${String(site.expectedCount)} new ${site.className} site(s)`).toHaveLength(site.expectedCount);
      for (const [idx, call] of calls.entries()) {
        expectObjectArgClock(call, 0, "clock", site.expectedClock, `startup.ts:${site.className}#${String(idx + 1)}`);
        if (
          site.className === "EventLoopMonitor"
          || site.className === "HostMemoryWatchService"
          || site.className === "SeatQuestionService"
          || site.className === "CodexThreadIdResolver"
          || site.className === "ResumeMetadataRefresher"
        ) {
          expectObjectArgClock(call, 0, "monotonicClock", "nodeMonotonicClock", `startup.ts:${site.className}#${String(idx + 1)}.monotonicClock`);
        }
      }
      totalVerifiedSites += calls.length;
    }

    // withFarSeats(..., systemClock) -> 4th argument
    const farSeatCalls = findDirectCalls(sf, "withFarSeats");
    expect(farSeatCalls).toHaveLength(1);
    expect(isIdentifier(must(farSeatCalls[0]).arguments[3], "systemClock")).toBe(true);
    totalVerifiedSites += farSeatCalls.length;

    // new HostReadinessService({ ..., io: { ..., clock: nodeMonotonicClock } })
    const readinessCalls = findNewCalls(sf, "HostReadinessService");
    expect(readinessCalls).toHaveLength(1);
    const readinessArg = must(readinessCalls[0]).arguments?.[0];
    expect(readinessArg !== undefined && ts.isObjectLiteralExpression(readinessArg)).toBe(true);
    if (readinessArg && ts.isObjectLiteralExpression(readinessArg)) {
      const ioExpr = unwrapExpr(getTopLevelObjectProp(readinessArg, "io"));
      expect(ioExpr !== undefined && ts.isObjectLiteralExpression(ioExpr)).toBe(true);
      if (ioExpr && ts.isObjectLiteralExpression(ioExpr)) {
        expect(isIdentifier(getTopLevelObjectProp(ioExpr, "clock"), "nodeMonotonicClock")).toBe(true);
      }
    }
    totalVerifiedSites += readinessCalls.length;

    // new RetiredReceiptJudge(..., systemClock) -> 2nd argument
    const retiredCalls = findNewCalls(sf, "RetiredReceiptJudge");
    expect(retiredCalls).toHaveLength(1);
    expect(isIdentifier(must(retiredCalls[0]).arguments?.[1], "systemClock")).toBe(true);
    totalVerifiedSites += retiredCalls.length;

    // new ClaudePermissionModeCache(..., nodeMonotonicClock) -> 2nd argument
    const cacheCalls = findNewCalls(sf, "ClaudePermissionModeCache");
    expect(cacheCalls).toHaveLength(1);
    expect(isIdentifier(must(cacheCalls[0]).arguments?.[1], "nodeMonotonicClock")).toBe(true);
    totalVerifiedSites += cacheCalls.length;

    expect(totalVerifiedSites).toBe(19);
  });

  it("all 14 coupled adapters and routes wire systemClock, nodeMonotonicClock, or opts.socketTime.clock", () => {
    // 1. adapters/node-slack-socket-time.ts
    {
      const sf = parseSource("adapters/node-slack-socket-time.ts");
      let verified = false;
      for (const stmt of sf.statements) {
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === "nodeSlackSocketTime" && decl.initializer && ts.isObjectLiteralExpression(decl.initializer)) {
            expect(isIdentifier(getTopLevelObjectProp(decl.initializer, "clock"), "systemClock")).toBe(true);
            expect(isIdentifier(getTopLevelObjectProp(decl.initializer, "monotonicClock"), "nodeMonotonicClock")).toBe(true);
            verified = true;
          }
        }
      }
      expect(verified).toBe(true);
    }

    // 2. adapters/node-in-place-restart-io.ts
    {
      const sf = parseSource("adapters/node-in-place-restart-io.ts");
      const calls = findNewCalls(sf, "CodexThreadIdResolver");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 0, "clock", "systemClock", "node-in-place-restart-io.ts:CodexThreadIdResolver");
      expectObjectArgClock(must(calls[0]), 0, "monotonicClock", "nodeMonotonicClock", "node-in-place-restart-io.ts:CodexThreadIdResolver.monotonicClock");
    }

    // 3. adapters/node-permission-drift-fs.ts
    {
      const sf = parseSource("adapters/node-permission-drift-fs.ts");
      const calls = findNewCalls(sf, "ClaudePermissionModeCache");
      expect(calls).toHaveLength(1);
      expect(isIdentifier(must(calls[0]).arguments?.[1], "nodeMonotonicClock")).toBe(true);
    }

    // 4. adapters/pending-renewal-runner.ts
    {
      const sf = parseSource("adapters/pending-renewal-runner.ts");
      const calls = findNewCalls(sf, "PendingRenewalSweep");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 0, "clock", "systemClock", "pending-renewal-runner.ts:PendingRenewalSweep");
    }

    // 5. routes/seat.ts
    {
      const sf = parseSource("routes/seat.ts");
      const calls = findDirectCalls(sf, "requestPendingRenewal");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 1, "clock", "systemClock", "routes/seat.ts:requestPendingRenewal");
    }

    // 6. routes/health-summary.ts
    {
      const sf = parseSource("routes/health-summary.ts");
      const calls = findDirectCalls(sf, "computeContextHealthSummary");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 0, "clock", "systemClock", "routes/health-summary.ts:computeContextHealthSummary");
    }

    // 7. adapters/pi-runner.ts
    {
      const sf = parseSource("adapters/pi-runner.ts");
      const calls = findDirectCalls(sf, "piCredentialEvidence");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 0, "clock", "systemClock", "pi-runner.ts:piCredentialEvidence");
    }

    // 8. adapters/pi-tui-runner.ts
    {
      const sf = parseSource("adapters/pi-tui-runner.ts");
      const calls = findDirectCalls(sf, "piCredentialEvidence");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 0, "clock", "systemClock", "pi-tui-runner.ts:piCredentialEvidence");
    }

    // 9. adapters/confined-repository-files.ts
    {
      const sf = parseSource("adapters/confined-repository-files.ts");
      const openCalls = findMethodCalls(sf, "Repository", "open");
      expect(openCalls).toHaveLength(1);
      expectObjectArgClock(must(openCalls[0]), 1, "clock", "clock", "confined-repository-files.ts:Repository.open");

      let defaultWired = false;
      const visit = (node: ts.Node): void => {
        if (
          ts.isVariableDeclaration(node)
          && ts.isIdentifier(node.name)
          && node.name.text === "clock"
          && node.initializer
          && ts.isBinaryExpression(node.initializer)
          && node.initializer.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
          && isIdentifier(node.initializer.right, "nodeMonotonicClock")
        ) {
          defaultWired = true;
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      expect(defaultWired).toBe(true);
    }

    // 10. seat-recap-store-surface.ts
    {
      const sf = parseSource("seat-recap-store-surface.ts");
      const calls = findDirectCalls(sf, "writeRecap");
      expect(calls).toHaveLength(1);
      const optsArg = must(calls[0]).arguments[1];
      expect(optsArg !== undefined && ts.isObjectLiteralExpression(optsArg)).toBe(true);
      if (optsArg && ts.isObjectLiteralExpression(optsArg)) {
        const clockExpr = unwrapExpr(getTopLevelObjectProp(optsArg, "clock"));
        expect(
          clockExpr !== undefined
          && ts.isBinaryExpression(clockExpr)
          && clockExpr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
          && isIdentifier(clockExpr.right, "systemClock"),
        ).toBe(true);
      }
    }

    // 11. adapters/retired-target-handler.ts
    {
      const sf = parseSource("adapters/retired-target-handler.ts");
      let constructorDefaultWired = false;
      const visit = (node: ts.Node): void => {
        if (ts.isConstructorDeclaration(node)) {
          for (const param of node.parameters) {
            if (ts.isIdentifier(param.name) && param.name.text === "clock" && isIdentifier(param.initializer, "systemClock")) {
              constructorDefaultWired = true;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      expect(constructorDefaultWired).toBe(true);
    }

    // 12. adapters/claude-resume.ts
    {
      const sf = parseSource("adapters/claude-resume.ts");
      const calls = findDirectCalls(sf, "holdResumedPoll");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 2, "clock", "nodeMonotonicClock", "claude-resume.ts:holdResumedPoll");
    }

    // 13. adapters/codex-resume.ts
    {
      const sf = parseSource("adapters/codex-resume.ts");
      const calls = findDirectCalls(sf, "holdResumedPoll");
      expect(calls).toHaveLength(1);
      expectObjectArgClock(must(calls[0]), 2, "clock", "nodeMonotonicClock", "codex-resume.ts:holdResumedPoll");
    }

    // 14. domain/gateway/slack/slack-subsystem.ts
    {
      const sf = parseSource("domain/gateway/slack/slack-subsystem.ts");
      const calls = findNewCalls(sf, "ChannelRecovery");
      expect(calls).toHaveLength(1);
      const arg = must(calls[0]).arguments?.[0];
      expect(arg !== undefined && ts.isObjectLiteralExpression(arg)).toBe(true);
      if (arg && ts.isObjectLiteralExpression(arg)) {
        const clockExpr = unwrapExpr(getTopLevelObjectProp(arg, "clock"));
        expect(
          clockExpr !== undefined
          && ts.isPropertyAccessExpression(clockExpr)
          && clockExpr.name.text === "clock"
          && ts.isPropertyAccessExpression(clockExpr.expression)
          && clockExpr.expression.name.text === "socketTime"
          && isIdentifier(clockExpr.expression.expression, "opts"),
        ).toBe(true);
        const monoExpr = unwrapExpr(getTopLevelObjectProp(arg, "monotonicClock"));
        expect(
          monoExpr !== undefined
          && ts.isPropertyAccessExpression(monoExpr)
          && monoExpr.name.text === "monotonicClock"
          && ts.isPropertyAccessExpression(monoExpr.expression)
          && monoExpr.expression.name.text === "socketTime"
          && isIdentifier(monoExpr.expression.expression, "opts"),
        ).toBe(true);
      }
    }
  });
});

describe("R104 F2 wall-vs-monotonic divergence proofs for mixed wall/elapsed services", () => {
  const formatLocalPsLstart = (ms: number): string => {
    const d = new Date(ms);
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${must(days[d.getDay()])} ${must(months[d.getMonth()])} ${String(d.getDate()).padStart(2, " ")} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${String(d.getFullYear())}`;
  };

  it("HostMemoryWatchService.waitForExitGrace ignores +60m wall-clock jump and honors monotonic grace deadline", async () => {
    const baseMs = Date.parse("2026-07-05T14:00:00.000Z");
    const startedOld = formatLocalPsLstart(baseMs - 30 * 60_000);
    const psRaw = [
      "PID PPID UID RSS UCOMM STARTED",
      `9301 1 501 102400 swift-build ${startedOld}`,
    ].join("\n");

    // Case A: wall jumps +60m during grace sleep while monotonic advances 1s of 5s grace;
    // process exits on second probe -> must NOT escalate prematurely to SIGKILL.
    const wallA = createFakeWallClock("2026-07-05T14:00:00.000Z");
    const monoA = createFakeMonotonicClock(10_000);
    const signalsA: { pid: number; signal: string }[] = [];
    let probesA = 0;
    let alertStateA: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    const svcA = new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => memoryWatchResult(() => Promise.resolve(psRaw)),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map([[9301, "/usr/bin/swift-build"]])),
      },
      memoryReader: {
        read: () => Promise.resolve({
          ok: true,
          platform: "darwin",
          source: "fake",
          swapConfigured: true,
          swapTotalBytes: 10_000,
          swapUsedBytes: 1_000,
          swapFreeBytes: 9_000,
          swapUsedPct: 10,
          memTotalBytes: 100_000,
          memAvailableBytes: 80_000,
          freePct: 80,
          memoryPressureLevel: null,
          memoryPressureFreePct: null,
          linuxPsi: null,
        }),
      },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      },
      watchLog: { append: () => Promise.resolve() },
      alertLedger: { read: () => alertStateA, write: (next) => { alertStateA = next; } },
      alertSink: { file: () => Promise.resolve() },
      defer: () => ({ cancel: () => undefined }),
      scheduleInterval: () => ({ cancel: () => undefined }),
      clock: wallA.clock,
      monotonicClock: monoA.clock,
      log: () => undefined,
      signaler: {
        reverifyAndSignal: (target, signal) => {
          signalsA.push({ pid: target.pid, signal });
          return Promise.resolve({ pid: target.pid, signal, result: "signaled" });
        },
        isStillSameProcess: () => {
          probesA += 1;
          return Promise.resolve(probesA >= 3 ? "exited" : "alive_same");
        },
      },
      killEnabled: true,
      currentUid: 501,
      daemonPid: 99999,
      killGraceMs: 5_000,
      killPollIntervalMs: 1_000,
      sleep: () => {
        wallA.advanceMs(60 * 60_000);
        monoA.advanceMs(1_000);
        return Promise.resolve();
      },
    });
    await svcA.runOnce("hourly");
    expect(probesA).toBe(3);
    expect(signalsA).toEqual([{ pid: 9301, signal: "SIGTERM" }]);

    // Case B: wall stays frozen while monotonic crosses the 5s grace window -> must escalate to SIGKILL.
    const wallB = createFakeWallClock("2026-07-05T14:00:00.000Z");
    const monoB = createFakeMonotonicClock(20_000);
    const signalsB: { pid: number; signal: string }[] = [];
    let sleepsB = 0;
    let alertStateB: HostMemoryAlertState = EMPTY_HOST_MEMORY_ALERT_STATE;
    const svcB = new HostMemoryWatchService({
      hostname: "stu",
      platform: "darwin",
      processTable: {
        ...UNAVAILABLE_PROCESS_TABLE,
        listMemoryWatch: () => memoryWatchResult(() => Promise.resolve(psRaw)),
        homeOf: () => Promise.resolve(undefined),
        codexEnvironmentOf: () => Promise.resolve(undefined),
        executablePathsOf: () => Promise.resolve(new Map([[9301, "/usr/bin/swift-build"]])),
      },
      memoryReader: {
        read: () => Promise.resolve({
          ok: true,
          platform: "darwin",
          source: "fake",
          swapConfigured: true,
          swapTotalBytes: 10_000,
          swapUsedBytes: 1_000,
          swapFreeBytes: 9_000,
          swapUsedPct: 10,
          memTotalBytes: 100_000,
          memAvailableBytes: 80_000,
          freePct: 80,
          memoryPressureLevel: null,
          memoryPressureFreePct: null,
          linuxPsi: null,
        }),
      },
      memoryHeldReader: { readForPids: () => Promise.resolve(new Map()) },
      processCwds: () => Promise.resolve({ ok: true, cwds: [], processes: [] }),
      ownerLookup: {
        snapshot: () => Promise.resolve({ seats: [], worktrees: [], repoRoots: [] }),
        chiefOfStaff: () => ({ ok: false, reason: "no_rig" }),
      },
      watchLog: { append: () => Promise.resolve() },
      alertLedger: { read: () => alertStateB, write: (next) => { alertStateB = next; } },
      alertSink: { file: () => Promise.resolve() },
      defer: () => ({ cancel: () => undefined }),
      scheduleInterval: () => ({ cancel: () => undefined }),
      clock: wallB.clock,
      monotonicClock: monoB.clock,
      log: () => undefined,
      signaler: {
        reverifyAndSignal: (target, signal) => {
          signalsB.push({ pid: target.pid, signal });
          return Promise.resolve({ pid: target.pid, signal, result: "signaled" });
        },
        isStillSameProcess: () => Promise.resolve("alive_same"),
      },
      killEnabled: true,
      currentUid: 501,
      daemonPid: 99999,
      killGraceMs: 5_000,
      killPollIntervalMs: 2_500,
      sleep: (ms) => {
        sleepsB += 1;
        if (sleepsB > 5) throw new Error("waitForExitGrace ignored monotonic progress while wall clock was frozen");
        monoB.advanceMs(ms);
        return Promise.resolve();
      },
    });
    await svcB.runOnce("hourly");
    expect(sleepsB).toBe(2);
    expect(signalsB).toEqual([
      { pid: 9301, signal: "SIGTERM" },
      { pid: 9301, signal: "SIGKILL" },
    ]);
  });

  it("ChannelRecovery.scan ignores +60s wall-clock jump and bounds its 15s scan budget with MonotonicClock", async () => {
    const fsops = createMemoryStateFs();
    const router = createNoopInboundRouter(fsops);
    const store = new ChannelCoverageStore("/mem/coverage-mono.json", fsops);
    const wall = createFakeWallClock("2026-07-03T08:00:00.000Z");
    const mono = createFakeMonotonicClock(10_000);
    const initMs = Date.parse("2026-07-03T08:00:00.000Z");
    const msg1Ts = slackTimestamp(BigInt(initMs + 10_000) * 1000n);
    const msg2Ts = slackTimestamp(BigInt(initMs + 5_000) * 1000n);
    let pageCalls = 0;

    const transport: SlackTransport = {
      webhook: () => Promise.resolve({ ok: true, status: 200, errorBody: "" }),
      webApi: () => {
        pageCalls += 1;
        if (pageCalls === 1) {
          // Jump wall clock +60s (> 15s scan budget) while monotonic advances only 100ms
          wall.advanceMs(60_000);
          mono.advanceMs(100);
          return Promise.resolve({
            ok: true,
            status: 200,
            json: { ok: true, messages: [{ type: "message", ts: msg1Ts, text: "p1" }], has_more: true },
            grantedScopes: [],
          });
        }
        mono.advanceMs(100);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: { ok: true, messages: [{ type: "message", ts: msg2Ts, text: "p2" }], has_more: false },
          grantedScopes: [],
        });
      },
      privateFile: () => Promise.resolve({ kind: "http", status: 404 }),
      upload: () => Promise.resolve({ ok: true, status: 200 }),
    };

    const recovery = new ChannelRecovery({
      channel: "C123",
      token: "xoxb-test",
      stateDir: "/mem",
      router,
      transport,
      store,
      clock: wall.clock,
      monotonicClock: mono.clock,
    });
    recovery.initialize();
    wall.set("2026-07-03T08:00:30.000Z");
    await recovery.run();
    expect(pageCalls).toBe(2);
    expect(recovery.status().state).toBe("scanned");

    // Case B: wall stays frozen while monotonic crosses the 15s scan budget -> must halt with pass-budget
    const fsopsB = createMemoryStateFs();
    const storeB = new ChannelCoverageStore("/mem/coverage-mono-b.json", fsopsB);
    const wallB = createFakeWallClock("2026-07-03T08:00:00.000Z");
    const monoB = createFakeMonotonicClock(10_000);
    let pageCallsB = 0;
    const transportB: SlackTransport = {
      webhook: () => Promise.resolve({ ok: true, status: 200, errorBody: "" }),
      webApi: () => {
        pageCallsB += 1;
        monoB.advanceMs(16_000);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: { ok: true, messages: [{ type: "message", ts: msg1Ts, text: "p1" }], has_more: true },
          grantedScopes: [],
        });
      },
      privateFile: () => Promise.resolve({ kind: "http", status: 404 }),
      upload: () => Promise.resolve({ ok: true, status: 200 }),
    };
    const recoveryB = new ChannelRecovery({
      channel: "C123",
      token: "xoxb-test",
      stateDir: "/mem",
      router: createNoopInboundRouter(fsopsB),
      transport: transportB,
      store: storeB,
      clock: wallB.clock,
      monotonicClock: monoB.clock,
    });
    recoveryB.initialize();
    wallB.set("2026-07-03T08:00:30.000Z");
    await recoveryB.run();
    expect(pageCallsB).toBe(1);
    expect(recoveryB.status().state).toBe("incomplete");
    expect(recoveryB.status().reason).toBe("pass-budget");
  });

  it("startSocketInbound ping and echo timeouts ignore +10m wall-clock jump and trigger on MonotonicClock", async () => {
    const fsops = createMemoryStateFs();
    const router = createNoopInboundRouter(fsops);
    const wall = createFakeWallClock("2026-07-04T09:00:00.000Z");
    const mono = createFakeMonotonicClock(10_000);

    let openCalls = 0;
    const sockets: WsLike[] = [];
    let resolveFirst: ((ws: WsLike) => void) | undefined;
    const firstOpened: Promise<WsLike> = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    let pingListener: ((ping: ServerPing) => void) | undefined;
    let livenessTick: (() => void) | undefined;
    const noopTimer: SocketInboundTimer = { cancel: () => undefined, unref: () => undefined };

    const time: SocketInboundTimePort = {
      clock: wall.clock,
      monotonicClock: mono.clock,
      defer: () => noopTimer,
      repeat: (run, ms) => {
        if (ms === 5_000) livenessTick = run;
        return noopTimer;
      },
    };
    const transport: SlackTransport = {
      webhook: () => Promise.resolve({ ok: true, status: 200, errorBody: "" }),
      webApi: () => Promise.resolve({ ok: true, status: 200, json: { ok: true, url: "wss://fake.slack.test/link" }, grantedScopes: [] }),
      privateFile: () => Promise.resolve({ kind: "http", status: 404 }),
      upload: () => Promise.resolve({ ok: true, status: 200 }),
    };

    const handle = startSocketInbound("xapp-test", router, {
      transport,
      time,
      serverPingTimeoutMs: 30_000,
      echoTimeoutMs: 60_000,
      socket: {
        open(): WsLike {
          openCalls += 1;
          const ws: WsLike = {
            send: () => undefined,
            close: () => undefined,
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
          };
          sockets.push(ws);
          if (openCalls === 1) resolveFirst?.(ws);
          return ws;
        },
        onServerPing: (fn) => {
          pingListener = fn;
          return () => { pingListener = undefined; };
        },
      },
    });

    const ws1 = await firstOpened;
    ws1.onopen?.();
    pingListener?.({ kind: "unattributed" });
    // Arm echo tracking by echoing one post, then register two un-echoed posts
    handle.expectEcho("1700000000.000001");
    ws1.onmessage?.({ data: JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { event: { type: "message", ts: "1700000000.000001" } } }) });
    handle.expectEcho("1700000000.000002");
    handle.expectEcho("1700000000.000003");

    // Wall jumps +10 min while monotonic advances only 1s -> must NOT trigger no-server-pings or events-missing
    wall.advanceMs(10 * 60_000);
    mono.advanceMs(1_000);
    must(livenessTick)();
    expect(openCalls).toBe(1);
    expect(handle.status().delivery).toBe("delivering");

    // Wall frozen while monotonic exceeds serverPingTimeoutMs (30s) -> triggers no-server-pings replacement
    mono.advanceMs(35_000);
    must(livenessTick)();
    await Promise.resolve();
    expect(handle.status().delivery).toBe("no-server-pings");
    expect(handle.status().lastAutoReconnect?.reason).toBe("no-server-pings");
    handle.stop();
    await handle.done;
  });

  it("SeatQuestionService.hold ignores +5m wall-clock jump and bounds poll chunk with MonotonicClock", async () => {
    const wall = createFakeWallClock("2026-07-01T10:00:00.000Z");
    const mono = createFakeMonotonicClock(5_000);
    const rows: Map<string, SeatQuestionRow> = new Map();
    const store: SeatQuestionRepository = {
      get: (id) => rows.get(id) ?? null,
      insert: (input) => {
        if (rows.has(input.id)) return false;
        rows.set(input.id, {
          id: input.id,
          rigId: input.rigId,
          nodeId: input.nodeId,
          sessionName: input.sessionName,
          generation: input.generation,
          state: input.state,
          toolInput: input.toolInput,
          answers: null,
          askedAt: storedTimeOf(input.askedAt),
          dueAt: input.dueAt ? storedTimeOf(input.dueAt) : null,
          settledAt: null,
          loggedAt: null,
          notedAt: null,
          note: input.note,
        });
        return true;
      },
      settle: () => false,
      claimAutoAnswer: () => false,
      settleFromActivity: () => 0,
      asksFromCode: () => false,
      openUnanswered: () => [...rows.values()],
      markLogged: () => false,
      markNoted: () => false,
      autoAnsweredSince: () => [],
      rigWaitMinutes: () => 10,
    };

    const targetNode = nodeId("node-q-mono");
    const targetRig = rigId("rig-q-mono");
    const targetSession = sessionName("dev@rig-q-mono");
    let sleeps = 0;
    const service = new SeatQuestionService({
      store,
      clock: wall.clock,
      monotonicClock: mono.clock,
      sleep: () => {
        sleeps += 1;
        if (sleeps === 1) {
          // Jump wall +5m (still 5m before dueAt, but > 60s chunkMs) while monotonic advances only 1s
          wall.advanceMs(5 * 60_000);
          mono.advanceMs(1_000);
        } else {
          // Wall frozen while monotonic crosses 60s chunkMs
          mono.advanceMs(60_000);
        }
        return Promise.resolve();
      },
      resolveSeat: () => ({ rigId: targetRig, nodeId: targetNode, sessionName: targetSession, runtime: "claude-code" }),
      stillAsking: () => true,
      recordAsking: () => undefined,
      emit: () => undefined,
      tell: () => Promise.resolve(),
      howToOverride: () => "reply in thread",
      chunkMs: 60_000,
    });

    const reply = await service.wait({
      requestId: "req-mono-chunk",
      sessionName: targetSession,
      nodeId: targetNode,
      generation: "gen-1",
      toolInput: { questions: [{ question: "Proceed?", options: [{ label: "Yes (Recommended)" }, { label: "No" }] }] },
      askedAtMs: Date.parse("2026-07-01T10:00:00.000Z"),
    });
    expect(reply).toEqual({ action: "wait" });
    expect(sleeps).toBe(2);
  });
});
