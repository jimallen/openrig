// Mission Control's destination picker: the sessions a handoff or a route can name (workspaces-pocg.9.5 R3b-1).
//
// The adapter reads two facts, the sessions the topology knows and the sessions the queue has named; this file holds the
// policy over them (a topology entry beats a queue entry for the same name, blank names are dropped, the configured
// operator seat is always offered, topology entries sort first). No SQL and no table name lives here.

import type { LogicalId } from "../logical-id.js";
import type { SessionName } from "../session-name.js";

export interface MissionControlDestination {
  sessionName: string;
  label: string;
  source: "topology" | "queue";
  rigName?: string | null;
  logicalId?: LogicalId | null;
  runtime?: string | null;
  status?: string | null;
}

/** One session the topology knows, with the seat and rig it belongs to. */
export interface TopologySession {
  sessionName: SessionName;
  status: string | null;
  logicalId: LogicalId | null;
  runtime: string | null;
  rigName: string | null;
}

/** What the picker is built from, both lists already in the order the adapter's reads give them. */
export interface DestinationFacts {
  /** Every session of every seat, ordered by rig name, then logical id, then session name (case-insensitive). */
  topology: TopologySession[];
  /** Every session the queue has named as source, destination or either end of a handoff, distinct and trimmed, ordered case-insensitively. */
  queueNamed: SessionName[];
}

export interface MissionControlDestinationSources {
  /** Reads both lists. A store with no topology or no queue history yet gives an empty list for it, never an error. */
  read(): DestinationFacts;
}

export function listDestinations(
  facts: DestinationFacts,
  operatorSeatFallback?: string | null,
): MissionControlDestination[] {
  const destinations: Map<string, MissionControlDestination> = new Map();
  const addDestination = (candidate: MissionControlDestination) => {
    const sessionName = candidate.sessionName.trim();
    if (!sessionName) return;
    const existing = destinations.get(sessionName);
    if (!existing || candidate.source === "topology") {
      destinations.set(sessionName, { ...candidate, sessionName });
    }
  };

  for (const row of facts.topology) {
    const topologyLabel =
      row.logicalId && row.rigName ? `${row.logicalId}@${row.rigName}` : null;
    addDestination({
      sessionName: row.sessionName,
      label:
        topologyLabel && topologyLabel !== row.sessionName
          ? `${topologyLabel} - ${row.sessionName}`
          : row.sessionName,
      source: "topology",
      rigName: row.rigName,
      logicalId: row.logicalId,
      runtime: row.runtime,
      status: row.status,
    });
  }

  for (const sessionName of facts.queueNamed) {
    addDestination({
      sessionName,
      label: sessionName,
      source: "queue",
    });
  }

  // V0.3.1 slice 05 — belt-and-suspenders for kernel-down state: if
  // the configured operator seat isn't in the topology + queue
  // history yet (fresh install, kernel hasn't booted, or kernel
  // crashed), still include it so the picker can route to the
  // seat the rest of the daemon's mission-control read layer will
  // resolve. Source label intentionally stays "queue" so the picker
  // sort order keeps live topology entries on top.
  if (operatorSeatFallback) {
    const trimmed = operatorSeatFallback.trim();
    if (trimmed && !destinations.has(trimmed)) {
      destinations.set(trimmed, {
        sessionName: trimmed,
        label: trimmed,
        source: "queue",
      });
    }
  }

  return [...destinations.values()].sort((a, b) => {
    if (a.source !== b.source) return a.source === "topology" ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
}
