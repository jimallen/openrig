import { damagedPhrase } from "./damaged.js";
import { displayHostUrl } from "@openrig/daemon/host-url-display";
import { scopedAttentionWords, count, decidedByWord, evidenceSourceWord, formatActorWithProvenance, isRelayedProvenance, noun, plainWords, RELAYED_PROVENANCE_DETAIL, rigStateWord, seatStateWord, seatsOf } from "./words.js";
import { helpScreen } from "./commands/help.js";
import { commandFocusVisible } from "./motion.js";
import { attentionLines } from "./attention/attention-model.js";
import { fileLines, externalLines, fileTargetForPath, referenceLines, referenceAction } from "./reading.js";
import { displayTime, hostTimeZone, localPostureLine } from "./time.js";
import { startupLines, type StartupState } from "./startup-lines.js";
import { configLines } from "./config/config-model.js";
import { connectionsLines } from "./connections/connections-model.js";
import { usageLines } from "./usage/usage-model.js";
import { usageHostsLines } from "./usage/usage-hosts-model.js";
import { costLines } from "./cost/cost-model.js";
// Hand-rolled ANSI renderer (Phase-0 substrate decision). Pure function:
// (state, snapshot) → {lines, hitMap, explorerRows}. BOTH panes emit hit
// targets — explorer rows AND content-pane surfaces (table rows, view tabs,
// agent-refs, Needs-You items) — so a mouse click anywhere resolves to the
// SAME semantic actions commands produce (PIN 1). Isolated seam: a substrate
// swap touches only this module (spike verdict revisit trigger).
import { computeExplorerRows, findAgent, findSpec, findAgentBySession, agentsRunningSpec, agentsRunningSpecTargets, specDetailArrowsScroll } from "./state.js";
import { seatMemberName } from "./seat-names.js";
import { scopesContentLines } from "./scopes/scopes-model.js";
import { executionContentLines, executionSliceStripLines } from "./execution/execution-model.js";
import { navigatorDisplay, navigatorNaturalWidth } from "./navigator.js";
import { specGraph } from "./specs/graph.js";
import { launchCommand } from "./specs/launch-command.js";
import { renderGraphStyle } from "./topology/render-graph.js";
import { buildPulseModel } from "./pulse/pulse-model.js";
import { renderPulseView, pulseLaneTargets } from "./pulse/render-pulse.js";
import { renderCrashCartView, renderUnverifiedView, renderRestoreLifecycleView, renderConfirmBanner } from "./crash-cart/render-crash-cart.js";
import type { RestoreLifecycleVM } from "./crash-cart/restore-lifecycle.js";
import { buildLedgerExplorer } from "./crash-cart/ledger-explorer.js";
import type { CrashCartModel } from "./crash-cart/crash-cart-model.js";
import type { DaemonState, DaemonUnverifiedEvidence } from "./crash-cart/contract.js";
import { runtimeMarkSegs } from "./topology/runtime-marks.js";
import { barCells, flashActive, reducedMotion, spinnerFrame } from "./motion.js";
import { explorerWidth, middleEllipsis, MOTION_FRAME_MS } from "./visual-layout.js";
import type { ColorMode, Token } from "./theme.js";
import { terminalLines } from "./terminals/terminal-model.js";
import { detailPage, fieldLine, sectionRule, listItem, alignedRow, LABEL_W, wrapDetailLines, type Field } from "./detail.js";
import { healthAgentLines, healthDetailLines, healthListLines, healthSummaryLine } from "./health/health-model.js";
import type { Action, AgentRow, FleetSnapshot, LoadState, RecentTransitionSnap, RigNode, RowFlash, Screen, ViewState } from "./types.js";

interface ContentLine {
  text: string;
  /** dispatched when this line is clicked (open/navigate class only) */
  action?: Action | undefined;
  /** sub-line click zones (content-relative indices); matched before `action`.
   * BR-9: zone actions are drive-structure only (lifecycle + navigation). */
  zones?: { start: number; end: number; action: Action }[] | undefined;
  /** workspaces-i2k: clickable by mouse only, never a keyboard selection target (the scroll indicator): the selection stays on a
   *  shown content row, the marker is never drawn into this line, and Enter never acts on it. */
  mouseOnly?: boolean;
  /** slice-17: token segments for canvas-rendered rows (graph view) */
  segs?: { text: string; token?: import("./theme.js").Token | undefined; bold?: boolean; bg?: import("./theme.js").Token | undefined }[] | undefined;
}

function pad(text: string | number | null | undefined, width: number): string {
  const t = String(text ?? "");
  if (t.length <= width) return t + " ".repeat(width - t.length);
  // never hard-clip mid-word: any truncation reads as an ellipsis (glance honesty)
  return t.slice(0, Math.max(width - 1, 0)) + "…";
}

/** workspaces-tnr: a name cut to fit keeps its start AND its end ("release-co…-secondary"), so names sharing a long prefix still read differently. */
function padMiddle(text: string | number | null | undefined, width: number): string {
  const t = String(text ?? "");
  if (t.length <= width) return t + " ".repeat(width - t.length);
  if (width < 4) return pad(t, width);
  return middleEllipsis(t, width);
}

function padLeft(text: string | number | null | undefined, width: number): string {
  const t = String(text ?? "");
  if (t.length <= width) return " ".repeat(width - t.length) + t;
  return t.slice(0, Math.max(width - 1, 0)) + "…";
}

type Align = "left" | "right";
type AgentColumnKey = "rig" | "pod" | "seat" | "runtime" | "model" | "context" | "status" | "queue" | "work" | "now" | "actions";
type AgentColumn = [key: AgentColumnKey, name: string, width: number, align: Align];

function columnsWidth(columns: AgentColumn[]): number {
  return columns.reduce((total, [, , width]) => total + width + 1, -1);
}

/** workspaces-o9o.32 (Jim): how wide STATE is in a table with no NOW column, where it carries a running tool ("⚙ Bash 20m?" is 11). */
const STATE_WITH_TOOL = 12;

function agentColumns(contentWidth: number): AgentColumn[] {
  if (contentWidth >= 110) return [
    ["pod", "POD", 8, "left"], ["seat", "SEAT", 15, "left"], ["runtime", "RT", 4, "left"],
    ["model", "MODEL", 12, "left"], ["context", "CTX", 8, "right"], ["status", "STATE", 11, "left"],
    ["queue", "Q", 3, "right"], ["work", "WORK", 15, "left"], ["now", "NOW", 27, "left"],
    ["actions", "ACTIONS", 14, "left"],
  ];
  if (contentWidth >= 88) return [
    ["pod", "POD", 6, "left"], ["seat", "SEAT", 12, "left"], ["runtime", "RT", 3, "left"],
    ["model", "MODEL", 8, "left"], ["context", "CTX", 6, "right"], ["status", "STATE", 9, "left"],
    ["queue", "Q", 2, "right"], ["work", "WORK", 8, "left"], ["now", "NOW", 11, "left"],
    ["actions", "ACTIONS", 14, "left"],
  ];
  // At 84x28 the L2 content pane is 58 cells. The three explicitly deferred
  // columns (MODEL/NOW/ACTIONS) move to drill; identity, state and work remain.
  // workspaces-o9o.32 (Jim): with no NOW column STATE carries a running tool, so it is STATE_WITH_TOOL wide.
  const fixed = 6 + 12 + 3 + 5 + STATE_WITH_TOOL + 2 + 6; // widths + separators, excluding WORK
  return [
    ["pod", "POD", 6, "left"], ["seat", "SEAT", 12, "left"], ["runtime", "RT", 3, "left"],
    ["context", "CTX", 5, "right"], ["status", "STATE", STATE_WITH_TOOL, "left"], ["queue", "Q", 2, "right"],
    ["work", "WORK", Math.max(4, contentWidth - fixed), "left"],
  ];
}

function instanceAgentColumns(contentWidth: number): AgentColumn[] {
  if (contentWidth >= 110) return [
    ["rig", "RIG", 13, "left"], ["pod", "POD", 8, "left"], ["seat", "SEAT", 14, "left"],
    ["runtime", "RT", 3, "left"], ["context", "CTX", 7, "right"], ["status", "STATE", 10, "left"],
    ["queue", "Q", 2, "right"], ["work", "WORK", 12, "left"], ["now", "NOW", Math.max(18, contentWidth - 78), "left"],
  ];
  if (contentWidth >= 78) return [
    ["rig", "RIG", 10, "left"], ["pod", "POD", 6, "left"], ["seat", "SEAT", 12, "left"],
    ["runtime", "RT", 3, "left"], ["context", "CTX", 5, "right"], ["status", "STATE", STATE_WITH_TOOL, "left"],
    ["queue", "Q", 2, "right"], ["work", "WORK", Math.max(8, contentWidth - 54 - (STATE_WITH_TOOL - 9)), "left"],
  ];
  const fixed = 8 + 5 + 11 + 2 + 5 + STATE_WITH_TOOL + 2 + 7;
  return [
    ["rig", "RIG", 8, "left"], ["pod", "POD", 5, "left"], ["seat", "SEAT", 11, "left"],
    ["runtime", "RT", 2, "left"], ["context", "CTX", 5, "right"], ["status", "STATE", STATE_WITH_TOOL, "left"],
    ["queue", "Q", 2, "right"], ["work", "WORK", Math.max(4, contentWidth - fixed), "left"],
  ];
}

/** workspaces-tnr: the identity columns, in the order they take width. */
const NAME_KEYS: AgentColumnKey[] = ["seat", "pod", "rig"];
/** workspaces-tnr: what NOW and WORK keep when a name needs their width. */
const NAME_DONOR_FLOORS: [AgentColumnKey, number][] = [["now", 14], ["work", 8]];

/** workspaces-tnr: each identity column widens to its longest cell in the rows drawn, first into width the
 * table leaves unused, then from NOW and WORK down to their floors, so a name stands in full whenever the
 * pane has room for it. Columns whose cells fit keep their tier width. */
function fitNameColumns(columns: AgentColumn[], contentWidth: number, cells: Partial<Record<AgentColumnKey, string[]>>): AgentColumn[] {
  const fitted = columns.map(([key, name, width, align]): AgentColumn => [key, name, width, align]);
  let spare = Math.max(0, contentWidth - columnsWidth(fitted));
  for (const key of NAME_KEYS) {
    const column = fitted.find(([k]) => k === key);
    if (!column) continue;
    let want = Math.max(0, ...(cells[key] ?? []).map((cell) => cell.length)) - column[2];
    const fromSpare = Math.max(0, Math.min(want, spare));
    column[2] += fromSpare;
    spare -= fromSpare;
    want -= fromSpare;
    for (const [donorKey, floor] of NAME_DONOR_FLOORS) {
      const donor = fitted.find(([k]) => k === donorKey);
      if (!donor || want <= 0) continue;
      const give = Math.min(want, Math.max(0, donor[2] - floor));
      donor[2] -= give;
      column[2] += give;
      want -= give;
    }
  }
  return fitted;
}

function tableRow(columns: AgentColumn[], cells: Partial<Record<AgentColumnKey, string | number | null>>): string {
  return columns.map(([key, , width, align]) =>
    align === "right" ? padLeft(cells[key], width) : NAME_KEYS.includes(key) ? padMiddle(cells[key], width) : pad(cells[key], width)).join(" ");
}

function runtimeShort(runtime: string): string {
  if (/claude/i.test(runtime)) return "cl";
  if (/codex/i.test(runtime)) return "cx";
  if (/terminal/i.test(runtime)) return ">_";
  if (/human/i.test(runtime)) return "hu";
  return runtime.slice(0, 2) || "—";
}

function nonEmpty(value: string | null | undefined): string | undefined {
  return value !== null && value !== undefined && value.length > 0 ? value : undefined;
}

/** Tables optimize for glance width; details retain the canonical model id. */
function tableModel(model: string | null | undefined): string {
  return nonEmpty(model?.replace(/^claude-/i, "")) ?? "—";
}

function contextCompact(value: number | null, narrow: boolean): string {
  if (value == null) return "—";
  if (narrow) return `${String(value)}%`;
  const filled = Math.max(0, Math.min(3, Math.round(value / 33.4)));
  return `${String(value)}%${"▪".repeat(filled)}${"▫".repeat(3 - filled)}`;
}

/** workspaces-egy6.6: the daemon's attention count for these rigs (the sum of the ps read's attentionCount), or null when any rig's was not served. */
function daemonAttention(rigs: readonly RigNode[]): number | null {
  let total = 0;
  for (const rig of rigs) {
    if (rig.inventoryNotLoaded) continue; // its seats are not read, so none are counted (the host line says so)
    if (rig.attentionCount === undefined) return null;
    total += rig.attentionCount;
  }
  return total;
}

/** workspaces-rxk: " · N terminal seat(s)" for rigs that have terminal (non-agent) seats, so no seat count leaves them out in silence. */
function terminalCount(rigs: readonly RigNode[]): string {
  const n = rigs.reduce((count, rig) => count + (rig.terminals?.length ?? 0), 0);
  return n ? ` · ${String(n)} terminal ${n === 1 ? "seat" : "seats"}` : "";
}

function operationalState(status: string, motion: MotionCtx): { mark: string; word: string } {
  // workspaces-yqr2: the words are seatStateWord's (words.ts), so the rig's word reads the same ones; the marks stay here
  const key = status.toLowerCase().replaceAll("_", "-");
  const word = seatStateWord(status);
  if (key === "active" || key === "working" || key === "running") {
    if (!motion.reduced) motion.used = true;
    return { mark: motion.reduced ? "●" : motion.frame, word };
  }
  if (key === "attention-required" || key === "needs-attention" || key === "needs-input" || key === "model-error") return { mark: "◐", word };
  // workspaces-0xml: held, ◐ as the graph draws it; the seat detail names the reason
  if (key === "held") return { mark: "◐", word };
  if (key === "blocked") return { mark: "⚑", word };
  // workspaces-f4v: a launch that did not complete. ✕ (the launch stopped), never ◐ (a seat asking a question); the seat
  // detail's LAUNCH section carries the daemon's reason and fix.
  if (key === "launch-blocked") return { mark: "✕", word };
  if (key === "failed" || key === "down") return { mark: "✕", word };
  if (key === "idle") return { mark: "·", word };
  if (key === "detached") return { mark: "○", word };
  // workspaces-7nh: stopped on purpose (rig down); neutral ○, named for what it is.
  if (key === "stopped") return { mark: "○", word };
  return { mark: "?", word };
}

/** workspaces-m4z: text outside the animated tables reads a seat's state still: reduced motion, so the mark never spins. */
const STILL: MotionCtx = { frame: "●", reduced: true, used: false, loading: false, unreachable: false, nowMs: 0 };


/** workspaces-yqr2: a spec consumer's rig's seats, from the snapshot (its host's rig of that name, else any rig of that name);
 * none when the snapshot loaded no seats for it, so rigStateWord falls back to the daemon's word. */
function consumerRigSeats(snap: FleetSnapshot, consumer: { rig: string; host?: string | null }): { status: string }[] {
  const rigs = snap.hosts.flatMap((h) => h.rigs.filter((r) => r.name === consumer.rig).map((r) => ({ host: h.name, rig: r })));
  const found = rigs.find((r) => r.host === consumer.host) ?? rigs[0];
  return found ? seatsOf(found.rig) : [];
}

/** workspaces-dcz8: the activity oracle's values (ActivityValue, and the served display's needs-input) in words. They are not the
 *  rig table's states: the table's words do not know idle-at-prompt, which read "unknown" (an m4z regression). A value that is not
 *  the oracle's (the hook's own state, or the table's status the line falls back to) keeps the table's words. */
const ORACLE_ACTIVITY_WORDS: ReadonlyMap<string, string> = new Map([
  ["idle-at-prompt", "idle"],
  ["working", "working"],
  ["needs-input", "needs you"],
  ["unknown", "unknown"],
]);
function activityWord(value: string): string {
  return ORACLE_ACTIVITY_WORDS.get(value) ?? seatStateWord(value);
}

function queueFacts(snap: FleetSnapshot, session: string | null | undefined): { count: number; work: string; now: string } {
  if (!session) return { count: 0, work: "—", now: "—" };
  const sources: ["needs you" | "blocked" | "working" | "queued", FleetSnapshot["attention"]][] = [
    ["needs you", snap.attention], ["blocked", snap.blocked], ["working", snap.inProgress], ["queued", snap.pending],
  ];
  const rows: { role: string; row: FleetSnapshot["attention"][number] }[] = [];
  const seen: Set<string> = new Set();
  for (const [role, items] of sources) for (const row of items) {
    if (row.destinationSession !== session || seen.has(row.qitemId)) continue;
    seen.add(row.qitemId);
    rows.push({ role, row });
  }
  const primary = rows[0];
  if (!primary) return { count: 0, work: queueIncomplete(snap) ? "unknown" : "—", now: queueIncomplete(snap) ? "not in sample" : "—" };
  const slice = primary.row.tags?.find((tag) => tag.startsWith("slice:"))?.slice("slice:".length);
  // OF-146: a damaged row's tags read null because they could not be read, so "no slice" is unknown, not "—".
  const damaged = damagedPhrase(primary.row);
  const work = damaged && !slice ? "unknown" : slice?.match(/^OPR(?:\.\d+){3}\.(\d+)$/)?.[1]
    ? `S${slice.slice(slice.lastIndexOf(".") + 1)}`
    : slice ?? "—";
  const summary = nonEmpty(primary.row.summary?.trim()) ?? primary.row.body.split("\n").find((line) => line.trim())?.trim() ?? primary.row.qitemId;
  const now = `${damaged ? `${damaged} · ` : ""}${primary.role === "working" ? summary : `${primary.role} · ${summary}`}`;
  return { count: rows.length, work, now };
}

