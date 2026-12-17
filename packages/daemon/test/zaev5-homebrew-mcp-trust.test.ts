import { requirePresent } from "./helpers/require-present.js";
// workspaces-zaev5 (lane=irreversible, verify-sec threat line):
// Rule A: on darwin, MCP server binaries inside the verified link-free Apple Silicon Homebrew prefix
//   (`/opt/homebrew`, matched by dev:ino, never env/caller input; Intel layout fails closed) are not refused
//   solely for the prefix root's own `.git` directory. Nested `.git` below and enclosing `.git` above remain refused.
// Rule B1: on darwin, for MCP server binaries only, `0775` (g+w, never o+w) components strictly inside the
//   verified Homebrew prefix owned by this user or root with group `admin` (gid 80) are accepted.
// Specs (`specFileTrustProblem`), skill catalogs (`unprotectedChainProblem`), and non-darwin hosts get NO exemption.
import fs from "node:fs";
import nodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  mcpServerPlacementProblem,
  specFileTrustProblem,
  unprotectedChainProblem,
  untrustedPathProblem,
  type PathJudgeIo,
  type PathStat,
} from "../src/domain/provider/codex/codex-mcp-servers.js";
import { readResultOf } from "../src/adapters/node-file-io.js";
import { verifiedDarwinHomebrewRootIds } from "../src/domain/path-trust.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";

const ME = 501;
const ADMIN_GID = 80;
const STAFF_GID = 20;

interface VirtualEntry {
  kind: "dir" | "file" | "symlink";
  uid?: number;
  gid?: number | undefined;
  mode?: number;
  dev?: number;
  ino?: number;
  target?: string;
  nlink?: number;
}

/** In-memory PathJudgeIo modelling a POSIX tree so every darwin and linux case runs deterministically on any OS. */
function virtualIo(
  entries: Record<string, VirtualEntry>,
  opts: { platform?: NodeJS.Platform | undefined; uid?: number } = {},
): PathJudgeIo {
  let nextIno = 1000;
  const inos: Map<string, number> = new Map();
  const inoOf = (p: string): number => {
    const explicit = entries[p]?.ino;
    if (explicit !== undefined) return explicit;
    let id = inos.get(p);
    if (id === undefined) { id = nextIno++; inos.set(p, id); }
    return id;
  };
  const resolveLink = (p: string, depth = 0): string => {
    if (depth > 16) throw new Error(`ELOOP: ${p}`);
    const abs = nodePath.resolve(p);
    if (abs === "/") return "/";
    const parent = resolveLink(nodePath.dirname(abs), depth + 1);
    const full = nodePath.join(parent, nodePath.basename(abs));
    const e = entries[full];
    if (!e) throw Object.assign(new Error(`ENOENT: ${full}`), { code: "ENOENT" });
    if (e.kind === "symlink") {
      const next = nodePath.resolve(nodePath.dirname(full), e.target ?? "");
      return resolveLink(next, depth + 1);
    }
    return full;
  };
  const makeStat = (p: string, e: VirtualEntry): PathStat => {
    const base: PathStat = {
      uid: e.uid ?? ME,
      mode: e.mode ?? (e.kind === "dir" ? 0o755 : 0o755),
      dev: e.dev ?? 1,
      ino: inoOf(p),
      nlink: e.nlink ?? 1,
      isFile: () => e.kind === "file",
      isDirectory: () => e.kind === "dir",
      isSymbolicLink: () => e.kind === "symlink",
    };
    if ("gid" in e) {
      if (e.gid !== undefined) base.gid = e.gid;
    } else {
      base.gid = 0;
    }
    return base;
  };
  const lstat = (p: string): PathStat => {
    const abs = nodePath.resolve(p);
    const parent = abs === "/" ? "/" : resolveLink(nodePath.dirname(abs));
    const full = abs === "/" ? "/" : nodePath.join(parent, nodePath.basename(abs));
    const e = entries[full];
    if (!e) throw Object.assign(new Error(`ENOENT: ${full}`), { code: "ENOENT" });
    return makeStat(full, e);
  };
  const stat = (p: string): PathStat => {
    const real = resolveLink(p);
    const e = entries[real];
    if (!e) throw Object.assign(new Error(`ENOENT: ${real}`), { code: "ENOENT" });
    return makeStat(real, e);
  };
  const io: PathJudgeIo = {
    lstat,
    stat,
    realpath: (p) => resolveLink(p),
    resolve: (p) => readResultOf(() => resolveLink(p)),
    uid: () => opts.uid ?? ME,
    tempRoots: () => ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"],
    exists: (p) => { try { stat(p); return true; } catch { return false; } },
    isExecutable: (p) => { const s = stat(p); return s.isFile() && (s.mode & 0o111) !== 0; },
    readBytes: () => Buffer.alloc(0),
    guardedRead: NODE_PATH_JUDGE_IO.guardedRead,
  };
  if (opts.platform !== undefined) io.platform = () => requirePresent(opts.platform);
  return io;
}

