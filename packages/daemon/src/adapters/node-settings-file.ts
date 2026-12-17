// node-settings-file.ts — config.json for SettingsStore (workspaces-6ul): the read under the credential rule (o9o.160) and the
// link-following atomic write, moved here unchanged from domain/user-settings/settings-store.ts, plus the instance home the path
// defaults derive from. openSettingsStore is how the daemon builds its store.
import {
  chmodSync, chownSync, closeSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readlinkSync, renameSync, statSync, unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { OPENRIG_CONFIG_POLICY, type CredentialFileRead } from "../domain/credential-file.js";
import type { DiagnosticSink } from "../domain/diagnostic-sink.js";
import type { SettingsFile } from "../domain/user-settings/settings-file.js";
import {
  defaultClaudeCompactionExtraInstructionFilePath, DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_FILE_CONTENT, SettingsStore,
} from "../domain/user-settings/settings-store.js";
import { readOwnFile } from "./node-credential-file-reader.js";

function nonEmptyEnv(name: string): string | undefined {
  const value = process.env[name];
  return value !== undefined && value.length > 0 ? value : undefined;
}

/** The instance home: OPENRIG_HOME, else the legacy RIGGED_HOME, else ~/.openrig. Read once, when this module loads, as the
 *  store's defaults always were. */
export const DEFAULT_OPENRIG_HOME: string = nonEmptyEnv("OPENRIG_HOME") ?? nonEmptyEnv("RIGGED_HOME") ?? path.join(os.homedir(), ".openrig");
export const DEFAULT_CONFIG_PATH: string = path.join(DEFAULT_OPENRIG_HOME, "config.json");

export class NodeSettingsFile implements SettingsFile {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  read(): CredentialFileRead {
    return readOwnFile(this.path, OPENRIG_CONFIG_POLICY);
  }

  exists(): boolean {
    return existsSync(this.path);
  }

  remove(): void {
    try { unlinkSync(this.path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  write(content: string): void {
    mkdirSync(path.dirname(this.path), { recursive: true });
    let target = this.path;
    // Follow config-file links just as writeFileSync did; rename the target,
    // never the link. A dangling final target is still created normally.
    for (let depth = 0; ; depth++) {
      const entry = lstatSync(target, { throwIfNoEntry: false });
      if (!entry?.isSymbolicLink()) break;
      if (depth >= 40) throw Object.assign(new Error("Too many config symlinks"), { code: "ELOOP" });
      target = path.resolve(path.dirname(target), readlinkSync(target));
    }
    const existing = statSync(target, { throwIfNoEntry: false });
    // Match direct writes: a writable directory must not bypass a read-only
    // target. Opening without truncation also checks native ACL permissions.
    if (existing) closeSync(openSync(target, "r+"));
    const temporary = `${target}.tmp-${randomUUID()}`;
    let owned = false;
    let canFallBack = true;
    try {
      // Atomic replacement requires directory create/rename permission. Keep
      // staged bytes private until the original ownership and mode are restored.
      // A replaced file is staged at 0600 from the start. A new file is created at
      // 0666 so the OS applies the umask or the directory's default ACL, exactly as
      // a direct write would; that mode is recorded, then the file is made 0600
      // before any byte is written and given the recorded mode back at the end.
      const fd = openSync(temporary, "wx", existing ? 0o600 : 0o666);
      owned = true;
      let createdMode = 0o600;
      if (!existing) {
        try {
          createdMode = fstatSync(fd).mode & 0o777;
          fchmodSync(fd, 0o600);
        } catch (error) { closeSync(fd); throw error; }
      }
      // A failed data write must never retry against the original file.
      canFallBack = false;
      try { writeFileSync(fd, content, "utf-8"); } finally { closeSync(fd); }
      canFallBack = true;
      if (existing && process.platform !== "win32") {
        const staged = statSync(temporary);
        if (staged.uid !== existing.uid || staged.gid !== existing.gid) {
          try { chownSync(temporary, existing.uid, existing.gid); }
          catch (error) {
            throw Object.assign(new Error(`Cannot preserve config ownership at ${target}: ${(error as Error).message}`),
              { code: (error as NodeJS.ErrnoException).code });
          }
        }
      }
      // chown may clear permission bits, so apply the final mode afterward.
      chmodSync(temporary, existing ? existing.mode & 0o777 : createdMode);
      renameSync(temporary, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (canFallBack && (code === "EACCES" || code === "EPERM" || code === "EBUSY")) {
        // Preserve setups that permit writing the file but not replacing it,
        // such as an unwritable parent or a single-file bind mount.
        writeFileSync(target, content, "utf-8");
        return;
      }
      throw error;
    } finally {
      if (owned) try { unlinkSync(temporary); } catch { /* Renamed or already removed. */ }
    }
  
  }
}

/** workspaces-9z6: the host's zone (TZ, else the system zone) as Intl resolves it now; UTC when it names none Intl can use. */
export function hostTimeZone(): string {
  let zone: string | undefined;
  try { zone = new Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { zone = undefined; }
  if (!zone) return "UTC";
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone; } catch { return "UTC"; }
}

/** Composition-side diagnostic sink that writes domain warnings to daemon stderr (workspaces-pocg.32.4). */
export const STDERR_DIAGNOSTIC_SINK: DiagnosticSink = {
  warn(message: string): void {
    process.stderr.write(message.endsWith("\n") ? message : `${message}\n`);
  },
};

/** The daemon's settings store: config.json at `configPath` (the instance's own by default), path defaults under the instance home,
 *  warnings routed to daemon stderr, and an unset ui.timezone meaning the host's zone. */
export function openSettingsStore(configPath: string = DEFAULT_CONFIG_PATH): SettingsStore {
  return new SettingsStore(
    new NodeSettingsFile(configPath),
    DEFAULT_OPENRIG_HOME,
    process.env,
    STDERR_DIAGNOSTIC_SINK,
    hostTimeZone,
  );
}

/** Seed the default Claude compaction extra-instruction file under `openrigHome` when it is absent; returns its path. */
export function ensureDefaultClaudeCompactionFiles(openrigHome: string = DEFAULT_OPENRIG_HOME): string {
  const filePath = defaultClaudeCompactionExtraInstructionFilePath(openrigHome);
  if (!existsSync(filePath)) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, DEFAULT_CLAUDE_COMPACTION_EXTRA_INSTRUCTION_FILE_CONTENT, "utf-8");
  }
  return filePath;
}
