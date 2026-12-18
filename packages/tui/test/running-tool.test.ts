import { systemClock } from "../../daemon/src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../../daemon/src/adapters/node-monotonic-clock.js";
// workspaces-o9o.4 — the reported symptom (verify-sec@eztrack diagnosis, 2026-11-16): the seat read "working" through a 20-minute tool call,
// with nothing to tell a hung tool from a long one. The daemon's seat posture now names an open tool call (`tool`, and `at` its start).
// These rows feed that served shape through the TUI's real hydrate path (a fake daemon on the node route) and render it the way the TUI does,
// on a render clock far from wall clock.
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { composeQueueRepository } from "../../daemon/src/adapters/sqlite-queue-ports.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";
import { DaemonClient } from "../src/daemon-client.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { stripAnsi } from "../src/theme.js";
import { localClock, localPostureLine, type PostureLinePart } from "../src/time.js";
import { deriveSeatPosture, formatPostureTime, withTerminalStatus } from "../../daemon/src/domain/seat-posture.js";
import { parseInstant } from "../../daemon/src/domain/time-values.js";
import type { FleetSnapshot, ViewState } from "../src/types.js";
import { SqliteRigEventLog } from "../../daemon/src/adapters/sqlite-rig-event-log.js";
import { servedNodes } from "./helpers/served-seat-status.js";

const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const RIG = "eztrack";
const SEAT = "verify.sec";
const START = Date.parse("2031-03-04T16:05:41.008Z");
const MIN = 60_000;

interface Posture { kind: string; source: string | null; at: string | null; tool: string | null; toolStartedAt: string | null; toolConfirmed: boolean; otherOpenCalls: number; line: string; lineParts?: PostureLinePart[] | undefined }
// workspaces-9z6: the parts a current daemon serves with its line (seat-posture.ts); the guard row below holds each to its line.
const t = (text: string): PostureLinePart => ({ text });
const SLOT_AT: PostureLinePart = { instant: "at" };
const SLOT_START: PostureLinePart = { instant: "toolStartedAt" };

function fixture(seatPosture: Posture | undefined) {
  const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
  const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  const app: Hono<{ Variables: { queueRepo: QueueRepository } }> = new Hono();
  app.use("*", async (c, next) => { c.set("queueRepo", repo); await next(); });
  app.route("/api/queue", queueRoutes());
  const node = {
    logicalId: SEAT, podNamespace: "verify", nodeKind: "agent", runtime: "claude-code", lifecycleState: "running", sessionStatus: "running",
    canonicalSessionName: `verify-sec@${RIG}`, resolvedSpecName: null,
    activityState: { activity: "working", display: "working", needsInput: { count: 0, reason: null }, decidedBy: "activity oracle" },
    ...(seatPosture ? { seatPosture } : {}),
  };
  const client = new DaemonClient({ baseUrl: "http://fixture", fetchImpl: (async (input) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (u.pathname === "/api/queue/list" || u.pathname === "/api/queue/human-updates") return app.request(u.pathname + u.search);
    if (u.pathname === "/healthz") return Response.json({ selfHostId: "fixture" });
    if (u.pathname === "/api/rigs/summary") return Response.json([{ id: `${RIG}-id`, name: RIG, lifecycleState: "running" }]);
    if (u.pathname === `/api/rigs/${RIG}-id/nodes`) return Response.json(servedNodes([node]));
    if (u.pathname === "/api/queue/recent-transitions" || u.pathname === "/api/specs/library") return Response.json([]);
    if (u.pathname === "/api/health") return Response.json({ schema: "openrig.health-list/v0alpha1", total: 0, limit: 200, records: [], truncated: false, evaluatedAt: null });
    throw Error(`Unexpected fixture route ${u.pathname}`);
  }) });
  const context = (scope: "rig" | "agent" | "instance") => ({ section: "topology", viewTab: "table", drill: scope === "instance" ? [{ kind: "host", name: "fixture" }] : [
    { kind: "host", name: "fixture" }, { kind: "rig", name: RIG }, { kind: "pod", name: "verify" },
    ...(scope === "agent" ? [{ kind: "agent", name: SEAT }] : []),
  ] }) as ViewState;
  const read = (scope: "rig" | "agent" | "instance") => hydrateSnapshot(client, undefined, null, null, RIG, context(scope));
  // workspaces-9z6: an unset zone follows the host, so these rows name the zone they read in.
  const render = (snap: FleetSnapshot, scope: "rig" | "agent" | "instance", nowMs: number, cols = 160, timeZone = "America/Los_Angeles") => {
    const state = { ...createViewState({ instanceId: "fixture", getSnapshot: () => snap, timeZone }).get(), ...context(scope) };
    return renderScreen(state, snap, { cols, rows: 100, nowMs }).lines.map(stripAnsi);
  };
  return { read, render };
}

