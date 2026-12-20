// workspaces-39r49 L725 M2: pin that writeOwnerOnlyJson writes only through an exclusive temp file descriptor
// and never performs a direct path write to the target file before or after renameSync.
import type { PathOrFileDescriptor, WriteFileOptions } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

interface RecordedFsOp {
  readonly op: "writeFileSync" | "renameSync";
  readonly target: string | number;
}

const recordedOps = vi.hoisted(() => [] as RecordedFsOp[]);

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  const writeFileSync = (
    file: PathOrFileDescriptor,
    data: string | NodeJS.ArrayBufferView,
    options?: WriteFileOptions,
  ): void => {
    recordedOps.push({ op: "writeFileSync", target: typeof file === "number" ? file : String(file) });
    actual.writeFileSync(file, data, options);
  };
  const renameSync = (oldPath: Parameters<typeof actual.renameSync>[0], newPath: Parameters<typeof actual.renameSync>[1]): void => {
    recordedOps.push({ op: "renameSync", target: String(newPath) });
    actual.renameSync(oldPath, newPath);
  };
  return {
    ...actual,
    writeFileSync,
    renameSync,
    default: { ...actual, writeFileSync, renameSync },
  };
});

import { mkdtempSync, rmSync, statSync } from "node:fs";
import {
  HOST_INOTIFY_ALERT_STATE_FILE,
  HOST_MEMORY_WATCH_DIR,
  fileHostInotifyAlertLedger,
} from "../src/adapters/file-host-memory-watch-log.js";

const dirs: string[] = [];
afterEach(() => {
  recordedOps.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("file-host-memory-watch-log writeOwnerOnlyJson atomicity (workspaces-39r49 L725 M2)", () => {
  it("writes only to a numeric temp fd before renameSync and never writes directly to target after rename", () => {
    const home = mkdtempSync(path.join(tmpdir(), "openrig-watch-atomic-"));
    dirs.push(home);
    const target = path.join(home, HOST_MEMORY_WATCH_DIR, HOST_INOTIFY_ALERT_STATE_FILE);

    const ledger = fileHostInotifyAlertLedger(home);
    ledger.write({ level: "warn", lastAlertAtMs: 1_700_000_000_000 });

    const renameIndex = recordedOps.findIndex((entry) => entry.op === "renameSync" && entry.target === target);
    expect(renameIndex).toBeGreaterThan(0);

    const writes = recordedOps.filter((entry) => entry.op === "writeFileSync");
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((entry) => typeof entry.target === "number")).toBe(true);
    expect(recordedOps.slice(renameIndex + 1).some((entry) => entry.op === "writeFileSync")).toBe(false);

    expect(ledger.read()).toEqual({ level: "warn", lastAlertAtMs: 1_700_000_000_000 });
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });
});
