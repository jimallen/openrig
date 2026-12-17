import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// Mechanics-gate fix (desk BLOCKING ruling qitem-20260825153441-d9b3989a) — the two daemon
// primitives behind `rig walk`'s per-piece consumption verification:
//   1. SessionTransport submitOnly — the single bare-Enter retry for staged text, safe by
//      construction: the pane must show the EXPECTED staged content or the Enter is refused
//      (a bare Enter at a permission prompt would APPROVE it — the mismatch gate exists for
//      exactly that hazard).
//   2. GET /api/sessions/:sessionName/generation-record — the consumption-by-effect source:
//      current-generation identity + byte-addressed suffix via the ContextUsageStore sidecar,
//      refusing LOUD when no record resolves.

import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import * as rolloutHeader from "../src/adapters/node-codex-rollout-header.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, appendFileSync, renameSync } from "node:fs";
import { Command } from "commander";
import { walkCommand } from "../../cli/src/commands/walk.js";
import { STATE_FILE } from "../../cli/src/daemon-lifecycle.js";
import { DaemonClient } from "../../cli/src/client.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { CodexThreadIdResolver } from "../src/domain/codex-thread-id.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import type { SeatInventory } from "../src/domain/node-inventory.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { peerTrustGateMiddleware } from "../src/middleware/peer-trust-gate.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { sessionRecordsContext } from "./helpers/activity-route-context.js";
import { setContextValue } from "./helpers/context.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { instantOf } from "../src/domain/time-values.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// The generation route reads these two from the app context (startup.ts builds them from the host's process table).
interface GenerationEnv { Variables: { generationCensus: ProcessCensus; generationThreadIds: CodexThreadIdResolver; seatInventory: SeatInventory } }

