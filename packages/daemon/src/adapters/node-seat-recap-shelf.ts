// workspaces-egy6.1 S3b: the node:fs adapter for the seat recap shelf (domain/context-packs/seat-recap-ports.ts).
// publishCurrent keeps the order the domain ran before the move: stage the new bytes, archive the current recap (hard link, exclusive copy where linking is unsupported),
// then atomically rename the staged file over the current one; every exit removes the files this attempt made.
import { randomUUID } from "node:crypto";
import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_RECAP_ARCHIVE_ATTEMPTS, RecapArchiveCollisionError, type RecapLayout, type RestorePendingMarkerSource, type SeatRecapShelf } from "../domain/context-packs/seat-recap-ports.js";

const codeOf = (err: unknown): string => {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "";
};

export class NodeSeatRecapShelf implements SeatRecapShelf {
  hasCurrent(seatDir: string, currentName: string): boolean {
    return existsSync(join(seatDir, currentName));
  }

  chainFileNames(seatDir: string, chainDirName: string): string[] {
    try {
      return readdirSync(join(seatDir, chainDirName));
    } catch {
      return [];
    }
  }

  publishCurrent(seatDir: string, content: string, layout: RecapLayout): void {
    const current = join(seatDir, layout.currentName);
    // Write complete replacement bytes before touching current continuity.
    const staged = join(seatDir, `.RECAP-${randomUUID()}.tmp`);
    let stagedOwned = false;
    let archiveStage: string | undefined;
    let archived: string | undefined;
    let published = false;
    try {
      const stagedFd = openSync(staged, "wx");
      stagedOwned = true;
      closeSync(stagedFd);
      writeFileSync(staged, content);
      if (existsSync(current)) {
        const chainDir = join(seatDir, layout.chainDirName);
        mkdirSync(chainDir, { recursive: true });
        const candidate = join(chainDir, `.RECAP-${randomUUID()}.tmp`);
        const archiveFd = openSync(candidate, "wx");
        archiveStage = candidate;
        closeSync(archiveFd);
        // The reserved staging file belongs to this attempt even if copying fails.
        // No existing archive is touched until complete bytes can be linked.
        copyFileSync(current, archiveStage);
        for (let attempt = 1; ; attempt++) {
          const target = join(chainDir, layout.archiveNameFor(attempt));
          try {
            // Linking publishes complete archive bytes without replacing a collision.
            try {
              linkSync(archiveStage, target);
            } catch (err) {
              if (!["EOPNOTSUPP", "ENOTSUP", "EPERM", "EXDEV"].includes(codeOf(err))) throw err;
              // Reserve the fallback exclusively: collisions still advance the attempt.
              // Track ownership before copying so a partial copy is also cleaned up.
              const fallbackFd = openSync(target, "wx");
              archived = target;
              closeSync(fallbackFd);
              copyFileSync(archiveStage, target);
            }
            archived = target;
            break;
          } catch (err) {
            if (codeOf(err) === "EEXIST") {
              if (attempt >= MAX_RECAP_ARCHIVE_ATTEMPTS) throw new RecapArchiveCollisionError(seatDir);
              continue;
            }
            throw err;
          }
        }
      }
      renameSync(staged, current);
      published = true;
    } finally {
      if (stagedOwned) {
        try { unlinkSync(staged); } catch { /* absent after publication, or best-effort cleanup */ }
      }
      if (archiveStage) {
        try { unlinkSync(archiveStage); } catch { /* preserve the primary error */ }
      }
      if (!published && archived) {
        try { unlinkSync(archived); } catch { /* failed attempts do not supersede the current recap */ }
      }
    }
  }
}

export function createNodeSeatRecapShelf(): SeatRecapShelf {
  return new NodeSeatRecapShelf();
}

export function createNodeRestorePendingMarkerSource(): RestorePendingMarkerSource {
  return {
    read(markerPath: string): string | null {
      return existsSync(markerPath) ? readFileSync(markerPath, "utf8") : null;
    },
  };
}