const S = new Date(START).toISOString();
const busy: Posture = { kind: "busy", source: "runtime_hook", at: S, tool: "Bash", toolStartedAt: S, toolConfirmed: true, otherOpenCalls: 0, line: "busy: running Bash for 3 min (since 16:05Z)",
  lineParts: [t("busy: running Bash for 3 min (since "), SLOT_START, t(")")] };
const open: Posture = { kind: "unknown-open-turn", source: "runtime_hook", at: S, tool: "Bash", toolStartedAt: S, toolConfirmed: false, otherOpenCalls: 0, line: "unknown: Bash started 16:05Z, 20 min ago, no end recorded",
  lineParts: [t("unknown: Bash started "), SLOT_START, t(", 20 min ago, no end recorded")] };
const turn: Posture = { kind: "busy", source: "runtime_hook", at: S, tool: null, toolStartedAt: null, toolConfirmed: false, otherOpenCalls: 0, line: "busy: turn running, last hook PostToolUse 16:05Z",
  lineParts: [t("busy: turn running, last hook PostToolUse "), SLOT_AT] };
// verify-qa F1: busy from hc status (run-level) with an open call no hook confirms; the daemon serves toolConfirmed false.
const hcBusy: Posture = { kind: "busy", source: "hc_status", at: new Date(START - 1_000).toISOString(), tool: "Bash", toolStartedAt: S, toolConfirmed: false, otherOpenCalls: 0,
  line: "busy: working since 16:05Z (hc status); Bash started 16:05Z, 66 min ago, no end recorded",
  lineParts: [t("busy: working since "), SLOT_AT, t(" (hc status); Bash started "), SLOT_START, t(", 66 min ago, no end recorded")] };
const twoOpen: Posture = { ...busy, otherOpenCalls: 1, line: "busy: running Bash for 3 min (since 16:05Z) +1 more",
  lineParts: [t("busy: running Bash for 3 min (since "), SLOT_START, t(") +1 more")] };

const seatRow = (lines: string[]) => lines.filter((l) => l.includes("sec") && l.includes("working"));
/** The seat's table row by its name alone: at a width with no NOW column, the STATE cell carries the tool in place of "working". */
const secRow = (lines: string[]) => lines.filter((l) => / sec\b/.test(l) && !l.includes("verify-sec"));

describe("the seat table names the running tool and how long it has run (workspaces-o9o.4)", () => {
  it("a seat 20 minutes into a Bash call reads ⚙ Bash 20m?, not a bare working (the hooks have not confirmed it for 15 min)", async () => {
    const f = fixture(open);
    const rows = seatRow(f.render(await f.read("rig"), "rig", START + 20 * MIN));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("⚙ Bash 20m?");
  });

  it("a confirmed call has no question mark, and the age follows the render clock", async () => {
    const f = fixture(busy);
    const snap = await f.read("rig");
    expect(seatRow(f.render(snap, "rig", START + 45_000))[0]).toContain("⚙ Bash 45s");
    expect(seatRow(f.render(snap, "rig", START + 3 * MIN))[0]).toContain("⚙ Bash 3m");
    expect(seatRow(f.render(snap, "rig", START + 3 * MIN))[0]).not.toContain("3m?");
    expect(seatRow(f.render(snap, "rig", START + 125 * MIN))[0]).toContain("⚙ Bash 2h 5m");
  });

  it("verify-qa F1: busy from hc status does not confirm the call: the question mark stays", async () => {
    const f = fixture(hcBusy);
    const row = seatRow(f.render(await f.read("rig"), "rig", START + 66 * MIN))[0];
    if (row === undefined) throw new Error("Expected seat row");
    expect(row).toContain("⚙ Bash 66m?");
  });

  it("two calls open: the oldest, then +1", async () => {
    const f = fixture(twoOpen);
    expect(seatRow(f.render(await f.read("rig"), "rig", START + 3 * MIN))[0]).toContain("⚙ Bash 3m +1");
  });

  it("no open call (a turn running between tools) and no posture at all: no tool cell", async () => {
    for (const posture of [turn, undefined]) {
      const f = fixture(posture);
      const rows = seatRow(f.render(await f.read("rig"), "rig", START + 3 * MIN));
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toContain("⚙");
    }
  });

  it("without a render clock the tool is named with no age, never a made-up one", async () => {
    const f = fixture(busy);
    const row = seatRow(f.render(await f.read("rig"), "rig", 0))[0];
    if (row === undefined) throw new Error("Expected seat row");
    expect(row).toContain("⚙ Bash");
    expect(row).not.toMatch(/⚙ Bash \d/);
  });

  it.each([84, 120, 160])("at %i columns no line overflows", async (cols) => {
    const f = fixture(open);
    for (const line of f.render(await f.read("rig"), "rig", START + 20 * MIN, cols)) expect(line.length).toBeLessThanOrEqual(cols);
  });
});

