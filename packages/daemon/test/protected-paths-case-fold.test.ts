// workspaces-97wz: protected paths are matched with case folded, on every surface. On a case-insensitive volume (APFS, a casefold ext4
// folder) a request for `.CLAUDE.json` opens the real `.claude.json`, and the JS realpath the adapter uses keeps the case the caller typed,
// so a byte-exact comparison let that request through. The rule now folds (NFC, then lower case) both sides, for files and folders.
import { existsSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import type { PathFacts, PathResolution } from "../src/domain/files/files-ports.js";
import { FilePathSafetyError, PathSafety, type ProtectedPaths } from "../src/domain/files/path-safety.js";
import { instantOf } from "../src/domain/time-values.js";

/**
 * A case- and normalization-insensitive volume as the daemon's adapter sees it: a path exists when some entry matches it with case and
 * Unicode normalization ignored, and realPath answers the path as the caller typed it (what fs.realpathSync, the JS implementation, does
 * for a component that is not a link).
 */
function insensitiveVolume(files: readonly string[], folders: readonly string[]): PathResolution {
  const key = (p: string) => p.normalize("NFC").toLowerCase();
  const fileKeys = new Set(files.map(key));
  const folderKeys = new Set(folders.map(key));
  const facts = (p: string): PathFacts => {
    if (fileKeys.has(key(p))) return { kind: "file", mtime: instantOf(new Date(0)), size: 1, mode: 0o600 };
    if (folderKeys.has(key(p))) return { kind: "directory", mtime: instantOf(new Date(0)), size: 0, mode: 0o700 };
    return { kind: "unreadable", message: "ENOENT: no such file or directory", absent: true, code: "ENOENT" };
  };
  return {
    realPath: (p) => (fileKeys.has(key(p)) || folderKeys.has(key(p)) ? p : undefined),
    facts,
  };
}

function refusal(run: () => unknown): FilePathSafetyError | undefined {
  try {
    run();
    return undefined;
  } catch (err) {
    if (err instanceof FilePathSafetyError) return err;
    throw err;
  }
}

const HOME = "/Users/Jim";
const volume = insensitiveVolume(
  [`${HOME}/.claude.json`, `${HOME}/.claude/.credentials.json`, `${HOME}/.openrig/secrets/host.token`, `${HOME}/notes/Claude.md`, `${HOME}/.claude.jsonx`],
  [HOME, `${HOME}/.claude`, `${HOME}/.openrig`, `${HOME}/.openrig/secrets`, `${HOME}/notes`],
);
const protectedPaths: ProtectedPaths = { files: [`${HOME}/.claude.json`, `${HOME}/.claude/.credentials.json`], folders: [`${HOME}/.openrig/secrets`] };
const roots = [{ name: "home", canonicalPath: HOME }];

describe("workspaces-97wz: protected paths match with case folded, with no option to ask for it", () => {
  const safety = new PathSafety(roots, volume, protectedPaths);

  it("a protected file asked for in another case is refused (the file's own name, and an ancestor in another case)", () => {
    for (const relative of [".CLAUDE.json", ".Claude.Json", ".CLAUDE/.CREDENTIALS.JSON"]) {
      expect(refusal(() => safety.resolveFile("home", relative))?.code, relative).toBe("path_protected");
    }
  });

  it("a file in a protected folder asked for in another case is refused, and so is the folder itself", () => {
    expect(refusal(() => safety.resolveFile("home", ".openrig/SECRETS/host.token"))?.code).toBe("path_protected");
    expect(refusal(() => safety.resolveDirectory("home", ".OPENRIG/Secrets"))?.code).toBe("path_protected");
  });

  it("a root configured in another case than the protected entry still refuses it (folding is on both sides)", () => {
    const lowerRoot = new PathSafety([{ name: "home", canonicalPath: "/users/jim" }], volume, protectedPaths);
    expect(refusal(() => lowerRoot.resolveFile("home", ".claude.json"))?.code).toBe("path_protected");
    expect(refusal(() => lowerRoot.resolveFile("home", ".openrig/secrets/host.token"))?.code).toBe("path_protected");
  });

  it("a home whose name is spelt in another Unicode normalization still matches (NFC on both sides)", () => {
    const nfc = "/Users/José";
    const nfd = "/Users/José";
    const accented = insensitiveVolume([`${nfc}/.claude.json`], [nfc]);
    const protectedNfd: ProtectedPaths = { files: [`${nfd}/.claude.json`], folders: [] };
    const protectedNfc: ProtectedPaths = { files: [`${nfc}/.claude.json`], folders: [] };
    expect(refusal(() => new PathSafety([{ name: "home", canonicalPath: nfc }], accented, protectedNfd).resolveFile("home", ".claude.json"))?.code).toBe("path_protected");
    expect(refusal(() => new PathSafety([{ name: "home", canonicalPath: nfd }], accented, protectedNfc).resolveFile("home", ".claude.json"))?.code).toBe("path_protected");
  });

  it("the matching survives an allowlist change, and a surface's own refusal wording still applies", () => {
    const worded = new PathSafety(roots, volume, protectedPaths, { refusalMessage: "user login not served" });
    expect(refusal(() => worded.withAllowlist(roots).resolveFile("home", ".CLAUDE.json"))).toMatchObject({ code: "path_protected", message: "user login not served" });
    // without a surface's wording, the default one (workspaces-9rda) still applies after withAllowlist
    expect(refusal(() => safety.withAllowlist(roots).resolveFile("home", ".CLAUDE.json"))?.message)
      .toBe("'.CLAUDE.json' under root 'home' is a protected path; the file routes never serve or write it.");
  });

  it("control: a name that only resembles a protected one is still served", () => {
    expect(safety.resolveFile("home", "notes/CLAUDE.md")).toBe(`${HOME}/notes/CLAUDE.md`);
    expect(safety.resolveFile("home", ".CLAUDE.jsonx")).toBe(`${HOME}/.CLAUDE.jsonx`);
  });
});

describe("workspaces-97wz: the accepted cost on a case-sensitive volume", () => {
  let dir: string | undefined;
  // exact files, then the two folders this row made: no recursive delete (scoped-delete census, workspaces-42t)
  afterEach(() => {
    if (!dir) return;
    const home = join(dir, "Home");
    // on a case-insensitive volume the two login names are one file, so the second is already gone
    for (const name of [".claude.json", ".CLAUDE.json", "ordinary.txt"]) if (existsSync(join(home, name))) unlinkSync(join(home, name));
    rmdirSync(home);
    rmdirSync(dir);
    dir = undefined;
  });

  it("a distinct ~/.CLAUDE.json beside ~/.claude.json is refused too, while an ordinary file is served", () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "case-fold-cost-")));
    const home = join(dir, "Home");
    mkdirSync(home);
    writeFileSync(join(home, ".claude.json"), "login");
    writeFileSync(join(home, ".CLAUDE.json"), "a different file");
    writeFileSync(join(home, "ordinary.txt"), "public");
    const real = new PathSafety([{ name: "home", canonicalPath: home }], createNodeFileIo().reader, { files: [join(home, ".claude.json")], folders: [] });
    expect(refusal(() => real.resolveFile("home", ".CLAUDE.json"))?.code).toBe("path_protected");
    expect(real.resolveFile("home", "ordinary.txt")).toBe(join(home, "ordinary.txt"));
  });
});
