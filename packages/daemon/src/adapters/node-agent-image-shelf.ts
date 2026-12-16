// workspaces-egy6.1 S3: the node:fs adapter for the agent-images context's ports (domain/agent-images/agent-image-ports.ts).
// The directory listing, the exclusive create, the publish order (stats, members, manifest last) and the failure cleanup are the ones the domain ran before the move.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentImageShelf, ImageFileFacts, ImageInstallPlan, ImageInstallResult, SpecLibraryFile, SpecLibrarySource } from "../domain/agent-images/agent-image-ports.js";

const MANIFEST = "manifest.yaml";
const STATS = "stats.json";
const PINNED = ".pinned";
const MAX_SPEC_BYTES = 5_000_000;

const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

export class NodeAgentImageShelf implements AgentImageShelf {
  imageDirectoryNames(rootPath: string): string[] {
    try {
      return existsSync(rootPath) ? readdirSync(rootPath, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
    } catch {
      return [];
    }
  }

  hasImageDirectory(imageDir: string): boolean {
    return existsSync(imageDir);
  }

  hasManifest(imageDir: string): boolean {
    return existsSync(join(imageDir, MANIFEST));
  }

  readManifestText(imageDir: string): string {
    return readFileSync(join(imageDir, MANIFEST), "utf-8");
  }

  factsOf(path: string): ImageFileFacts | null {
    try {
      const st = statSync(path);
      return { sizeBytes: st.size, modifiedMs: st.mtimeMs };
    } catch {
      return null;
    }
  }

  readStatsText(imageDir: string): string | null {
    const statsPath = join(imageDir, STATS);
    try {
      return existsSync(statsPath) ? readFileSync(statsPath, "utf-8") : null;
    } catch {
      return null;
    }
  }

  writeStatsText(imageDir: string, text: string): void {
    writeFileSync(join(imageDir, STATS), text, "utf-8");
  }

  isPinned(imageDir: string): boolean {
    return existsSync(join(imageDir, PINNED));
  }

  pin(imageDir: string, stampText: string): void {
    writeFileSync(join(imageDir, PINNED), stampText, "utf-8");
  }

  unpin(imageDir: string): void {
    try {
      unlinkSync(join(imageDir, PINNED));
    } catch (err) {
      // Already absent is the one failure that leaves the image unpinned. Anything else (a folder that cannot be written) leaves the pin
      // in place, so it is thrown, never reported as unpinned (workspaces-vftk).
      if ((err as { code?: unknown }).code !== "ENOENT") throw asError(err);
    }
  }

  install(imageDir: string, plan: ImageInstallPlan): ImageInstallResult {
    try {
      mkdirSync(dirname(imageDir), { recursive: true });
    } catch (err) {
      return { kind: "failed", error: asError(err) };
    }
    // Exclusively create the target so failure cleanup owns only this attempt.
    try {
      mkdirSync(imageDir);
    } catch (err) {
      if ((err as { code?: unknown }).code === "EEXIST") return { kind: "exists" };
      return { kind: "failed", error: asError(err) };
    }
    try {
      writeFileSync(join(imageDir, STATS), plan.statsText, "utf-8");
      for (const member of plan.members) {
        const abs = join(imageDir, member.relativePath);
        mkdirSync(join(abs, ".."), { recursive: true });
        writeFileSync(abs, member.content, "utf-8");
      }
      writeFileSync(join(imageDir, MANIFEST), plan.manifestText, "utf-8");
      return { kind: "installed" };
    } catch (err) {
      try { rmSync(imageDir, { recursive: true, force: true }); } catch { /* preserve the write error */ }
      return { kind: "failed", error: asError(err) };
    }
  }

  discard(imageDir: string): void {
    rmSync(imageDir, { recursive: true, force: true });
  }
}

export function createNodeAgentImageShelf(): AgentImageShelf {
  return new NodeAgentImageShelf();
}

export class NodeSpecLibrarySource implements SpecLibrarySource {
  yamlFiles(root: string): SpecLibraryFile[] {
    const out: SpecLibraryFile[] = [];
    if (!existsSync(root)) return out;
    const stack = [root];
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) break;
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const abs = join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(abs);
        } else if (entry.isFile() && (entry.name.endsWith(".yaml") || entry.name.endsWith(".yml"))) {
          try {
            if (statSync(abs).size > MAX_SPEC_BYTES) continue;
          } catch {
            continue;
          }
          let text: string | null;
          try { text = readFileSync(abs, "utf-8"); } catch { text = null; }
          out.push({ path: abs, text });
        }
      }
    }
    return out;
  }
}

export function createNodeSpecLibrarySource(): SpecLibrarySource {
  return new NodeSpecLibrarySource();
}
