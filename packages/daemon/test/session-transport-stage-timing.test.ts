import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { createDaemon } from "../src/startup.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// workspaces-xuy: test runs turn the plugin auto-fetch off (OPENRIG_NO_PLUGIN_FETCH=1), so startup asks for nothing; any
// request it makes is unexpected, and is recorded and refused here.
async function createTestDaemon(
  options: Parameters<typeof createDaemon>[0],
): Promise<Awaited<ReturnType<typeof createDaemon>>> {
  const originalFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];
  globalThis.fetch = (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetchedUrls.push(url);
    return Promise.reject(new Error(`unexpected startup fetch: ${url}`));
  };
  try {
    const daemon = await createDaemon(options);
    expect(fetchedUrls).toEqual([]);
    return daemon;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

interface StageRecord {
  site: string;
  durationMs: number;
  outcome: "ok" | "failed";
}

class RecordingStageTimer {
  readonly records: StageRecord[] = [];

  async runStage<T>(
    site: string,
    fn: () => Promise<T>,
    classify?: (value: T) => "ok" | "failed",
  ): Promise<T> {
    const started = performance.now();
    try {
      const value = await fn();
      this.records.push({
        site,
        durationMs: Math.max(0, performance.now() - started),
        outcome: classify?.(value) ?? "ok",
      });
      return value;
    } catch (error) {
      this.records.push({ site, durationMs: Math.max(0, performance.now() - started), outcome: "failed" });
      throw error;
    }
  }
}

function mockTmux(overrides?: Partial<{
  sendMessage: (target: string, text: string) => Promise<TmuxResult>;
  sendText: (target: string, text: string) => Promise<TmuxResult>;
  submitInput: (target: string) => Promise<TmuxResult>;
  sendKeys: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent: (target: string, lines?: number) => Promise<string | null>;
}>): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    hasSession: () => Promise.resolve(true),
    probeSession: () => Promise.resolve({ state: "present" as const }),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: overrides?.sendText ?? (() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: overrides?.sendKeys ?? (() => Promise.resolve({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? (() => Promise.resolve("idle\n❯ ")),
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: () => Promise.resolve({ ok: true as const }),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    startPipePane: () => Promise.resolve({ ok: true as const }),
    stopPipePane: () => Promise.resolve({ ok: true as const }),
    getPanePid: () => Promise.resolve(null),
    getPaneCommand: () => Promise.resolve(null),
  });
}

describe("SessionTransport stage timing", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const rig = rigRepo.createRig("timing-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@timing-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@timing-rig" });
  });

  afterEach(() => db.close());

  function transport(tmux: TmuxAdapter, timer: RecordingStageTimer): SessionTransport {
    return new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),

      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: tmux,
      sleep: async () => { await Promise.resolve(); },
      slowOpRecorder: timer,
    });
  }

  it("records the four real verify-path stages in source order with durations", async () => {
    const timer = new RecordingStageTimer();
    let captures = 0;
    const result = await transport(mockTmux({
      capturePaneContent: () => Promise.resolve((++captures === 1 ? "before\n❯ " : "before\nhello\n❯ ")),
    }), timer).send("dev-impl@timing-rig", "hello", { verify: true });

    expect(result.ok).toBe(true);
    expect(timer.records.map((r) => r.site)).toEqual([
      "session_transport.pre_capture",
      "session_transport.send_text",
      "session_transport.submit",
      "session_transport.post_capture",
    ]);
    expect(timer.records.every((r) => Number.isFinite(r.durationMs) && r.durationMs >= 0)).toBe(true);
    expect(timer.records.every((r) => r.outcome === "ok")).toBe(true);
  });

  it("attributes a transport timeout/failure to its exact stage without adding a new timeout", async () => {
    const timer = new RecordingStageTimer();
    const result = await transport(mockTmux({
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: () => Promise.resolve({ ok: false, code: "timeout", message: "tmux send timed out" }),
    }), timer).send("dev-impl@timing-rig", "hello", { verify: true });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("send_failed");
    expect(timer.records).toEqual([
      expect.objectContaining({ site: "session_transport.pre_capture", outcome: "ok" }),
      expect.objectContaining({ site: "session_transport.send_text", outcome: "failed" }),
    ]);
  });

  it("wires the recorder through createDaemon into the production SessionTransport", async () => {
    const timer = new RecordingStageTimer();
    const oldNoKernel = process.env["OPENRIG_NO_KERNEL"];
    process.env["OPENRIG_NO_KERNEL"] = "1";
    const pane = "%42";
    const daemon = await createTestDaemon(stubOf<NonNullable<Parameters<typeof createTestDaemon>[0]>>({
      dbPath: ":memory:",
      tmuxExec: (command: string) => {
        if (command.includes("capture-pane")) return Promise.resolve("idle\n❯ ");
        if (command.includes("list-panes")) return Promise.resolve(`${pane}|0|/fixture|80|24|1`);
        return Promise.resolve("");
      },
      slowOpRecorder: timer,
    }));
    try {
      const composedRig = daemon.deps.rigRepo.createRig("composed-timing-rig");
      const node = daemon.deps.rigRepo.addNode(composedRig.id, mintLogicalId("dev.impl"), {
        role: "worker",
        runtime: "claude-code",
      });
      const session = daemon.deps.sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@composed-timing-rig"));
      forceSessionStatus(daemon.deps.sessionRegistry, session.id, "running");
      seedSeatBinding(daemon.deps.sessionRegistry, node.id, { tmuxSession: "dev-impl@composed-timing-rig", tmuxPane: pane });

      const result = await must(daemon.deps.sessionTransport).send(
        "dev-impl@composed-timing-rig",
        "hello",
        { verify: true },
      );
      expect(result.ok, JSON.stringify({ reason: result.reason, error: result.error }).slice(0, 1000)).toBe(true);
      expect(timer.records.map((record) => record.site)).toEqual([
        "session_transport.pre_capture",
        "session_transport.send_text",
        "session_transport.submit",
        "session_transport.post_capture",
      ]);
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
      if (oldNoKernel === undefined) delete process.env["OPENRIG_NO_KERNEL"];
      else process.env["OPENRIG_NO_KERNEL"] = oldNoKernel;
    }
  }, 10_000);
});