/** Stock Apple Silicon Homebrew tree matching `stu` (0755 /opt/homebrew with .git; 0775 admin Cellar & bin; 0555 node). */
function stockAppleSiliconHomebrewTree(overrides: Record<string, VirtualEntry | null> = {}): Record<string, VirtualEntry> {
  const base: Record<string, VirtualEntry> = {
    "/": { kind: "dir", uid: 0, gid: 0, mode: 0o755 },
    "/opt": { kind: "dir", uid: 0, gid: 0, mode: 0o755 },
    "/opt/homebrew": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
    "/opt/homebrew/.git": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
    "/opt/homebrew/bin": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
    "/opt/homebrew/bin/node": { kind: "symlink", uid: ME, gid: ADMIN_GID, mode: 0o755, target: "../Cellar/node/26.13.0/bin/node" },
    "/opt/homebrew/Cellar": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
    "/opt/homebrew/Cellar/node": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
    "/opt/homebrew/Cellar/node/26.13.0": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
    "/opt/homebrew/Cellar/node/26.13.0/bin": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
    "/opt/homebrew/Cellar/node/26.13.0/bin/node": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o555 },
  };
  const out: Record<string, VirtualEntry> = {};
  for (const [k, v] of Object.entries(base)) {
    if (overrides[k] === null) continue;
    out[k] = overrides[k] ?? v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== null && !(k in out)) out[k] = v;
  }
  return out;
}