function mockTmux(overrides?: Partial<{
  hasSession: (name: string) => Promise<boolean>;
  sendMessage: (target: string, text: string) => Promise<TmuxResult>;
  sendText: (target: string, text: string) => Promise<TmuxResult>;
  submitInput: (target: string) => Promise<TmuxResult>;
  sendKeys: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent: (paneId: string, lines?: number) => Promise<string | null>;
}>): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    hasSession: overrides?.hasSession ?? (() => Promise.resolve(true)),
    probeSession: async (name: string) =>
      (await (overrides?.hasSession ?? (() => Promise.resolve(true)))(name))
        ? { state: "present" as const }
        : { state: "absent" as const },
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: overrides?.sendText ?? (() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: overrides?.sendKeys ?? (() => Promise.resolve({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? (() => Promise.resolve("idle\n❯ ")),
    getPaneCommand: () => Promise.resolve(null),
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: () => Promise.resolve({ ok: true as const }),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    startPipePane: () => Promise.resolve({ ok: true as const }),
    stopPipePane: () => Promise.resolve({ ok: true as const }),
    getPanePid: () => Promise.resolve(null),
  });
}

describe("SessionTransport submitOnly — the guarded bare-Enter retry", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let agentActivityStore: AgentActivityStore;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@my-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@my-rig" });
  });
  afterEach(() => db.close());

  const makeTransport = (tmux: TmuxAdapter) =>
    new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux, agentActivityStore, eventBus });

  const STAGED_PIECE = "# World from primitives\n\nThe seat learns the world by composing…";

  it("presses Enter exactly once, types NOTHING, when the pane shows the expected staged text", async () => {
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendText, sendKeys,
      capturePaneContent: () => Promise.resolve(`❯ ${STAGED_PIECE.slice(0, 50)}\n  paste again to expand`),
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE.slice(0, 200) });
    expect(res.ok).toBe(true);
    expect(res.submitOnly).toBe(true);
    expect(sendText).not.toHaveBeenCalled();                       // nothing typed — ever
    expect(sendKeys).toHaveBeenCalledTimes(1);
    expect(sendKeys).toHaveBeenCalledWith("dev-impl@my-rig", ["Enter"]);
  });

  it("REFUSES (staged_mismatch) when the pane shows something else — a bare Enter at a permission prompt would approve it", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: () => Promise.resolve("Authorize the 0.4.0 release?\n\n❯ 1. Authorize publish → @latest (Recommended)\n  2. Roll back\n"),
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();                       // the Enter never lands
  });

  // Review round (mvschwarz on #635): the shared selection pattern requires a space after the
  // dot, but the staged-input checks always excluded the broad prefix. A compact option like
  // `1.Yes` must still refuse in both modes — zero Enter calls either way.
  it("REFUSES a compact numbered option in both modes — the space after the dot is not required", async () => {
    for (const requireFullStagedText of [false, true]) {
      const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
      const transport = makeTransport(mockTmux({
        sendKeys,
        capturePaneContent: () => Promise.resolve("Choose an option\n❯ 1.Yes\n────────────\nshift+tab to cycle\n"),
      }));
      const res = await transport.send("dev-impl@my-rig", "", {
        submitOnly: true,
        expectedStagedText: "1.Yes",
        requireFullStagedText,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("staged_mismatch");
      expect(sendKeys).not.toHaveBeenCalled();
    }
  });

  // Review round 2 (mvschwarz on #635): with no runtime there is no way to say
  // which mixed-glyph line is the live composer. The union read must fail
  // closed exactly as the pre-shared-matcher check did, in both modes.
  it("unknown-runtime full-match refuses a mixed-glyph block with zero Enter calls", async () => {
    const rig = rigRepo.createRig("unknown-runtime-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@unknown-runtime-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-impl@unknown-runtime-rig" });
    const separators: string[][] = [[], [""], ["────────────"]];
    for (const separator of separators) {
      for (const glyph of ["›", "»"]) {
        for (const requireFullStagedText of [false, true]) {
          const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
          const transport = makeTransport(mockTmux({
            sendKeys,
            capturePaneContent: () => Promise.resolve([
              "❯ unrelated first line",
              ...separator,
              `${glyph} expected text`,
              "────────────",
              "shift+tab to cycle",
              "",
            ].join("\n")),
          }));
          const res = await transport.send("dev-impl@unknown-runtime-rig", "", {
            submitOnly: true,
            expectedStagedText: "expected text",
            requireFullStagedText,
          });
          expect(res.ok).toBe(false);
          expect(res.reason).toBe("staged_mismatch");
          expect(sendKeys).not.toHaveBeenCalled();
        }
      }
    }
  });

  it("a bare placeholder with a matching size but NO literal residual REFUSES — size similarity is not identity (round-4 contract; supersedes the R1/R2 acceptance)", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: () => Promise.resolve("❯ [Pasted text #4 +112 lines]\n  paste again to expand"),
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE, expectedStagedLineCount: 112 });
    expect(res.ok).toBe(false); // round-4: no residual -> no identity -> fail closed
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-2 (r2 R1 HIGH-1, row 66e74676): stale scrollback must never authorize the Enter. The
  // evidence must be the CURRENT ACTIVE INPUT and must identify THIS piece — a generic placeholder
  // anywhere in 50 lines is neither.
  it("R2 HIGH-1 discriminator — a stale pasted-text placeholder ABOVE a later interactive prompt refuses with ZERO Enter calls [GREEN — current-input binding]", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      // The reviewer's shape: an older placeholder in scrollback, then a LATER interactive
      // prompt occupying the current input. An Enter here approves the prompt.
      capturePaneContent: () => Promise.resolve("❯ [Pasted text #2 +112 lines]\nold output scrolled past\n\nAuthorize the next action?\n❯ 1. Continue\n  2. Cancel\n"),
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE, expectedStagedLineCount: 112 });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled(); // zero Enter calls — the forbidden effect never happens
  });

  it("R2 HIGH-1 — a placeholder whose line count does NOT match the expected piece is not piece identity: refused [GREEN — line-count qualification]", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: () => Promise.resolve("❯ [Pasted text #4 +112 lines]\n  paste again to expand"),
    }));
    // The walked piece is 6 lines; the staged blob is 112 — someone else's paste.
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE, expectedStagedLineCount: 6 });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("R2 HIGH-1 — MULTIPLE placeholders staged at the current input is coalesced staging: refused, never one Enter for several pieces [GREEN — multi-staging refusal]", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: () => Promise.resolve("❯ [Pasted text #3 +112 lines] [Pasted text #4 +112 lines]\n  paste again to expand"),
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE, expectedStagedLineCount: 112 });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-3 (r2 R2 HIGH-1, row d95b2ea7): the identity relation must be true of Claude's ACTUAL
  // staged rendering, pinned from the PRESERVED Test-A specimen (t1-mechanics run, receipts
  // 54-direct-tmux-capture.txt + served-profile/02-permission-self-sleep.md), not invented:
  // one walked piece (8834 bytes, 142 split("\n") entries) renders as EIGHT placeholders
  // (+16,+15,+19,+15,+17,+15,+17,+16 — segment sizes, NOT source newlines; sum 130) followed by
  // the piece's own literal tail, wrapped across pane lines; placeholder tokens themselves wrap
  // across lines ("+19\n  lines]").
  const FIXTURES = join(import.meta.dirname, "fixtures", "walk-staged-specimen");
  const PIECE_2 = () => readFileSync(join(FIXTURES, "piece-02-permission-self-sleep.md"), "utf8");
  const PANE_SINGLE = () => readFileSync(join(FIXTURES, "pane-single-piece-2.txt"), "utf8");
  const PANE_COALESCED = () => readFileSync(join(FIXTURES, "pane-coalesced-pieces-2-and-3.txt"), "utf8");

  it("R3 SPECIMEN — the preserved single-piece staged rendering (8 placeholders + literal tail) ACCEPTS and submits exactly once [GREEN — rendering-true identity]", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({ sendKeys, capturePaneContent: () => Promise.resolve(PANE_SINGLE()) }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true,
      expectedStagedText: PIECE_2(),
      expectedStagedLineCount: PIECE_2().split("\n").length, // 142 — none of the displayed counts equals this
    });
    expect(res.ok).toBe(true);
    expect(sendKeys).toHaveBeenCalledTimes(1); // the guarded recovery submits THAT exact staged input once
  });

  it("R3 SPECIMEN GUARD — the preserved COALESCED region (pieces 2 AND 3 staged) refuses for piece 2 with zero Enter calls: submitting would coalesce two pieces into one message", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({ sendKeys, capturePaneContent: () => Promise.resolve(PANE_COALESCED()) }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true,
      expectedStagedText: PIECE_2(),
      expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-4 (r2 R3 HIGH-1, row 7435d61b): size similarity and short shared phrases are NOT
  // identity. The rendering's own structure (proven on the preserved bytes: the literal residual
  // is the piece's normalized SUFFIX, 524 chars in the specimen) is the only acceptance anchor;
  // anything less fails closed.
  it("R4 PROBE-A — a bare unrelated placeholder with a plausible size (+100 of 142) REFUSES with zero Enter calls: no residual means no identity [GREEN — identity-free acceptance removed]", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: () => Promise.resolve("❯ [Pasted text #9 +100 lines]\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on"),
    }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true,
      expectedStagedText: PIECE_2(),
      expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("R4 PROBE-B — an unrelated placeholder plus a short phrase that happens to occur in the piece REFUSES with zero Enter calls: a common substring cannot bless another input [GREEN — strong residual anchoring]", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: () => Promise.resolve("❯ [Pasted text #3 +12 lines]What are your options?\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on"),
    }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true,
      expectedStagedText: PIECE_2(),
      expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-5 (r2 R4 HIGH-1, row e039e8d1): the suffix anchor must be JOINED to the opaque
  // placeholder prefix. The preserved bytes prove the relation: the placeholder sum (130)
  // IDENTIFIES the hidden source boundary immediately before the visible suffix (the 524-char
  // residual begins after exactly 130 source newlines of the 142-entry piece). A sum that does
  // not match the boundary before the matched suffix is a truncated or wrong prefix — refuse.
  const pieceTail = () => PIECE_2().split("\n").slice(-3).join("\n"); // a TRUE suffix, 85 normalized chars; boundary = 139

  it("R5 — a +1 placeholder with the piece's EXACT literal suffix REFUSES with zero Enter calls: the sum does not match the hidden boundary [GREEN — sum-boundary join]", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: () => Promise.resolve(`❯ [Pasted text #5 +1 lines]${pieceTail()}\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on`),
    }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true, expectedStagedText: PIECE_2(), expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("R5 — a plausible +100 placeholder with the piece's EXACT literal suffix REFUSES with zero Enter calls: 100 is not the boundary either [GREEN — sum-boundary join]", async () => {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: () => Promise.resolve(`❯ [Pasted text #5 +100 lines]${pieceTail()}\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on`),
    }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true, expectedStagedText: PIECE_2(), expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-6 (r2 R5, row 98a9a82c / artifact a7ff103e): the ±1 tolerance was unproven — BOTH
  // separately staged preserved pieces exhibit EXACT equality (piece 2: sum 130 = boundary 130;
  // piece 3: sum 82 = boundary 82). Exact equality is the contract.
  const submitTail = (count: number) => transportFor(count);
  function transportFor(count: number) {
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: () => Promise.resolve(`❯ [Pasted text #5 +${String(count)} lines]${PIECE_2().split("\n").slice(-3).join("\n")}\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on`),
    }));
    return { transport, sendKeys };
  }
  const submitOpts = () => ({ submitOnly: true as const, expectedStagedText: PIECE_2(), expectedStagedLineCount: PIECE_2().split("\n").length });

  it("R6 — the exact boundary (+139) accepts once", async () => {
    const { transport, sendKeys } = submitTail(139);
    const res = await transport.send("dev-impl@my-rig", "", submitOpts());
    expect(res.ok).toBe(true);
    expect(sendKeys).toHaveBeenCalledTimes(1);
  });

  it("R6 — one under the boundary (+138) REFUSES with zero Enter calls [GREEN — exact equality]", async () => {
    const { transport, sendKeys } = submitTail(138);
    const res = await transport.send("dev-impl@my-rig", "", submitOpts());
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("R6 — one over the boundary (+140) REFUSES with zero Enter calls [GREEN — exact equality]", async () => {
    const { transport, sendKeys } = submitTail(140);
    const res = await transport.send("dev-impl@my-rig", "", submitOpts());
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("REFUSES (invalid_submit_only) without expectedStagedText, and when text is supplied", async () => {
    const transport = makeTransport(mockTmux());
    const noExpected = await transport.send("dev-impl@my-rig", "", { submitOnly: true });
    expect(noExpected.ok).toBe(false);
    expect(noExpected.reason).toBe("invalid_submit_only");
    const withText = await transport.send("dev-impl@my-rig", "some text", { submitOnly: true, expectedStagedText: "some text" });
    expect(withText.ok).toBe(false);
    expect(withText.reason).toBe("invalid_submit_only");
  });
});

describe("GET /api/sessions/:sessionName/generation-record — the consumption-by-effect source", () => {
  let stateDir: string;
  let app: Hono<GenerationEnv>;
  let db: Database.Database;
  let registry: SessionRegistry;
  let inventory: SeatInventory;
  const threadId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "walk-genrec-"));
    db = createFullTestDb();
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    inventory = inventoryOver(db);
    const store = testContextUsageStore(db, { host: fixedHostEnvironment(), stateDir, codexHomeDir: stateDir });
    // The readers the app context hands the generation route (their `list` and `resolve` are mocked per test below).
    const generationCensus = new ProcessCensus({ freshnessMs: 0, clock: nodeMonotonicClock });
    const generationThreadIds = new CodexThreadIdResolver({ host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock });
    app = new Hono<GenerationEnv>();
    app.use("*", sessionRecordsContext(registry.sessionRecords));
    app.use("*", async (c, next) => {
      setContextValue(c, "contextUsageStore", store);
      setContextValue(c, "sessionRegistry", registry);
      setContextValue(c, "tmuxAdapter", { getPanePid: () => Promise.resolve(10) });
      c.set("seatInventory", inventory);
      c.set("generationCensus", generationCensus);
      c.set("generationThreadIds", generationThreadIds);
      await next();
    });
    app.route("/api/sessions", sessionAdminRoutes);
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(stateDir, { recursive: true, force: true }); });

  function seedCodex(metaId = threadId) {
    const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = repo.createRig("codex-rig");
    const node = repo.addNode(rig.id, mintLogicalId("dev.codex"), { runtime: "codex" });
    const seat = "dev-codex@codex-rig";
    const session = registry.registerSession(node.id, mintSessionName(seat));
    forceSessionStatus(registry, session.id, "running");
    seedSeatBinding(registry, node.id, { tmuxSession: seat, tmuxPane: "%42" });
    new SeededSeatIdentityStore(db).upsert({ nodeId: node.id, verdict: "verified", evidenceSource: "pane_process", reason: null,
      evidence: { registeredPane: "%42", observedPid: 10, observedCommand: "codex", matchedLayer: 1 },
      sessionName: seat, observedAt: instantOf(new Date()) });
    vi.spyOn(ProcessCensus.prototype, "list").mockResolvedValue([
      { pid: 10, ppid: 1, command: "zsh" }, { pid: 20, ppid: 10, command: "codex", startedAt: "start" },
    ]);
    vi.spyOn(CodexThreadIdResolver.prototype, "resolve").mockResolvedValue(threadId);
    mkdirSync(join(stateDir, ".codex"));
    const nativeDb = new Database(join(stateDir, ".codex", "state_5.sqlite"));
    const record = join(stateDir, "rollout.jsonl");
    nativeDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
    nativeDb.prepare("INSERT INTO threads VALUES (?, ?)").run(threadId, record);
    nativeDb.close();
    writeFileSync(record, JSON.stringify({ type: "session_meta", payload: { id: metaId } }) + "\n");
    return { node, record, url: `/api/sessions/${seat}/generation-record` };
  }

  it("Codex current bound thread resolves before its first token_count event", async () => {
    const { url, node } = seedCodex();
    const identity = vi.spyOn(inventory, "identityOfNode");
    const response = await app.request(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ runtime: "codex", sessionId: threadId });
    expect(identity).toHaveBeenCalledWith(node.id);
  });

  // workspaces-43k2.68 (census row 6): a launched Codex seat runs with CODEX_HOME = its own seat home (codex-seat-home.ts), which does not
  // share the operator's state_*.sqlite, so its thread is recorded there only. The route must read the seat's record there.
  it("43k2.68: a launched seat's thread recorded only in its own seat home resolves its generation record", async () => {
    const { url } = seedCodex();
    rmSync(join(stateDir, ".codex"), { recursive: true, force: true });  // nothing in the daemon's own Codex home
    const seatHome = codexSeatHomePath(stateDir, "dev-codex@codex-rig");
    mkdirSync(seatHome, { recursive: true });
    const seatDb = new Database(join(seatHome, "state_5.sqlite"));
    seatDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
    seatDb.prepare("INSERT INTO threads VALUES (?, ?)").run(threadId, join(stateDir, "rollout.jsonl"));
    seatDb.close();
    const response = await app.request(url);
    expect(await response.json()).toMatchObject({ runtime: "codex", sessionId: threadId });
    expect(response.status).toBe(200);
  });

  it("refuses a generation record when the identity inventory uses another database", async () => {
    const { url, node } = seedCodex();
    const other = createFullTestDb();
    try {
      other.prepare("INSERT INTO seat_identity_verdicts(node_id, verdict, registered_pane, observed_pid, session_name, observed_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(node.id, "verified", "%42", 10, "dev-codex@codex-rig", new Date(Date.now() + 60_000).toISOString());
      db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id = ?").run(node.id);
      inventory = inventoryOver(other);
      const response = await app.request(url);
      expect(response.status).toBe(500);
    } finally { other.close(); }
  });

  it("Codex refuses a wrong rollout identity instead of accepting the thread table pointer", async () => {
    const { url } = seedCodex("old-thread");
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_mismatch" });
  });

  it("refuses a rollout replaced after path verification and before opening its bytes", async () => {
    const { url, record } = seedCodex();
    const read = rolloutHeader.readCodexRolloutHeader;
    const check = vi.spyOn(rolloutHeader, "readCodexRolloutHeader").mockImplementation((path) => {
      const verified = read(path);
      if (path === record) writeFileSync(record, '{"type":"session_meta","payload":{"id":"other-thread"}}\nprivate predecessor content\n');
      return verified;
    });
    try {
      const response = await app.request(`${url}?sinceBytes=0`);
      expect(check).toHaveBeenCalled();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: "record_identity_mismatch" });
    } finally { check.mockRestore(); }
  });

  it("Codex keeps record_unreadable when the verified rollout path has disappeared", async () => {
    const { url, record } = seedCodex();
    rmSync(record);
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_unreadable" });
  });

  it("Codex replacement at the same path changes generation identity", async () => {
    const { url, record } = seedCodex();
    const first = (await (await app.request(url)).json()) as { generationId?: string };
    const replacement = record + ".next";
    writeFileSync(replacement, readFileSync(record));
    const { renameSync } = await import("node:fs");
    renameSync(replacement, record);
    const second = (await (await app.request(url)).json()) as { generationId?: string };
    expect(first.generationId).toBeDefined();
    expect(second.generationId).not.toBe(first.generationId);
  });

  it("Codex refuses an identity observation from a retired occupant", async () => {
    const { node, url } = seedCodex();
    db.prepare("UPDATE seat_identity_verdicts SET observed_at = '2000-01-01T00:00:00Z' WHERE node_id = ?").run(node.id);
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified" });
  });

  it("Codex authorizes an offset-spelled future observed_at via observedAt.text (workspaces-39r49 L126)", async () => {
    const { node, url } = seedCodex();
    db.prepare("UPDATE seat_identity_verdicts SET observed_at = '2099-01-01T00:00:00+00:00' WHERE node_id = ?").run(node.id);
    const response = await app.request(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ runtime: "codex", sessionId: threadId });
  });

  it("Codex refuses ambiguous native threads under one pane", async () => {
    const { url } = seedCodex();
    vi.spyOn(ProcessCensus.prototype, "list").mockResolvedValue([
      { pid: 10, ppid: 1, command: "zsh" },
      { pid: 20, ppid: 10, command: "codex", startedAt: "a" },
      { pid: 21, ppid: 10, command: "codex", startedAt: "b" },
    ]);
    vi.spyOn(CodexThreadIdResolver.prototype, "resolve").mockImplementation(pid => Promise.resolve(pid === 20 ? threadId : "other-thread"));
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified", message: expect.stringContaining("multiple") as string });
  });

  it.each(["0.5", "-1", "NaN", "", "9007199254740992"])("refuses invalid byte offset %s", async offset => {
    seedSidecar("dev-offset@r", "gen-offset", "{}\n");
    expect((await app.request(`/api/sessions/dev-offset@r/generation-record?sinceBytes=${offset}`)).status).toBe(400);
  });

  // workspaces-o9o.82: "collision" walks a piece holding one secret while the seat records a DIFFERENT message holding
  // another; both redact to the same text, and must not certify each other. "secret-piece" is the positive twin.
  it.each(["complete", "prefix", "old-file", "replaced-file", "changed-occupant", "wrong-turn", "missing-turn", "missing-file", "claude", "secret-piece", "collision", "collision-closes", "outer-whitespace"])(
    "integrated CLI → route → native record: %s", async (scenario) => {
      const { record, node } = seedCodex();
      const OTHER_SECRET = ["s", "k-"].join("") + "o9o82other" + "Z".repeat(14);
      const withSecret = scenario === "secret-piece" || scenario === "collision" || scenario === "collision-closes" || scenario === "outer-whitespace";
      const piece = "Shared heading. ".repeat(8) + "The complete middle matters.\n".repeat(9) + (withSecret ? `key ${SECRET} ` : "") + "unique tail Ω";
      // A piece file as people write it: CRLF line ends and a trailing newline. The digest is of the canonical text on both
      // sides, so the daemon's mark still names it (workspaces-o9o.82).
      const pieceFile = scenario === "outer-whitespace" ? `\n${piece.replace(/\n/g, "\r\n")}\n` : piece;
      const claudeSeat = scenario === "claude" || scenario === "collision-closes";
      const seat = claudeSeat ? "dev-claude@r" : "dev-codex@codex-rig";
      const claudePath = claudeSeat ? seedSidecar(seat, "claude-gen", "") : null;
      const records = (text: string) => scenario === "collision-closes" ? [
        // The walked piece is recorded but its turn never closes; a DIFFERENT message that redacts alike closes its own.
        { type: "user", uuid: "input", message: { role: "user", content: text } },
        { type: "user", uuid: "other", message: { role: "user", content: text.replace(SECRET, OTHER_SECRET) } },
        { type: "assistant", uuid: "answer", parentUuid: "other", message: { role: "assistant", content: "done" } },
        { type: "system", subtype: "turn_duration", uuid: "closed", parentUuid: "answer" },
      ] : scenario === "claude" ? [
        { type: "user", uuid: "input", message: { role: "user", content: text } },
        { type: "assistant", uuid: "answer", parentUuid: "input", message: { role: "assistant", content: "done" } },
        { type: "system", subtype: "turn_duration", uuid: "closed", parentUuid: "answer" },
      ] : [
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
        { type: "turn_context", payload: { turn_id: "turn" } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
        ...(scenario === "missing-turn" ? [] : [{ type: "event_msg", payload: { type: "task_complete", turn_id: scenario === "wrong-turn" ? "other" : "turn" } }]),
      ];
      const log = vi.spyOn(console, "log").mockImplementation(() => { return; });
      const err = vi.spyOn(console, "error").mockImplementation(() => { return; });
      const oldExit = process.exitCode;
      process.exitCode = undefined;
      let sends = 0;
      try {
        type WalkOpts = NonNullable<Parameters<typeof walkCommand>[0]>;
        const command = new Command().addCommand(walkCommand({
          lifecycleDeps: stubOf<NonNullable<WalkOpts["lifecycleDeps"]>>({
            readFile: (p: string) => p === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "isolated", startedAt: new Date().toISOString() }) : null,
            exists: (p: string) => p === STATE_FILE, isProcessAlive: () => true,
            fetch: () => Promise.resolve(stubOf<Response>({ ok: true })),
          }),
          fileExists: () => true, readFile: () => pieceFile,
          clientFactory: () => new DaemonClient("http://127.0.0.1:7777", {
            fetchImpl: async (input, init) => {
              const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
              const reqPath = `${reqUrl.pathname}${reqUrl.search}`;
              if ((init?.method ?? "GET").toUpperCase() === "GET") {
                return app.request(reqPath);
              }
              if (reqUrl.pathname.endsWith("/capture")) {
                return new Response('{"content":"idle"}', { status: 200, headers: { "Content-Type": "application/json" } });
              }
              sends++;
              const text = scenario === "prefix" ? piece.slice(0, 115) : scenario === "collision" ? piece.replace(SECRET, OTHER_SECRET) : pieceFile;
              const suffix = records(text).map(r => JSON.stringify(r)).join("\n") + "\n";
              if (scenario === "missing-file") rmSync(record);
              else if (scenario === "replaced-file") {
                writeFileSync(record + ".next", readFileSync(record, "utf8") + suffix);
                renameSync(record + ".next", record);
              } else if (scenario === "changed-occupant") {
                registry.mintOccupantTenure(node.id, "handover", "new-native-id");
                appendFileSync(record, suffix);
              } else appendFileSync(scenario === "old-file" ? join(stateDir, "retired.jsonl") : claudePath ?? record, suffix);
              return new Response('{"ok":true}', { status: 200, headers: { "Content-Type": "application/json" } });
            },
          }),
          sleep: async () => { await Promise.resolve(); },
        }));
        await command.parseAsync(["node", "rig", "walk", seat, "--through", "piece.md", "--json", "--pace", "0ms",
          "--consume-timeout", "20ms", "--consume-poll", "1ms", "--turn-timeout", "20ms"]);
        const positive = scenario === "complete" || scenario === "claude" || scenario === "secret-piece" || scenario === "outer-whitespace";
        expect(process.exitCode).toBe(positive ? undefined : 1);
        expect(log.mock.calls.some(([line]) => String(line).includes('"consumptionVerified":true'))).toBe(positive);
        expect(sends).toBe(1);
        // workspaces-o9o.82: a message that only redacts like the piece is not the piece, so walk aborts on "not consumed",
        // never on a consumed piece whose turn stayed open.
        if (scenario === "collision") {
          const errors = err.mock.calls.map(([line]) => String(line)).join("\n");
          expect(errors).toContain("neither consumed");
          expect(errors).not.toContain("consumed, but");
        }
      } finally { process.exitCode = oldExit; }
    },
  );

  const seedSidecar = (seat: string, generationId: string, jsonlContent: string, register = true): string => {
    const jsonl = join(stateDir, `${generationId}.jsonl`);
    writeFileSync(jsonl, jsonlContent);
    let occupantGeneration: string | null = null;
    if (register) {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("r");
      const node = repo.addNode(rig.id, mintLogicalId("dev.claude"), { runtime: "claude-code" });
      const session = registry.registerSession(node.id, mintSessionName(seat));
      forceSessionStatus(registry, session.id, "running");
      seedSeatBinding(registry, node.id, { tmuxSession: seat, tmuxPane: "%42" });
      new SeededSeatIdentityStore(db).upsert({ nodeId: node.id, verdict: "verified", evidenceSource: "pane_process", reason: null,
        evidence: { registeredPane: "%42", observedPid: 10, observedCommand: "claude", matchedLayer: 1 },
        sessionName: seat, observedAt: instantOf(new Date()) });
      occupantGeneration = registry.sessionRecords.currentTenureOf(node.id)?.generationUuid ?? null;
      vi.spyOn(ProcessCensus.prototype, "list").mockResolvedValue([
        { pid: 10, ppid: 1, command: "zsh" },
        { pid: 20, ppid: 10, command: "claude --session-id 22222222-2222-4222-8222-222222222222" },
      ]);
    }
    mkdirSync(join(stateDir, "state", "context-usage"), { recursive: true });
    writeFileSync(join(stateDir, "state", "context-usage", `${seat}.json`), JSON.stringify({
      session_id: generationId,
      session_name: seat,
      transcript_path: jsonl,
      ...(occupantGeneration ? { occupant_generation: occupantGeneration, sampled_at: new Date().toISOString() } : {}),
      context_window: { used_percentage: 10 },
    }));
    return jsonl;
  };

  it("refuses a Claude sidecar without a verified current occupant", async () => {
    seedSidecar("unregistered@r", "old-generation", "{}\n", false);
    const response = await app.request("/api/sessions/unregistered@r/generation-record");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified" });
  });

  it("refuses a Claude sidecar when no Claude process inhabits the verified pane", async () => {
    seedSidecar("dev-unbound@r", "old-generation", "{}\n");
    vi.spyOn(ProcessCensus.prototype, "list").mockResolvedValue([{ pid: 10, ppid: 1, command: "zsh" }]);
    const response = await app.request("/api/sessions/dev-unbound@r/generation-record");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified", message: expect.stringContaining("no claude process") as string });
  });

  it("serves identity + totalBytes without sinceBytes, and the BYTE-addressed suffix with it (multibyte-safe)", async () => {
    // The record deliberately carries multibyte characters BEFORE the suffix boundary: byte
    // addressing must stay consistent between totalBytes and the served slice.
    const early = '{"note":"…multibyte … ellipses…"}\n';
    const late = '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"the walked piece"}]}}\n';
    seedSidecar("dev-x@r", "gen-abc", early + late);
    const idRes = await app.request(`/api/sessions/${encodeURIComponent("dev-x@r")}/generation-record`);
    expect(idRes.status).toBe(200);
    const id = await idRes.json() as { generationId: string; sessionId: string; totalBytes: number; suffix?: string };
    expect(id.sessionId).toBe("gen-abc");
    expect(id.generationId).toEqual(expect.any(String));
    expect(id.totalBytes).toBe(Buffer.byteLength(early + late, "utf8"));
    expect(id.suffix).toBeUndefined();

    const since = Buffer.byteLength(early, "utf8");
    const sufRes = await app.request(`/api/sessions/${encodeURIComponent("dev-x@r")}/generation-record?sinceBytes=${String(since)}`);
    expect(sufRes.status).toBe(200);
    const suf = await sufRes.json() as { generationId: string; suffix: string; truncated: boolean };
    expect(suf.generationId).toBe(id.generationId);
    expect(suf.suffix).toBe(late);
    expect(suf.truncated).toBe(false);
  });

  // workspaces-o9o.60: the served suffix is a REDACTED VIEW at RAW offsets. totalBytes and sinceBytes address the native
  // record's bytes as they are on disk; only the text served from that offset is redacted (shared transcript policy),
  // line by line, and only complete lines are served, so a secret is never cut in two by the slice's end.
  // The fake secret is built at runtime: no credential-shaped literal sits in this file (CoS rule, 2026-11-16).
  const SECRET = ["s", "k-"].join("") + "o9o60fixture" + "Q".repeat(12);
  const userLine = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
  const suffixOf = async (seat: string, since: number) => {
    const res = await app.request(`/api/sessions/${encodeURIComponent(seat)}/generation-record?sinceBytes=${String(since)}`);
    expect(res.status).toBe(200);
    return await res.json() as { suffix: string; totalBytes: number; truncated: boolean };
  };

  it("serves the suffix redacted, as parseable JSON lines, with totalBytes still the raw size", async () => {
    const raw = userLine(`export OPENAI_KEY=${SECRET} then deploy`);
    seedSidecar("dev-red@r", "gen-red", raw);
    const body = await suffixOf("dev-red@r", 0);
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(body.totalBytes).toBe(Buffer.byteLength(raw, "utf8"));
    expect(body.suffix.endsWith("\n")).toBe(true);
    const rec = JSON.parse(body.suffix.trimEnd()) as { message: { content: { text: string }[] } };
    expect(must(rec.message.content[0]).text).toBe("export OPENAI_KEY=[REDACTED] then deploy");
  });

  it("sinceBytes addresses RAW bytes: a redacted earlier line does not shift where the next one starts", async () => {
    const early = userLine(`token ${SECRET}`);
    const late = userLine("the walked piece");
    seedSidecar("dev-off@r", "gen-off", early + late);
    const body = await suffixOf("dev-off@r", Buffer.byteLength(early, "utf8"));
    expect(body.suffix).toBe(late);
    expect(body.totalBytes).toBe(Buffer.byteLength(early + late, "utf8"));
  });

  it("serves only complete lines: an unfinished last line (a token still being written) is held back", async () => {
    const done = userLine("first");
    seedSidecar("dev-part@r", "gen-part", done + `{"type":"user","message":{"content":"${SECRET.slice(0, 10)}`);
    const body = await suffixOf("dev-part@r", 0);
    expect(body.suffix).toBe(done);
    expect(body.suffix).not.toContain(SECRET.slice(0, 6));
  });

  it("redacts the parsed strings, not the serialized line: a redaction next to a JSON escape keeps the line valid", async () => {
    // Serialized, the newline is the two characters \ and n, and the 40+ run would absorb that n, leaving an invalid
    // `\[` escape and an unparseable line. Redacting the parsed string keeps the newline and the JSON.
    const run = "Q".repeat(44);
    seedSidecar("dev-esc@r", "gen-esc", userLine(`first line\n${run}`));
    const body = await suffixOf("dev-esc@r", 0);
    const rec = JSON.parse(body.suffix.trimEnd()) as { message: { content: { text: string }[] } };
    expect(must(rec.message.content[0]).text).toBe("first line\n[REDACTED]");
  });

  // verify-sec review of o9o.60 (FIX 1): a credential-shaped object KEY is redacted like a value.
  it("redacts a credential-shaped object key, keeping the line valid JSON", async () => {
    seedSidecar("dev-key@r", "gen-key", `${JSON.stringify({ type: "user", [SECRET]: "value" })}\n`);
    const body = await suffixOf("dev-key@r", 0);
    expect(body.suffix).not.toContain(SECRET);
    expect(JSON.parse(body.suffix.trimEnd())).toEqual({ type: "user", "[REDACTED]": "value" });
  });

  // verify-sec review of o9o.60 (FIX 2): an offset inside a line serves from the NEXT line start, so the rest of a token
  // never reaches the text fallback. Offsets stay raw.
  it("a sinceBytes inside a line (mid-token) serves from the next line start: no token fragment", async () => {
    const first = userLine(`token ${SECRET} end`);
    const next = userLine("the next message");
    seedSidecar("dev-mid@r", "gen-mid", first + next);
    const midToken = Buffer.byteLength(first.slice(0, first.indexOf(SECRET) + 10), "utf8");
    const body = await suffixOf("dev-mid@r", midToken);
    expect(body.suffix).toBe(next);
    expect(body.suffix).not.toContain(SECRET.slice(10));
    expect(body.totalBytes).toBe(Buffer.byteLength(first + next, "utf8"));
  });

  it("a sinceBytes inside the last line serves nothing", async () => {
    const only = userLine(`token ${SECRET} end`);
    seedSidecar("dev-midlast@r", "gen-midlast", only);
    const body = await suffixOf("dev-midlast@r", 5);
    expect(body.suffix).toBe("");
  });

  // workspaces-o9o.82: rig walk names its piece by digest and the view marks the record whose RAW text it is. No digest
  // is ever served (a raw digest beside redacted text would be an offline oracle for a short redacted value).
  const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  const markOf = async (seat: string, digest: string) => {
    const res = await app.request(`/api/sessions/${encodeURIComponent(seat)}/generation-record?sinceBytes=0&pieceSha256=${digest}`);
    expect(res.status).toBe(200);
    return await res.json() as { suffix: string; pieceMatching?: boolean };
  };

  it("marks only the user message whose RAW text is the piece, never one that merely redacts alike, and serves no digest", async () => {
    const piece = `deploy with ${SECRET}`;
    const other = piece.replace(SECRET, ["s", "k-"].join("") + "o9o82other" + "Z".repeat(14));
    seedSidecar("dev-mark@r", "gen-mark", userLine(other) + userLine(piece));
    const body = await markOf("dev-mark@r", sha(piece));
    expect(body.pieceMatching).toBe(true);
    const recs = body.suffix.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(recs.map((r) => r["openrigPieceMatch"] === true)).toEqual([false, true]);
    expect(body.suffix).not.toContain(sha(piece));
    expect(JSON.stringify(body)).not.toContain(SECRET);
  });

  it("drops a record's own openrigPieceMatch field, so the raw record cannot claim the mark", async () => {
    seedSidecar("dev-spoof@r", "gen-spoof", `${JSON.stringify({ type: "user", openrigPieceMatch: true, message: { role: "user", content: "not the piece" } })}\n`);
    const body = await markOf("dev-spoof@r", sha("the piece"));
    expect(JSON.parse(body.suffix.trimEnd())).not.toHaveProperty("openrigPieceMatch");
  });

  it.each(["ABC", "g".repeat(64), "A".repeat(64), ""])("refuses a malformed pieceSha256 %j with 400", async (digest) => {
    seedSidecar("dev-bad@r", "gen-bad", userLine("x"));
    const res = await app.request(`/api/sessions/dev-bad@r/generation-record?sinceBytes=0&pieceSha256=${digest}`);
    expect(res.status).toBe(400);
  });

  it("a complete line that is not JSON is redacted as text", async () => {
    seedSidecar("dev-txt@r", "gen-txt", `plain ${SECRET} line\n`);
    const body = await suffixOf("dev-txt@r", 0);
    expect(body.suffix).toBe("plain [REDACTED] line\n");
  });

  it("at the 8 MiB cap the slice ends at the last complete line, so a token across the cap is not served in part", async () => {
    const CAP = 8 * 1024 * 1024;
    const filler = userLine("x ".repeat(500)); // space-broken: an unbroken 40+ run is itself redacted, and would shrink
    const fillerCount = Math.floor((CAP - 100) / Buffer.byteLength(filler, "utf8"));
    const head = filler.repeat(fillerCount);
    // The secret's line starts 20 bytes before the cap, so the cap falls inside the secret.
    const pad = CAP - Buffer.byteLength(head, "utf8") - 20 - Buffer.byteLength('{"t":"', "utf8");
    expect(pad).toBeGreaterThan(0);
    const straddle = `{"t":"${" ".repeat(pad)}${SECRET}"}\n`;
    seedSidecar("dev-cap@r", "gen-cap", head + straddle);
    const body = await suffixOf("dev-cap@r", 0);
    expect(body.truncated).toBe(true);
    expect(body.suffix).not.toContain(SECRET.slice(0, 6));
    expect(body.suffix.endsWith("\n")).toBe(true);
    expect(Buffer.byteLength(body.suffix, "utf8")).toBe(Buffer.byteLength(head, "utf8"));
  });

  it("refuses LOUD (409 unsupported_runtime) when no sidecar record resolves — never an empty success", async () => {
    const res = await app.request(`/api/sessions/${encodeURIComponent("ghost@r")}/generation-record`);
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe("unsupported_runtime");
    expect(body.message).toContain("ghost@r");
  });

  // ROUND-2 (r2 R1 HIGH-2, row 66e74676), carried by workspaces-06u5: the raw generation-record read is a TERMINAL-CLASS surface (raw
  // conversation bytes, no transcript redaction). It sat behind the terminal bearer; since workspaces-06u5 (Jim, 2026-12-03: "Trust the
  // tailnet") it sits behind the peer-trust gate like every route: an outside peer is refused 403 with or without a bearer, and a
  // tailnet peer reads it with no token.
  it("R2 HIGH-2 — an outside peer is refused 403 with or without a bearer; a tailnet peer reads it with no token [peer-trust gate]", async () => {
    const stateDir2 = mkdtempSync(join(tmpdir(), "walk-genrec-auth-"));
    try {
      const db2 = createFullTestDb();
      const registry2 = new SessionRegistry(new SqliteSessionRecords(db2));
      const inventory2 = inventoryOver(db2);
      const repo2 = new RigRepository(new SqliteRigRepositoryRecords(db2));
      const rig2 = repo2.createRig("r");
      const node2 = repo2.addNode(rig2.id, mintLogicalId("dev.z"), { runtime: "claude-code" });
      const session2 = registry2.registerSession(node2.id, mintSessionName("dev-z@r"));
      forceSessionStatus(registry2, session2.id, "running");
      seedSeatBinding(registry2, node2.id, { tmuxSession: "dev-z@r", tmuxPane: "%42" });
      new SeededSeatIdentityStore(db2).upsert({ nodeId: node2.id, verdict: "verified", evidenceSource: "pane_process", reason: null,
        evidence: { registeredPane: "%42", observedPid: 10, observedCommand: "claude", matchedLayer: 1 },
        sessionName: "dev-z@r", observedAt: instantOf(new Date()) });
      vi.spyOn(ProcessCensus.prototype, "list").mockResolvedValue([
        { pid: 10, ppid: 1, command: "zsh" },
        { pid: 20, ppid: 10, command: "claude --session-id 22222222-2222-4222-8222-222222222222" },
      ]);
      const store2 = testContextUsageStore(db2, { host: fixedHostEnvironment(), stateDir: stateDir2 });
      const authed: Hono<GenerationEnv> = new Hono();
      authed.use("*", peerTrustGateMiddleware());
      authed.use("*", sessionRecordsContext(registry2.sessionRecords));
      authed.use("*", async (c, next) => {
        setContextValue(c, "contextUsageStore", store2);
        setContextValue(c, "sessionRegistry", registry2);
        setContextValue(c, "tmuxAdapter", { getPanePid: () => Promise.resolve(10) });
        c.set("seatInventory", inventory2);
        c.set("generationCensus", new ProcessCensus({ freshnessMs: 0, clock: nodeMonotonicClock }));
        c.set("generationThreadIds", new CodexThreadIdResolver({ host: fixedHostEnvironment(), clock: systemClock, monotonicClock: nodeMonotonicClock }));
        await next();
      });
      authed.route("/api/sessions", sessionAdminRoutes);
      const jsonl = join(stateDir2, "gen-z.jsonl");
      writeFileSync(jsonl, '{"x":1}\n');
      mkdirSync(join(stateDir2, "state", "context-usage"), { recursive: true });
      writeFileSync(join(stateDir2, "state", "context-usage", "dev-z@r.json"), JSON.stringify({ session_id: "gen-z", session_name: "dev-z@r", transcript_path: jsonl,
        occupant_generation: registry2.sessionRecords.currentTenureOf(node2.id)?.generationUuid, sampled_at: new Date().toISOString(), context_window: { used_percentage: 5 } }));

      const url = `/api/sessions/${encodeURIComponent("dev-z@r")}/generation-record`;
      const socket = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress, localAddress: "100.64.7.8" } }, outgoing: {} });
      for (const headers of [{}, { Authorization: "Bearer anything" }] as Record<string, string>[]) {
        const outside = await authed.request(url, { headers }, socket("192.168.1.20"));
        expect(outside.status).toBe(403);
        expect(await outside.json()).toMatchObject({ error: "outside_tailnet" });
      }
      const trusted = await authed.request(url, {}, socket("100.64.0.9"));
      expect(trusted.status).toBe(200);
    } finally {
      rmSync(stateDir2, { recursive: true, force: true });
    }
  });

  it("an in-process request (no socket) passes the generation-record read through — the existing no-auth tests are this mode", async () => {
    // The suite's other route tests mount no gate and hand no socket, and expect 200/409; this case just names that.
    const res = await app.request(`/api/sessions/${encodeURIComponent("nobody@r")}/generation-record`);
    expect([200, 409]).toContain(res.status);
  });

  it("refuses LOUD (409 record_unreadable) when the sidecar names a transcript that does not exist", async () => {
    seedSidecar("dev-y@r", "gen-y", "x\n");
    rmSync(join(stateDir, "gen-y.jsonl"));
    const res = await app.request(`/api/sessions/${encodeURIComponent("dev-y@r")}/generation-record`);
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("record_unreadable");
  });
});
