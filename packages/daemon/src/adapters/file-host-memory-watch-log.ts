// workspaces-goc1 U1: File adapters for HostMemoryWatchLog and HostMemoryAlertLedger (domain/host-memory-watch.ts).
// - Log: append-only JSONL under <OPENRIG_HOME>/host-memory-watch/watch.jsonl with atomic renameSync rotation
//   (10 MiB per file, active file + up to 5 rotated backups = 60 MiB cap; zero unlinkSync/rmSync calls).
// - Alert ledger: atomic temp+rename JSON at <OPENRIG_HOME>/host-memory-watch/alert-state.json. Unreadable state
//   returns EMPTY_HOST_MEMORY_ALERT_STATE so alerts are never silently lost.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  EMPTY_HOST_MEMORY_ALERT_STATE,
  type HostMemoryAlertConditionState,
  type HostMemoryAlertLedger,
  type HostMemoryAlertState,
  type HostMemoryWatchLog,
  type HostMemoryWatchReport,
} from "../domain/host-memory-watch.js";

export const HOST_MEMORY_WATCH_DIR = "host-memory-watch";
export const HOST_MEMORY_WATCH_LOG_FILE = "watch.jsonl";
export const HOST_MEMORY_ALERT_STATE_FILE = "alert-state.json";
export const DEFAULT_LOG_ROTATE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_LOG_MAX_BACKUPS = 5;

export interface RotatingJsonlLogOptions {
  readonly maxBytes?: number;
  readonly maxBackups?: number;
}

export function fileHostMemoryWatchLog(openrigHome: string, opts: RotatingJsonlLogOptions = {}): HostMemoryWatchLog {
  const dir = path.join(openrigHome, HOST_MEMORY_WATCH_DIR);
  const logPath = path.join(dir, HOST_MEMORY_WATCH_LOG_FILE);
  const maxBytes = opts.maxBytes ?? DEFAULT_LOG_ROTATE_BYTES;
  const maxBackups = opts.maxBackups ?? DEFAULT_LOG_MAX_BACKUPS;

  return {
    append(report: HostMemoryWatchReport): Promise<void> {
      mkdirSync(dir, { recursive: true });
      const line = `${JSON.stringify(report)}\n`;
      if (existsSync(logPath)) {
        const size = statSync(logPath).size;
        if (size + Buffer.byteLength(line, "utf8") > maxBytes) {
          rotateLogFiles(logPath, maxBackups);
        }
      }
      appendFileSync(logPath, line, "utf8");
      return Promise.resolve();
    },
  };
}

function rotateLogFiles(logPath: string, maxBackups: number): void {
  if (maxBackups <= 0) return;
  for (let i = maxBackups - 1; i >= 1; i -= 1) {
    const src = `${logPath}.${i}`;
    const dst = `${logPath}.${i + 1}`;
    if (existsSync(src)) renameSync(src, dst);
  }
  if (existsSync(logPath)) {
    renameSync(logPath, `${logPath}.1`);
  }
}

function parseConditionState(raw: unknown): HostMemoryAlertConditionState {
  if (typeof raw !== "object" || raw === null) {
    return { active: false, lastAlertAtMs: null };
  }
  const active = "active" in raw && typeof raw.active === "boolean" ? raw.active : false;
  const lastAlertAtMs = "lastAlertAtMs" in raw && typeof raw.lastAlertAtMs === "number" && Number.isFinite(raw.lastAlertAtMs)
    ? raw.lastAlertAtMs
    : null;
  const lastReportedPct = "lastReportedPct" in raw && typeof raw.lastReportedPct === "number" && Number.isFinite(raw.lastReportedPct)
    ? raw.lastReportedPct
    : undefined;
  const lastReason = "lastReason" in raw && typeof raw.lastReason === "string"
    ? raw.lastReason
    : undefined;
  return {
    active,
    lastAlertAtMs,
    ...(lastReportedPct !== undefined ? { lastReportedPct } : {}),
    ...(lastReason !== undefined ? { lastReason } : {}),
  };
}

function parseRefusalAlerts(raw: unknown): Record<string, number> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function fileHostMemoryAlertLedger(openrigHome: string): HostMemoryAlertLedger {
  const dir = path.join(openrigHome, HOST_MEMORY_WATCH_DIR);
  const target = path.join(dir, HOST_MEMORY_ALERT_STATE_FILE);

  return {
    read(): HostMemoryAlertState {
      try {
        const parsed: unknown = JSON.parse(readFileSync(target, "utf8"));
        if (typeof parsed !== "object" || parsed === null) return EMPTY_HOST_MEMORY_ALERT_STATE;
        const refusalAlerts = parseRefusalAlerts("refusalAlerts" in parsed ? parsed.refusalAlerts : undefined);
        return {
          swapHigh: parseConditionState("swapHigh" in parsed ? parsed.swapHigh : null),
          freeLow: parseConditionState("freeLow" in parsed ? parsed.freeLow : null),
          probeUnavailable: parseConditionState("probeUnavailable" in parsed ? parsed.probeUnavailable : null),
          ...(refusalAlerts ? { refusalAlerts } : {}),
        };
      } catch {
        return EMPTY_HOST_MEMORY_ALERT_STATE;
      }
    },
    write(state: HostMemoryAlertState): void {
      mkdirSync(dir, { recursive: true });
      const temp = `${target}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      renameSync(temp, target);
    },
  };
}
