// The runtime composition of the domain's SeatMessagingPorts port (domain/seat-messaging/pump-ports.ts): it reads a seat's
// runtime from the daemon DB and wires the per-runtime gate and hop adapters (seat-hops, the seat-gate readers/stores).
// Moved here under src/adapters/ (workspaces-v3l) so the domain no longer names better-sqlite3, node:fs or any adapter for
// this port; the domain keeps only the port. Constructed at the composition root (startup.ts) and in the seat-messaging tests.
import fs from "node:fs";
import type Database from "better-sqlite3";
import { codexRolloutMarkers, codexSeatGate } from "./codex-seat-gate.js";
import { seatMarkerKey } from "./seat-gate-marker.js";
import { resolveStoredSeatName } from "./sqlite-seat-name-resolver.js";
import { hookSeatGate } from "./hook-seat-gate.js";
import type { HookSeenStore } from "./hook-seen-store.js";
import { piSeatGate } from "./seat-gate-readers.js";
import type { PromptFileAnswer } from "./prompt-file-search.js";
import type { SeatMarker } from "./seat-gate-marker.js";
import { gateLogInFlight, seatGateLogPath } from "./seat-gate-store.js";
import { ClaudeSeatHop, CodexSeatHop, PiSeatHop, type ForegroundGroupOf, type HcHopInput, type HopGuard, type HopRows } from "./seat-hops.js";
import type { HcClient } from "./hc-client.js";
import type { CodexThreadLook } from "../domain/context-usage-sources.js";
import type { ClaudeNativeInbox } from "../domain/claude-native-inbox.js";
import { seatInputPoint } from "../domain/seat-messaging/input-point.js";
import { sqliteConnectionForEventLog } from "./sqlite-rig-event-log.js";
import type { LastHop, MessageId, SeatGate } from "../domain/seat-messaging/ports.js";
import type { SeatMessagingPorts } from "../domain/seat-messaging/pump-ports.js";
import type { TargetNode } from "../domain/seat-messaging/target-node.js";
import type { PiSeatRunner } from "../domain/runner-ports.js";
import type { RigEventLog } from "../domain/rig-event-log.js";
import type { CodexSeatServer } from "../domain/seat-messaging/codex-seat-server.js";
import type { ClaudeComposerStyle } from "../domain/seat-messaging/claude-last-hop.js";
import type { Clock } from "../domain/time-values.js";

/** The runner sidecar as the pi hop reads it (workspaces-31l: named through the hop, not the pi runner protocol). */
type PiHopRunnerState = NonNullable<ReturnType<ConstructorParameters<typeof PiSeatHop>[0]["runnerState"]>>;

export interface RuntimeSeatPortsDeps {
  db: Database.Database;
  /** The rig event log the Claude hop's input point asks about recorded hook activity; it must write through `db` (checked at construction). */
  eventLog: RigEventLog;
  rows: HopRows & { nonceOf(id: MessageId): string | null };
  hookStore: HookSeenStore;
  stateRoots: { pi: string };
  /** A pi or omp seat's runner files: its sidecar and its state folder (src/adapters/runner-seat-files.ts). */
  piRunner: PiSeatRunner<PiHopRunnerState>;
  client: Pick<HcClient, "call">;
  input: HcHopInput;
  guard: HopGuard;
  /** Read late: the inbox is built after these ports. */
  inbox: () => Pick<ClaudeNativeInbox, "eligibility" | "writeToSeat" | "transcriptOf">;
  fileIncludes: (path: string, needle: string) => Promise<PromptFileAnswer>;
  rolloutOf: (seat: string) => string | null;
  /** The rollout of one thread of a Codex seat, whichever thread the seat has now. */
  rolloutOfThread: (seat: string, threadId: string) => CodexThreadLook;
  codexSocket?: CodexSeatServer;
  foregroundGroup?: ForegroundGroupOf;
  /** Tests of the grace a Codex rollout may lag a long message's record (OF-229). Everything else takes the gate's own default. */
  bodyGraceMs?: number | undefined;
  /** Wall clock for the Claude hop and hook/codex seat gates. */
  clock: Clock;
  /** A Claude composer read with its styling, so the hop can tell Claude's faint suggestion from a draft (workspaces-6lw1). Absent: a draft. */
  claudeComposerStyle?: ClaudeComposerStyle;
}

/** Which gate a seat declared at launch. Only these runtimes have one: terminal and stub seats are not the pump's, and a seat of a
 *  gated runtime that never declared (an older relay or runner) stays as it was. */
export class RuntimeSeatPorts implements SeatMessagingPorts {
  private readonly deps: RuntimeSeatPortsDeps;
  private readonly claudeHop: LastHop;
  private readonly codexHop: LastHop;

