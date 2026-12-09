// workspaces-gy8r (Jim, 2026-11-30): "a seat cannot exist unless it is represented in a task". Bounded context: rig topology (seats). A task belongs to
// another context, work tracking, which OpenRig does not model: it learns of tasks only through the outbound port below, and the translation from a
// tracker's own records to task references lives in each adapter (the anti-corruption boundary). Pure: no I/O, no framework, no adapter import.
//
// Ubiquitous language:
//   - a TASK REFERENCE is the id of one open task (a bead id, a queue item id) as its source states it;
//   - a seat is REPRESENTED when at least one source reports an open task for it;
//   - a TRACKER is a source that knows every open task of the host (the configured command); OpenRig's own queue holds only the rows addressed to a
//     seat, so an empty queue proves no absence (workspaces-pr1x: `rig seat unrepresented` listed seats UNREPRESENTED that held open beads);
//   - a seat is UNREPRESENTED when every source answered, none reports one, and at least one source is a tracker;
//   - a tracker may answer UNTRACKED for a rig: it knows the rig has no tracker (workspaces-ru5d). That is not an answer about absence, so the seat is
//     read as if that tracker were not configured: queue rows only, hence UNKNOWN, never UNREPRESENTED. "Untracked" is only ever an explicit answer,
//     never inferred from an error or an absence;
//   - a seat's representation is UNKNOWN when no source reports a task and at least one could not answer (failed, timed out, answered garbage), or
//     when there is no source at all. Invariant (fail closed, never destructive): UNKNOWN is never read as unrepresented. A tracker that is down must
//     not turn into "these seats have no task", since the CoS is prompted to remove an unrepresented seat (Jim's answer, 2026-11-30).
import type { LogicalId } from "../logical-id.js";
import type { NodeId } from "../node-id.js";

/** The id of one open task, as its source states it. Born only through `taskRef`, so nothing important rides a bare string. */
export type TaskRef = string & { readonly __taskRef: unique symbol };

/** The longest task reference accepted, so a misbehaving source cannot hand the daemon an arbitrarily long id. */
export const TASK_REF_MAX_LENGTH = 200;
const TASK_REF_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:/#-]*$/;

/** A task reference from text, or null when the text is not one: empty, longer than TASK_REF_MAX_LENGTH, or with a character outside letters, digits
 *  and `. _ : / # -` (no whitespace, no control characters, no quotes). Not trimmed: a source that pads its ids is answering in another shape. */
export function taskRef(text: unknown): TaskRef | null {
  if (typeof text !== "string" || text.length === 0 || text.length > TASK_REF_MAX_LENGTH || !TASK_REF_SHAPE.test(text)) return null;
  return text as TaskRef;
}

/** The seat a source is asked about. `sessionName` is the canonical `<pod>-<member>@<rig>` name; `logicalId` is `<pod>.<member>`; `nodeId` is the live node when the seat already exists (used to exclude prior-node queue rows after replacement). */
export interface TaskSeat {
  readonly rigName: string;
  readonly logicalId: LogicalId;
  readonly sessionName: string;
  readonly nodeId?: NodeId;
}

/** One source's answer: the open tasks it knows for the seat (possibly none), that it could not tell, or that it has no tracker for the seat's rig (untracked), with the reason. */
export type SeatTasksReading =
  | { readonly kind: "known"; readonly tasks: readonly TaskRef[] }
  | { readonly kind: "unknown"; readonly reason: string }
  | { readonly kind: "untracked"; readonly reason: string };

/** Outbound port: one source of open tasks. An adapter answers `unknown` rather than throwing, but a throw is read as `unknown` too. */
export interface SeatTasks {
  /** A short name for the source, shown beside the tasks it reports and in an unknown reason (`queue`, `command`). */
  readonly source: string;
  /** False for a source that holds only part of the host's tasks (OpenRig's own queue): its empty answer proves no absence. Default true (a tracker). */
  readonly exhaustive?: boolean;
  tasksRepresenting(seat: TaskSeat): Promise<SeatTasksReading>;
}

