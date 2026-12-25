import type Database from "better-sqlite3";
import type { ClaudeCompactionEnforcer } from "../domain/claude-compaction-enforcer.js";
import type { ClaudeContextProvisioner, RuntimeReadinessChecker } from "../domain/context-monitor.js";
import { ContextMonitor, type ContextMonitorTransaction } from "../domain/context-monitor.js";
import type { ContextUsageStore } from "../domain/context-usage-store.js";
import type { RigEventLog } from "../domain/rig-event-log.js";
import type { SeatStartupFacts } from "../domain/seat-startup-facts.js";
import type { SeatWriter } from "../domain/seat/seat-writer.js";
import type { ProviderWindowSampleInput, UsageSamples } from "../domain/usage-samples.js";
import { sqliteConnectionForEventLog } from "./sqlite-rig-event-log.js";
import { nodeLoopYield } from "./node-loop-yield.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import type { Clock } from "../domain/time-values.js";

export function composeContextMonitor(
  db: Database.Database,
  store: ContextUsageStore,
  seatWriter: SeatWriter,
  events: RigEventLog,
  startupFacts: SeatStartupFacts,
  clock: Clock,
  claudeContextProvisioner?: ClaudeContextProvisioner,
  compactionEnforcer?: ClaudeCompactionEnforcer,
  readinessCheckers?: Record<string, RuntimeReadinessChecker | undefined>,
  usageSamples?: UsageSamples,
  providerWindowSampler?: () => ProviderWindowSampleInput[],
): ContextMonitor {
  // workspaces-4h0f E1: the startup-pending check reads the log inside this monitor's immediate transaction, so the log must be on this connection.
  if (!sqliteConnectionForEventLog(events).sharesConnectionWith(db)) throw new Error("ContextMonitor: the event log must read through the same database connection as the monitor's own (db)");
  if (!sqliteConnectionOf(startupFacts).sharesConnectionWith(db)) throw new Error("ContextMonitor: startup facts must read through the same database connection");
  const tx: ContextMonitorTransaction = {
    runImmediateTransaction: (fn) => { db.transaction(fn).immediate(); },
  };
  return new ContextMonitor(
    tx,
    store,
    seatWriter,
    events,
    startupFacts,
    clock,
    nodeLoopYield,
    claudeContextProvisioner,
    compactionEnforcer,
    readinessCheckers,
    usageSamples,
    providerWindowSampler,
  );
}