// workspaces-o9o.32, Jim's choice (both options, one rule): the tool stays in the table at every width, and when its cell is short the NAME
// shortens, never the age, the "?" or the "+N". With NOW in the table (120 columns) it is there; without (84, 100), STATE carries it.
describe("the running tool at every width: the name shortens, never the age or the \"?\" (workspaces-o9o.32)", () => {
  const longOpen: Posture = { ...open, tool: "WebSearch", line: "unknown: WebSearch started 16:05Z, 18 min ago, no end recorded",
    lineParts: [t("unknown: WebSearch started "), SLOT_START, t(", 18 min ago, no end recorded")] };

  it("at 120 columns a long name in the NOW cell keeps its age and its \"?\"", async () => {
    const f = fixture(longOpen);
    const row = secRow(f.render(await f.read("rig"), "rig", START + 18 * MIN, 120))[0];
    if (row === undefined) throw new Error("Expected sec row");
    expect(row).toMatch(/⚙\s?\S*… 18m\? /);
    expect(row).not.toMatch(/WebSearc… /);
  });

  it("where only the space does not fit, the space goes and the whole name stays", async () => {
    const f = fixture({ ...open, tool: "Write" });
    expect(secRow(f.render(await f.read("rig"), "rig", START + 18 * MIN, 120))[0]).toContain("⚙Write 18m? ");
  });

  it.each([84, 100])("at %i columns (no NOW column) the STATE cell carries the tool, its age and its \"?\"", async (cols) => {
    const short = fixture(open);
    expect(secRow(short.render(await short.read("rig"), "rig", START + 20 * MIN, cols))[0]).toContain("⚙ Bash 20m?");
    const long = fixture(longOpen);
    expect(secRow(long.render(await long.read("rig"), "rig", START + 18 * MIN, cols))[0]).toMatch(/⚙\s?\S*… 18m\? /);
  });

  it.each([84, 100])("the instance table at %i columns, which has no NOW column, carries it in STATE too", async (cols) => {
    const f = fixture(open);
    expect(secRow(f.render(await f.read("instance"), "instance", START + 20 * MIN, cols))[0]).toContain("⚙ Bash 20m?");
  });

  it.each([84, 100, 120])("a seat with no open call still reads its state at %i columns", async (cols) => {
    const f = fixture(turn);
    const row = secRow(f.render(await f.read("rig"), "rig", START + 3 * MIN, cols))[0];
    if (row === undefined) throw new Error("Expected sec row");
    expect(row).toContain("working");
    expect(row).not.toContain("⚙");
  });

  it.each([84, 100, 120])("at %i columns no line overflows with a long tool name", async (cols) => {
    const f = fixture(longOpen);
    for (const line of f.render(await f.read("rig"), "rig", START + 18 * MIN, cols)) expect(line.length).toBeLessThanOrEqual(cols);
  });
});

