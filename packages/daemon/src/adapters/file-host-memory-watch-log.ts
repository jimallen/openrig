// workspaces-goc1 U1 + workspaces-x7u4: File adapters for HostMemoryWatchLog and HostMemoryAlertLedger (domain/host-memory-watch.ts).
// - Log: append-only JSONL under <OPENRIG_HOME>/host-memory-watch/watch.jsonl with atomic renameSync rotation
//   (10 MiB per file, active file + up to 5 rotated backups = 60 MiB cap), owner-only 0700 folder and
//   0600 file permissions regardless of umask with O_NOFOLLOW (matches workspaces-5bkq).
// - Alert ledger: atomic exclusive-temp (0600, O_EXCL | O_NOFOLLOW) + rename JSON at
//   <OPENRIG_HOME>/host-memory-watch/alert-state.json. Unreadable state returns EMPTY_HOST_MEMORY_ALERT_STATE
//   so alerts are never silently lost.
// - workspaces-rpg53: the inotify watch check's alert ledger, the same way, at
//   <OPENRIG_HOME>/host-memory-watch/inotify-alert-state.json (unreadable state returns EMPTY_INOTIFY_ALERT_STATE).
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import {
  EMPTY_HOST_MEMORY_ALERT_STATE,
  type HostMemoryAlertConditionState,
  type HostMemoryAlertLedger,
  type HostMemoryAlertState,
  type HostMemoryWatchLog,
  type HostMemoryWatchReport,
} from "../domain/host-memory-watch.js";
import { EMPTY_INOTIFY_ALERT_STATE, type InotifyAlertLedger, type InotifyAlertState, type InotifyWatchLevel } from "../domain/host-inotify-watch.js";

export const HOST_MEMORY_WATCH_DIR = "host-memory-watch";
export const HOST_MEMORY_WATCH_LOG_FILE = "watch.jsonl";
export const HOST_MEMORY_ALERT_STATE_FILE = "alert-state.json";
export const HOST_INOTIFY_ALERT_STATE_FILE = "inotify-alert-state.json";
export const DEFAULT_LOG_ROTATE_BYTES: number = 10 * 1024 * 1024;
export const DEFAULT_LOG_MAX_BACKUPS = 5;

export interface RotatingJsonlLogOptions {
  readonly maxBytes?: number;
  readonly maxBackups?: number;
}

function ensureOwnerOnlyDir(dir: string): void {
  const existing = lstatOrNull(dir);
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(`refused to follow symlink directory at ${dir}`);
    }
    if (!existing.isDirectory()) {
      throw new Error(`expected directory at ${dir}`);
    }
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isDirectory()) {
      throw new Error(`expected directory at ${dir}`);
    }
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

function tightenExistingRegularFile(filePath: string): void {
  const st = lstatOrNull(filePath);
  if (st === null) return;
  if (st.isSymbolicLink()) {
    throw new Error(`refused to follow symlink at ${filePath}`);
  }
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

function tightenExistingBackups(logPath: string, maxBackups: number): void {
  for (let i = 1; i <= maxBackups; i += 1) {
    tightenExistingRegularFile(`${logPath}.${String(i)}`);
  }
}

function lstatOrNull(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (err) {
    if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export function fileHostMemoryWatchLog(openrigHome: string, opts: RotatingJsonlLogOptions = {}): HostMemoryWatchLog {
  const dir = path.join(openrigHome, HOST_MEMORY_WATCH_DIR);
  const logPath = path.join(dir, HOST_MEMORY_WATCH_LOG_FILE);
  const maxBytes = opts.maxBytes ?? DEFAULT_LOG_ROTATE_BYTES;
  const maxBackups = opts.maxBackups ?? DEFAULT_LOG_MAX_BACKUPS;

  return {
    append(report: HostMemoryWatchReport): Promise<void> {
      try {
        ensureOwnerOnlyDir(dir);
        tightenExistingBackups(logPath, maxBackups);
        const line = `${JSON.stringify(report)}\n`;
        const st = lstatOrNull(logPath);
        if (st !== null) {
          if (st.isSymbolicLink()) {
            return Promise.reject(new Error(`refused to follow symlink at ${logPath}`));
          }
          if (st.size + Buffer.byteLength(line, "utf8") > maxBytes) {
            tightenExistingRegularFile(logPath);
            rotateLogFiles(logPath, maxBackups);
          }
        }
        const fd = openSync(
          logPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
          0o600,
        );
        try {
          fchmodSync(fd, 0o600);
          writeSync(fd, line, null, "utf8");
        } finally {
          closeSync(fd);
        }
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
}

function rotateLogFiles(logPath: string, maxBackups: number): void {
  if (maxBackups <= 0) return;
  for (let i = maxBackups - 1; i >= 1; i -= 1) {
    const src = `${logPath}.${String(i)}`;
    const dst = `${logPath}.${String(i + 1)}`;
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
        const parsed = readOwnerOnlyJson(dir, target);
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
      writeOwnerOnlyJson(dir, target, state);
    },
  };
}

/** The parsed JSON at `target` inside the owner-only `dir`, or null when the folder is absent, a link or not a folder.
 *  The file is opened O_NOFOLLOW; a read or parse failure throws (callers fail to their EMPTY state). */
function readOwnerOnlyJson(dir: string, target: string): unknown {
  const dirSt = lstatOrNull(dir);
  if (dirSt === null || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  let rawText: string;
  try {
    rawText = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  return JSON.parse(rawText);
}

/** Atomic owner-only JSON: an exclusive 0600 temp (O_EXCL | O_NOFOLLOW) renamed over `target` in the 0700 `dir`. */
function writeOwnerOnlyJson(dir: string, target: string, value: unknown): void {
  ensureOwnerOnlyDir(dir);
  const temp = `${target}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let renamed = false;
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
    renamed = true;
  } finally {
    if (!renamed) {
      try { unlinkSync(temp); } catch { /* best-effort cleanup of temp we created */ }
    }
  }
}

const INOTIFY_LEVELS: ReadonlySet<string> = new Set(["ok", "warn", "critical"]);

function isInotifyLevel(value: unknown): value is InotifyWatchLevel {
  return typeof value === "string" && INOTIFY_LEVELS.has(value);
}

/** workspaces-rpg53: the inotify watch check's alert level and last delivery. */
export function fileHostInotifyAlertLedger(openrigHome: string): InotifyAlertLedger {
  const dir = path.join(openrigHome, HOST_MEMORY_WATCH_DIR);
  const target = path.join(dir, HOST_INOTIFY_ALERT_STATE_FILE);
  return {
    read(): InotifyAlertState {
      try {
        const parsed = readOwnerOnlyJson(dir, target);
        if (typeof parsed !== "object" || parsed === null) return EMPTY_INOTIFY_ALERT_STATE;
        const level = "level" in parsed ? parsed.level : null;
        const last = "lastAlertAtMs" in parsed ? parsed.lastAlertAtMs : null;
        if (!isInotifyLevel(level)) return EMPTY_INOTIFY_ALERT_STATE;
        return { level, lastAlertAtMs: typeof last === "number" && Number.isFinite(last) ? last : null };
      } catch {
        return EMPTY_INOTIFY_ALERT_STATE;
      }
    },
    write(state: InotifyAlertState): void {
      writeOwnerOnlyJson(dir, target, state);
    },
  };
}
