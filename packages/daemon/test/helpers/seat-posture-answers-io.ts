import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface AtomicWriteFsOps {
  readonly writeFileSync: (path: string, data: string, encoding: BufferEncoding) => void;
  readonly renameSync: (oldPath: string, newPath: string) => void;
  readonly unlinkSync: (path: string) => void;
}

export interface ChildHandle {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
}

export type UntilFn = <T>(
  read: () => T | Promise<T>,
  accept: (value: T) => boolean,
  what: string,
  ms?: number,
) => Promise<T>;

export type JsonReadResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

export interface SeatPostureAnswerObject {
  readonly kind?: unknown;
  readonly source?: unknown;
  readonly tool?: unknown;
  readonly line?: unknown;
}

export interface SeatPostureAnswers {
  readonly hasReaderInDeps: boolean;
  readonly viaTransport: SeatPostureAnswerObject | null;
  readonly viaRoute: SeatPostureAnswerObject | null;
}

const DEFAULT_ATOMIC_FS: AtomicWriteFsOps = {
  writeFileSync,
  renameSync,
  unlinkSync,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export function parseSeatPostureAnswers(value: unknown): SeatPostureAnswers {
  if (!isRecord(value)) throw new Error("answers payload is not an object");
  if (typeof value["hasReaderInDeps"] !== "boolean") throw new Error("answers.hasReaderInDeps is not a boolean");
  const rawTransport = value["viaTransport"];
  const rawRoute = value["viaRoute"];
  if (rawTransport !== null && !isRecord(rawTransport)) throw new Error("answers.viaTransport is neither an object nor null");
  if (rawRoute !== null && !isRecord(rawRoute)) throw new Error("answers.viaRoute is neither an object nor null");
  return {
    hasReaderInDeps: value["hasReaderInDeps"],
    viaTransport: rawTransport,
    viaRoute: rawRoute,
  };
}

/** Writes JSON to a sibling temp file and renames it into place so `outPath` never exists in a partial or empty state. */
export function writeAnswersAtomically(outPath: string, payload: unknown, fsOps: AtomicWriteFsOps = DEFAULT_ATOMIC_FS): void {
  const tmpPath = join(dirname(outPath), `.${basename(outPath)}.${String(process.pid)}.${randomUUID()}.tmp`);
  const serialized = JSON.stringify(payload);
  try {
    fsOps.writeFileSync(tmpPath, serialized, "utf8");
    fsOps.renameSync(tmpPath, outPath);
  } catch (error: unknown) {
    try {
      fsOps.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of the staging file on failure; preserve the original error.
    }
    throw error;
  }
}

/** Reads and parses JSON from `filePath`, returning `{ ok: false }` while the file is missing or still being written. */
export function tryReadJson(filePath: string): JsonReadResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error: unknown) {
    if (isEnoent(error)) return { ok: false };
    throw error;
  }
  try {
    const value: unknown = JSON.parse(raw);
    return { ok: true, value };
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return { ok: false };
    throw error;
  }
}

/** Waits until `outPath` holds complete parseable JSON or `child` exits, then tears down `child` if still running. */
export async function waitForAnswersJson(
  outPath: string,
  child: ChildHandle,
  getStderr: () => string,
  wait: UntilFn,
  label = "the daemon's answers",
  timeoutMs = 90_000,
): Promise<unknown> {
  type PollState = { readonly ready: true; readonly value: unknown } | { readonly ready: false; readonly exited: boolean };
  try {
    const state = await wait<PollState>(
      () => {
        const parsed = tryReadJson(outPath);
        if (parsed.ok) return { ready: true, value: parsed.value };
        if (child.exitCode !== null || child.signalCode !== null) return { ready: false, exited: true };
        return { ready: false, exited: false };
      },
      (s) => s.ready || s.exited,
      label,
      timeoutMs,
    );
    if (state.ready) return state.value;
    // Child may have finished writing `outPath` between tryReadJson and exitCode observation.
    const finalRead = tryReadJson(outPath);
    if (finalRead.ok) return finalRead.value;
    throw new Error(`daemon died: ${getStderr().slice(0, 1500)}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}