function queueIncomplete(snap: FleetSnapshot): boolean {
  return snap.queueCoverage === "partial" || snap.queueCoverage === "unavailable";
}

function queueCount(snap: FleetSnapshot, count: number): string | number {
  return queueIncomplete(snap) ? count ? `${String(count)}+` : "?" : count || "·";
}

function queueSampleLines(snap: FleetSnapshot, width: number): ContentLine[] {
  return queueIncomplete(snap) ? wrapDetailLines([
    { text: snap.queueCoverage === "unavailable" ? "Queue sample incomplete: a list read failed." : "Queue sample may be incomplete: a list reached its cap." },
    { text: "Counts are lower bounds; unlisted work is unknown." },
  ], width) : [];
}

function number(value: number | null | undefined): string {
  return value == null ? "—" : value.toLocaleString("en-US");
}

function wrapDetailValue(label: string, value: string, width: number): ContentLine[] {
  const prefix = `  ${`${label}:`.padEnd(LABEL_W)} `;
  const continuation = " ".repeat(prefix.length);
  const room = Math.max(8, width - prefix.length);
  const words = value.trim().split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let line = "";
  for (const raw of words) {
    let word = raw;
    while (word.length > room) {
      if (line) { chunks.push(line); line = ""; }
      chunks.push(word.slice(0, room));
      word = word.slice(room);
    }
    if (!word) continue;
    if (!line) line = word;
    else if (line.length + word.length + 1 <= room) line += ` ${word}`;
    else { chunks.push(line); line = word; }
  }
  if (line) chunks.push(line);
  return (chunks.length ? chunks : [""]).map((chunk, index) => ({ text: `${index === 0 ? prefix : continuation}${chunk}` }));
}

function rowsForAgent(session: string, sources: FleetSnapshot["attention"][]): FleetSnapshot["attention"] {
  const rows: FleetSnapshot["attention"] = [];
  const seen: Set<string> = new Set();
  for (const source of sources) for (const row of source) {
    if (row.destinationSession !== session || seen.has(row.qitemId)) continue;
    seen.add(row.qitemId);
    rows.push(row);
  }
  return rows;
}

function workRows(rows: FleetSnapshot["attention"], width: number, incomplete = false): ContentLine[] {
  if (rows.length === 0) return [fieldLine({ label: "rows", value: incomplete ? "not in sample; work unknown" : "none in the served bounded lists" })];
  return rows.flatMap((row) => {
    const summary = nonEmpty(row.summary?.trim()) ?? row.body.split("\n").find((line) => line.trim())?.trim() ?? "no summary served";
    const damaged = damagedPhrase(row);
    return [
      ...wrapDetailValue("qitem", `${row.qitemId} · ${row.state}`, width),
      ...(damaged ? wrapDetailValue("damaged", `${damaged} · what is blank here is unknown, not empty`, width) : []),
      ...wrapDetailValue("work", summary, width),
      ...(row.blockedOn ? wrapDetailValue("blocker", `blocked on ${row.blockedOn}`, width) : []),
    ];
  });
}

function agentDetailLines(
  snap: FleetSnapshot,
  found: NonNullable<ReturnType<typeof findAgent>>,
  contentWidth: number,
  timeZone = hostTimeZone(),
  nowMs = 0,
): ContentLine[] {
  const { agent, rig, pod } = found;
  const session = agent.session;
  // workspaces-o9o.4: the open tool call, aged on the render clock; unconfirmed past the hook freshness window.
  const tool = agent.runningTool ?? null;
  const toolAgeText = tool ? toolAge(tool.since, nowMs) : null;
  // workspaces-9z6 (supersedes o9o.32's paired UTC clock): the posture line beside this one now reads in the same zone, so the start is
  // given once, in the TUI's zone.
  const toolStart = tool ? displayTime(tool.since, timeZone) : "";
  const toolValue = tool
    ? tool.confirmed
      ? `${tool.name} · running${toolAgeText ? ` ${toolAgeText}` : ""} · since ${toolStart}${tool.more ? ` · +${String(tool.more)} more` : ""}`
      : `${tool.name} · started ${toolStart}${toolAgeText ? `, ${toolAgeText} ago` : ""} · no end recorded${tool.more ? ` · +${String(tool.more)} more` : ""}`
    : null;
  const specInLibrary = !!agent.spec && !!findSpec(snap, agent.spec, "agent");
  const currentRows = session ? rowsForAgent(session, [snap.attention, snap.blocked, snap.inProgress]) : [];
  const pendingRows = session ? rowsForAgent(session, [snap.pending]) : [];
  const recentRows = session ? rowsForAgent(session, [snap.recentlyFinished]) : [];
  const needs = session ? snap.needs.filter((item) => item.target === session) : [];
  const visibleAssigned = new Set([...currentRows, ...pendingRows].map(row => row.qitemId)).size;
  const assigned = agent.assignedWorkCount ?? visibleAssigned;
  const pending = agent.pendingWorkCount ?? pendingRows.length;
  const inProgress = agent.inProgressWorkCount ?? currentRows.filter((row) => row.state === "in-progress").length;
  const blocked = agent.blockedWorkCount ?? currentRows.filter((row) => row.state === "blocked").length;
  const context = agent.context;
  const meterWidth = Math.max(10, Math.min(36, contentWidth - 24));
  const rtName = (({ runtime }: { runtime?: string | null }) => runtime ?? "unknown")(agent);
  const rtSegs = [
    { text: "  " },
    { text: "runtime:", token: "dim" as const },
    { text: " ".repeat(LABEL_W - "runtime:".length + 1) },
    { text: rtName },
    { text: "  " },
    ...runtimeMarkSegs(agent.runtime),
  ];
  const runtimeLine: ContentLine = { text: rtSegs.map((segment) => segment.text).join(""), segs: rtSegs };
  const activityReason = agent.activity?.needsInput?.reason ?? agent.activity?.signalReason ?? null;
  const headerState = operationalState(agent.status, STILL);
  // workspaces-2dr: the daemon arbitrates activity only from evidence its rung inventory names (hooks for claude-code and codex; tmux
  // sampling otherwise), so a seat whose runtime hook says it needs input can arbitrate to unknown. The header and NEEDS YOU read the
  // hook (workspaces-neg); the activity line says what the hook says too, and names it as the source.
  const hookState = agent.activity?.signalState ?? null;
  const activityValue = agent.activity?.activity === "unknown" && hookState != null && hookState !== "unknown"
    ? `${seatStateWord(hookState)} (runtime hook; the activity oracle has no evidence)`
    : activityWord(agent.activity?.activity ?? agent.status);
  // workspaces-neg: the same fact the rig table's "needs you" reads (the served display needs-input, or the seat's own
  // runtime hook when the arbitrated count is not authoritative for its runtime), so the two never disagree.
  // The Feed also lists a seat whose table state ranks above needs-input (blocked, failed, attention), and never one stopped on purpose
  // or detached (verify-screen, 2nd review): the count here follows the same states.
  const tableNeedsYou = agent.status === "launch_blocked" || agent.status === "failed" || agent.status === "attention_required";
  // workspaces-0xml: a held seat's NEEDS YOU names why the daemon holds it
  const heldFor = agent.status === "held" ? agent.heldReason ?? "the daemon holds this seat; no reason served" : null;
  const nothingToAnswer = agent.status === "stopped" || agent.status === "detached";
  const waitingOnInput = !nothingToAnswer && !tableNeedsYou && ((agent.activity?.needsInput?.count ?? 0) > 0 || agent.status === "needs_input");
  const needsRows = needs.length > 0
    ? needs.flatMap((item) => [
      ...wrapDetailValue("qitem", item.qitemId ?? "no actionable qitem id served", contentWidth),
      ...wrapDetailValue("reason", item.detail, contentWidth),
      ...(item.unblocks ? wrapDetailValue("action", `unblocks ${item.unblocks}`, contentWidth) : []),
      ...(item.evidenceRef ? wrapDetailValue("evidence", item.evidenceRef, contentWidth) : []),
    ])
    : heldFor != null
      ? wrapDetailValue("held", heldFor, contentWidth)
    : tableNeedsYou
      ? wrapDetailValue("reason", agent.latestError ?? (agent.status === "attention_required" ? "the seat needs attention; no error served" : "the launch did not complete; no error served"), contentWidth)
    : waitingOnInput
      ? wrapDetailValue("reason", plainWords(agent.activity?.needsInput?.reason ?? agent.activity?.signalReason ?? "input required; no reason served"), contentWidth)
      : [fieldLine({ label: "state", value: "none on the served projections" })];

  return [
    // workspaces-f4v review / workspaces-m4z: the header names the seat's state as the tables do (mark and word: "✕ blocked",
    // "◐ needs you"), never by its raw token.
    ...detailPage({ text: `agent ${agent.name} · ${headerState.mark} ${headerState.word}` }, [
      // workspaces-f4v: first, because it is why the seat is not working: the daemon's latestError, verbatim and in full.
      ...(agent.status === "launch_blocked" ? [{
        title: "LAUNCH · blocked",
        lines: agent.latestError
          ? [
              ...wrapDetailValue("reason", agent.latestError, contentWidth),
              // workspaces-daw: the fix the daemon names is a CLI command, and the TUI has no action for it, so say where it runs.
              ...(/\brig [a-z]/.test(agent.latestError)
                ? wrapDetailValue("fix", "run the rig command named above in a shell; the TUI has no action for it", contentWidth)
                : []),
            ]
          : [fieldLine({ label: "reason", value: "the daemon served no launch error for this seat" })],
      }] : []),
      {
        title: `CONTEXT · ${context == null ? "unknown" : `${String(context)}%`}`,
        lines: [
          fieldLine({ label: "meter", value: context == null ? "— (not yet known)" : `${String(context)}% used  ${barCells(context / 100, meterWidth)}` }),
          fieldLine({ label: "tokens", value: `${number(agent.totalInputTokens)} input · ${number(agent.totalOutputTokens)} output · ${number(agent.contextWindowSize)} window` }),
          runtimeLine,
          ...(agent.attach ? [fieldLine({ label: "attach", value: agent.attach })] : []),
          fieldLine({ label: "terminal", value: `Open terminals ▸ pod ${pod.name}`, link: { type: "act", act: "open-terminal", view: `pod:${rig.name}/${pod.name}` } }),
        ],
      },
      {
        title: "CURRENT ACTIVITY",
        // workspaces-r1r: these rows wrap under their label (they were clipped at the pane edge, so at 80 columns the posture lost its
        // since-time, the part that says how long the seat has waited).
        lines: [
          ...wrapDetailValue("activity", activityValue, contentWidth),
          ...(toolValue ? wrapDetailValue("tool", toolValue, contentWidth) : []),
          // workspaces-9z6: the daemon's line, each of its times built from its own instant in the TUI's zone
          ...(agent.postureLine ? wrapDetailValue("posture", localPostureLine(agent.postureLine, agent.postureLineParts ?? null, { at: agent.postureAt, toolStartedAt: agent.postureToolStartedAt }, timeZone, nowMs), contentWidth) : []),
          ...(activityReason ? wrapDetailValue("reason", plainWords(activityReason), contentWidth) : []),
          ...(agent.activity?.decidedBy ? wrapDetailValue("decided by", decidedByWord(agent.activity.decidedBy), contentWidth) : []),
          ...(agent.activity?.signalSource || agent.activity?.signalReason ? wrapDetailValue("signal", `${agent.activity.signalSource ? evidenceSourceWord(agent.activity.signalSource) : "unknown"} · ${agent.activity.signalReason ? plainWords(agent.activity.signalReason) : "no reason"}`, contentWidth) : []),
          ...(agent.activity?.eventAt ? wrapDetailValue("changed", displayTime(agent.activity.eventAt, timeZone), contentWidth) : []),
        ],
      },
      {
        title: "HEALTH",
        lines: healthAgentLines(snap, {
          kind: "seat",
          rigId: rig.id ?? rig.name,
          seatId: agent.nodeId ?? null,
          seatName: agent.name,
          local: found.host === snap.hosts[0],
        }, contentWidth),
      },
      { title: `CURRENT WORK · ${String(currentRows.length)}${queueIncomplete(snap) ? " sampled" : ""}`, lines: workRows(currentRows, contentWidth, queueIncomplete(snap)) },
      {
        title: "QUEUE",
        lines: [
          ...queueSampleLines(snap, contentWidth),
          ...wrapDetailValue("depth", `${String(agent.assignedWorkCount == null && queueIncomplete(snap) ? `${String(assigned)}+` : assigned)} assigned · ${String(agent.pendingWorkCount == null && queueIncomplete(snap) ? `${String(pending)}+` : pending)} pending · ${String(agent.inProgressWorkCount == null && queueIncomplete(snap) ? `${String(inProgress)}+` : inProgress)} in progress · ${String(agent.blockedWorkCount == null && queueIncomplete(snap) ? `${String(blocked)}+` : blocked)} blocked`, contentWidth),
          ...(agent.assignedWorkCount == null ? wrapDetailValue("basis", `${count(visibleAssigned, "row")} visible in bounded list reads; complete count not served`, contentWidth) : []),
        ],
      },
      { title: `UP NEXT · ${String(pending)}${queueIncomplete(snap) ? " · sampled rows" : ""}`, lines: workRows(pendingRows, contentWidth, queueIncomplete(snap)) },
      // workspaces-0xml (verify-screen3): the count follows the rows: a hold is one thing to answer, as a blocked launch is
      { title: `NEEDS YOU · ${String(needs.length || (heldFor != null || tableNeedsYou ? 1 : waitingOnInput ? ((agent.activity?.needsInput?.count ?? 0) > 0 ? agent.activity?.needsInput?.count ?? 1 : 1) : 0))}`, lines: needsRows },
      ...(recentRows.length ? [{ title: "RECENTLY FINISHED · bounded window", lines: workRows(recentRows, contentWidth) }] : []),
      {
        title: "SEAT",
        fields: [
          { label: "host", value: found.host.name },
          { label: "rig", value: rig.name },
          { label: "pod", value: pod.name },
        ],
        lines: [
          fieldLine({ label: "cwd", value: agent.cwd ?? "— (not served)" }),
        ],
      },
      {
        title: "SPEC · effective seat binding",
        fields: [specInLibrary
          ? { label: "spec", value: agent.spec, link: { type: "cross", kind: "spec-of", name: agent.name, target: { host: found.host.name, rig: rig.name, pod: pod.name } } }
          : { label: "spec", value: agent.spec ? `${agent.spec}  (not in library)` : "—" }],
        lines: [
          ...wrapDetailValue("profile", agent.profile ?? "not served", contentWidth),
          ...wrapDetailValue("version", agent.specVersion ?? "not served", contentWidth),
          ...wrapDetailValue("source hash", agent.specHash ?? "not served", contentWidth),
          ...wrapDetailValue("basis", "Served seat binding; the authored library may have changed since launch.", contentWidth),
        ],
      },
    ]),
  ];
}

function pendingTag(state: ViewState): string {
  const pending = state.pendingDrill;
  return pending ? `  ▸ resolving ${pending.resource} "${pending.name}"…` : "";
}

function tabsLine(state: ViewState, suffix: string): ContentLine[] {
  // Each topology tab is its own click zone; `tab graph` = the topology graph
  // view (frame-01 hatchet mainline). workspaces-eo3: a zone starts at its
  // label's first letter, so the selection marker (spliced over the column
  // before a zone) lands on the label's own inner space ("[›TABLE ]", "›RECENT")
  // and never on the previous label's closing bracket. The click target is 2
  // columns narrower than the label; nothing on the line moves.
  const labels: [Extract<ViewState["viewTab"], "table" | "recent" | "overview" | "graph" | "health">, string][] = [
    ["table", state.viewTab === "table" ? "[ TABLE ]" : "  TABLE  "],
    ["recent", state.viewTab === "recent" ? "[ RECENT ]" : "  RECENT  "],
    ["overview", state.viewTab === "overview" ? "[ OVERVIEW ]" : "  OVERVIEW  "],
    ["graph", state.viewTab === "graph" ? "[ GRAPH ]" : "  GRAPH  "],
    ["health", state.viewTab === "health" ? "[ HEALTH ]" : "  HEALTH  "],
  ];
  const text = `${labels.map(([, label]) => label).join("")}   ${suffix}`;
  const zones: ContentLine["zones"] = [];
  let at = 0;
  for (const [tab, label] of labels) {
    zones.push({ start: at + 2, end: at + label.length, action: { type: "tab", tab } });
    at += label.length;
  }
  return [{ text, zones }];
}

function queueRows(snap: FleetSnapshot): FleetSnapshot["attention"] {
  return [...snap.attention, ...snap.blocked, ...snap.inProgress, ...snap.pending, ...snap.recentlyFinished];
}