describe("workspaces-zaev5: darwin Homebrew MCP binary trust check (Rule A + Option B1)", () => {
  it("positive control (darwin): accepts direct Cellar binary and /opt/homebrew/bin symlink under stock Apple Silicon Homebrew", () => {
    const io = virtualIo(stockAppleSiliconHomebrewTree(), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, io)).toBeNull();
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/bin/node" }, {}, { requireExecutable: true }, io)).toBeNull();
    // Spec preflight (requireExecutable=false) for a not-yet-installed Homebrew binary agrees.
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/bin/future-mcp" }, {}, { requireExecutable: false }, io)).toBeNull();
  });

  it("refuses Intel macOS Homebrew layout (/usr/local/Homebrew and /usr/local/Cellar) — fails closed", () => {
    const io = virtualIo({
      "/": { kind: "dir", uid: 0, gid: 0, mode: 0o755 },
      "/usr": { kind: "dir", uid: 0, gid: 0, mode: 0o755 },
      "/usr/local": { kind: "dir", uid: 0, gid: 0, mode: 0o755 },
      "/usr/local/Homebrew": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/usr/local/Homebrew/.git": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/usr/local/Homebrew/Cellar": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/usr/local/Homebrew/Cellar/tool": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/usr/local/bin": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/usr/local/bin/node": { kind: "symlink", uid: ME, gid: ADMIN_GID, mode: 0o755, target: "../Cellar/node/26.13.0/bin/node" },
      "/usr/local/Cellar": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/usr/local/Cellar/node": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/usr/local/Cellar/node/26.13.0": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/usr/local/Cellar/node/26.13.0/bin": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/usr/local/Cellar/node/26.13.0/bin/node": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o555 },
    }, { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/usr/local/Homebrew/Cellar/tool" }, {}, { requireExecutable: true }, io))
      .toContain("lies inside the git work tree /usr/local/Homebrew");
    expect(mcpServerPlacementProblem({ command: "/usr/local/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, io))
      .toContain("/usr/local/Cellar is writable by group or others");
    expect(mcpServerPlacementProblem({ command: "/usr/local/bin/node" }, {}, { requireExecutable: true }, io))
      .toContain("/usr/local/bin is writable by group or others");
  });

  it.runIf(process.platform === "darwin")(
    "positive control (live macOS host): real NODE_PATH_JUDGE_IO accepts Homebrew node on Apple Silicon macOS",
    () => {
      expect(fs.existsSync("/opt/homebrew/.git")).toBe(true);
      expect(mcpServerPlacementProblem({ command: process.execPath }, {}, { requireExecutable: true }, NODE_PATH_JUDGE_IO)).toBeNull();
      expect(fs.existsSync("/opt/homebrew/bin/node")).toBe(true);
      expect(mcpServerPlacementProblem({ command: "/opt/homebrew/bin/node" }, {}, { requireExecutable: true }, NODE_PATH_JUDGE_IO)).toBeNull();
    },
  );

  it("live NODE_PATH_JUDGE_IO exposes the host platform accurately", () => {
    expect(NODE_PATH_JUDGE_IO.platform?.()).toBe(process.platform);
  });

  it("refuses a nested .git directory under /opt/homebrew", () => {
    const io = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew/tmp": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/homebrew/tmp/nested-repo": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/homebrew/tmp/nested-repo/.git": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/homebrew/tmp/nested-repo/tool": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o755 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/tmp/nested-repo/tool" }, {}, { requireExecutable: true }, io))
      .toContain("lies inside the git work tree /opt/homebrew/tmp/nested-repo");
  });

  it("refuses an enclosing .git directory above /opt/homebrew (Rule A keeps walking upward)", () => {
    const io = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/.git": { kind: "dir", uid: 0, gid: 0, mode: 0o755 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, io))
      .toContain("lies inside the git work tree /opt");
  });

  it("refuses a 0777 (world-writable) component inside /opt/homebrew even with uid=me and gid=80", () => {
    const io = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew/Cellar": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o777 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, io))
      .toContain("/opt/homebrew/Cellar is writable by group or others");
  });

  it("refuses a non-admin (gid !== 80) group-writable component inside /opt/homebrew", () => {
    const io = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew/Cellar": { kind: "dir", uid: ME, gid: STAFF_GID, mode: 0o775 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, io))
      .toContain("/opt/homebrew/Cellar is writable by group or others");
  });

  it("refuses a group-writable component inside /opt/homebrew when gid is unknown (fails closed)", () => {
    const io = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew/Cellar": { kind: "dir", uid: ME, gid: undefined, mode: 0o775 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, io))
      .toContain("/opt/homebrew/Cellar is writable by group or others");
  });

  it("refuses a third-user-owned component inside /opt/homebrew even with gid=80", () => {
    const io = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew/Cellar": { kind: "dir", uid: 999, gid: ADMIN_GID, mode: 0o775 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, io))
      .toContain("owned by uid 999, not by you or root");
  });

  it("refuses g+w (0775 admin) on /opt/homebrew itself or outside /opt/homebrew (Rule B1 is strictly inside prefix)", () => {
    // With .git present, a 0775 /opt/homebrew root is not even admitted as a verified Homebrew prefix (location refusal).
    const rootWritableWithGit = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, rootWritableWithGit))
      .toContain("lies inside the git work tree /opt/homebrew");

    // Without .git (and with Cellar 0755), mode check still refuses 0775 on /opt/homebrew itself.
    const rootWritableNoGit = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/opt/homebrew/Cellar": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/homebrew/.git": null,
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, rootWritableNoGit))
      .toContain("/opt/homebrew is writable by group or others");

    const outsideIo = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/other": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/opt/other/tool": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o755 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/other/tool" }, {}, { requireExecutable: true }, outsideIo))
      .toContain("/opt/other is writable by group or others");
  });

  it("refuses a spec file (--spec) under /opt/homebrew (both Rule A and Rule B1 are off for specs)", () => {
    const specTree = stockAppleSiliconHomebrewTree({
      "/opt/homebrew/share": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/opt/homebrew/share/rig.yaml": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o644 },
    });
    const withGit = virtualIo(specTree, { platform: "darwin" });
    expect(specFileTrustProblem("/opt/homebrew/share/rig.yaml", ["/opt/homebrew/share"], null, withGit))
      .toContain("lies inside the git work tree /opt/homebrew");

    const noGitEntries = stockAppleSiliconHomebrewTree({
      "/opt/homebrew/.git": null,
      "/opt/homebrew/share": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/opt/homebrew/share/rig.yaml": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o644 },
    });
    const ioNoGit = virtualIo(noGitEntries, { platform: "darwin" });
    expect(specFileTrustProblem("/opt/homebrew/share/rig.yaml", ["/opt/homebrew/share"], null, ioNoGit))
      .toContain("/opt/homebrew/share is writable by group or others");
    expect(untrustedPathProblem("/opt/homebrew/share/rig.yaml", "the spec file", {}, withGit)?.kind).toBe("untrusted");
    expect(unprotectedChainProblem("/opt/homebrew/share/rig.yaml", "the catalog root", "/opt/homebrew/share/rig.yaml", "/opt/homebrew/share/rig.yaml", ioNoGit)?.kind).toBe("untrusted");
  });

  it("is completely unreachable on linux (and when platform is omitted)", () => {
    const linuxIo = virtualIo(stockAppleSiliconHomebrewTree(), { platform: "linux" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, linuxIo))
      .toContain("lies inside the git work tree /opt/homebrew");

    // Even with .git removed, Rule B1 (0775 admin) must remain unreachable on linux.
    const linuxNoGit = virtualIo(stockAppleSiliconHomebrewTree({ "/opt/homebrew/.git": null }), { platform: "linux" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, linuxNoGit))
      .toContain("/opt/homebrew/Cellar is writable by group or others");

    // Omitted platform fails closed too.
    const unknownPlatformIo = virtualIo(stockAppleSiliconHomebrewTree(), { platform: undefined });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, unknownPlatformIo))
      .toContain("lies inside the git work tree /opt/homebrew");
  });

  it("refuses symlinks into /opt/homebrew from an untrusted dir, a symlinked /opt/homebrew prefix, and a symlink escaping out", () => {
    // 1. Symlink from a project git repo into /opt/homebrew
    const fromRepoIo = virtualIo(stockAppleSiliconHomebrewTree({
      "/Users": { kind: "dir", uid: 0, gid: 0, mode: 0o755 },
      "/Users/dev": { kind: "dir", uid: ME, gid: STAFF_GID, mode: 0o755 },
      "/Users/dev/project": { kind: "dir", uid: ME, gid: STAFF_GID, mode: 0o755 },
      "/Users/dev/project/.git": { kind: "dir", uid: ME, gid: STAFF_GID, mode: 0o755 },
      "/Users/dev/project/brew-link": { kind: "symlink", uid: ME, gid: STAFF_GID, mode: 0o755, target: "/opt/homebrew" },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/Users/dev/project/brew-link/Cellar/node/26.13.0/bin/node" }, {}, { requireExecutable: true }, fromRepoIo))
      .toContain("lies inside the git work tree");

    // 2. /opt/homebrew itself replaced by a symlink to another dir (not link-free!)
    const symlinkedPrefixIo = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/real-brew": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/real-brew/.git": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/real-brew/Cellar": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/opt/real-brew/Cellar/tool": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/homebrew": { kind: "symlink", uid: ME, gid: ADMIN_GID, mode: 0o755, target: "/opt/real-brew" },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/tool" }, {}, { requireExecutable: true }, symlinkedPrefixIo))
      .toContain("lies inside the git work tree");

    // 3. Symlink inside /opt/homebrew pointing out into a project git repo
    const escapeIo = virtualIo(stockAppleSiliconHomebrewTree({
      "/Users": { kind: "dir", uid: 0, gid: 0, mode: 0o755 },
      "/Users/dev": { kind: "dir", uid: ME, gid: STAFF_GID, mode: 0o755 },
      "/Users/dev/project": { kind: "dir", uid: ME, gid: STAFF_GID, mode: 0o755 },
      "/Users/dev/project/.git": { kind: "dir", uid: ME, gid: STAFF_GID, mode: 0o755 },
      "/Users/dev/project/evil": { kind: "file", uid: ME, gid: STAFF_GID, mode: 0o755 },
      "/opt/homebrew/bin/evil": { kind: "symlink", uid: ME, gid: ADMIN_GID, mode: 0o755, target: "/Users/dev/project/evil" },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/bin/evil" }, {}, { requireExecutable: true }, escapeIo))
      .toContain("lies inside the git work tree /Users/dev/project");
  });

  it("ignores HOMEBREW_PREFIX env var (never accepts a caller/env-supplied prefix)", () => {
    vi.stubEnv("HOMEBREW_PREFIX", "/opt/custom-brew");
    try {
      const io = virtualIo(stockAppleSiliconHomebrewTree({
        "/opt/custom-brew": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
        "/opt/custom-brew/.git": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
        "/opt/custom-brew/bin": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
        "/opt/custom-brew/bin/tool": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      }), { platform: "darwin" });
      expect(mcpServerPlacementProblem({ command: "/opt/custom-brew/bin/tool" }, {}, { requireExecutable: true }, io))
        .toContain("lies inside the git work tree /opt/custom-brew");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps .workspaces and seatCwd/specDir refusals active even inside /opt/homebrew", () => {
    const io = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew/.workspaces": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/homebrew/.workspaces/tool": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o755 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/.workspaces/tool" }, {}, { requireExecutable: true }, io))
      .toContain("lies inside the seat workspaces directory /opt/homebrew/.workspaces");
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/node/26.13.0/bin/node" }, { seatCwd: "/opt/homebrew/Cellar/node" }, { requireExecutable: true }, io))
      .toContain("lies inside the seat's working directory");
  });

  it("refuses symlinked /opt ancestor, symlink escaping into outside 0775 admin dir, and symlink-in-real-chain TOCTOU (Finding 1)", () => {
    // Symlinked /opt ancestor -> /opt/homebrew is NOT link-free
    const symlinkedOptIo = virtualIo(stockAppleSiliconHomebrewTree({
      "/real-opt": { kind: "dir", uid: 0, gid: 0, mode: 0o755 },
      "/real-opt/homebrew": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/real-opt/homebrew/.git": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/real-opt/homebrew/Cellar": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/real-opt/homebrew/Cellar/tool": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt": { kind: "symlink", uid: 0, gid: 0, mode: 0o755, target: "/real-opt" },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/Cellar/tool" }, {}, { requireExecutable: true }, symlinkedOptIo))
      .toContain("lies inside the git work tree");

    // Symlink inside Homebrew escaping to a non-git 0775 admin dir outside Homebrew
    const escapeModeIo = virtualIo(stockAppleSiliconHomebrewTree({
      "/outside": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/outside/tool": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/homebrew/bin/escape": { kind: "symlink", uid: ME, gid: ADMIN_GID, mode: 0o755, target: "/outside/tool" },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/bin/escape" }, {}, { requireExecutable: true }, escapeModeIo))
      .toContain("/outside is writable by group or others");

    // Direct unprotectedChainProblem regression (Finding 1): symlink in `real` chain pointing to outside 0775 admin dir
    const toctouIo = virtualIo(stockAppleSiliconHomebrewTree({
      "/outside": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o775 },
      "/outside/tool": { kind: "file", uid: ME, gid: ADMIN_GID, mode: 0o755 },
      "/opt/homebrew/Cellar/sneaky": { kind: "symlink", uid: ME, gid: ADMIN_GID, mode: 0o755, target: "/outside" },
    }), { platform: "darwin" });
    const roots = verifiedDarwinHomebrewRootIds(toctouIo);
    expect(unprotectedChainProblem(
      "/opt/homebrew/Cellar/sneaky/tool",
      "its command",
      "/opt/homebrew/Cellar/sneaky/tool",
      "/opt/homebrew/Cellar/sneaky/tool",
      toctouIo,
      { darwinHomebrewRoots: roots },
    )).toMatchObject({ kind: "untrusted", rule: "mode" });
  });

  it("refuses hijacked (0777 or third-user owned) /opt/homebrew even during requireExecutable=false spec preflight (Finding 3)", () => {
    const worldWritablePrefix = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew": { kind: "dir", uid: ME, gid: ADMIN_GID, mode: 0o777 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/bin/future-mcp" }, {}, { requireExecutable: false }, worldWritablePrefix))
      .toContain("lies inside the git work tree /opt/homebrew");

    const foreignPrefix = virtualIo(stockAppleSiliconHomebrewTree({
      "/opt/homebrew": { kind: "dir", uid: 999, gid: ADMIN_GID, mode: 0o755 },
    }), { platform: "darwin" });
    expect(mcpServerPlacementProblem({ command: "/opt/homebrew/bin/future-mcp" }, {}, { requireExecutable: false }, foreignPrefix))
      .toContain("lies inside the git work tree /opt/homebrew");
  });
});
