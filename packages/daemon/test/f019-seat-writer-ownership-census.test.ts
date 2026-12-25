import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { c5WallClock } from "./helpers/c5-real-clocks.js";
// workspaces-pocg.10.10 (Hex T3 F019-C3): global ownership census sealing SeatWriter as the
// sole domain-facing binding, supersede, startup-status, and detach writer.
//
// Threat line:
//   in scope: a binding, supersede, or startup-status write (or direct sessionRecords/sessionRegistry
//             detach/transition write) in packages/daemon/src/domain/** that bypasses SeatWriter;
//   out of scope: test fixtures and adapters writing through their own port implementation.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { rebindAndVerifyPaneIdentity } from "../src/domain/seat-attention-reconciler.js";
import { StartupOrchestrator, type StartupInput } from "../src/domain/startup-orchestrator.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";
import { seatId } from "../src/domain/seat/seat.js";
import type { SeatWriter } from "../src/domain/seat/seat-writer.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import type { LatestSeatSessionSnapshot } from "../src/domain/seat-startup-facts.js";
import type { ContextUsageStore } from "../src/domain/context-usage-store.js";
import type { RigEventLog } from "../src/domain/rig-event-log.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteRigTeardownStorage } from "../src/adapters/sqlite-rig-teardown.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 8.6 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(8_600) });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, "../src");
const DOMAIN_DIR = path.join(SRC_DIR, "domain");

const FORBIDDEN_CALL_METHODS = new Set([
  "bind",
  "clearBinding",
  "supersedeLiveSessions",
  "unretiredSessionIdsOf",
  "transitionStartup",
  "markDetached",
  "markSuperseded",
  "transition",
  "updateBinding",
]);

const FORBIDDEN_PORT_MEMBERS = new Set([
  "bind",
  "clearBinding",
  "supersedeLiveSessions",
  "unretiredSessionIdsOf",
  "updateBinding",
]);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out.sort();
}

/** True when a `.bind(...)` expression is `Function.prototype.bind` (binding a method/function reference). */
function isFunctionPrototypeBind(expr: ts.PropertyAccessExpression, sf: ts.SourceFile): boolean {
  const receiver = expr.expression;
  // e.g. `tmux.probeSession.bind(tmux)`, `this.fs.listFiles.bind(this.fs)`, `fn.bind(adapter)`
  // A session-store receiver is a variable/property named *sessionRecords*, *sessionRegistry*, *sessions*, *records*, etc.
  // Function.prototype.bind is called either on a chained member (`a.b.bind(a)`) whose leaf is not a session store,
  // or on a plain identifier (`fn.bind(adapter)`) whose name is not a session store.
  const receiverText = receiver.getText(sf);
  if (/(?:sessionRecords|sessionRegistry|SessionRecords|SessionRegistry)\b/.test(receiverText)) return false;
  if (ts.isPropertyAccessExpression(receiver)) return true;
  if (ts.isIdentifier(receiver) && !/(?:session|records|registry)/i.test(receiver.text)) return true;
  return false;
}

/** True when the receiver expression refers to SeatWriter (the lawful owner of clearBinding/bindTo/markStartup/etc.). */
function isSeatWriterReceiver(receiver: ts.Expression, sf: ts.SourceFile): boolean {
  const text = receiver.getText(sf);
  return /(?:^|\.)seatWriter$/.test(text) || /^writer$/.test(text);
}

/** True when the receiver is an unrelated domain FSM/state object calling `.transition(` (not SessionRecords / SessionRegistry). */
function isSessionStoreReceiver(receiver: ts.Expression, sf: ts.SourceFile): boolean {
  const text = receiver.getText(sf);
  return /(?:sessionRecords|sessionRegistry|SessionRecords|SessionRegistry|sessions)\b/.test(text);
}