function recentWorkText(snap: FleetSnapshot, row: RecentTransitionSnap): string {
  const qitem = queueRows(snap).find((candidate) => candidate.qitemId === row.qitemId);
  const work = nonEmpty(qitem?.summary?.trim()) ?? qitem?.body.split("\n").find((line) => line.trim())?.trim();
  // The recent row carries its own marker (the item may be older than any queue lane the snapshot holds), so either one marks it.
  const damaged = damagedPhrase(qitem) || damagedPhrase(row);
  return `${damaged ? `${damaged} · ` : ""}${nonEmpty(row.summary?.trim()) ?? nonEmpty(work) ?? "no work served"}`;
}

function agentDrillForSession(snap: FleetSnapshot, session: string): Action | undefined {
  const found = findAgentBySession(snap, session);
  return found
    ? { type: "drill", resource: "agent", name: found.agent.name, target: { host: found.host.name, rig: found.rig.name, pod: found.pod.name } }
    : undefined;
}

function recentTargetAction(snap: FleetSnapshot, row: RecentTransitionSnap): Action | undefined {
  if (row.targetKind === "mission") {
    if (snap.scopes?.some((mission) => mission.mission === row.target))
      return { type: "scopes-mission-open", mission: row.target };
  }
  if (row.targetKind === "slice") {
    for (const mission of snap.scopes ?? []) {
      const slice = mission.slices.find((candidate) => candidate.id === row.target || candidate.dirName === row.target);
      if (slice) return { type: "scopes-open", mission: mission.mission, slice: slice.dirName };
    }
  }
  const qitem = queueRows(snap).find((candidate) => candidate.qitemId === row.qitemId || candidate.qitemId === row.target);
  return (qitem ? agentDrillForSession(snap, qitem.destinationSession) : undefined)
    ?? agentDrillForSession(snap, row.actorSession)
    ?? (row.rig && snap.hosts.some((host) => host.rigs.some((rig) => rig.name === row.rig))
      ? { type: "drill", resource: "rig", name: row.rig }
      : undefined);
}

type RecentScope = { kind: "instance" } | { kind: "rig"; rig: string };

function recentScopeMatches(snap: FleetSnapshot, scope: RecentScope): boolean {
  const served = snap.recentTransitionsScope
    ?? (snap.recentTransitionsRig ? { kind: "rig" as const, rig: snap.recentTransitionsRig } : null);
  if (served?.kind !== scope.kind) return false;
  return scope.kind === "instance" || (served.kind === "rig" && served.rig === scope.rig);
}

function recentLines(snap: FleetSnapshot, scope: RecentScope, width: number, expanded: boolean, timeZone: string): ContentLine[] {
  if (!recentScopeMatches(snap, scope) || snap.recentTransitions == null) return [];
  const rows = expanded ? snap.recentTransitions : snap.recentTransitions.slice(-5);
  const lines: ContentLine[] = [
    ...(expanded ? [] : [{ text: "" }]),
    sectionRule(`RECENT · ${scope.kind === "instance" ? "instance" : `rig ${scope.rig}`}`, width),
    { text: "  Recorded queue changes · oldest to newest · Enter inspects" },
  ];
  if (rows.length === 0) return [...lines, { text: "  No recorded transitions in the current window." }];
  for (const row of rows) {
    const actor = formatActorWithProvenance(row.actorSession || "actor unknown", row.identityProvenance);
    lines.push(listItem(`${displayTime(row.ts, timeZone)} · #${String(row.transitionId)}`, { type: "recent-open", transitionId: row.transitionId }),
      { text: `    ${actor} · ${row.change || "change unknown"}` },
      { text: `    ${recentWorkText(snap, row)}` },
      { text: `    ${row.targetKind}: ${row.target}${scope.kind === "instance" ? ` · rig ${row.rig ?? "unknown"}` : ""}` },
      { text: "" });
  }
  return wrapDetailLines(lines, width);
}

function recentDetailLines(row: NonNullable<ViewState["recentOpen"]>, timeZone: string, snap: FleetSnapshot, width: number): ContentLine[] {
  const target = recentTargetAction(snap, row);
  return wrapDetailLines([
    { text: `Recent event #${String(row.transitionId)} · Esc returns` },
    fieldLine({ label: "when", value: displayTime(row.ts, timeZone) }),
    fieldLine({ label: "actor", value: formatActorWithProvenance(row.actorSession || "unknown", row.identityProvenance) }),
    ...(isRelayedProvenance(row.identityProvenance) ? [fieldLine({ label: "provenance", value: RELAYED_PROVENANCE_DETAIL })] : []),
    fieldLine({ label: "change", value: row.change || "unknown" }),
    fieldLine({ label: "work", value: recentWorkText(snap, row) }),
    fieldLine({ label: "target", value: `${row.targetKind}: ${row.target}` }),
    fieldLine({ label: "rig", value: row.rig ?? "not served" }),
    fieldLine({ label: "queue item", value: row.qitemId }),
    fieldLine({ label: "raw time", value: row.ts }),
    { text: "  This is the recorded change, not an independent check of its outcome." },
    ...(target ? [listItem("Related work / owner", target)] : [{ text: "  Related work is outside the current snapshot." }]),
    listItem("Back · Esc", { type: "back" }),
  ], width);
}

function timeZoneLines(state: ViewState, width: number): ContentLine[] {
  return wrapDetailLines([
    { text: "Local time · presentation setting" },
    fieldLine({ label: "timezone", value: state.timeZone }),
    ...(state.timeZoneWarning ? [{ text: `  ${state.timeZoneWarning}` }] : []),
    { text: "  Absolute times include date and zone. Daylight saving follows the named zone. Elapsed ages stay relative; source timestamps are unchanged." },
    { text: "" },
    { text: "  Change the persistent setting from the shell, then reopen this TUI:" },
    { text: "  rig config set ui.timezone Europe/London" },
    { text: "  rig config reset ui.timezone" },
    { text: "  rig config get ui.timezone --show-source" },
    { text: `  Default: this machine's timezone (${hostTimeZone()}). OPENRIG_UI_TIMEZONE overrides the file setting on this TUI's instance.` },
    listItem("Back · Esc", { type: "back" }),
  ], width);
}

function specTabsLine(state: ViewState): ContentLine {
  const active = state.viewTab === "graph" || state.viewTab === "topology" || state.viewTab === "yaml" ? state.viewTab : "configuration";
  const labels = ["graph", "topology", "configuration", "yaml"] as const;
  const parts = labels.map((tab) => ({ tab, label: tab === active ? `[ ${tab.toUpperCase()} ]` : `  ${tab.toUpperCase()}  ` }));
  const text = parts.map((p) => p.label).join(" ");
  return {
    text,
    zones: parts.map(({ tab, label }) => {
      const start = text.indexOf(label);
      return { start, end: start + label.length, action: { type: "tab", tab } };
    }),
  };
}

function stripAnsiCsi(text: string): string {
  if (!text.includes("\x1b")) return text;
  const [first = "", ...rest] = text.split("\x1b");
  let out = first;
  for (const part of rest) {
    const match = /^\[[0-9;?]*[A-Za-z]/.exec(part);
    out += match ? part.slice(match[0].length) : `\x1b${part}`;
  }
  return out;
}

function replaceControlCharsWithSpace(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : text.charAt(i);
  }
  return out;
}

function sourceProvenance(spec: FleetSnapshot["specs"][number]): string {
  if (spec.sourceType === "builtin") return "built-in library";
  if (spec.sourceType === "user_file") return "user library";
  return spec.sourceState === "library_item" ? "library" : "source unknown";
}

