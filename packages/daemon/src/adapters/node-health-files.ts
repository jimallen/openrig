import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HealthCheckpointFiles, HealthEvidenceFiles, HealthPolicyFiles } from "../domain/health/health-files.js";

export const nodeHealthEvidenceFiles: HealthEvidenceFiles = {
  resolution: {
    realPath: (p) => { try { return realpathSync(p); } catch { return undefined; } },
    facts: (p) => {
      try {
        const s = statSync(p);
        return { kind: s.isFile() ? "file" : s.isDirectory() ? "directory" : "other", mtime: s.mtime.toISOString(), size: s.size, mode: s.mode };
      } catch (err) { return { kind: "unreadable", message: err instanceof Error ? err.message : String(err), absent: (err as NodeJS.ErrnoException).code === "ENOENT" }; }
    },
  },
  realPath: realpathSync,
  size: (p) => statSync(p).size,
  read: (p) => readFileSync(p),
  proofFiles: (p) => readdirSync(p, { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith(".md")).map((f) => f.name),
};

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
    exists: existsSync,
    directoryExists: () => existsSync(dir),
    names: () => readdirSync(dir),
    read: (file) => readFileSync(file, "utf8"),
    publish: (id, file, history, current) => {
      mkdirSync(join(dir, "history"), { recursive: true });
      writeFileSync(join(dir, "history", `${id}.json`), history, { flag: "wx" });
      const temporary = join(dir, `${id}.tmp`);
      writeFileSync(temporary, current);
      renameSync(temporary, file);
    },
  };
}
