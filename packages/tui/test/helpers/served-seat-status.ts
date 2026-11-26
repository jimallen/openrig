// workspaces-0yz3: the daemon serves each node's table status as `seatStatus` (the one rule, domain/seat-status.ts) and the TUI renders it. A fixture
// node written from raw fields is served the way the daemon would serve it: the real rule, run over the node, never a copy of it in a test.
import { deriveSeatStatus, type SeatStatus, type SeatStatusFields } from "../../../daemon/src/domain/seat-status.js";

const STARTUP = ["pending", "ready", "attention_required", "failed"] as const;
const LIFECYCLE = ["running", "detached", "recoverable", "attention_required"] as const;
const VERDICTS = ["verified", "mismatch", "pane_missing", "binding_absent", "tmux_unavailable", "process_table_unavailable"] as const;
const REASONS = ["process_identity_mismatch", "process_identity_ambiguous", "pane_ambiguous", "pane_pid_gone", "binding_pane_missing", "session_missing", "tmux_unavailable", "process_table_unavailable"] as const;
const AGENT_STATES = ["running", "needs_input", "idle", "unknown"] as const;

/** The member of `allowed` equal to `value`, else undefined: a narrowing with no assertion. */
function pick<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((a) => a === value);
}

function field(source: object, key: string): unknown {
  const value: unknown = Reflect.get(source, key);
  return value;
}

function objectOf(value: unknown): object | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * What the daemon's rule reads of a fixture node, each field narrowed by its own check. A value outside the field's set reads as the field being
 * absent; the rule treats the two alike (it only compares each field with the names it knows), so the status is the one the raw node would give.
 */
function fieldsOf(node: object): SeatStatusFields {
  const verdictSource = objectOf(field(node, "identityVerdict"));
  const verdict = verdictSource ? pick(field(verdictSource, "verdict"), VERDICTS) : undefined;
  const activitySource = objectOf(field(node, "activityState"));
  const needsInput = activitySource ? objectOf(field(activitySource, "needsInput")) : null;
  const agentSource = objectOf(field(node, "agentActivity"));
  const loopSource = objectOf(field(node, "modelErrorLoop"));
  const terminalActive = field(node, "terminalActive");
  const count = needsInput ? field(needsInput, "count") : 0;
  return {
    sessionStatus: text(field(node, "sessionStatus")),
    startupStatus: pick(field(node, "startupStatus"), STARTUP) ?? null,
    ...("storedStartupStatus" in node ? { storedStartupStatus: pick(field(node, "storedStartupStatus"), STARTUP) ?? null } : {}),
    lifecycleState: pick(field(node, "lifecycleState"), LIFECYCLE) ?? "running",
    heldReason: text(field(node, "heldReason")),
    intentionallyStopped: field(node, "intentionallyStopped") === true,
    terminalActive: typeof terminalActive === "boolean" ? terminalActive : null,
    identityVerdict: verdictSource && verdict ? { verdict, reason: pick(field(verdictSource, "reason"), REASONS) ?? null } : null,
    activityState: activitySource
      ? {
        activity: text(field(activitySource, "activity")) ?? "",
        display: text(field(activitySource, "display")) ?? "",
        needsInput: { count: typeof count === "number" ? count : 0, reason: needsInput ? text(field(needsInput, "reason")) : null },
        // workspaces-de3o: the served arbitrated answer, when the fixture carries one (true, false or null); anything else reads as absent
        ...(typeof field(activitySource, "needsInputSignal") === "boolean" || field(activitySource, "needsInputSignal") === null
          ? { needsInputSignal: field(activitySource, "needsInputSignal") === null ? null : field(activitySource, "needsInputSignal") === true }
          : {}),
        decidedBy: text(field(activitySource, "decidedBy")),
        seq: 0,
        lastSwap: null,
      }
      : null,
    agentActivity: agentSource ? { state: pick(field(agentSource, "state"), AGENT_STATES) ?? "unknown", reason: text(field(agentSource, "reason")) ?? "" } : null,
    // a loop object is a loop whatever else it carries; the rule reads only its `line`
    modelErrorLoop: loopSource ? { line: text(field(loopSource, "line")) ?? "" } : null,
  };
}

/** The node with the `seatStatus` the daemon would serve for it. A node already carrying one is left as written (a row that pins an absent or odd one). */
export function served<T extends object>(node: T): T & { seatStatus?: unknown } {
  if ("seatStatus" in node) return node;
  return { ...node, seatStatus: deriveSeatStatus(fieldsOf(node)) };
}

/** A /nodes response body served as the daemon serves it; any other body passes through. */
export function servedNodes(body: unknown): unknown {
  return Array.isArray(body) && body.every((item) => item !== null && typeof item === "object" && "logicalId" in item) ? body.map(served) : body;
}

/** workspaces-wu6q: a graph node's data served the way the graph route serves it: the node route's status (its `status` is the node route's
 *  sessionStatus), decided by the real rule over the node's own fields. */
export function servedGraphData<T extends { status?: unknown }>(data: T): T & { seatStatus: SeatStatus } {
  return { ...data, seatStatus: deriveSeatStatus(fieldsOf({ ...data, sessionStatus: data.status })) };
}

/** A whole graph with each node's data served (see servedGraphData). */
export function servedGraph<N extends { data: { status?: unknown } }, G extends { nodes: N[] }>(graph: G): G {
  return { ...graph, nodes: graph.nodes.map((node) => ({ ...node, data: servedGraphData(node.data) })) };
}