  constructor(deps: RuntimeSeatPortsDeps) {
    this.deps = deps;
    if (!sqliteConnectionForEventLog(deps.eventLog).sharesConnectionWith(deps.db)) throw new Error("RuntimeSeatPorts: the event log must write through the same database connection as the ports' own (db)");
    const { rows, guard, client, input } = deps;
    this.claudeHop = new ClaudeSeatHop({
      rows, guard, client, input, spool: deps.hookStore,
      foregroundGroup: deps.foregroundGroup, clock: deps.clock, composerStyle: deps.claudeComposerStyle,
      inputPoint: (nodeId, sinceMs) => seatInputPoint(deps.eventLog, nodeId, sinceMs),
      eligibility: (seat) => deps.inbox().eligibility(seat),
      writeToSeat: (endpoint, sender, text) => deps.inbox().writeToSeat(endpoint, sender, text),
    });
    this.codexHop = new CodexSeatHop({ rows, guard, client, input, spool: deps.hookStore, foregroundGroup: deps.foregroundGroup,
      socket: deps.codexSocket,
      inGate: (seat, marker) => deps.hookStore.read(seat, marker).kind === "seen",
      inRollout: (seat, marker) => {
        const path = deps.rolloutOf(seat) ?? deps.hookStore.declaredTranscript(seat);
        if (path === null) return null;
        const markers = codexRolloutMarkers(path);
        return markers === null ? null : markers.has(seatMarkerKey(marker));
      },
    });

  }

  private runtimeOf(seat: string, target?: TargetNode): string | null {
    return this.deps.db.transaction(() => {
      const resolved = resolveStoredSeatName(this.deps.db, seat);
      const nodes = resolved.kind === "none" ? [] : resolved.kind === "unique" ? [resolved.nodeId] : resolved.nodeIds;
      const node = target?.kind === "node"
        ? nodes.find((id) => id === target.nodeId)
        : nodes.length === 1 ? nodes[0] : undefined;
      if (!node) return null;
      const row = this.deps.db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(node) as { runtime: string | null } | undefined;
      return row?.runtime ?? null;
    })();
  }

  private stateRoot(runtime: string | null): string | null {
    return runtime === "pi" ? this.deps.stateRoots.pi : null;
  }

  private runnerState(seat: string, target?: TargetNode): PiHopRunnerState | null {
    const root = this.stateRoot(this.runtimeOf(seat, target));
    if (root === null) return null;
    return this.deps.piRunner.state(root, seat);
  }

  /** The seat's gate log holds this marker's intent and nothing after it. A log that cannot be read proves nothing: false, and the attempt goes as before. */
  private inFlight(seat: string, marker: SeatMarker, target?: TargetNode): boolean {
    const root = this.stateRoot(this.runtimeOf(seat, target));
    if (root === null) return false;
    try { return gateLogInFlight(fs.readFileSync(seatGateLogPath(this.deps.piRunner.seatRoot(root, seat)), "utf8"), marker); } catch { return false; }
  }

  gateFor(seat: string, target?: TargetNode): SeatGate | null {
    const runtime = this.runtimeOf(seat, target);
    const { hookStore: store, rows } = this.deps;
    const nonce = (id: MessageId) => rows.nonceOf(id);
    if (runtime === "claude-code") {
      if (store.declaredVersion(seat) === null) return null;
      return hookSeatGate({
        store, nonceOf: nonce, fileIncludes: this.deps.fileIncludes, clock: this.deps.clock,
        transcriptsOf: (name) => { const path = this.deps.inbox().transcriptOf(name) ?? store.declaredTranscript(name); return path === null ? [] : [path]; },
      });
    }
    if (runtime === "codex") return store.declaredVersion(seat) === null ? null : codexSeatGate({ store, nonceOf: nonce, rolloutPathOf: (name) => this.deps.rolloutOf(name) ?? store.declaredTranscript(name), rolloutOfThread: this.deps.rolloutOfThread, bodyGraceMs: this.deps.bodyGraceMs, clock: this.deps.clock });
    const stateRoot = this.stateRoot(runtime);
    if (stateRoot === null || this.runnerState(seat, target)?.seatGate === undefined) return null;
    return piSeatGate({ stateRoot, nonceOf: nonce });
  }

  hopFor(seat: string, target?: TargetNode): LastHop | null {
    if (this.gateFor(seat, target) === null) return null;
    const runtime = this.runtimeOf(seat, target);
    if (runtime === "claude-code") return this.claudeHop;
    if (runtime === "codex") return this.codexHop;
    const { rows, guard, client, input } = this.deps;
    return new PiSeatHop({ rows, guard, client, input, runnerState: (name) => this.runnerState(name, target), inFlight: (name, marker) => this.inFlight(name, marker, target) });
  }
}
