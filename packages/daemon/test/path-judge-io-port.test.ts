import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { nodePathJudgeIo } from "../src/adapters/node-path-judge-io.js";

/**
 * workspaces-pocg.10.1 (P3a): the path judgement reads the file system through the PathJudgeIo port only. The domain files that judge
 * a path name the port and import no node:fs; the node adapter is the one place that does. There is no installed global and no default.
 */
const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: __dirname, encoding: "utf8" }).trim();
const gitFiles = (...specs: string[]): string[] => execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...specs], { cwd: repoRoot, encoding: "utf8" }).split("\0").filter(Boolean);
const read = (rel: string): string => readFileSync(nodePath.join(repoRoot, rel), "utf8");

/** Every daemon source file that judges a path through PathJudgeIo, found by what it names, not by a hand-kept list. */
// A VALUE import of node:fs (the baseline's "value" kind); `import type { Stats }` is erased and reads nothing.
const FS_IMPORT = /^import\s+(?!type\b)[^;]*?from\s+["'](?:node:)?fs(?:\/promises)?["']|require\(["'](?:node:)?fs["']\)/m;

describe("PathJudgeIo is a port: the domain that judges a path imports no node:fs", () => {
  const sources = gitFiles("packages/daemon/src/*.ts");
  const domain = sources.filter((f) => f.startsWith("packages/daemon/src/domain/"));
  const judges = domain.filter((f) => /\bPathJudgeIo\b/.test(read(f)));

  it("positive control: the population is the daemon sources, the domain slice and the judging files are non-empty and include the file that held the fs reads", () => {
    expect(sources.length).toBeGreaterThan(500);
    expect(domain.length).toBeGreaterThan(100);
    expect(judges).toContain("packages/daemon/src/domain/provider/codex/codex-mcp-servers.ts");
    expect(judges.length).toBeGreaterThan(8);
    expect(FS_IMPORT.test(read("packages/daemon/src/domain/rigspec-instantiator.ts")), "the pattern sees a real value import").toBe(true);
  });

  it("no domain file that names PathJudgeIo imports node:fs (seat-mcp-servers.ts included since workspaces-pocg.10.3)", () => {
    const offenders = judges.filter((f) => FS_IMPORT.test(read(f)));
    // The profile resolver, instantiator and preflight import node:fs for other reasons (their own baseline rows); the path judgement in them goes through the port.
    const known = new Set(["packages/daemon/src/domain/profile-resolver.ts", "packages/daemon/src/domain/rigspec-instantiator.ts", "packages/daemon/src/domain/rigspec-preflight.ts"]);
    expect(offenders.filter((f) => !known.has(f))).toEqual([]);
  });

  it("the files that hold the trust rules are free of node:fs outright", () => {
    for (const f of ["provider/codex/codex-mcp-servers", "skill-catalog", "skill-catalog-git-judge", "recorded-spec-source-judge", "agent-ref-guard", "agent-resolver", "host-readiness", "culture-file-ref"]) {
      expect(FS_IMPORT.test(read(`packages/daemon/src/domain/${f}.ts`)), f).toBe(false);
    }
  });

  it("no installed global and no default: the removed names appear nowhere in the daemon or CLI sources", () => {
    const all = gitFiles("packages/daemon/src/*.ts", "packages/cli/src/*.ts");
    const hits = all.filter((f) => /\b(?:DEFAULT_PATH_JUDGE_IO|installPathJudgeHost|pathJudgeIoOf|installedTempHost)\b/.test(read(f)));
    expect(all.length).toBeGreaterThan(800);
    expect(hits).toEqual([]);
  });

  it("the node adapter lives under adapters/ and is the only daemon source that wires it", () => {
    const wires = sources.filter((f) => /\bnodePathJudgeIo\(/.test(read(f)));
    expect(wires.sort()).toEqual([
      "packages/daemon/src/adapters/node-path-judge-io.ts",
      // HarnessTax U5: the offline `rig spec audit` composition builds its own host and node reads, so it wires the node adapter itself.
      "packages/daemon/src/adapters/offline-spec-footprint-audit.ts",
      "packages/daemon/src/skill-loadout-surface.ts",
      "packages/daemon/src/startup.ts",
    ]);
  });
});

describe("the node adapter answers the three reads the judgement gained exactly as node:fs does", () => {
  const dir = mkdtempSync(nodePath.join(tmpdir(), "pji-"));
  const io = nodePathJudgeIo(null);
  const exe = nodePath.join(dir, "run.sh");
  const plain = nodePath.join(dir, "plain.txt");
  const sub = nodePath.join(dir, "sub");
  writeFileSync(exe, "#!/bin/sh\n"); chmodSync(exe, 0o755);
  writeFileSync(plain, "hello\u0000bytes"); chmodSync(plain, 0o644);
  mkdirSync(sub);
  // The test made exactly these three entries, so it removes exactly these three, and the directory: no recursive delete of a computed path.
  afterAll(() => { unlinkSync(exe); unlinkSync(plain); rmdirSync(sub); rmdirSync(dir); });
  const missing = nodePath.join(dir, "absent");
  const nodeExecutable = (p: string): boolean => { try { accessSync(p, constants.X_OK); return true; } catch { return false; } };

  it("exists: a file, a directory and a missing path", () => {
    expect([io.exists(exe), io.exists(sub), io.exists(missing)]).toEqual([true, true, false]);
  });
  it("isExecutable: an executable, a plain file, a directory (searchable), a missing path", () => {
    for (const p of [exe, plain, sub, missing]) expect(io.isExecutable(p), p).toBe(nodeExecutable(p));
    expect(io.isExecutable(exe)).toBe(true);
    expect(io.isExecutable(plain)).toBe(false);
    expect(io.isExecutable(missing)).toBe(false);
  });
  it("readBytes: the file's exact bytes, and a read of a missing path throws", () => {
    expect(Buffer.from(io.readBytes(plain)).equals(Buffer.from("hello\u0000bytes"))).toBe(true);
    expect(() => io.readBytes(missing)).toThrow(/ENOENT/);
  });
});
