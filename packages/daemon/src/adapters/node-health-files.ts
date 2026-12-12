import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HealthCheckpointFiles, HealthEvidenceFiles, HealthPolicyFiles } from "../domain/health/health-files.js";
import type { ProtectedPathsInput } from "../domain/files/path-safety.js";
import { instantOf } from "../domain/time-values.js";
import { presentOrNull } from "./node-file-io.js";

export const nodeHealthEvidenceFiles = (protectedPaths: ProtectedPathsInput): HealthEvidenceFiles => ({
  protectedPaths,
  resolution: {
    realPath: (p) => { try { return realpathSync(p); } catch { return undefined; } },
    facts: (p) => {
      try {
        const s = statSync(p);
        return { kind: s.isFile() ? "file" : s.isDirectory() ? "directory" : "other", mtime: instantOf(s.mtime), size: s.size, mode: s.mode };
      } catch (err) { return { kind: "unreadable", message: err instanceof Error ? err.message : String(err), absent: (err as NodeJS.ErrnoException).code === "ENOENT" }; }
    },
  },
  exists: existsSync,
  isSymbolicLink: (p) => lstatSync(p).isSymbolicLink(),
  realPath: realpathSync,
  size: (p) => statSync(p).size,
  read: (p) => readFileSync(p),
  proofEntries: (p) => presentOrNull(() => readdirSync(p, { withFileTypes: true }).map((f) => ({ name: f.name, isFile: f.isFile() }))),
});

export function nodeHealthPolicyFiles(home: string): HealthPolicyFiles {
  const dir = join(home, "health"), file = join(dir, "policy.json");
  return {
    read: () => existsSync(file) ? readFileSync(file, "utf8") : undefined,
    publish: (id, history, policy) => {
      mkdirSync(join(dir, "policy-history"), { recursive: true });
      writeFileSync(join(dir, "policy-history", `${id}.json`), history, { flag: "wx" });
      const temporary = join(dir, `policy-${id}.tmp`);
      writeFileSync(temporary, policy);
      renameSync(temporary, file);
    },
  };
}

export function nodeHealthCheckpointFiles(home: string): HealthCheckpointFiles {
  const dir = join(home, "health", "checkpoints");
  return {
    exists: (name) => existsSync(join(dir, name)),
    directoryExists: () => existsSync(dir),
    names: () => readdirSync(dir),
    read: (name) => readFileSync(join(dir, name), "utf8"),
    publish: (id, file, history, current) => {
      mkdirSync(join(dir, "history"), { recursive: true });
      writeFileSync(join(dir, "history", `${id}.json`), history, { flag: "wx" });
      const temporary = join(dir, `${id}.tmp`);
      writeFileSync(temporary, current);
      renameSync(temporary, join(dir, file));
    },
  };
}