export type SeatRepresentation =
  | { readonly state: "represented"; readonly tasks: ReadonlyArray<{ readonly source: string; readonly ref: TaskRef }> }
  | { readonly state: "unrepresented" }
  | { readonly state: "unknown"; readonly reasons: readonly string[] };

/** What a seat with no source at all reads as: no source answered, so nothing is known (never unrepresented). */
export const NO_TASK_SOURCE = "no task source is configured";

/** The reason a seat reads UNKNOWN when only partial sources (the queue) answered: `tracker not configured: queue rows only`. */
export const NO_TRACKER_PREFIX = "tracker not configured";

/**
 * A seat's representation across every source. Represented as soon as one source reports an open task, even when another could not answer (one task
 * is enough); otherwise UNKNOWN when any source could not answer or there is none; otherwise UNREPRESENTED. The sources are asked one after another,
 * so a configured command runs once per seat at a time.
 */
export async function representationOf(seat: TaskSeat, sources: readonly SeatTasks[]): Promise<SeatRepresentation> {
  if (sources.length === 0) return { state: "unknown", reasons: [NO_TASK_SOURCE] };
  const tasks: Array<{ source: string; ref: TaskRef }> = [];
  const reasons: string[] = [];
  const untracked = new Set<SeatTasks>();
  for (const source of sources) {
    let reading: SeatTasksReading;
    try {
      reading = await source.tasksRepresenting(seat);
    } catch (err) {
      reading = { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
    }
    if (reading.kind === "unknown") reasons.push(`${source.source}: ${reading.reason}`);
    else if (reading.kind === "untracked") untracked.add(source);
    else for (const ref of reading.tasks) tasks.push({ source: source.source, ref });
  }
  if (tasks.length > 0) return { state: "represented", tasks };
  if (reasons.length > 0) return { state: "unknown", reasons };
  // Nothing found and every source answered: absence is proved only by a source that sees every task. Queue rows alone never prove it.
  // A source that answered untracked is no tracker for this seat (workspaces-ru5d): it proves nothing, as if it were not configured.
  if (!sources.some((s) => s.exhaustive !== false && !untracked.has(s))) {
    const rows = sources.filter((s) => !untracked.has(s)).map((s) => s.source);
    const said = [...untracked].map((s) => s.source).join(", ");
    return { state: "unknown", reasons: [`${NO_TRACKER_PREFIX}: ${rows.length > 0 ? `${rows.join(", ")} rows only` : "no source holds this rig's tasks"}${said === "" ? "" : ` (${said}: untracked)`}`] };
  }
  return { state: "unrepresented" };
}

/** Inbound use case: every given seat with its representation, in the order given. */
export async function seatRepresentations(seats: readonly TaskSeat[], sources: readonly SeatTasks[]): Promise<SeatRepresentationRow[]> {
  const out: SeatRepresentationRow[] = [];
  for (const seat of seats) out.push({ seat, representation: await representationOf(seat, sources) });
  return out;
}

/** One seat's row in the report: who, and its representation. */
export interface SeatRepresentationRow {
  readonly seat: TaskSeat;
  readonly representation: SeatRepresentation;
}

/** Inbound port the routes read: every live seat (or one rig's) with its representation. */
export interface SeatRepresentationReader {
  read(rigName?: string): Promise<SeatRepresentationRow[]>;
}

/** The reader over two outbound needs: the live seats, and the sources to ask now (read per call, so a setting change applies to the next read). */
export function seatRepresentationReader(deps: { seats(): readonly TaskSeat[]; sources(): readonly SeatTasks[] }): SeatRepresentationReader {
  return {
    read: (rigName) => seatRepresentations(deps.seats().filter((s) => rigName === undefined || s.rigName === rigName), deps.sources()),
  };
}