function specSourceLines(spec: FleetSnapshot["specs"][number], snap: FleetSnapshot): ContentLine[] {
  if (!spec.sourcePath) return [{ text: "Source path unavailable; no current-file claim." }];
  const target = fileTargetForPath(spec.resolvedSourcePath ?? spec.sourcePath, snap.fileRoots ?? []) ?? { root: "", path: spec.sourcePath };
  const lines = [fieldLine({ label: "source", value: `${displayPath(spec.sourcePath, 56)} · ${sourceProvenance(spec)}` }), listItem("View current source", { type: "file-open", target })];
  if (!target.root) lines.push({ text: "Source is not mapped to a configured readable root." });
  if (target.root) {
    lines.push({ text: `Readable root: ${target.root}` }, ...referenceLines(spec.description ?? "", target));
    const markdownLinks = new Set([...((spec.description ?? "").matchAll(/\[[^\]\n]+\]\(<?([^\s)>]+)/g))].map((match) => match[1]));
    // Prose paths stay relative to the named source, not an inferred checkout.
    for (const match of (spec.description ?? "").matchAll(/(?:[\w.-]+\/)+[\w.-]+\.(?:md|txt|ya?ml)(?:#[\w-]+)?/g)) {
      if (markdownLinks.has(match[0])) continue;
      lines.push(listItem(`Reference: ${match[0]} · relative to source`, referenceAction(target, match[0])));
    }
  }
  return lines;
}

function displayPath(path: string, max = 68): string {
  if (path.length <= max) return path;
  const parts = path.split("/").filter(Boolean);
  const kept: string[] = [];
  while (parts.length > 0) {
    const last = parts.at(-1);
    if (last === undefined) break;
    const candidate = [last, ...kept];
    if (`…/${candidate.join("/")}`.length > max) break;
    parts.pop();
    kept.unshift(last);
  }
  return `…/${kept.join("/")}`;
}

function wrappedList(prefix: string, values: string[], max = 84): ContentLine[] {
  if (values.length === 0) return [{ text: `${prefix}(none)` }];
  const lines: ContentLine[] = [];
  const indent = " ".repeat(prefix.length);
  let current = prefix;
  for (const value of values) {
    const addition = `${current === prefix ? "" : ", "}${value}`;
    if (current !== prefix && current.length + addition.length > max) {
      lines.push({ text: current });
      current = `${indent}${value}`;
    } else {
      current += addition;
    }
  }
  lines.push({ text: current });
  return lines;
}

/** field row whose value list wraps at the value column (label rhythm kept) */
function fieldWrapped(label: string, values: string[]): ContentLine[] {
  if (values.length === 0) return [fieldLine({ label, value: "(none)" })];
  const valueCol = 2 + 12 + 1; // indent + LABEL_W + gap — where field values start
  const [firstLine, ...rest] = wrappedList(" ".repeat(valueCol), values, 92);
  if (!firstLine) throw new Error("wrappedList returned no lines for non-empty values");
  const first = firstLine.text.slice(valueCol);
  return [fieldLine({ label, value: first }), ...rest];
}

/** S19 round-5 (guard): the loading spinner's frame for this render pass +
 * a used-flag so the entry loop knows the frame is time-driven and must keep
 * redrawing. `loading` is the refresh OWNER's explicit lifecycle — the ONLY
 * state the spinner may ride; settled absence (proven-empty or a NAMED read
 * failure) renders static honest text, never a fabricated pending claim. */
interface MotionCtx {
  frame: string;
  reduced: boolean;
  used: boolean;
  loading: boolean;
  /** workspaces-2d1: the daemon is not answering (LoadState.unreachable), so a page with nothing read will get nothing. */
  unreachable: boolean;
  /** The render clock (epoch ms; 0 when the caller gave none): ages an open tool call. */
  nowMs: number;
}

/** workspaces-2d1: what a page says when the daemon gave it no answer. */
const NO_ANSWER = "the daemon is not answering (named above) · S recovery";

/** workspaces-o9o.4: how long an open tool call has run, compact ("45s", "20m", "2h 5m"). Null without a clock or a readable start. */
function toolAge(since: string, nowMs: number): string | null {
  const start = Date.parse(since);
  if (!nowMs || !Number.isFinite(start)) return null;
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  if (sec < 60) return `${String(sec)}s`;
  const min = Math.floor(sec / 60);
  if (min < 120) return `${String(min)}m`;
  return min % 60 === 0 ? `${String(Math.floor(min / 60))}h` : `${String(Math.floor(min / 60))}h ${String(min % 60)}m`;
}

/**
 * A running tool in `width` cells: "⚙ Bash 20m" ("?" when its own start is past the freshness window, "+1" for other open calls). One rule
 * where it is short (workspaces-o9o.32, Jim): the space after ⚙ goes first, then the NAME shortens; the age, the "?" and the "+N" never do.
 */
function toolCell(tool: NonNullable<AgentRow["runningTool"]>, nowMs: number, width: number): string {
  const age = toolAge(tool.since, nowMs);
  const suffix = `${age ? ` ${age}` : ""}${tool.confirmed ? "" : "?"}${tool.more ? ` +${String(tool.more)}` : ""}`;
  const full = `⚙ ${tool.name}${suffix}`;
  if (full.length <= width) return full;
  const room = width - 1 - suffix.length;  // "⚙", the name, the suffix
  if (tool.name.length <= room) return `⚙${tool.name}${suffix}`;
  return `⚙${tool.name.slice(0, Math.max(1, room - 1))}…${suffix}`;
}

/** The table's NOW cell: the oldest open tool call first, in the cell's own width, then what the queue says the seat is on. */
function nowCell(agent: Pick<AgentRow, "runningTool">, queueNow: string, nowMs: number, width: number): string {
  const tool = agent.runningTool;
  if (!tool) return queueNow;
  const cell = toolCell(tool, nowMs, width);
  return queueNow === "—" ? cell : `${cell} · ${queueNow}`;
}

/** The STATE cell: in a table with no NOW column a running tool is shown here, in place of the state word the seat's mark already gives. */
function stateCellText(columns: AgentColumn[], agent: Pick<AgentRow, "runningTool">, word: string, nowMs: number): string {
  const tool = agent.runningTool;
  if (!tool || columns.some(([key]) => key === "now")) return word;
  return toolCell(tool, nowMs, columns.find(([key]) => key === "status")?.[2] ?? STATE_WITH_TOOL);
}

/** How wide a table's NOW column is (0 when it has none). */
function nowWidth(columns: AgentColumn[]): number {
  return columns.find(([key]) => key === "now")?.[2] ?? 0;
}

function instanceContentLines(
  state: ViewState,
  snap: FleetSnapshot,
  host: FleetSnapshot["hosts"][number],
  contentWidth: number,
  motion: MotionCtx,
): ContentLine[] {
  const lines = tabsLine(state, `instance ${host.name}`);
  const scope = { kind: "instance", local: host === snap.hosts[0] } as const;
  if (state.viewTab === "health") return [...lines, { text: "" }, ...healthListLines(snap, scope, contentWidth)];
  if (state.viewTab === "recent") {
    const recent = recentLines(snap, scope, contentWidth, true, state.timeZone);
    return recent.length > 0
      ? [...lines, ...recent]
      : [...lines, { text: "" }, { text: motion.loading ? `${motion.frame} instance RECENT read pending` : "(instance RECENT window not served)" }];
  }
  if (state.viewTab === "overview") {
    return [
      ...lines,
      ...detailPage({ text: `instance ${host.name}` }, [
        {
          title: "instance",
          fields: [
            { label: "identity", value: host.name },
            { label: "transport", value: host.id ?? "local" },
            { label: "shape", value: host.rigs.some(r => r.inventoryUnavailable) ? `${count(host.rigs.length, "rig")} · seat inventory incomplete` : `${count(host.rigs.length, "rig")} · ${count(host.rigs.reduce((n, rig) => n + rig.pods.reduce((m, pod) => m + pod.agents.length, 0), 0), "seat")}${terminalCount(host.rigs)}` },
          ],
        },
        {
          title: "rigs",
          lines: host.rigs.length > 0
            ? host.rigs.map((rig) => listItem(
                alignedRow([[rig.name, 20], [rigStateWord(rig.lifecycleState ?? "unknown", seatsOf(rig)), 20], [rig.inventoryUnavailable ? "inventory unavailable" : `${count(rig.pods.length, "pod")} · ${count(rig.pods.reduce((n, pod) => n + pod.agents.length, 0), "seat")}${terminalCount([rig])}`, 24]]),
                { type: "drill", resource: "rig", name: rig.name, target: { host: host.name } },
              ))
            : [{ text: "  (no local rigs served — proven empty)" }],
        },
      ]),
    ];
  }
  if (state.viewTab === "graph") {
    for (const rig of host.rigs) {
      lines.push({ text: "" }, sectionRule(`rig ${rig.name} · ${rigStateWord(rig.lifecycleState ?? "unknown", seatsOf(rig))}`, contentWidth));
      if (!rig.graph) {
        if (motion.loading) {
          if (!motion.reduced) motion.used = true;
          lines.push({ text: `  ${motion.frame} topology graph read pending` });
        } else if (snap.readErrors.some((error) => error.startsWith(`graph(${rig.name})`))) {
          lines.push({ text: "  ✕ topology graph read failed — named in the status line" });
        } else {
          lines.push({ text: "  (no topology graph served)" });
        }
        continue;
      }
      const canvas = renderGraphStyle(state.graphStyle, rig.graph, { host: host.name, rig: rig.name, selected: null }, contentWidth);
      const plain = canvas.plainLines();
      const segs = canvas.segLines();
      for (const [row, text] of plain.entries()) {
        const rowSegs = segs[row];
        if (!rowSegs) throw new Error(`renderGraphStyle segLines/plainLines mismatch at row ${String(row)}`);
        lines.push({
          text,
          segs: rowSegs,
          zones: canvas.zones.filter((zone) => zone.y === row).map((zone) => ({ start: zone.start, end: zone.end, action: zone.action })),
        });
      }
    }
    if (host.rigs.length === 0) lines.push({ text: "" }, { text: "  (no local rigs served — proven empty)" });
    lines.push({ text: "" }, { text: `  style: ${state.graphStyle} · style hatchet|braille|braille-fallback rides the command bar` });
    return lines;
  }

  lines.push(healthSummaryLine(snap, scope, contentWidth));
  lines.push(...queueSampleLines(snap, contentWidth));
  lines.push({ text: state.filter ? `/ filter instance rows: ${state.filter} · / replace · esc clear` : "/ filter instance rows…" });
  const shownSeats = host.rigs.flatMap((rig) => rig.pods.flatMap((pod) => pod.agents.map((agent) => ({ rig: rig.name, pod: pod.name, agent: agent.name }))))
    .filter(({ rig, pod, agent }) => !state.filter || rig.includes(state.filter) || pod.includes(state.filter) || agent.includes(state.filter));
  // the state mark and its space lead every seat cell
  const columns = fitNameColumns(instanceAgentColumns(contentWidth), contentWidth, {
    rig: host.rigs.map((rig) => rig.name), pod: shownSeats.map(({ pod }) => pod), seat: shownSeats.map(({ pod, agent }) => `● ${seatMemberName(pod, agent)}`),
  });
  const rigCol = columns[0];
  if (!rigCol) throw new Error("instanceAgentColumns returned no columns");
  lines.push({ text: tableRow(columns, { rig: "RIG", pod: "POD", seat: "SEAT", runtime: "RT", context: "CTX", status: "STATE", queue: "Q", work: "WORK", now: "NOW" }) });
  lines.push({ text: "━".repeat(columnsWidth(columns)) });
  let seatCount = 0;
  let workingCount = 0;
  let unknownCount = 0;
  let openCount = 0;
  for (const rig of host.rigs) {
    const agents = rig.pods.flatMap((pod) => pod.agents.map((agent) => ({ pod: pod.name, agent })))
      .filter(({ pod, agent }) => !state.filter || rig.name.includes(state.filter) || pod.includes(state.filter) || agent.name.includes(state.filter));
    if (state.filter && agents.length === 0 && !rig.name.includes(state.filter)) continue;
    const rigAction: Action = { type: "drill", resource: "rig", name: rig.name, target: { host: host.name } };
    if (agents.length === 0) {
      lines.push({
        text: tableRow(columns, { rig: rig.name, pod: "—", seat: rig.inventoryUnavailable ? "(read failed)" : rig.terminals?.length ? `(${String(rig.terminals.length)} ${rig.terminals.length === 1 ? "terminal" : "terminals"})` : "(no seats)", status: rigStateWord(rig.lifecycleState ?? "unknown", seatsOf(rig)) }),
        action: rigAction,
      });
      continue;
    }
    let previousPod: string | null = null;
    for (const { pod, agent } of agents) {
      const firstInPod = pod !== previousPod;
      if (firstInPod && previousPod != null) lines.push({ text: "┈".repeat(columnsWidth(columns)) });
      previousPod = pod;
      const stateCell = operationalState(agent.status, motion);
      const queue = queueFacts(snap, agent.session);
      seatCount += 1;
      if (["active", "working", "running"].includes(agent.status)) workingCount += 1;
      // workspaces-fr2: "need attention" is a person must act (needs you, blocked, failed); a seat the daemon cannot read is
      // counted apart, as unknown.
      // workspaces-0xml: a held seat waits on a person too; the daemon's Feed lists it as well (workspaces-5pis)
      if (agent.status === "unknown") unknownCount += 1;
      openCount += queue.count;
      lines.push({
        text: tableRow(columns, {
          rig: rig.name,
          pod: firstInPod ? pod : "",
          seat: `${stateCell.mark} ${seatMemberName(pod, agent.name)}`,
          runtime: runtimeShort(agent.runtime),
          context: contextCompact(agent.context, contentWidth < 110),
          status: stateCellText(columns, agent, stateCell.word, motion.nowMs),
          queue: queueCount(snap, queue.count),
          work: queue.work,
          now: nowCell(agent, queue.now, motion.nowMs, nowWidth(columns)),
        }),
        action: { type: "drill", resource: "agent", name: agent.name, target: { host: host.name, rig: rig.name, pod } },
        zones: [{ start: 0, end: rigCol[2], action: rigAction }],
      });
    }
  }
  // workspaces-fr2: wrapped, not clipped, so every count stays readable on a narrow pane.
  lines.push({ text: "" }, ...wrapDetailLines([{ text: host.rigs.some(r => r.inventoryUnavailable) ? `${count(host.rigs.length, "rig")} · inventory incomplete · ${count(seatCount, "seat")} read` : `${count(host.rigs.length, "rig")} · ${count(seatCount, "seat")}${terminalCount(host.rigs)} · ${String(workingCount)} working · ${scopedAttentionWords(daemonAttention(host.rigs), seatCount < host.rigs.reduce((n, r) => n + r.pods.reduce((m, p) => m + p.agents.length, 0), 0) ? "all rigs" : null)} · ${unknownCount > 0 ? `${String(unknownCount)} unknown · ` : ""}${String(openCount)}${queueIncomplete(snap) ? "+ sampled" : ""} open ${noun(openCount, "row")}` }], contentWidth));
  lines.push(...recentLines(snap, scope, contentWidth, false, state.timeZone));
  return lines;
}

function contentLines(state: ViewState, snap: FleetSnapshot, contentWidth: number, motion: MotionCtx): ContentLine[] {
  if (state.file) {
    const read = JSON.stringify(snap.fileRead?.target) === JSON.stringify(state.file) ? snap.fileRead?.result : null;
    return [...(state.project ? wrapDetailLines([{ text: `Project ${state.project.id} · ${state.project.root}` }], contentWidth) : []), ...fileLines(read, state.file, contentWidth)];
  }
  if (state.externalUrl) return externalLines(state.externalUrl, contentWidth);
  const lines: ContentLine[] = [];
  if (state.timeZoneHelp) return timeZoneLines(state, contentWidth);
  if (state.recentOpen) return recentDetailLines(state.recentOpen, state.timeZone, snap, contentWidth);
  if (state.section === "terminals") return terminalLines(state, snap, contentWidth);
  if (state.section === "config") return configLines(state, snap, contentWidth);
  if (state.section === "connections") return connectionsLines(snap, contentWidth, state.timeZone, state.expanded);
  if (state.section === "usage") return usageLines(snap, contentWidth, state.timeZone);
  if (state.section === "usage-hosts") return usageHostsLines(snap, contentWidth, state.timeZone);
  if (state.section === "cost") return costLines(snap.cost, contentWidth, state.timeZone);
  if (state.healthOpen) return healthDetailLines(snap, state.healthOpen, contentWidth, state.timeZone);
  if (state.section === "system") return [{ text: "System · Instance health" }, { text: "" }, ...healthListLines(snap, { kind: "instance", local: true }, contentWidth)];
  // PULSE is a FULL-WIDTH view handled by an early return in renderScreen
  // (renderPulseScreen) — it never reaches the sidebar+content layout below.
  if (state.section === "topology") {
    if (state.runningOf) {
      const seats = agentsRunningSpecTargets(snap, state.runningOf);
      return detailPage({ text: `seats running spec ${state.runningOf}` }, [
        {
          lines:
            seats.length === 0
              ? [{ text: "  (no seats currently run it)" }]
              : seats.map((seat) =>
                  listItem(`${seat.agent.name}  ·  ${seat.rig.name} / ${seat.pod.name}  ·  ${seatStateWord(seat.agent.status)}`, {
                    type: "drill",
                    resource: "agent",
                    name: seat.agent.name,
                    target: { host: seat.host.name, rig: seat.rig.name, pod: seat.pod.name },
                  }),
                ),
        },
      ]);
    }
    const leaf = state.drill.at(-1);
    if (leaf?.kind === "agent") {
      const hostName = state.drill.find((part) => part.kind === "host")?.name;
      const rigName = state.drill.find((part) => part.kind === "rig")?.name;
      const podName = state.drill.find((part) => part.kind === "pod")?.name;
      const found = hostName ? findAgent(snap, leaf.name, { host: hostName, rig: rigName, pod: podName }) : findAgent(snap, leaf.name);
      if (!found) return [{ text: `agent "${leaf.name}" not in the current snapshot` }];
      return agentDetailLines(snap, found, contentWidth, state.timeZone, motion.nowMs);
    }
    const hostName = state.drill.find((d) => d.kind === "host")?.name;
    const host = (hostName ? snap.hosts.find((candidate) => candidate.name === hostName) : snap.hosts[0]);
    if (leaf?.kind === "host" && host) return instanceContentLines(state, snap, host, contentWidth, motion);
    if (!leaf && host?.rigs.length) return wrapDetailLines([
      { text: `TOPOLOGY · ${host.name}` }, { text: "Choose a rig to read its seats and work." },
      { text: `${String(host.rigs.length)} rig${host.rigs.length === 1 ? "" : "s"} · select one in Explorer` },
      { text: "Bright ▦ live agents · gray ▦ none · ? unknown" },
    ], contentWidth);
    const rigName = state.drill.find((d) => d.kind === "rig")?.name ;
    const rig = host?.rigs.find((candidate) => candidate.name === rigName);
    if (!rig || !host) {
      const notLoaded = snap.readErrors.find((error) => error.startsWith("Live data not loaded"));
      if (notLoaded) return [{ text: notLoaded }];
      // round-6 (guard): the ROOT topology branch consumes the OWNER's load
      // truth like every other read surface — a real in-flight cold start
      // renders the spinner; after settlement only a NAMED rigs-summary
      // failure or the proven no-rigs truth may render, never "waiting"
      if (motion.loading) {
        if (!motion.reduced) motion.used = true;
        return [{ text: `${motion.frame} topology read pending — waiting on the daemon rigs read (honest-empty, not fabricated)` }];
      }
      if (snap.readErrors.some((e) => e.startsWith("rigs-summary"))) {
        if (motion.unreachable) return [{ text: `✕ Rigs not read: ${NO_ANSWER}` }];
        return [{ text: "✕ rigs read failed — named in the status line (honest-empty, not fabricated)" }];
      }
      return [{ text: "(no rigs served — proven empty, not fabricated)" }];
    }
    if (rig.inventoryNotLoaded) return [{ text: motion.unreachable ? `✕ ${rig.name} not read: ${NO_ANSWER}` : `Reading ${rig.name}…` }];
    if (rig.inventoryUnavailable) return [{ text: `Inventory unavailable for ${rig.name} · refresh to Retry` }];
    const podFilter = leaf?.kind === "pod" ? leaf.name : null;
    const all = rig.pods.flatMap((p) => p.agents.map((a) => ({ pod: p.name, ...a })));
    const rows = all
      .filter((a) => !podFilter || a.pod === podFilter)
      .filter((a) => !state.filter || a.name.includes(state.filter) || a.pod.includes(state.filter));
    const suffix = `rig ${rig.name}${podFilter ? ` · pod ${podFilter}` : ""}${state.filter ? ` · filter "${state.filter}"` : ""}`;
    lines.push(...tabsLine(state, suffix));
    // Keep the explicit desktop action above the rig's grid.
    if (!podFilter) lines.push(fieldLine({ label: "terminal", value: `Open terminals ▸ rig ${rig.name}`, link: { type: "act", act: "open-terminal", view: `rig:${rig.name}` } }));
    const healthScope = { kind: "rig" as const, rigId: rig.id ?? rig.name, rigName: rig.name, local: host === snap.hosts[0] };
    if (state.viewTab === "health") return [...lines, { text: "" }, ...healthListLines(snap, healthScope, contentWidth)];
    if (state.viewTab === "recent") {
      const recent = recentLines(snap, { kind: "rig", rig: rig.name }, contentWidth, true, state.timeZone);
      return recent.length > 0
        ? [...lines, ...recent]
        : [...lines, { text: "" }, { text: motion.loading ? `${motion.frame} rig RECENT read pending` : "(rig RECENT window not served)" }];
    }
    if (state.viewTab === "graph") {
      // slice-17 topology view (frame-01): the rig's SERVED /graph projection
      // rendered by the style registry; honest-empty until the read answers.
      if (!rig.graph) {
        lines.push({ text: "" });
        // round-5 (guard): the spinner rides the OWNER's in-flight state only;
        // settled absence renders the honest static truth — a NAMED failure or
        // a proven-empty read — and never spins
        if (motion.loading) {
          if (!motion.reduced) motion.used = true;
          lines.push({ text: `  ${motion.frame} topology graph read pending (honest-empty, never fabricated)` });
        } else if (snap.readErrors.some((e) => e.startsWith(`graph(${rig.name})`))) {
          lines.push({ text: "  ✕ topology graph read failed — named in the status line (honest-empty, never fabricated)" });
        } else {
          lines.push({ text: "  (no topology graph served — honest-empty, never fabricated)" });
        }
        return lines;
      }
      // PER-VIEW zoom (PM b7f95c4b): a pod drill scopes the SAME projection to
      // that pod's containment subgraph — nodes clipped at rig scale become
      // visible AND eligible here; eligibility is always the current view's
      // clipped hit-zone truth, never a global filter.
      let graphView = rig.graph;
      if (podFilter) {
        const podGroup = rig.graph.nodes.find((n) => n.type === "podGroup" && (n.data.podNamespace ?? n.data.logicalId) === podFilter);
        const memberIds = new Set(rig.graph.nodes.filter((n) => n.parentId && n.parentId === podGroup?.id).map((n) => n.id));
        graphView = {
          nodes: rig.graph.nodes.filter((n) => n === podGroup || memberIds.has(n.id)),
          edges: rig.graph.edges.filter((e) => memberIds.has(e.source) && memberIds.has(e.target)),
        };
      }
      const canvas = renderGraphStyle(state.graphStyle, graphView, { host: host.name, rig: rig.name, selected: null }, contentWidth);
      const plain = canvas.plainLines();
      const segs = canvas.segLines();
      for (const [row, text] of plain.entries()) {
        const rowSegs = segs[row];
        if (!rowSegs) throw new Error(`renderGraphStyle segLines/plainLines mismatch at row ${String(row)}`);
        lines.push({
          text,
          segs: rowSegs,
          zones: canvas.zones.filter((z) => z.y === row).map((z) => ({ start: z.start, end: z.end, action: z.action })),
        });
      }
      lines.push({ text: "" });
      lines.push({ text: `  style: ${state.graphStyle} · style hatchet|braille|braille-fallback rides the command bar` });
      return lines;
    }
    lines.push(listItem("CONFIG · instance settings", { type: "jump", section: "config" }));
    lines.push(healthSummaryLine(snap, healthScope, contentWidth));
    lines.push({ text: state.filter ? `/ filter agents: ${state.filter} · / replace · esc clear` : "/ filter agents…" });
    if (state.viewTab === "overview") {
      lines.push(
        ...detailPage({ text: `rig ${rig.name}` }, [
          {
            title: "rig",
            fields: [
              { label: "host", value: host.name },
              { label: "shape", value: `${count(rig.pods.length, "pod")} · ${count(all.length, "seat")}${terminalCount([rig])}` },
              ...(rig.lifecycleState ? [{ label: "state", value: rigStateWord(rig.lifecycleState, seatsOf(rig)) }] : []),
            ],
          },
          {
            title: "pods",
            lines: rig.pods.map((pod) =>
              listItem(
                alignedRow([[pod.name, 14], [count(pod.agents.length, "seat"), 10], [pod.agents.map((a) => seatStateWord(a.status)).filter((s, i, arr) => arr.indexOf(s) === i).join(" · "), 40]]),
                { type: "drill", resource: "pod", name: pod.name, target: { host: host.name, rig: rig.name } },
              ),
            ),
          },
        ]),
      );
      return lines;
    }
    // the state mark and its space lead every seat cell
    const agentCols = fitNameColumns(agentColumns(contentWidth), contentWidth, {
      pod: rows.map((a) => a.pod), seat: rows.map((a) => `● ${seatMemberName(a.pod, a.name)}`),
    });
    lines.push(...queueSampleLines(snap, contentWidth));
    const narrowFactory = !agentCols.some(([key]) => key === "model");
    if (narrowFactory) lines.push({ text: "MODEL/NOW/ACTIONS on drill (enter)" });
    lines.push({
      text: tableRow(agentCols, {
        pod: "POD", seat: "SEAT", runtime: "RT", model: "MODEL", context: "CTX",
        status: "STATE", queue: "Q", work: "WORK", now: "NOW", actions: "ACTIONS",
      }),
    });
    lines.push({ text: "━".repeat(columnsWidth(agentCols)) });
    const actionsIndex = agentCols.findIndex(([key]) => key === "actions");
    const actionsColStart = actionsIndex < 0 ? -1 : agentCols.slice(0, actionsIndex).reduce((n, [, , width]) => n + width + 1, 0);
    let previousPod: string | null = null;
    for (const a of rows) {
      const firstInPod = a.pod !== previousPod;
      if (firstInPod && previousPod != null && !narrowFactory) lines.push({ text: "┈".repeat(columnsWidth(agentCols)) });
      previousPod = a.pod;
      // ACTIONS = drive-structure ONLY (BR-9), each mapped to an EXISTING
      // write contract: `run ▸` = the rig-restore write (rendered only where
      // it applies — the seat is not running); `term ▸` = the terminal-open
      // view contract (pod-scoped, the web's granularity). No false affordance.
      const canRun = a.canRun ?? !a.live;
      const actionsCell = canRun ? "run ▸ · term ▸" : "term ▸";
      const zones: ContentLine["zones"] = [];
      if (actionsColStart >= 0) {
        const termOffset = actionsColStart + actionsCell.indexOf("term ▸");
        zones.push({ start: termOffset, end: termOffset + "term ▸".length, action: { type: "act", act: "open-terminal", view: `pod:${rig.name}/${a.pod}` } });
      }
      if (canRun && actionsColStart >= 0)
        zones.push({
          start: actionsColStart,
          end: actionsColStart + "run ▸".length,
          action: { type: "act", act: "run", rigId: rig.id ?? rig.name, agent: a.name },
        });
      const stateCell = operationalState(a.status, motion);
      const queue = queueFacts(snap, a.session);
      lines.push({
        // the WHOLE row is the hit surface (not a testid'd control): clicking
        // any visible cell opens the agent; the ACTIONS zones override.
        text: tableRow(agentCols, {
          pod: firstInPod ? a.pod : "",
          seat: `${stateCell.mark} ${seatMemberName(a.pod, a.name)}`,
          runtime: runtimeShort(a.runtime),
          model: tableModel(a.model),
          context: contextCompact(a.context, narrowFactory),
          status: stateCellText(agentCols, a, stateCell.word, motion.nowMs),
          queue: queueCount(snap, queue.count),
          work: queue.work,
          now: nowCell(a, queue.now, motion.nowMs, nowWidth(agentCols)),
          actions: actionsCell,
        }),
        action: { type: "drill", resource: "agent", name: a.name, target: { host: host.name, rig: rig.name, pod: a.pod } },
        zones,
      });
    }
    lines.push({ text: "" });
    const working = rows.filter((agent) => ["active", "working", "running"].includes(agent.status)).length;
    // workspaces-fr2: unknown is counted apart from need attention (see the host summary).
    const unknown = rows.filter((agent) => agent.status === "unknown").length;
    // workspaces-rxk: terminal (non-agent) seats are counted apart and listed below the table, never dropped in silence.
    const terminals = (rig.terminals ?? [])
      .filter((t) => !podFilter || t.pod === podFilter)
      .filter((t) => !state.filter || t.name.includes(state.filter) || t.pod.includes(state.filter));
    const openRows = rows.reduce((n, agent) => n + queueFacts(snap, agent.session).count, 0);
    lines.push({ text: `${count(rows.length, "seat")}${terminalCount([{ ...rig, terminals }])} · ${String(working)} working · ${scopedAttentionWords(daemonAttention([rig]), rows.length < all.length ? "rig" : null)} · ${unknown > 0 ? `${String(unknown)} unknown · ` : ""}${String(openRows)}${queueIncomplete(snap) ? "+ sampled" : ""} open ${noun(openRows, "row")}` });
    if (terminals.length) {
      lines.push({ text: "" }, { text: `TERMINAL SEATS · ${String(terminals.length)} · shells, not agents: no activity, context or queue is read` });
      for (const t of terminals) {
        lines.push({ text: `  ${seatMemberName(t.pod, t.name)}  ${t.sessionStatus ?? "unknown"}  ${t.runtime}` });
        lines.push(...wrapDetailValue("attach", t.attach ?? "not served", contentWidth));
      }
    }
    if (!podFilter) lines.push(...recentLines(snap, { kind: "rig", rig: rig.name }, contentWidth, false, state.timeZone));
    return lines;
  }
  if (state.section === "specs") {
    const leaf = state.drill.at(-1);
    if (leaf?.kind === "spec") {
      const spec = findSpec(snap, leaf.name, leaf.specKind);
      if (!spec) return [{ text: snap.readErrors.find((error) => error.startsWith("specs-library")) ?? (!snap.specsLoaded ? "Specs catalog read pending" : `spec "${leaf.name}" not in the current catalog`) }];
      if (spec.kind === "rig") {
        lines.push(specTabsLine(state));
        if (state.specLaunch) {
          const launch = state.specLaunch;
          let command: string | undefined;
          let problem = "";
          try { command = launchCommand(launch); } catch (err) { problem = err instanceof Error ? err.message : String(err); }
          return wrapDetailLines([
            ...lines, { text: `Launch · ${launch.source}` },
            { text: `Working folder: ${launch.folder || "not chosen"}` },
            { text: `Host: ${launch.host || "rig up's current selected host (unchanged)"}` },
            { text: "Launch also sets OPENRIG_URL to this TUI's daemon." },
            { text: "Type: launch-folder /absolute/working/folder (spaces are literal)" },
            { text: "Optional: launch-host <host> or launch-host local" },
            { text: "Ask your operator agent to choose or adapt the team with you." },
            { text: "The existing rig up command handles collisions, prompts and partial results." },
            { text: "Its terminal output stays visible until you press Enter to return." },
            ...(command ? [{ text: command }, listItem("Launch · run this command", { type: "act", act: "launch-spec" })] : [{ text: problem }]),
            listItem("Cancel · Esc", { type: "launch-close" }),
          ], contentWidth);
        }
        lines.push({ text: `rig spec ${spec.name} · authored topology, not live status` });
        lines.push(listItem("Launch… · choose working folder", { type: "spec-launch" }));
        if (state.viewTab === "graph") {
          lines.push(...specSourceLines(spec, snap).filter(line => line.action?.type === "file-open"));
          if (!spec.graph) return [...lines, { text: spec.sourceUnavailable ? `Source unavailable: ${spec.sourceUnavailable}` : "Spec graph unavailable in the current library read." }];
          const canvas = renderGraphStyle(state.graphStyle, specGraph(spec.graph), { host: "", rig: spec.name }, contentWidth);
          const segs = canvas.segLines();
          // Preview boxes must not drill into nonexistent live seats.
          lines.push(...canvas.plainLines().map((text, i) => ({ text, segs: segs[i] })));
          if (!spec.graph.nodes.length) lines.push({ text: "Spec graph is empty." });
          lines.push({ text: "○ declared seat · runtime as authored · context and live status unknown" });
          if (spec.graph.nodes.some(n => n.kind === "infrastructure")) lines.push({ text: "Infrastructure entries are listed in the Topology tab." });
          return lines;
        }
      }
      lines.push({ text: `${spec.kind} spec ${spec.name}` });
      lines.push(fieldLine({ label: "purpose", value: spec.description ?? "not declared in the available source" }));
      lines.push(fieldLine({ label: "provenance", value: `${sourceProvenance(spec)} · ${spec.sourceState ? plainWords(spec.sourceState) : "source state not served"}` }));
      lines.push(...specSourceLines(spec, snap));
      lines.push({ text: "  Authored declaration. Resource availability is not the effective loadout of a running seat." });
      lines.push(sectionRule("Observed consumers · open for effective runtime/configuration", contentWidth));
      for (const consumer of spec.consumers ?? []) {
        const resource = consumer.agent ? "agent" : "rig";
        lines.push(listItem(`${consumer.agent ?? consumer.rig} · ${consumer.agent ? seatStateWord(consumer.status ?? "unknown") : rigStateWord(consumer.status ?? "unknown", consumerRigSeats(snap, consumer))}${consumer.runtime ? ` · ${consumer.runtime}` : ""}${consumer.model ? ` · ${consumer.model}` : ""}`, { type: "drill", resource, name: consumer.agent ?? consumer.rig, target: { host: consumer.host, rig: consumer.rig } }));
      }
      if (spec.consumers && !spec.consumers.length) lines.push({ text: "  No consumers observed in the available local inventory (remote seats are not enumerated)." });
      if (spec.consumers === undefined) lines.push({ text: "  Consumer projection unavailable." });
      for (const error of snap.readErrors.filter((error) => error.startsWith("nodes(") || error.startsWith("rig-spec(") || error.startsWith("rigs-summary:"))) lines.push({ text: `  Inventory incomplete: ${error}` });
      lines.push(listItem("Back · Esc", { type: "back" }));
      if (spec.sourceUnavailable) return wrapDetailLines([...lines, { text: `  Source unavailable: ${spec.sourceUnavailable}` }], contentWidth);
      if (spec.kind === "rig") {
        if (state.viewTab === "topology") {
          // ROUND-4 item 1: the established table treatment, not unformatted rows
          const nodes = spec.graph?.nodes ?? [];
          const graphEdges = spec.graph?.edges ?? [];
          const NODE_COLS: [string, number][] = [["NODE", 16], ["LABEL", 24], ["POD", 12], ["RUNTIME", 14]];
          lines.push(fieldLine({ label: "shape", value: `${count(nodes.length, "node")} · ${count(graphEdges.length, "edge")}` }));
          lines.push({ text: "" });
          if (nodes.length === 0) {
            lines.push({ text: "  (topology projection is empty)" });
            return wrapDetailLines(lines, contentWidth);
          }
          lines.push({ text: `  ${alignedRow(NODE_COLS)}` });
          lines.push({ text: `  ${"─".repeat(NODE_COLS.reduce((n, [, w]) => n + w + 1, -1))}` });
          for (const node of nodes)
            lines.push({ text: `  ${alignedRow([[node.id, 16], [node.label, 24], [node.pod ?? "—", 12], [node.runtime, 14]])}` });
          if (graphEdges.length > 0) {
            lines.push({ text: "" });
            lines.push(sectionRule("edges"));
            for (const edge of graphEdges) lines.push({ text: `  ${alignedRow([[edge.source, 16], ["→", 2], [edge.target, 20]])} (${edge.kind})` });
          }
          return wrapDetailLines(lines, contentWidth);
        }
        if (state.viewTab === "yaml") {
          for (const rawLine of (spec.raw ?? "# raw YAML unavailable").split("\n")) lines.push({ text: `  ${rawLine}` });
          return wrapDetailLines(lines, contentWidth);
        }
        const members = spec.pods?.reduce((count, pod) => count + pod.members.length, 0) ?? spec.legacyNodes?.length ?? 0;
        const edges = (spec.edges?.length ?? 0) + (spec.pods?.reduce((count, pod) => count + pod.edges.length, 0) ?? 0);
        lines.push(
          ...detailPage({ text: "" }, [
            {
              fields: [
                ...(spec.format ? [{ label: "format", value: spec.format.replace("_", "-") }] : []),
                { label: "shape", value: `${count(spec.pods?.length ?? 0, "pod")} · ${count(members, "member")} · ${count(edges, "edge")}` },
              ],
            },
            ...(spec.pods ?? []).map((pod) => ({
              title: `pod ${pod.namespace ?? pod.id}${pod.label ? ` — ${pod.label}` : ""}`,
              lines: [
                ...pod.members.map((member) =>
                  listItem(
                    `${alignedRow([[member.id, 12], [member.agentRef, 34], [member.runtime, 12]])}${member.profile ? ` profile ${member.profile}` : ""}`,
                    { type: "drill", resource: "spec", name: member.agentRef, specKind: "agent" },
                  ),
                ),
                ...pod.edges.map((edge) => ({ text: `    ${edge.from} → ${edge.to}  (${edge.kind})` })),
                // an empty pod still exists — render it honestly, never skip it
                ...(pod.members.length === 0 && pod.edges.length === 0 ? [{ text: "  (no members)" }] : []),
              ],
            })),
            ...(spec.legacyNodes?.length
              ? [{ title: "nodes", lines: spec.legacyNodes.map((node) => listItem(`${alignedRow([[node.id, 16], [node.runtime, 12]])}${node.role ? ` ${node.role}` : ""}`)) }]
              : []),
            ...((spec.edges?.length ?? 0) > 0
              ? [{ title: "cross-pod edges", lines: (spec.edges ?? []).map((edge) => ({ text: `  ${edge.from} → ${edge.to}  (${edge.kind})` })) }]
              : []),
          ]).slice(1),
        );
      } else if (spec.kind === "workflow") {
        lines.push(
          ...detailPage({ text: `workflow spec ${spec.name}${spec.version ? `  ·  v${spec.version}` : ""}` }, [
            {
              title: "workflow",
              fields: [
                { label: "roles", value: spec.rolesCount != null ? String(spec.rolesCount) : "—" },
                { label: "steps", value: spec.stepsCount != null ? String(spec.stepsCount) : "—" },
                { label: "status", value: spec.workflowStatus ?? "—" },
              ],
            },
            {
              title: "source",
              fields: [{ label: "source", value: spec.sourcePath ? `${displayPath(spec.sourcePath)} · ${sourceProvenance(spec)}` : "—" }],
            },
          ]),
        );
      } else {
        // the mockup's agent-spec frame IS the field-grid reference — recreate it
        const seats = agentsRunningSpec(snap, spec.name);
        const resources = [
          spec.resources?.guidance.length ? `guidance ${spec.resources.guidance.join(", ")}` : "",
          spec.resources?.plugins.length ? `plugins ${spec.resources.plugins.join(", ")}` : "",
          spec.resources?.subagents.length ? `subagents ${spec.resources.subagents.join(", ")}` : "",
        ].filter(Boolean);
        lines.push(
          ...detailPage({ text: `agent spec ${spec.name}${spec.version ? `  ·  v${spec.version}` : ""}` }, [
            {
              title: "spec",
              fields: [
                ...(spec.description ? [{ label: "about", value: spec.description }] : []),
                { label: "runtime", value: spec.runtime ?? "—" },
              ],
              lines: spec.skills ? fieldWrapped("skills", spec.skills) : [],
            },
            {
              title: "startup",
              fields: [
                ...(spec.hasGuidance != null ? [{ label: "guidance", value: spec.hasGuidance ? "yes" : "no" }] : []),
                ...(spec.startupFiles ?? []).map((f) => ({ label: "startup", value: `${f.path}${f.required ? "  (required)" : ""}` })),
                ...(spec.profiles?.length ? [{ label: "profiles", value: spec.profiles.join(", ") }] : []),
                ...(spec.resources ? [{ label: "resources", value: resources.join(" · ") || "(none beyond skills)" }] : []),
              ],
            },
            {
              title: "source",
              fields: [{ label: "source", value: spec.sourcePath ? `${displayPath(spec.sourcePath, 56)} · ${sourceProvenance(spec)}` : "—" }],
            },
            {
              title: "Declared rig references",
              fields: [
                ...((spec.usedByRigs?.length ?? 0) === 0
                  ? [{ label: "declared by", value: "—" }]
                  : (spec.usedByRigs ?? []).map((rig): Field => ({
                      label: "declared by",
                      value: `rig ${rig}`,
                      link: { type: "drill", resource: "spec", name: rig, specKind: "rig" },
                    }))),
                {
                  label: "seats now",
                  value: seats.join(", ") || "(none)",
                  link: { type: "cross", kind: "running", name: spec.name },
                },
              ],
            },
          ]),
        );
      }
      return wrapDetailLines(lines, contentWidth);
    }
    if (state.filter) lines.push({ text: `/ filter specs: ${state.filter} · / replace · esc clear` });
    const selected = computeExplorerRows(state, snap)[state.selection]?.action;
    const spec = selected?.type === "drill" && selected.resource === "spec" ? findSpec(snap, selected.name, selected.specKind) : null;
    if (spec) {
      lines.push({ text: `${spec.name} · ${spec.kind} · ${sourceProvenance(spec)}` });
      lines.push({ text: "" }, { text: nonEmpty(spec.description?.trim()) ?? "Purpose not declared in the available source." });
      if (spec.kind === "rig") lines.push(fieldLine({ label: "contents", value: `${count(spec.pods?.length ?? 0, "pod")} · ${count(spec.pods?.reduce((n, p) => n + p.members.length, 0) ?? spec.legacyNodes?.length ?? 0, "member")} · ${nonEmpty(spec.agentRefs?.join(", ")) ?? "no member references served"}` }));
      else if (spec.kind === "agent") lines.push(fieldLine({ label: "contents", value: `${spec.runtime ?? "runtime not declared"} · ${count((spec.skills ?? []).length, "skill")} · ${count((spec.startupFiles ?? []).length, "startup file")}` }));
      else lines.push(fieldLine({ label: "contents", value: `${spec.rolesCount == null ? "unknown roles" : count(spec.rolesCount, "role")} · ${spec.stepsCount == null ? "unknown steps" : count(spec.stepsCount, "step")}` }));
      lines.push({ text: "" }, listItem("Read details · Enter", { type: "drill", resource: "spec", name: spec.name, specKind: spec.kind }), ...specSourceLines(spec, snap));
      if (spec.sourceUnavailable) lines.push({ text: `Source unavailable: ${spec.sourceUnavailable}` });
    } else {
      lines.push({ text: "SPEC LIBRARY" }, { text: "Choose a spec at left to preview its purpose, contents and source." },
        { text: "Enter reads details · / filters · source opens current disk content" }, { text: "" });
      if (snap.specsLoaded !== false && !snap.readErrors.some(e => e.startsWith("specs-library"))) for (const kind of ["rig", "agent", "workflow"] as const) lines.push({ text: `${kind}: ${String(snap.specs.filter((spec) => spec.kind === kind).length)} available` });
      if (!snap.specs.length) {
        if (motion.loading) {
          if (!motion.reduced) motion.used = true;
          lines.push({ text: `  ${motion.frame} library read pending` });
        } else {
          const failure = snap.readErrors.find((error) => error.startsWith("specs-library"));
          const notLoaded = snap.readErrors.find((error) => error.startsWith("Live data not loaded"));
          lines.push({ text: failure ? `  ✕ library read failed: ${failure}` : notLoaded ?? (snap.specsLoaded === false ? "Specs catalog read unavailable" : "  (library empty — proven, no specs served)") });
        }
      }
    }
    return wrapDetailLines(lines, contentWidth);
  }

  if (state.section === "needs") return attentionLines(state, snap, contentWidth);
  if (state.section === "scopes") {
    const catalog = snap.projects;
    if (!state.project && catalog !== undefined) return wrapDetailLines([
      { text: "PROJECTS · select a project" },
      { text: catalog ? `Catalog: ${catalog.catalogPath}` : "Project catalog unavailable or loading" },
      ...snap.readErrors.map(text => ({ text })),
      ...(catalog?.projects ?? []).flatMap(p => [listItem(`${p.name} · ${p.id}`, { type: "project-select", id: p.id }), { text: p.root }, ...(p.error ? [{ text: `Unavailable: ${p.error}` }] : [])]),
      ...(catalog?.projects.length === 0 ? [{ text: "No projects declared in this catalog." }] : []),
    ], contentWidth);
    const project = state.project;
    const identity = project ? wrapDetailLines([{ text: `PROJECT ${project.id}` }, { text: project.root }], contentWidth) : [];
    if (project) {
      const read = snap.projectRead;
      if (!read) return [...identity, { text: "Reading selected project…" }];
      if (read.id !== project.id || read.root !== project.root) return [...identity, { text: "Reading selected project…" }];
    }
    const entry = project ? catalog?.projects.find(p => p.id === project.id && p.root === project.root) : undefined;
    const errors = snap.readErrors.map(text => ({ text: `Unavailable: ${text}` }));
    const missionOverview = !!state.scopesMission && !state.scopesSelected && !state.executionOpen;
    const projectHeader = project ? missionOverview
      ? [{ text: `PROJECT ${project.id}`, action: { type: "project-source" as const } }, ...wrapDetailLines(errors, contentWidth)]
      : [...identity, listItem("Read current source", { type: "project-source" }), ...wrapDetailLines(errors, contentWidth)] : [];
    if (project && (!entry || entry.error)) return [...projectHeader, { text: "Choose a project again or go Back." }];
    if (project && !state.scopesMission) return [...projectHeader, { text: "Choose a mission" }, ...(snap.scopes ?? []).map(m => listItem(m.mission + (m.error ? " · source unavailable" : ""), { type: "scopes-mission-open", mission: m.mission })), ...(!snap.scopes?.length && !errors.length ? [{ text: "No missions found in this project." }] : [])];
    // SCOPES owns both levels. Both mission-graph and Explorer slice routes land
    // on the same execution-backed canonical detail; store-direct content is
    // composed into that page instead of surviving as a competing destination.
    const sel = state.scopesSelected;
    const missionName = state.scopesMission;
    const mission = snap.scopes?.find(m => m.mission === missionName);
    if (mission?.error) return [...projectHeader, ...wrapDetailLines([{ text: `${mission.mission} · Source unavailable` }, { text: mission.error }, { text: "Correct the source and refresh; Back returns to other missions." }], contentWidth)];
    const execution = snap.execution?.mission === missionName ? snap.execution : null;
    const detail = sel
      ? (snap.scopes ?? []).find((m) => m.mission === sel.mission)?.slices.find((sl) => sl.dirName === sel.slice) ?? null
      : null;
    if (sel && detail?.error) return [...projectHeader, ...wrapDetailLines([{ text: `${sel.mission}/${detail.dirName} · Source unavailable` }, { text: detail.error }, { text: "Correct the source and refresh; Back returns to other slices." }], contentWidth)];
    if (!sel && !state.executionOpen && mission) projectHeader.push(...mission.slices.filter(s => s.error).map(s => listItem(`${s.dirName} · source unavailable`, { type: "scopes-open", mission: mission.mission, slice: s.dirName })));
    if (state.executionOpen && execution) {
      return [...projectHeader, ...executionContentLines(execution, snap.scopes, snap.readErrors, state.executionOpen, contentWidth, false, snap.sliceDetail, {
        collapseReqs: state.scopesCollapseReqs,
        narrative: state.scopesNarrative,
      }, state.timeZone)];
    }
    if (detail && execution) {
      return [...projectHeader, ...executionContentLines(execution, snap.scopes, snap.readErrors, `slice:${detail.id ?? detail.dirName}`, contentWidth, false, snap.sliceDetail, {
        collapseReqs: state.scopesCollapseReqs,
        narrative: state.scopesNarrative,
      }, state.timeZone)];
    }
    if (!detail && missionName) {
      const lines = executionContentLines(execution, snap.scopes, snap.readErrors, state.executionOpen, contentWidth, !snap.hydratedAt || snap.executionMission !== missionName, undefined, undefined, state.timeZone);
      return [...projectHeader, ...(execution ? lines : [{ text: `  ${missionName} EXECUTION` }, ...lines])];
    }
    return [...projectHeader, ...scopesContentLines(detail, missionName, {
      collapseReqs: state.scopesCollapseReqs,
      narrative: state.scopesNarrative,
      width: contentWidth,
      executionStrip: detail ? executionSliceStripLines(null, detail.id ?? detail.dirName, detail.dirName, contentWidth, detail.status) : undefined,
    })];
  }
  return [{ text: `(${state.section})` }];
}

export interface RenderOptions {
  /** Independent endpoint chosen for a standalone TUI after a collision. */
  controlSocketPath?: string | undefined;
  /** First visit: preserve the prior frame with its original label and no effect targets. */
  previousPage?: { state: ViewState; snapshot: FleetSnapshot } | undefined;
  startup?: StartupState;
  /** I5 — the live command context (from the C3 detector); default "standard". */
  commandContext?: string;
  completion?: { candidates: string[]; message: string } | null;
  cols?: number;
  rows?: number;
  /** wall-clock ms for time-driven motion (spinner frames, flash windows);
   * renderScreen stays pure — the caller supplies time (round-4 wiring) */
  nowMs?: number;
  /** the active Style's color mode — picks braille vs line spinner frames */
  colorMode?: ColorMode;
  /** S19 round-5 (guard): the refresh owner's honest load lifecycle — the
   * spinner renders ONLY while un-settled/in-flight; omitted = settled
   * (demo/fixtures: the data given IS the answer, nothing is loading) */
  load?: LoadState;
  /** S19 round-5 (guard): per-seat fresh pane-output events from the refresh
   * owner — renderScreen targets each agent's explorer row while its one-shot
   * window is open; omitted = no flashes */
  rowFlashes?: RowFlash[];
  /** 5.2 crash-cart: the resolved daemon-down signal. Present ⇒ the whole screen is the daemon-down
   *  path — the normal fleet views have no data when the daemon isn't serving. */
  daemonState?: DaemonState;
  unavailable?: string;
  unavailableExpanded?: boolean;
  recoveryRefused?: boolean;
  starting?: string;
  /** the cockpit model — rendered when daemonState === "down". */
  crashCart?: CrashCartModel;
  /** evidence for the UNVERIFIED screen — rendered when daemonState === "unverified". */
  daemonEvidence?: DaemonUnverifiedEvidence;
  /** B1 ROUND 2 — the live fleet-restore lifecycle; when present it renders (progress → rollup+triage)
   *  and takes precedence over the cockpit, so restore progress and the triage list are visible. */
  restore?: RestoreLifecycleVM | undefined;
  /** B1 ROUND 3 (HIGH-2) — vertical scroll offset into the restore content, so a triage list longer
   *  than the viewport stays keyboard-walkable (the shell reports contentMaxOffset for clamping). */
  restoreScroll?: number;
  /** B1 ROUND 10 — the ⏎ confirm banner text (non-zero-generation restore). Rendered IN the cockpit so
   *  the confirm is visible where the operator looks (ViewState.notice is not shown in the cockpit). */
  confirm?: string | undefined;
}

/** replace ONE character at a plain-text position inside a token-segment row
 * with the keyboard focus marker (accent, bold) — keeps plain(segs) equal to
 * the spliced content text (R2 HIGH-3) */
function spliceMarkerIntoSegs(
  segs: NonNullable<ContentLine["segs"]>,
  pos: number,
): NonNullable<ContentLine["segs"]> {
  const out: NonNullable<ContentLine["segs"]> = [];
  let at = 0;
  for (const seg of segs) {
    const end = at + seg.text.length;
    if (pos >= at && pos < end) {
      const off = pos - at;
      if (off > 0) out.push({ ...seg, text: seg.text.slice(0, off) });
      out.push({ text: "›", token: "accent", bold: true });
      if (off + 1 < seg.text.length) out.push({ ...seg, text: seg.text.slice(off + 1) });
    } else {
      out.push(seg);
    }
    at = end;
  }
  return out;
}

function paneRule(cols: number, explW: number, leftTitle?: string, rightTitle?: string): string {
  const left = leftTitle ? `━ ${leftTitle} ` : "";
  const right = rightTitle ? `━ ${rightTitle} ` : "";
  const leftPart = (left + "━".repeat(explW)).slice(0, explW);
  const rightPart = (right + "━".repeat(cols)).slice(0, Math.max(cols - explW - 1, 0));
  return `${leftPart}╋${rightPart}`;
}

/** workspaces-bw8: the hint bar at a width: whole hints only, and "q quit" (the last) always shown; hints just before it go first. */
function fitHints(hints: string, cols: number): string {
  const parts = hints.split(" · ");
  const quit = parts.pop();
  if (quit === undefined) throw new Error("fitHints: split returned empty array");
  while (parts.length > 0 && [...parts, quit].join(" · ").length > cols) parts.pop();
  return [...parts, quit].join(" · ");
}

/** workspaces-6ge: keyboard targets a content line contributes, by the render loop's own rule (zones unless mouseOnly, then the row). */
function lineTargets(item: ContentLine | undefined): number {
  return (item?.mouseOnly ? 0 : (item?.zones?.length ?? 0)) + (item?.action ? 1 : 0);
}

/** workspaces-6ge: the scroll that brings the next target line below the shown window to its bottom row, selecting that line's first
 *  target; and the one that brings the previous target line above it to its top row, selecting that line's last target. */
function contentReveal(content: ContentLine[], start: number, rows: number): Screen["contentReveal"] {
  const end = start + rows;
  const below = content.findIndex((item, i) => i >= end && lineTargets(item) > 0);
  let above = -1;
  for (let i = Math.min(start, content.length) - 1; i >= 0; i--) if (lineTargets(content[i]) > 0) { above = i; break; }
  const reveal: NonNullable<Screen["contentReveal"]> = {};
  if (below >= 0) {
    const newStart = below - rows + 1;
    let select = 0;
    for (let i = newStart; i < below; i++) select += lineTargets(content[i]);
    reveal.down = { delta: newStart - start, select };
  }
  if (above >= 0) reveal.up = { delta: above - start, select: lineTargets(content[above]) - 1 };
  return reveal;
}

function keybindHints(state: ViewState): string {
  if (state.copyMode) return "drag to select/copy · v resume mouse · q quit";
  // Affordance surfaces on REAL scrollability (contentMaxOffset), never gated
  // behind already-being-content-focused — that gate was the catch-22 (the
  // hint hid exactly where it was needed). When ↑↓ themselves scroll (a
  // scrollable spec detail), the nav label says so; otherwise ↑↓ move and the
  // page keys carry the scroll.
  if (state.section === "config") return state.configKey
    ? `${specDetailArrowsScroll(state) ? "↑↓ scroll" : "↑↓ move"} · esc back · v select/copy · refresh · q quit`
    : "↑↓ move · ←→ pane · ⏎ open · / search · esc back · refresh · q quit";
  const arrowsScroll = specDetailArrowsScroll(state);
  const nav = arrowsScroll ? "↑↓ scroll" : "↑↓ move";
  const pageScroll = state.contentMaxOffset > 0 && !arrowsScroll ? "⇞⇟ scroll · " : "";
  const filter = state.filter ? "/ replace · esc clear" : "/ filter";
  return `${nav} · ←→ pane · ⏎ open · ${pageScroll}: command · ${filter} · S startup · v select/copy · F footer · q quit`;
}

/** The PULSE view renders FULL-WIDTH with NO explorer sidebar (increment 2). A
 * minimal self-contained screen: cmd bar + a full-width titled rule + the pulse
 * lines laid across all `cols` + the bottom chrome. Skips computeExplorerRows
 * and the left│content paint entirely. */
/** Truncate a seg list to a column budget, cutting the final seg mid-text if
 * needed — keeps plain(segs) === the truncated content prefix (strip-invariant). */
function truncateSegs(
  segs: NonNullable<Screen["segRows"]>[number],
  width: number,
): NonNullable<Screen["segRows"]>[number] {
  const out: NonNullable<Screen["segRows"]>[number] = [];
  let used = 0;
  for (const s of segs) {
    if (used >= width) break;
    const room = width - used;
    if (s.text.length <= room) {
      out.push(s);
      used += s.text.length;
    } else {
      out.push({ ...s, text: s.text.slice(0, room) });
      break;
    }
  }
  return out;
}

/** The disclosure cell is a distinct control from the row body. Hit lookup is
 * first-match, so register this one-cell target before the row-wide target. */
function pushExplorerTargets(
  hitMap: Screen["hitMap"],
  row: import("./types.js").ExplorerRow,
  display: string,
  y: number,
  explorerWidth: number,
): void {
  if (row.disclosureAction) {
    const at = display.search(/[⌄›]/);
    if (at >= 0) hitMap.push({ y, x1: at + 2, x2: at + 2, action: row.disclosureAction });
  }
  hitMap.push({ y, x1: 1, x2: explorerWidth, action: row.action });
}

function readStatus(load: import("./types.js").LoadState, zone: string): string {
  // workspaces-2d1: a daemon that stopped answering is said in so many words, with where and since when, and the way to the
  // recovery screen (S: the startup screen, which reads the daemon's actual state and offers to start it).
  const down = load.unreachable;
  if (down) return `Daemon not answering${down.target ? ` at ${displayHostUrl(down.target)}` : ""} since ${displayTime(new Date(down.since).toISOString(), zone)}${load.inFlight ? " · checking…" : ""} · S recovery`;
  const at = load.retainedAt ?? load.lastSuccessAt;
  const basis = at === undefined ? "" : ` · last ${displayTime(new Date(at).toISOString(), zone)}`;
  // workspaces-di2 (verify-qa, reviews 1 and 2): a stale view says why, in words true for that cause (LoadState.staleCause).
  if (load.staleCause === "change") return `Change reported · refreshing…${basis} · ? Help`;
  if (load.inFlight) return `${load.settled ? "Refreshing" : "Loading"}…${basis} · ? Help`;
  if (!load.stale) return `Tab complete · ? help${basis}`;
  switch (load.staleCause) {
    case "stream-unavailable": return `Live updates unavailable${basis} · refresh to update`;
    case "stream-down": return `Live updates down · reconnecting${basis} · refresh to Retry`;
    case "aged": return at === undefined ? "Not refreshed yet · refresh to update" : `Last refreshed ${displayTime(new Date(at).toISOString(), zone)} · refresh to update`;
    case "pending": return `Refreshing…${basis} · ? Help`;
    default: return `${at === undefined ? "Read failed" : "Could not refresh"}${basis} · refresh to Retry`;
  }
}

/** workspaces-fut: the ≋ rig-stream footer row, the same on every view (PULSE too), or null when F has turned it off. An empty
 *  stream says so only after the live loop has read it; a failed or pending read says that instead. */
function streamFooter(state: ViewState, snap: FleetSnapshot): string | null {
  if (!state.footerOn) return null;
  const item = snap.stream.at(-1);
  if (item) return `≋ ${displayTime(item.tsEmitted, state.timeZone)} ${item.sourceSession}: ${item.body}`;
  if (snap.streamStatus === "read") return "≋ rig stream: no items yet";
  if (snap.streamStatus === "failed") return "≋ rig stream: unavailable";
  return "≋ rig stream: not read yet";
}

function renderPulseScreen(state: ViewState, snap: FleetSnapshot, options: RenderOptions, inputLine: string): Screen {
  const { cols = 120, rows = 32, nowMs = 0 } = options;
  const explorer = computeExplorerRows(state, snap);
  const explW = explorerWidth(cols, navigatorNaturalWidth(explorer, snap) + 1);
  // FOUNDER OPTION-B (supersedes the earlier full-width ruling): PULSE renders as
  // a content-pane view INSIDE the normal chrome — the EXPLORER sidebar STAYS (it
  // is the founder's action path: from a needs-you row, mouse to the sidebar and
  // navigate). So this builds the same explorer│content split every other view
  // uses; the lanes truncate to the content width (trade accepted by the founder).
  // The per-cell selection highlight + fresh-output flash paint through the NORMAL
  // split-pane segRows path — no full-width stylize bypass (that special-case is
  // gone). incr-5's refresh-seam/motion/reader-clock ride along unchanged.
  //
  // WHY a dedicated renderer + custom cell targets instead of the generic content
  // zone machinery (reviewer: the documented reason parity-with-native yields):
  // the approved mock's `.sel` row is a HIGHLIGHTED CELL — an affordance the
  // native "›"-marker zone selection cannot express. The mock BINDS that
  // affordance, so selection stays incr-4's per-cell accent-bg, walked
  // COLUMN-MAJOR by pulseLaneTargets. The sidebar half is the normal split (same
  // helpers), so the founder's navigator behaves identically to every other view.
  const reduced = reducedMotion();
  const load = options.load ?? { inFlight: false, settled: true };
  const loading = load.inFlight || !load.settled;
  const frame = spinnerFrame(Math.floor(nowMs / MOTION_FRAME_MS), options.colorMode ?? "truecolor", reduced);
  const liveFlashes = (options.rowFlashes ?? []).filter((f) => flashActive(f.at, nowMs, 600, reduced));
  const ackFlashes = (options.rowFlashes ?? []).filter((f) => flashActive(f.at, nowMs, 600, false));

  const lines: string[] = [];
  const hitMap: Screen["hitMap"] = [];
  const segRows: NonNullable<Screen["segRows"]> = {};
  const explorerRows: Screen["explorerRows"] = [];
  const explorerMeta: NonNullable<Screen["explorerMeta"]> = {};
  const contentTargets: Screen["contentTargets"] = [];
  const flashRows: number[] = [];
  let flashAck = false;

  lines.push(pad(`cmd ▸ ${inputLine}▊${inputLine ? "" : "  " + readStatus(load, state.timeZone)}`, cols));
  if (load.stale && !inputLine) hitMap.push({ y: 1, x1: 9, x2: cols, action: { type: "noop" } });
  lines.push(...commandErrorLines(state.lastError, cols));
  if (options.completion) {
    lines.push(pad(options.completion.message, cols));
    for (const candidate of options.completion.candidates.slice(0, 4)) lines.push(pad(`  ${candidate}`, cols));
    if (options.completion.candidates.length > 4) lines.push(pad("  … keep typing to narrow matches", cols));
  }

  const explorerTitle = state.focusedPane === "explorer" ? "{ EXPLORER }" : "EXPLORER";
  const contentTitle = state.focusedPane === "content" ? "{ PULSE }" : "PULSE";
  lines.push(paneRule(cols, explW, explorerTitle, contentTitle));

  const contentWidth = Math.max(cols - explW - 2, 0);
  const model = buildPulseModel(snap, nowMs);
  const footer = streamFooter(state, snap);
  const chromeRows = footer ? 4 : 3; // bottom rule + hint bar + status line (+ footer)
  const bodyRows = Math.max(rows - lines.length - chromeRows, 1);

  const maxContentOffset = Math.max(renderPulseView(model).length - bodyRows, 0);
  const contentStart = Math.min(state.contentOffset, maxContentOffset);

  // Lane cells (column-major), CLIPPED to the content width: a cell whose column
  // span starts past the content edge is not rendered → not a target (no
  // invisible-but-actionable cell). x is content-relative (1-based within lanes).
  const allTargets = pulseLaneTargets(model).filter((t) => t.x1 <= contentWidth);
  const visibleTargets = allTargets.filter((t) => t.lineIndex >= contentStart && t.lineIndex < contentStart + bodyRows);

  // The lane cursor lives on the CONTENT pane; it shows only when content is
  // focused (explorer-focused → the sidebar cursor leads, the founder's path).
  const sel =
    state.focusedPane === "content" && visibleTargets.length > 0
      ? Math.min(Math.max(state.contentSelection, 0), visibleTargets.length - 1)
      : -1;
  if (sel >= 0) {
    const t = visibleTargets[sel];
    if (!t) throw new Error(`pulse visibleTargets index ${String(sel)} out of range`);
    const row = model.lanes[t.lane]?.rows[t.row];
    if (!row) throw new Error(`pulse target lane ${String(t.lane)} row ${String(t.row)} out of range`);
    row.selected = true; // per-cell accent-bg (mock affordance)
  }

  // motion budget: NOW (lane 0) cells whose seat produced fresh pane output flash
  // per-cell (inverse) — the SAME served terminalActive false→true onset the table
  // row flash rides. JUST FINISHED / UP NEXT never flash (no shipped finish event).
  if (liveFlashes.length) {
    for (const t of allTargets) {
      if (t.lane !== 0) continue;
      const a = t.action;
      if (a.type !== "drill" || a.resource !== "agent" || !a.target?.rig || !a.target.pod) continue;
      const key = `agent:${a.target.host}/${a.target.rig}/${a.target.pod}/${a.name}`;
      if (liveFlashes.some((f) => f.key === key)) {
        const row = model.lanes[t.lane].rows[t.row];
        if (!row) throw new Error(`pulse flash target lane ${String(t.lane)} row ${String(t.row)} out of range`);
        row.flashed = true;
      }
    }
  }

  const pulseLines = renderPulseView(model);
  const visiblePulse = pulseLines.slice(contentStart, contentStart + bodyRows);

  // EXPLORER sidebar = the normal navigator (same helpers as every other view).
  const { labels: explorerDisplay, metas: explorerMetas } = navigatorDisplay(explorer, snap, explW - 1);
  const explorerStart = Math.min(Math.max(state.selection - bodyRows + 1, 0), Math.max(explorer.length - bodyRows, 0));

  for (let i = 0; i < bodyRows; i++) {
    const y = lines.length + 1;
    // EXPLORER half (identical to the normal split — real chrome, the action path)
    const explorerIndex = explorerStart + i;
    const row = explorer[explorerIndex];
    const flashed = row?.key != null && ackFlashes.some((f) => f.key === row.key);
    if (flashed) flashAck = true;
    const marker = explorerIndex === state.selection && row ? (flashed ? "◆" : "▶") : flashed ? "≈" : " ";
    const left = pad(row ? `${marker}${explorerDisplay[explorerIndex] ?? row.label}` : "", explW);
    // CONTENT half = the pulse view, truncated to the content width. Selection is
    // the per-cell bg on the segs (mock affordance), so the content marker slot
    // stays blank — no "›" chevron (the native affordance the mock overrides).
    const citem = visiblePulse[i];
    const contentText = (citem?.text ?? "").slice(0, contentWidth);
    lines.push(pad(`${left}┃ ${contentText}`, cols));
    if (row) {
      pushExplorerTargets(hitMap, row, explorerDisplay[explorerIndex] ?? row.label, y, explW);
      explorerRows.push({ ...row, y });
      const em = explorerMetas[explorerIndex];
      if (em?.length) explorerMeta[y] = em.map((run) => ({ start: 1 + run.start, segs: run.segs }));
      if (row.key && liveFlashes.some((f) => f.key === row.key)) flashRows.push(y);
    }
    if (citem?.segs) segRows[y] = truncateSegs(citem.segs, contentWidth);
  }

  // Lane cells → content targets, x mapped into the content column (origin =
  // explorer boundary + 3, matching normal content geometry), clamped to `cols`.
  for (const t of visibleTargets) {
    const x1 = explW + 2 + t.x1;
    if (x1 > cols) continue;
    const target = { y: t.lineIndex - contentStart + 3, x1, x2: Math.min(explW + 2 + t.x2, cols), action: t.action };
    contentTargets.push(target);
    hitMap.push(target);
  }

  if (footer) lines.push(pad(footer, cols));
  lines.push(paneRule(cols, explW));
  lines.push(pad(fitHints(keybindHints(state), cols), cols));
  const drillPath = state.drill.map((d) => d.name).join(" → ");
  const [firstReadError] = snap.readErrors;
  const readWarn = firstReadError !== undefined ? `  ⚠ ${String(snap.readErrors.length)} read(s) failed: ${firstReadError}` : "";
  // Honest first-load lifecycle: while the refresh owner's FIRST hydrate is in
  // flight (!settled) show a spinner-tagged "loading" — distinguishing "still
  // reading" from a genuinely empty fleet. Once settled, refreshes are silent;
  // the footer's live "updated Ns ago" IS the ongoing refresh signal (reader
  // clock), so a settled empty view stays calm. Reduced motion → static "·".
  const loadTag = loading ? `  ${frame} loading` : "";
  lines.push(
    pad(
      `[${state.instanceId}] ${state.section}${drillPath ? " · " + drillPath : ""}${state.lastError ? "  ✗ " + state.lastError : ""}${state.notice ? "  ▸ " + state.notice : ""}${pendingTag(state)}${readWarn}${loadTag}${state.timeZoneWarning ? " · ⚠ timezone; run timezone" : ""}`,
      cols,
    ),
  );
  while (lines.length < rows) lines.push("");
  const anyFlash = model.lanes.some((l) => l.rows.some((r) => r.flashed));
  return {
    lines: lines.slice(0, rows),
    explorerWidth: explW,
    hitMap,
    contentTargets,
    contentMaxOffset: maxContentOffset,
    explorerRows,
    segRows,
    explorerMeta,
    // whole-line explorer activity flash (tmux-style) on the sidebar half, exactly
    // as the table view; PULSE cell flashes are PER-CELL (inverse in segRows).
    flashRows,
    // schedule the bounded-expiry redraw while the first-load spinner or an
    // un-expired flash is live; reduced motion (no animation) settles via refresh.
    motionActive: (!reduced && loading) || anyFlash || flashRows.length > 0 || flashAck,
  };
}

// Crash-cart shell (ruling 3c6c2be0): the daemon-down cockpit as a content-pane view inside the
// standard explorer│content shell — the LEDGER-FED explorer on the left (honestly marked), the
// approved content on the right. Mirrors renderPulseScreen's split; content segs paint via the normal
// split-pane path (stylize │ branch), so no full-width bypass. All rails live in the content builders.
interface PaneContentLine { text: string; action?: Action | undefined; segs?: { text: string; token?: Token | undefined; bold?: boolean; bg?: Token | undefined; inverse?: boolean }[] | undefined }

/** Word-wrap long content lines to the pane width with a hanging indent, so nothing is silently
 *  clipped off the right edge. Used ONLY where the content is short enough to afford the extra rows
 *  (the restore lifecycle view) — the fixed-height cockpit still clips to preserve its row layout. */
function wrapContentLines(content: PaneContentLine[], width: number): PaneContentLine[] {
  if (width <= 0) return content;
  const out: PaneContentLine[] = [];
  const indent = "     ";
  for (const item of content) {
    const text = item.text;
    if (text.length <= width) {
      out.push(item);
      continue;
    }
    let rest = text;
    let first = true;
    while (rest.length > 0) {
      const w = first ? width : Math.max(1, width - indent.length);
      let cut = rest.length <= w ? rest.length : w;
      if (cut < rest.length) {
        const sp = rest.lastIndexOf(" ", cut);
        if (sp > 0 && sp >= Math.floor(w * 0.5)) cut = sp; // break on a word boundary when reasonable
      }
      const chunk = rest.slice(0, cut).trimEnd();
      rest = rest.slice(cut).replace(/^\s+/, "");
      out.push(first ? { text: chunk, segs: item.segs, action: item.action } : { text: indent + chunk });
      first = false;
    }
  }
  return out;
}

/**
 * workspaces-eay: the error from the command the operator just ran, shown where they are looking: right under the command bar, in
 * full at any width (wrapped, never cut), ahead of the breadcrumb. The status line keeps its copy, but it was the only place, and its
 * end is cut by a long breadcrumb, an 80-column screen or a second instance's socket prefix.
 */
function commandErrorLines(error: string | null | undefined, cols: number): string[] {
  if (!error) return [];
  // Control characters become spaces, so an error can never move the cursor or change the screen.
  const text = `✗ ${Array.from(error, (c) => { const code = c.charCodeAt(0); return code < 0x20 || code === 0x7f ? " " : c; }).join("")}`;
  const width = Math.max(cols, 8);
  const out: string[] = [];
  for (let rest = text; rest.length > 0;) {
    const room = out.length === 0 ? width : width - 2;
    out.push(pad(`${out.length === 0 ? "" : "  "}${rest.slice(0, room)}`, cols));
    rest = rest.slice(room);
  }
  return out;
}

function crashCartShell(
  content: PaneContentLine[],
  led: Pick<ReturnType<typeof buildLedgerExplorer>, "note" | "rows">,
  contentTitle: string,
  cols: number,
  rows: number,
  inputLine: string,
  opts?: { wrap?: boolean; scroll?: number; error?: string | null },
): Screen {
  const explW = explorerWidth(cols);
  const lines: string[] = [];
  const segRows: NonNullable<Screen["segRows"]> = {};
  const hitMap: Screen["hitMap"] = [];
  lines.push(pad(`cmd ▸ ${inputLine}▊`, cols));
  lines.push(...commandErrorLines(opts?.error, cols));
  lines.push(paneRule(cols, explW, "{ EXPLORER }", contentTitle));

  // The explorer's source note, then any discovered rigs (name + seat count).
  const leftRows: string[] = [led.note, "", ...led.rows.map((r) => `${r.label} (${String(r.seatCount)})`)];
  const contentWidth = Math.max(cols - explW - 2, 0);
  if (opts?.wrap) content = wrapContentLines(content, contentWidth);
  const bodyRows = Math.max(rows - lines.length - 3, 1); // minus cmd bar (+ its error lines) + top rule + (bottom rule, hints, status)
  // HIGH-2 — when content exceeds the viewport, it is VERTICALLY SCROLLABLE: contentMaxOffset is the
  // furthest row the operator can scroll to, and the rendered window starts at the clamped scroll offset.
  // A list that fits (offset 0, maxOffset 0) is unchanged. Only the content pane scrolls; the explorer stays.
  const contentMaxOffset = Math.max(0, content.length - bodyRows);
  const scroll = Math.max(0, Math.min(contentMaxOffset, opts?.scroll ?? 0));
  for (let i = 0; i < bodyRows; i++) {
    const y = lines.length + 1;
    const left = pad(leftRows[i] ?? "", explW);
    const citem = content[scroll + i];
    const contentText = (citem?.text ?? "").slice(0, contentWidth);
    if (citem?.action) hitMap.push({ y, x1: explW + 2, x2: cols, action: citem.action });
    lines.push(pad(`${left}┃ ${contentText}`, cols));
    if (citem?.segs) segRows[y] = truncateSegs(citem.segs, contentWidth);
  }
  lines.push(paneRule(cols, explW));
  lines.push(pad("", cols));
  const scrollHint = contentMaxOffset > 0 ? ` · ↑↓ scroll (${String(scroll)}/${String(contentMaxOffset)})` : "";
  lines.push(pad(`[crash-cart] ${led.note}${scrollHint}`, cols));
  while (lines.length < rows) lines.push("");
  return {
    lines: lines.slice(0, rows),
    explorerWidth: explW,
    hitMap,
    contentTargets: [],
    contentMaxOffset,
    explorerRows: [],
    segRows,
  };
}

export function renderScreen(state: ViewState, snap: FleetSnapshot, options: RenderOptions = {}, inputLine = ""): Screen {
  const screen = state.palette
    ? helpScreen(state.palette, options.commandContext ?? "standard", options.cols ?? 120, options.rows ?? 32)
    : renderBody(state, snap, options, inputLine);
  if (options.controlSocketPath && screen.lines.length) {
    const row = screen.lines.length - 1;
    const statusLine = screen.lines[row];
    if (statusLine === undefined) throw new Error(`screen status row ${String(row)} missing`);
    const socketPath = replaceControlCharsWithSpace(options.controlSocketPath);
    const label = "socket: [copy]";
    const cols = options.cols ?? 120;
    screen.lines[row] = pad(`${label} ${socketPath} · ${statusLine.trimEnd()}`, cols);
    // The status stays compact; its copy target retains the actual bound path.
    screen.hitMap.unshift({ y: row + 1, x1: 1, x2: Math.min(cols, label.length), action: { type: "print-for-copy", label: "Control socket", value: options.controlSocketPath } });
    if (screen.segRows) screen.segRows = Object.fromEntries(Object.entries(screen.segRows).filter(([key]) => key !== String(row + 1)));
  }
  const commandReady = !state.palette && !options.startup?.open && !options.restore && !options.unavailable && (!options.daemonState || options.daemonState === "up");
  if (commandReady) {
    const reduced = reducedMotion();
    if (!commandFocusVisible(options.nowMs ?? 0, inputLine.length > 0, reduced)) {
      const line = screen.lines[0];
      if (line === undefined) throw new Error("command bar line missing from rendered screen");
      screen.lines[0] = line.slice(0, 6) + " " + line.slice(7);
    }
    screen.commandMotionActive = !reduced && inputLine.length === 0;
  }
  return screen;
}

/** Strip terminal controls and mask URL credentials, Bearer tokens, and seat credentials (workspaces-7eyg) in TUI diagnostic/startup lines. */
function redactTuiDiagnosticText(text: string): string {
  return replaceControlCharsWithSpace(stripAnsiCsi(text))
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
    .replace(/orseat1_[A-Za-z0-9_-]{43}/g, "[redacted]")
    .replace(/(?<=(?<![A-Za-z0-9_])OPENRIG_SEAT_CREDENTIAL["']?\s*[=:]\s*")(?![$<{%]|\[(?:REDACTED|redacted|redacted-secret)\])[^"\n]+(?=")/g, "[redacted]")
    .replace(/(?<=(?<![A-Za-z0-9_])OPENRIG_SEAT_CREDENTIAL["']?\s*[=:]\s*')(?![$<{%]|\[(?:REDACTED|redacted|redacted-secret)\])[^'\n]+(?=')/g, "[redacted]")
    .replace(/(?<=(?<![A-Za-z0-9_])OPENRIG_SEAT_CREDENTIAL["']?\s*[=:]\s*["']?)(?![$<{%]|\[(?:REDACTED|redacted|redacted-secret)\])[^\s"',;}]+/g, "[redacted]");
}

function renderBody(state: ViewState, snap: FleetSnapshot, options: RenderOptions = {}, inputLine = ""): Screen {
  const { cols = 120, rows = 32, nowMs = 0 } = options;
  const noticeDetail = state.notice?.includes("\n") ? state.notice : null;
  const fullReading = !options.startup?.open && (!!state.file || !!state.externalUrl || (cols <= 90 && state.section === "specs" && state.drill.length > 0));
  const explorer = fullReading ? [] : computeExplorerRows(state, snap);
  // workspaces-tnr: + 1 is the marker slot left of every label
  const explW = fullReading ? 0 : explorerWidth(cols, navigatorNaturalWidth(explorer, snap) + 1);
  if (options.startup?.open) {
    const startup = options.startup;
    const content = wrapContentLines(startupLines(startup, state.timeZone).map((line) => ({ ...line,
      text: redactTuiDiagnosticText(line.text),
    })), Math.max(1, cols - explW - 2));
    const selected = content.findIndex((line) => line.action?.type === "startup" && line.action.key === `select:${String(startup.local?.selected ?? startup.selected)}`);
    const scroll = startup.local && !startup.local.result.entries ? startup.local.scroll : startup.expanded ? startup.scroll : Math.max(0, selected - Math.max(1, rows - 12));
    const screen = crashCartShell(content, { note: "startup", rows: [] }, "START AND RETURN", cols, rows, "", { scroll, error: state.lastError });
    screen.lines[rows - 1] = pad(startup.recoveryRefused ? "q Quit" : "? Help · w Skip · L Local · ↑↓ scroll · Enter read · Esc Back · q Quit", cols);
    return screen;
  }
  // 5.2 crash-cart (shell-placement rework, ruling 3c6c2be0): daemon-DOWN renders as a CONTENT-PANE
  // view inside the standard shell — the explorer sidebar is ALWAYS present, ledger-fed + honestly
  // marked (from the SAME one-JSON discovery, never a second read). Content moves into the right pane
  // verbatim; all rails stand. DOWN → cockpit; UNVERIFIED → cannot-verify (no restore).
  // B1 ROUND 2 — an ACTIVE fleet restore takes precedence over the cockpit: the operator sees live
  // progress (from the poll stream) and, on done, the rollup + keyboard-walkable triage list.
  if (options.restore) {
    const led = buildLedgerExplorer(options.crashCart?.foundOnHost ?? []);
    // wrap: the triage needs are full sentences — wrap them to the pane so the EXACT need is never
    // clipped off the edge. scroll: a triage list longer than the viewport is vertically scrollable so
    // the final row's exact need is reachable (HIGH-2 — keyboard-walkable, not viewport-truncated).
    return crashCartShell(renderRestoreLifecycleView(options.restore), led, "RESTORE", cols, rows, inputLine, {
      wrap: true,
      scroll: options.restoreScroll ?? 0,
      error: state.lastError,
    });
  }
  if (options.unavailable) {
    const detail = redactTuiDiagnosticText(options.unavailable);
    const summary = /NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|better-sqlite3/i.test(detail)
      ? "The installed native module cannot load in this runtime. Repair the installation prerequisite, then retry."
      : "Startup state could not be read. Retry after resolving the reported prerequisite.";
    return crashCartShell([
      { text: "Startup prerequisite unavailable" },
      { text: summary },
      { text: "Saved identity and conversation history have not been classified as missing." },
      { text: "" },
      { text: options.recoveryRefused ? "q quit" : "r retry · d details · q quit" },
      ...(options.unavailableExpanded ? [{ text: "" }, { text: detail }] : []),
    ], { note: "state unavailable", rows: [] }, "STARTUP", cols, rows, inputLine,
    { wrap: true, scroll: options.restoreScroll ?? 0, error: state.lastError });
  }
  if (options.daemonState === "down" && options.crashCart) {
    const led = buildLedgerExplorer(options.crashCart.foundOnHost);
    // B1 ROUND 10 — when a confirm is armed, render it at the TOP of the cockpit (where the operator
    // looks) so the first ⏎ is visibly acknowledged; wrap so the sentence is not clipped at the pane edge.
    const content = options.starting
      ? [{ text: `Starting daemon at ${displayHostUrl(options.starting)}…` }, { text: "Seats remain stopped until selected." }]
      : options.confirm
      ? [...renderConfirmBanner(options.confirm), ...renderCrashCartView(options.crashCart)]
      : renderCrashCartView(options.crashCart);
    return crashCartShell(content, led, "CRASH-CART", cols, rows, inputLine, options.confirm ? { wrap: true, error: state.lastError } : { error: state.lastError });
  }
  if (options.daemonState === "unverified" && options.daemonEvidence) {
    const led = { note: "daemon unverified", rows: [] }; // No ledger discovery occurred on this path.
    return crashCartShell(renderUnverifiedView(options.daemonEvidence), led, "DAEMON?", cols, rows, inputLine, { error: state.lastError });
  }
  // PULSE (founder Option-B): a content-pane view inside the NORMAL explorer│
  // content chrome — renderPulseScreen builds its own split (sidebar + lanes)
  // and rides the same segRows paint path, so it returns before the table layout.
  if (!noticeDetail && state.viewTab === "pulse" && options.load?.settled !== false) return renderPulseScreen(state, snap, options, inputLine);
  // S19 round-5 (guard): one spinner frame per render pass from caller time;
  // `loading` comes from the refresh OWNER (omitted = settled — demo/fixture
  // data IS the answer); reduced-motion kills all of it
  const reduced = reducedMotion();
  const load = options.load ?? { inFlight: false, settled: true };
  const motion: MotionCtx = {
    frame: spinnerFrame(Math.floor(nowMs / MOTION_FRAME_MS), options.colorMode ?? "truecolor", reduced),
    reduced,
    used: false,
    loading: load.inFlight || !load.settled,
    unreachable: load.unreachable !== undefined,
    nowMs,
  };
  const lines: string[] = [];
  const hitMap: Screen["hitMap"] = [];
  // S19 MR5a (guard-corrected): ONE ▊ insertion cell renders at the bar's
  // current insertion point for EMPTY and non-empty buffers alike — the
  // shell accepts typing from the empty state, so the honest readiness
  // affordance must show BEFORE the first key (no new focus state; stylize
  // paints the cell; the shared motion clock controls its visibility).
  lines.push(pad(`cmd ▸ ${inputLine}▊${inputLine ? "" : "  " + readStatus(load, state.timeZone)}`, cols));
  if (load.stale && !inputLine) hitMap.push({ y: 1, x1: 9, x2: cols, action: { type: "noop" } });
  lines.push(...commandErrorLines(state.lastError, cols));
  if (options.completion) {
    lines.push(pad(options.completion.message, cols));
    for (const candidate of options.completion.candidates.slice(0, 4)) lines.push(pad(`  ${candidate}`, cols));
    if (options.completion.candidates.length > 4) lines.push(pad("  … keep typing to narrow matches", cols));
  }

  const sectionTitle = { topology: "TOPOLOGY", specs: "SPECS", scopes: "PROJECTS", needs: "FEED", system: "SYSTEM · HEALTH", config: "SYSTEM · CONFIGURATION", connections: "SYSTEM · CONNECTIONS" }[state.section] ?? state.section.toUpperCase();
  // active-pane emphasis (k9s-class chrome): the focused pane's title is bracketed
  const explorerTitle = state.focusedPane === "explorer" ? "{ EXPLORER }" : "EXPLORER";
  const contentTitle = noticeDetail ? "{ ACTION RESULT }" : state.focusedPane === "content" ? `{ ${sectionTitle} }` : sectionTitle;
  lines.push(fullReading ? pad(`━ ${state.file ? "READ" : state.externalUrl ? "EXTERNAL URL" : "SPECS"} · Esc / ← Back `, cols) : paneRule(cols, explW, explorerTitle, contentTitle));

  // Slice-17: the file-tree re-skin is a DISPLAY transform only — rows, keys,
  // actions, and the hit-map all keep resolving against the row model above.
  const { labels: explorerDisplay, metas: explorerMetas } = navigatorDisplay(explorer, snap, explW - 1);
  const contentWidth = Math.max(cols - explW - (fullReading ? 1 : 2), 0);
  const previous = !load.settled && !state.externalUrl ? options.previousPage : undefined;
  const content: ContentLine[] = noticeDetail
    ? wrapContentLines(noticeDetail.split(/\r?\n/).map(text => ({ text })), contentWidth)
    : previous
    ? [...wrapDetailLines([{ text: `Previous: ${previous.state.section} · ${previous.state.file ? `${previous.state.file.root}/${previous.state.file.path}` : previous.state.drill.map(d => d.name).join(" / ") || [previous.state.project?.id, previous.state.scopesMission, previous.state.terminalView].filter(Boolean).join(" / ") || "overview"}` }], contentWidth),
       { text: `Opening ${sectionTitle.toLowerCase()}… · Explorer remains available` },
       ...contentLines(previous.state, previous.snapshot, contentWidth, { ...motion, loading: false }).map(line => ({ text: line.text }))]
    : !load.settled && !state.externalUrl
      ? [{ text: `${sectionTitle} · choose a location in Explorer` }, { text: `${motion.frame} ${sectionTitle.toLowerCase()} read pending…` }]
      : contentLines(state, snap, contentWidth, motion);
  if (!load.settled && !reduced) motion.used = true;
  const footer = streamFooter(state, snap);
  // round-5 (guard): the tmux-style ONE-SHOT activity flash targets the
  // flashed agent's EXPLORER row — per-seat pane-output events from the
  // refresh owner, windowed here. The ambient rig-stream footer is NOT an
  // event source and never flashes. round-6 (guard finding 2): the SGR
  // inverse is the animation (killed under reduced motion), while the
  // acknowledgement WINDOW itself ignores reduced — the plain-layer "≈"
  // marker-slot glyph is the stable static signal reduced motion (and
  // NO_COLOR) keeps, expiring with the same bounded window.
  const liveFlashes = (options.rowFlashes ?? []).filter((f) => flashActive(f.at, nowMs, 600, reduced));
  const ackFlashes = (options.rowFlashes ?? []).filter((f) => flashActive(f.at, nowMs, 600, false));
  const chromeRows = footer ? 4 : 3; // bottom rule + hint bar + status line (+ footer)
  const bodyRows = Math.max(rows - lines.length - chromeRows, 1);
  const explorerStart = Math.min(
    Math.max(state.selection - bodyRows + 1, 0),
    Math.max(explorer.length - bodyRows, 0),
  );
  const contentRows = content.length > bodyRows ? Math.max(bodyRows - 1, 0) : bodyRows;
  const maxContentOffset = Math.max(content.length - contentRows, 0);
  const contentStart = Math.min(state.contentOffset, maxContentOffset);
  const visibleContent = content.slice(contentStart, contentStart + contentRows);
  if (content.length > bodyRows) {
    const scrollText = `scroll ↑/↓ · ${String(contentStart + 1)}-${String(contentStart + visibleContent.length)} of ${String(content.length)}`;
    const up = scrollText.indexOf("↑");
    const down = scrollText.indexOf("↓");
    visibleContent.push({
      text: scrollText,
      mouseOnly: true,
      zones: [
        { start: up, end: up + 1, action: { type: "content-scroll", delta: -10 } },
        { start: down, end: down + 1, action: { type: "content-scroll", delta: 10 } },
      ],
    });
  }
  const explorerRows: Screen["explorerRows"] = [];
  const contentTargets: Screen["contentTargets"] = [];
  const segRows: NonNullable<Screen["segRows"]> = {};
  const explorerMeta: NonNullable<Screen["explorerMeta"]> = {};
  const flashRows: number[] = [];
  let flashAck = false;
  for (let i = 0; i < bodyRows; i++) {
    const y = lines.length + 1; // 1-based terminal row this line will occupy
    const explorerIndex = explorerStart + i;
    const row = explorer[explorerIndex];
    // round-6/7 (guard): the fresh-output ack rides the marker slot (zero
    // geometry drift). Collision matrix: a SELECTED flashed row shows "»" —
    // still unmistakably the selection chevron, while visibly distinct from
    // both the plain "›" baseline and the unselected "≈" ack — so neither
    // signal is lost under reduced motion / NO_COLOR; expiry returns the
    // exact "›" baseline
    const flashed = row?.key != null && ackFlashes.some((f) => f.key === row.key);
    if (flashed) flashAck = true;
    const marker = explorerIndex === state.selection && row ? (flashed ? "◆" : "▶") : flashed ? "≈" : " ";
    const left = pad(row ? `${marker}${explorerDisplay[explorerIndex] ?? row.label}` : "", explW);
    const item = visibleContent[i];
    const targetIndex = contentTargets.length;
    const zones = item?.zones ?? [];
    const selectedOnLine = state.focusedPane === "content" && !item?.mouseOnly ? state.contentSelection - targetIndex : -1;
    const selectedZone = selectedOnLine >= 0 && selectedOnLine < zones.length ? zones[selectedOnLine] : undefined;
    const selectedAction = !!item?.action && selectedOnLine === zones.length;
    let contentText = item?.text ?? "";
    let contentMarker = selectedAction ? "›" : " ";
    let rowSegs = item?.segs;
    if (selectedZone) {
      if (selectedZone.start > 0) {
        contentText = `${contentText.slice(0, selectedZone.start - 1)}›${contentText.slice(selectedZone.start)}`;
        // R2 HIGH-3: a segs row's paint source must carry the SAME splice the
        // plain text carries, or stylization erases the keyboard focus marker
        if (rowSegs) rowSegs = spliceMarkerIntoSegs(rowSegs, selectedZone.start - 1);
      } else contentMarker = "›";
    }
    lines.push(pad(fullReading ? `${contentMarker}${contentText}` : `${left}┃${contentMarker}${contentText}`, cols));
    if (row) {
      pushExplorerTargets(hitMap, row, explorerDisplay[explorerIndex] ?? row.label, y, explW);
      explorerRows.push({ ...row, y });
      const em = explorerMetas[explorerIndex];
      if (em?.length) explorerMeta[y] = em.map((run) => ({ start: 1 + run.start, segs: run.segs })); // +1 = marker slot
      if (row.key && liveFlashes.some((f) => f.key === row.key)) flashRows.push(y);
    }
    // zones first: hit lookup takes the first match, so a zone wins over the row-wide action
    for (const z of zones) {
      const target = { y, x1: (fullReading ? 2 : explW + 3) + z.start, x2: (fullReading ? 1 : explW + 2) + z.end, action: z.action };
      hitMap.push(target);
      if (!item?.mouseOnly) contentTargets.push(target);
    }
    if (item?.action) {
      const target = { y, x1: fullReading ? 2 : explW + 3, x2: cols, action: item.action };
      hitMap.push(target);
      contentTargets.push(target);
    }
    if (rowSegs) segRows[y] = rowSegs;
  }

  if (footer) lines.push(pad(footer, cols));
  const drillPath = state.drill.map((d) => d.name).join(" → ");
  const [firstReadError] = snap.readErrors;
  const readWarn = firstReadError !== undefined ? `  ⚠ ${String(snap.readErrors.length)} read(s) failed: ${firstReadError}` : "";
  lines.push(fullReading ? "━".repeat(cols) : paneRule(cols, explW));
  lines.push(pad(fullReading ? "↑↓ scroll / links · → links · Enter open · Esc Back · refresh · v copy" : fitHints(keybindHints(state), cols), cols));
  lines.push(
    pad(
      `[${state.instanceId}] ${state.section}${drillPath ? " · " + drillPath : ""}${state.lastError ? "  ✗ " + state.lastError : ""}${noticeDetail ? "  ▸ action result above" : state.notice ? "  ▸ " + state.notice : ""}${pendingTag(state)}${readWarn}${state.timeZoneWarning ? " · ⚠ timezone; run timezone" : ""}`,
      cols,
    ),
  );
  while (lines.length < rows) lines.push("");
  return {
    lines: lines.slice(0, rows),
    explorerWidth: explW,
    hitMap,
    contentTargets,
    contentMaxOffset: maxContentOffset,
    contentReveal: contentReveal(content, contentStart, contentRows),
    explorerRows,
    segRows,
    explorerMeta,
    flashRows,
    // an un-expired ack (even the static reduced-motion glyph) schedules the
    // bounded expiry redraw — the acknowledgement must settle cleanly
    motionActive: motion.used || flashRows.length > 0 || flashAck,
  };
}