describe("the agent detail says it in words (workspaces-o9o.4)", () => {
  it("a confirmed call: tool, running time and start; the daemon's posture line with its times in the TUI's zone", async () => {
    const f = fixture(busy);
    const text = f.render(await f.read("agent"), "agent", START + 3 * MIN).join("\n").replace(/\s+/g, " ");
    expect(text).toMatch(/tool: Bash · running 3m · since \S/);
    expect(text).toContain("posture: busy: running Bash for 3 min (since 08:05 PST)");
  });

  // workspaces-9z6 (supersedes o9o.32's paired UTC clock): the posture line's times are shown in the TUI's zone, so the tool line and the
  // posture line beside it read as one start without a second, UTC form of the same instant.
  it("the tool line and the posture line name the start in the TUI's zone, with no UTC form left", async () => {
    const confirmed = fixture(busy);
    const text = confirmed.render(await confirmed.read("agent"), "agent", START + 3 * MIN).join("\n").replace(/\s+/g, " ");
    expect(text).toMatch(/tool: Bash · running 3m · since 2031-03-04 08:05:41 PST/);
    expect(text).toContain("posture: busy: running Bash for 3 min (since 08:05 PST)");
    expect(text).not.toMatch(/\d\d:\d\dZ/);
    const unconfirmed = fixture(open);
    const later = unconfirmed.render(await unconfirmed.read("agent"), "agent", START + 20 * MIN).join("\n").replace(/\s+/g, " ");
    expect(later).toMatch(/tool: Bash · started 2031-03-04 08:05:41 PST, 20m ago · no end recorded/);
    expect(later).not.toMatch(/\d\d:\d\dZ/);
  });

  it("another zone: the same instant reads in it", async () => {
    const f = fixture(busy);
    const text = f.render(await f.read("agent"), "agent", START + 3 * MIN, 160, "Europe/Berlin").join("\n").replace(/\s+/g, " ");
    expect(text).toContain("posture: busy: running Bash for 3 min (since 17:05 GMT+1)");
  });

  it("guard: every fixture's parts, in the daemon's own UTC form, are its line (the contract the daemon serves)", () => {
    const utc = (p: Posture, nowMs: number) => (p.lineParts ?? []).map((x) => ("text" in x ? x.text : formatPostureTime(x.instant === "at" ? p.at : p.toolStartedAt, nowMs))).join("");
    for (const p of [busy, open, turn, hcBusy, twoOpen]) expect(utc(p, START + 3 * MIN), p.line).toBe(p.line);
  });

  // workspaces-9z6 (verify-qa FAIL at 8a91a5ec9): two instants can print the same UTC token; each time is built from its own instant.
  const FALL_START = "2026-11-01T08:11:00.000Z"; // 01:11 PDT, before the LA fall-back
  const FALL_LATER = "2026-11-02T08:11:00.000Z"; // 00:11 PST, after it: the same "08:11Z"
  const FALL_NOW = Date.parse("2026-11-03T12:00:00.000Z");

  it("DST: a tool start before the fall-back reads in its own offset, though a later instant prints the same UTC token", () => {
    const p = deriveSeatPosture({ state: "running", reason: "stale_runtime_hook", evidenceSource: "runtime_hook", sampledAt: parseInstant(FALL_LATER), evidence: null, eventAt: parseInstant(FALL_LATER),
      rawEvent: "PreToolUse", rawSubtype: "Read", stale: true }, "claude-code", new Date(FALL_NOW), [{ callId: "call-1", tool: "Bash", startedAt: parseInstant(FALL_START) }]);
    expect(p.line).toBe("unknown: Bash started 11-01 08:11Z, 51 h 49 min ago, no end recorded");
    expect(localPostureLine(p.line, p.lineParts, p, "America/Los_Angeles", FALL_NOW)).toBe("unknown: Bash started 11-01 01:11 PDT, 51 h 49 min ago, no end recorded");
  });

  it("shared token: a line naming BOTH instants, each the same UTC token, gives each its own local time", () => {
    const open: Parameters<typeof withTerminalStatus>[0] = { kind: "unknown-open-turn", source: "runtime_hook", at: FALL_START, tool: "bash", toolStartedAt: FALL_START,
      toolConfirmed: false, otherOpenCalls: 0, line: "", lineParts: [] };
    const p = withTerminalStatus(open, { live: true, status: "working", sinceMs: Date.parse(FALL_LATER) }, new Date(FALL_NOW));
    expect(p.line).toBe("busy: working since 11-02 08:11Z (hc status); bash started 11-01 08:11Z, 51 h 49 min ago, no end recorded");
    expect(localPostureLine(p.line, p.lineParts, p, "America/Los_Angeles", FALL_NOW))
      .toBe("busy: working since 11-02 00:11 PST (hc status); bash started 11-01 01:11 PDT, 51 h 49 min ago, no end recorded");
  });

  it("DST, in the seat detail: verify-qa's case renders the tool start in its own offset, not the later instant's", async () => {
    const f = fixture({ kind: "unknown-open-turn", source: "runtime_hook", at: FALL_LATER, tool: "Bash", toolStartedAt: FALL_START, toolConfirmed: false,
      otherOpenCalls: 0, line: "unknown: Bash started 11-01 08:11Z, 51 h 49 min ago, no end recorded",
      lineParts: [t("unknown: Bash started "), SLOT_START, t(", 51 h 49 min ago, no end recorded")] });
    const text = f.render(await f.read("agent"), "agent", FALL_NOW).join("\n").replace(/\s+/g, " ");
    expect(text).toContain("posture: unknown: Bash started 11-01 01:11 PDT, 51 h 49 min ago, no end recorded");
    expect(text).not.toContain("11-01 11-02");
  });

  it("a slot whose instant is not a time: the line is shown as served, never with a hole", () => {
    expect(localPostureLine("idle: last hook Stop 16:05Z", [t("idle: last hook Stop "), SLOT_AT], { at: "pending" }, "America/Los_Angeles", START))
      .toBe("idle: last hook Stop 16:05Z");
  });

  it("a daemon that serves no parts: its line is shown as served, never rewritten", async () => {
    const f = fixture({ ...busy, lineParts: undefined }); // dropped from the served JSON, as an older daemon serves none
    const text = f.render(await f.read("agent"), "agent", START + 3 * MIN).join("\n").replace(/\s+/g, " ");
    expect(text).toContain("posture: busy: running Bash for 3 min (since 16:05Z)");
  });

  it("the local form: the time alone on the clock's local day, the date otherwise or with no clock, nothing for a value that is not a time", () => {
    expect(localClock(S, "America/Los_Angeles", START + 3 * MIN)).toBe("08:05 PST");
    expect(localClock(S, "America/Los_Angeles", START + 9 * 60 * MIN), "17:05 PST is still the start's local day").toBe("08:05 PST");
    expect(localClock(S, "America/Los_Angeles", START + 20 * 60 * MIN)).toBe("03-04 08:05 PST");
    expect(localClock(S, "America/Los_Angeles", 0)).toBe("03-04 08:05 PST");
    expect(localClock("not a time", "America/Los_Angeles", START)).toBeNull();
    expect(localClock(null, "America/Los_Angeles", START)).toBeNull();
  });

  it("past the start's day the daemon's line carries a date; the local form does too", async () => {
    const f = fixture({ ...open, line: "unknown: Bash started 03-04 16:05Z, 20 h ago, no end recorded",
      lineParts: [t("unknown: Bash started "), SLOT_START, t(", 20 h ago, no end recorded")] });
    const text = f.render(await f.read("agent"), "agent", START + 20 * 60 * MIN).join("\n").replace(/\s+/g, " ");
    expect(text).toMatch(/tool: Bash · started 2031-03-04 08:05:41 PST, 20h ago · no end recorded/);
    expect(text).toContain("posture: unknown: Bash started 03-04 08:05 PST, 20 h ago, no end recorded");
  });

  it("an unconfirmed call: started, how long ago, and no end recorded", async () => {
    const f = fixture(open);
    const text = f.render(await f.read("agent"), "agent", START + 20 * MIN).join("\n").replace(/\s+/g, " ");
    expect(text).toMatch(/tool: Bash · started \S.*, 20m ago · no end recorded/);
    expect(text).toContain("posture: unknown: Bash started 08:05 PST, 20 min ago, no end recorded");
  });

  it("verify-qa F1: hc busy with an unconfirmed call reads started and no end recorded, not running", async () => {
    const f = fixture(hcBusy);
    const text = f.render(await f.read("agent"), "agent", START + 66 * MIN).join("\n").replace(/\s+/g, " ");
    expect(text).toMatch(/tool: Bash · started \S.*, 66m ago · no end recorded/);
    expect(text).not.toMatch(/tool: Bash · running/);
    expect(text, "the hc start (a second earlier) and the call's start both read locally").toContain("posture: busy: working since 08:05 PST (hc status); Bash started 08:05 PST, 66 min ago");
  });

  it("two calls open: the detail says +1 more", async () => {
    const f = fixture(twoOpen);
    const text = f.render(await f.read("agent"), "agent", START + 3 * MIN).join("\n").replace(/\s+/g, " ");
    expect(text).toMatch(/tool: Bash · running 3m · since \S.* · \+1 more/);
  });

  it("no open call: no tool field, the posture line still shown", async () => {
    const f = fixture(turn);
    const text = f.render(await f.read("agent"), "agent", START + 3 * MIN).join("\n").replace(/\s+/g, " ");
    expect(text).not.toContain("tool:");
    expect(text).toContain("posture: busy: turn running, last hook PostToolUse 08:05 PST");
  });
});
