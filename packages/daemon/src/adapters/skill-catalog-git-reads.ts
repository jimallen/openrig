// workspaces-7c2: the node implementation of the catalog git judgement's CatalogGitReads port (domain/skill-catalog-git-judge.ts).
// It answers as git and the file system do and judges nothing; the anti-corruption translation is here: execFileSync's thrown error
// becomes a "failed" answer carrying git's stderr and the error's message. The composition root (startup.ts) and the CLI (through
// skill-loadout-surface.ts) hand it to every caller of the judgement.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import type { CatalogGitReads, GitDirectoryAnswer } from "../domain/skill-catalog-git-judge.js";

function gitDirectories(catalogRoot: string): GitDirectoryAnswer {
  try {
    const stdout = execFileSync("git", ["-C", catalogRoot, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } });
    return { kind: "answered", stdout };
  } catch (err) {
    const raw = (err as { stderr?: unknown }).stderr;
    return { kind: "failed", stderr: typeof raw === "string" ? raw : "", message: (err as Error).message };
  }
}

export const NODE_CATALOG_GIT_READS: CatalogGitReads = {
  gitDirectories,
  realpath: (p) => realpathSync(p),
  hasEntry: (p) => { try { lstatSync(p); return true; } catch { return false; } },
  listFolder: (p) => readdirSync(p),
  readText: (p) => readFileSync(p, "utf8"),
};
