import type { NodeId } from "../node-id.js";
import type { RigId } from "../rig-id.js";
import type { SessionName } from "../session-name.js";
import type { StoredTime } from "../time-values.js";
import type { PinnedSeat } from "./model-divergence-monitor.js";

export interface DivergenceSeatFact {
  nodeId: NodeId;
  rigId: RigId;
  rigName: string;
  logicalId: string;
  runtime: string | null;
  pinnedModel: string | null;
}
export interface DivergenceSessionFact {
  nodeId: NodeId;
  id: string;
  sessionName: SessionName;
  status: string;
  createdAt: StoredTime;
}
export interface ModelDivergencePopulationReader {
  readRunningSessions(): { seats: readonly DivergenceSeatFact[]; sessions: readonly DivergenceSessionFact[] };
  generationOf(sessionName: SessionName): string | null;
}
export interface ModelDivergencePopulationSnapshot {
  pinnedSeats(): PinnedSeat[];
  orchestratorSeats(rigName: string): SessionName[];
}
/** Facts are read at the boundary; all eligibility and selection belongs to this policy. */
export class ModelDivergencePopulation {
  private readonly reader: ModelDivergencePopulationReader;

  constructor(reader: ModelDivergencePopulationReader) { this.reader = reader; }

  snapshot(): ModelDivergencePopulationSnapshot {
    const facts = this.reader.readRunningSessions();
    return {
      pinnedSeats: () => this.pinnedFrom(facts),
      orchestratorSeats: (rigName) => this.orchestratorsFrom(facts, rigName),
    };
  }

  pinnedSeats(): PinnedSeat[] { return this.snapshot().pinnedSeats(); }
  orchestratorSeats(rigName: string): SessionName[] { return this.snapshot().orchestratorSeats(rigName); }

  private pinnedFrom(facts: ReturnType<ModelDivergencePopulationReader["readRunningSessions"]>): PinnedSeat[] {
    const newest: Map<NodeId, DivergenceSessionFact> = new Map();
    for (const session of facts.sessions) {
      if (session.status !== "running") continue;
      const previous = newest.get(session.nodeId);
      if (!previous || compareBinary(session.createdAt.text, previous.createdAt.text) > 0 ||
          (session.createdAt.text === previous.createdAt.text && compareBinary(session.id, previous.id) > 0)) {
        newest.set(session.nodeId, session);
      }
    }
    const result: PinnedSeat[] = [];
    for (const seat of facts.seats) {
      const selected = newest.get(seat.nodeId);
      if (seat.pinnedModel === null || seat.pinnedModel === "" || !selected) continue;
      result.push({ nodeId: seat.nodeId, rigId: seat.rigId, rigName: seat.rigName, runtime: seat.runtime,
        pinnedModel: seat.pinnedModel, sessionName: selected.sessionName, generation: this.reader.generationOf(selected.sessionName) });
    }
    return result;
  }

  private orchestratorsFrom(facts: ReturnType<ModelDivergencePopulationReader["readRunningSessions"]>, rigName: string): SessionName[] {
    const seats = new Map(facts.seats.map((seat) => [seat.nodeId, seat]));
    const targets: SessionName[] = [];
    for (const session of facts.sessions) {
      const seat = seats.get(session.nodeId);
      // SQLite LIKE folds ASCII case by default; retain that existing behavior.
      if (session.status === "running" && seat?.rigName === rigName && /^[oO][rR][cC][hH]\./.test(seat.logicalId)) {
        targets.push(session.sessionName);
      }
    }
    return targets;
  }
}

/** SQLite BINARY ordering compares UTF-8 bytes, including for non-ASCII stored values. */
function compareBinary(left: string, right: string): number {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const minLength = Math.min(a.length, b.length);
  for (let i = 0; i < minLength; i++) {
    const byteA = a[i];
    const byteB = b[i];
    if (byteA === undefined || byteB === undefined) {
      throw new Error(`compareBinary byte index ${String(i)} out of bounds`);
    }
    const difference = byteA - byteB;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}