export function scanForbiddenSessionWrites(rel: string, sourceText: string): string[] {
  const sf = ts.createSourceFile(rel, sourceText, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (FORBIDDEN_CALL_METHODS.has(method)) {
        const receiver = node.expression.expression;
        const flagged =
          method === "bind"
            ? !isFunctionPrototypeBind(node.expression, sf)
            : method === "clearBinding"
              ? !isSeatWriterReceiver(receiver, sf)
              : method === "transition"
                ? isSessionStoreReceiver(receiver, sf)
                : true; // supersedeLiveSessions, unretiredSessionIdsOf, transitionStartup, markDetached, markSuperseded, updateBinding
        if (flagged) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push(`${rel}:${String(line)}:${method}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

export function scanDeclaredPortMembers(rel: string, sourceText: string, typeNames: ReadonlySet<string>): string[] {
  const sf = ts.createSourceFile(rel, sourceText, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];

  const checkMember = (owner: string, member: ts.Node): void => {
    if (
      (ts.isMethodSignature(member) || ts.isMethodDeclaration(member) || ts.isPropertySignature(member) || ts.isPropertyDeclaration(member))
      && ts.isIdentifier(member.name)
      && FORBIDDEN_PORT_MEMBERS.has(member.name.text)
    ) {
      const line = sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1;
      hits.push(`${rel}:${String(line)}:${owner}.${member.name.text}`);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && typeNames.has(node.name.text)) {
      for (const member of node.members) checkMember(node.name.text, member);
    } else if (ts.isClassDeclaration(node) && node.name && typeNames.has(node.name.text)) {
      for (const member of node.members) checkMember(node.name.text, member);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return hits;
}

describe("F019 SeatWriter ownership census (workspaces-pocg.10.10)", () => {
  it("F019 census: zero domain files outside domain/seat/ call direct session binding/supersede/startup/detach writers, and SessionRecords/SessionRegistry drop raw binding/supersede methods", () => {
    const allDomainFiles = walkTsFiles(DOMAIN_DIR);
    expect(allDomainFiles.length).toBeGreaterThanOrEqual(700);

    const callViolations: string[] = [];
    for (const filePath of allDomainFiles) {
      const rel = path.relative(SRC_DIR, filePath).split(path.sep).join("/");
      if (rel.startsWith("domain/seat/") || rel === "domain/session-registry.ts") continue;
      const src = fs.readFileSync(filePath, "utf8");
      callViolations.push(...scanForbiddenSessionWrites(rel, src));
    }

    const sessionRecordsRel = "domain/session-records.ts";
    const sessionRecordsSrc = fs.readFileSync(path.join(SRC_DIR, sessionRecordsRel), "utf8");
    const sessionRegistryRel = "domain/session-registry.ts";
    const sessionRegistrySrc = fs.readFileSync(path.join(SRC_DIR, sessionRegistryRel), "utf8");

    const portViolations = [
      ...scanDeclaredPortMembers(sessionRecordsRel, sessionRecordsSrc, new Set(["SessionRecords"])),
      ...scanDeclaredPortMembers(sessionRegistryRel, sessionRegistrySrc, new Set(["SessionRegistry"])),
    ];

    console.log(
      `[F019] scanned ${String(allDomainFiles.length)} domain files; call violations=${String(callViolations.length)}; port/facade violations=${String(portViolations.length)}`,
    );

    expect(callViolations).toEqual([]);
    expect(portViolations).toEqual([]);
  });

  it("positive controls: synthetic domain snippets calling each forbidden method are caught", () => {
    const synthetic = `
      function bad(sessionRecords: any, sessionRegistry: any) {
        sessionRecords.bind(id, {});
        sessionRecords.clearBinding(id);
        sessionRecords.supersedeLiveSessions(id);
        sessionRecords.unretiredSessionIdsOf(id);
        sessionRecords.transitionStartup(sid, "ready");
        sessionRecords.markDetached(sid);
        sessionRecords.markSuperseded(sid);
        sessionRecords.transition(sid, "exited");
        sessionRegistry.updateBinding(id, {});
      }
    `;
    const hits = scanForbiddenSessionWrites("domain/synthetic.ts", synthetic);
    expect(hits.map((h) => h.split(":").pop())).toEqual([
      "bind",
      "clearBinding",
      "supersedeLiveSessions",
      "unretiredSessionIdsOf",
      "transitionStartup",
      "markDetached",
      "markSuperseded",
      "transition",
      "updateBinding",
    ]);

    const badPort = `
      export interface SessionRecords {
        bind(a: string): void;
        clearBinding(a: string): void;
        supersedeLiveSessions(a: string): string[];
        unretiredSessionIdsOf(a: string): string[];
      }
      export class SessionRegistry {
        supersedeLiveSessions(a: string): string[] { return []; }
        clearBinding(a: string): void {}
        updateBinding(a: string): void {}
      }
    `;
    expect(scanDeclaredPortMembers("domain/synthetic-port.ts", badPort, new Set(["SessionRecords", "SessionRegistry"]))).toHaveLength(7);
  });

  it("negative controls: Function.prototype.bind and seatWriter.bindTo/clearBinding/markStartup are accepted", () => {
    const lawful = `
      function good(tmux: any, fn: Function, seatWriter: any, fsm: any) {
        const p = tmux.probeSession.bind(tmux);
        const f = fn.bind(tmux);
        seatWriter.bindTo(seat, { tmuxSession: "a@b", tmuxWindow: null, tmuxPane: "%1" });
        seatWriter.clearBinding(seat);
        seatWriter.markStartup(seat, "ready");
        fsm.transition("running");
        return [p, f];
      }
    `;
    expect(scanForbiddenSessionWrites("domain/lawful.ts", lawful)).toEqual([]);
  });

  it("domain fake pins: rebindAndVerifyPaneIdentity routes tmux and hc rebinds through SeatWriter.bindTo", async () => {
    for (const attachmentType of ["tmux", "hc"] as const) {
      const bindTo = vi.fn<SeatWriter["bindTo"]>(() => ({ kind: "done" }));
      const recordIdentityVerdict = vi.fn<SeatWriter["recordIdentityVerdict"]>(() => ({ kind: "done" }));
      const seat = seatId(mintRigId("rig-1"), mintLogicalId("dev.impl"));
      const node = mintNodeId("node-1");
      const name = mintSessionName("dev-impl@rig-1");

      const res = await rebindAndVerifyPaneIdentity({ clock: c1SystemClock,
        rotationStore: { storedRotation: () => null },
        sessionRecords: stubOf<SessionRecords>({
          bindingOf: () => ({
            id: "b-1",
            nodeId: node,
            attachmentType,
            tmuxSession: name,
            tmuxWindow: attachmentType === "tmux" ? "0" : null,
            tmuxPane: attachmentType === "tmux" ? "%0" : null,
            terminalAddress: attachmentType === "hc" ? "t0" : null,
            externalSessionName: null,
            updatedAt: timeTextOf("2026-01-01T00:00:00Z"),
          }),
        }),
        seatWriter: stubOf<SeatWriter>({ bindTo, recordIdentityVerdict }),
        tmux: {
          listPanes: () => Promise.resolve([{
            id: attachmentType === "hc" ? "t9" : "%9",
            index: 0,
            cwd: "/tmp",
            width: 80,
            height: 24,
            active: true,
          }]),
          getPanePid: () => Promise.resolve(4242),
          getPaneCommand: () => Promise.resolve("claude"),
        },
        seat,
        nodeId: node,
        sessionName: name,
        runtime: "claude-code",
        listProcesses: () => Promise.resolve([{ pid: 4242, ppid: 1, command: "claude" }]),
      });

      expect(res.ok).toBe(true);
      expect(bindTo).toHaveBeenCalledWith(
        seat,
        attachmentType === "hc"
          ? { tmuxSession: name, tmuxWindow: null, tmuxPane: null, terminalAddress: "t9" }
          : { tmuxSession: name, tmuxWindow: "0", tmuxPane: "%9" },
      );
      expect(recordIdentityVerdict).toHaveBeenCalledOnce();
    }
  });

  it("domain fake pins: ContextMonitor routes ready and attention_required transitions through SeatWriter.markStartup", async () => {
    const markStartup = vi.fn<SeatWriter["markStartup"]>(() => ({ kind: "done" }));
    const seat = seatId(mintRigId("rig-cm"), mintLogicalId("dev.impl"));
    const candidate: LatestSeatSessionSnapshot = {
      nodeId: mintNodeId("node-cm"),
      rigId: seat.rig,
      logicalId: seat.logicalId,
      sessionId: "sess-cm",
      sessionName: mintSessionName("dev-impl@rig-cm"),
      runtime: "claude-code",
      resumeToken: null,
      cwd: "/tmp",
      startupStatus: "failed",
      status: "running",
      rigArchived: false,
      startupCompletedAt: null,
      bindingId: "b-cm",
      bindingAttachmentType: "tmux",
      bindingSession: "dev-impl@rig-cm",
      bindingPane: "%1",
      bindingWindow: "0",
      bindingUpdatedAt: null,
      generationUuid: null,
      startupEventSeq: null,
    };

    const emptyUsage = {
      availability: "unknown" as const,
      reason: "no_data" as const,
      source: null,
      usedPercentage: null,
      remainingPercentage: null,
      contextWindowSize: null,
      totalInputTokens: null,
      totalOutputTokens: null,
      currentUsage: null,
      transcriptPath: null,
      sessionId: null,
      sessionName: null,
      sampledAt: null,
      fresh: false,
    };

    const monitorReady = new ContextMonitor(
      { runImmediateTransaction: (fn) => { fn(); } },
      stubOf<ContextUsageStore>({ readAndNormalize: () => emptyUsage }),
      stubOf<SeatWriter>({ markStartup }),
      stubOf<RigEventLog>({ nodeEventsNewestFirst: () => [] }),
      { latestSeatSessions: () => [candidate], latestSessionNamed: () => undefined }, { now: () => instantOf(new Date("2001-02-03T04:05:06.000Z")) }, nodeLoopYield,
      { ensureContextCollector: () => { return; }, checkReady: () => Promise.resolve({ ready: true }) },
    );
    await monitorReady.pollOnce();
    expect(markStartup).toHaveBeenCalledWith(
      seat,
      "ready",
      expect.objectContaining({ onlyFrom: ["failed", "attention_required"] }),
    );

    markStartup.mockClear();
    const monitorAttn = new ContextMonitor(
      { runImmediateTransaction: (fn) => { fn(); } },
      stubOf<ContextUsageStore>({ readAndNormalize: () => emptyUsage }),
      stubOf<SeatWriter>({ markStartup }),
      stubOf<RigEventLog>({ nodeEventsNewestFirst: () => [] }),
      { latestSeatSessions: () => [candidate], latestSessionNamed: () => undefined }, c5WallClock, nodeLoopYield,
      { ensureContextCollector: () => { return; }, checkReady: () => Promise.resolve({ ready: false, code: "trust_gate", detail: "prompt" }) },
    );
    await monitorAttn.pollOnce();
    expect(markStartup).toHaveBeenCalledWith(seat, "attention_required");
  });

  it("SQLite adapter parity: SqliteRigTeardownStorage.detachAdoptedSession detaches adopted rows directly", () => {
    const db = createFullTestDb();
    try {
      const rigRepo = composeRigRepository(db).repository;
      const rig = rigRepo.createRig("teardown-detach-parity");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
      const records = new SqliteSessionRecords(db);
      const adopted = records.registerClaimedSession(node.id, mintSessionName("dev-impl@teardown-detach-parity"), { origin: "claimed" });
      const storage = new SqliteRigTeardownStorage(db);

      storage.detachAdoptedSession(adopted.id, records);

      expect(records.statusOfSession(adopted.id)).toBe("detached");
    } finally {
      db.close();
    }
  });

  it("F4 pin: StartupOrchestrator surfaces seat-resolution failure instead of silently skipping SeatWriter.markStartup", async () => {
    type StartupDeps = ConstructorParameters<typeof StartupOrchestrator>[0];
    const markStartup = vi.fn<SeatWriter["markStartup"]>(() => ({ kind: "done" }));
    const makeOrchestrator = (getRig: RigRepository["getRig"]) => new StartupOrchestrator(stubOf<StartupDeps>({
      rigRepo: stubOf<RigRepository>({
        getRig,
        getRigNonInterruptive: () => false,
        getRigClaudeManagedBlockFile: () => null,
        getRigManagedBlockDestination: () => null,
      }),
      nativePermissions: stubOf<StartupDeps["nativePermissions"]>({ apply: (binding) => binding }),
      tmuxAdapter: stubOf<StartupDeps["tmuxAdapter"]>({}),
      sessionRecords: stubOf<SessionRecords>({ currentTenureOf: () => null }),
      seatWriter: stubOf<SeatWriter>({ markStartup }),
      eventBus: stubOf<EventBus>({ emit: vi.fn() }),
      sessionTransport: stubOf<StartupDeps["sessionTransport"]>({}),
    }));
    const input = stubOf<StartupInput>({
      rigId: mintRigId("rig-f4"),
      nodeId: mintNodeId("node-f4"),
      sessionId: "sess-f4",
      adapter: stubOf<RuntimeAdapter>({ runtime: "claude-code" }),
      binding: { id: "b-f4", nodeId: mintNodeId("node-f4"), tmuxSession: mintSessionName("seat@rig-f4"), tmuxWindow: null, tmuxPane: "%1", updatedAt: timeTextOf("2026-01-01T00:00:00Z"), cwd: "/tmp" },
      startupActions: [],
      resolvedStartupFiles: [],
      isRestore: false,
    });

    await expect(
      makeOrchestrator(() => { throw new Error("db unavailable: no such table: rigs"); }).startNode(input),
    ).rejects.toThrow("db unavailable: no such table: rigs");
    await expect(
      makeOrchestrator(() => null).startNode(input),
    ).rejects.toThrow(/cannot resolve SeatId for node/);
    expect(markStartup).not.toHaveBeenCalled();
  });
});
