import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
// workspaces-yx6 (unit 1a): the guards read through ports in their own nouns, so their procedures run without node:fs. These rows
// drive each procedure through an in-memory fake of its port: the shared guarded file reader (culture-file-guard.ts
// checkGuardedFileWith over GuardedReadOps), the persona file reader (agent-ref-guard.ts readPersonaFileWith), the vendored tree
// walk (vendored-file-guard.ts collectVendoredTree over VendoredTreeDeps) and the spec source files (RigSpecSourceService over
// SpecSourceFiles). The real-filesystem rows of each guard (vendored-file-guard, rig-add-culture-guard, agent-ref-guard,
// bundle-carried-vendor-guard, rig-spec-source-route) still run against node:fs through the adapter.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import type { FileIdentity, GuardedReadOps, OpenedFileFacts } from "../src/domain/credential-file.js";
import { checkGuardedFileWith, CULTURE_FILE_KIND, PLUGIN_JSON_KIND, type GuardedFileKind } from "../src/domain/culture-file-guard.js";
import { PersonaFileRefused, readPersonaFileWith } from "../src/domain/agent-ref-guard.js";
import { collectVendoredTree, VendoredFileRefused, VendoredTreeBudget, type VendoredDirEntry, type VendoredTreeDeps } from "../src/domain/vendored-file-guard.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { broadcastOver } from "../src/domain/rig-record-lifecycle.js";
import { RigSpecSourceService, type SpecSourceFiles } from "../src/domain/rig-spec-source-service.js";
import type { SpecSourceRead } from "../src/domain/recorded-spec-source-judge.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { PERMISSIVE_JUDGE_IO } from "./helpers/spec-source-trust.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

// ---------------------------------------------------------------------------------------------------------------- fake reader

interface FakeFile { content: string; isFile?: boolean; nlink?: number; size?: number; identity?: FileIdentity; mode?: number }

/** An in-memory GuardedReadOps: `links` maps a path to its real path (absent = the path is real), `files` holds real files. */
class FakeReader implements GuardedReadOps {
  links: Map<string, string> = new Map();
  files: Map<string, FakeFile> = new Map();
  unopenable: Set<string> = new Set();
  /** Bytes appended to every read of a file (a file that grows while it is read). */
  growth: Map<string, string> = new Map();
  opened: string[] = [];
  closed: number[] = [];
  private fds: Map<number, { path: string; pos: number }> = new Map();
  private nextFd = 10;

  realpath(path: string): string {
    const real = this.links.get(path) ?? path;
    if (!this.files.has(real)) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    return real;
  }
  openNoFollow(path: string): number {
    if (this.unopenable.has(path) || !this.files.has(path)) throw Object.assign(new Error(`EACCES ${path}`), { code: "EACCES" });
    const fd = this.nextFd++;
    this.fds.set(fd, { path, pos: 0 });
    this.opened.push(path);
    return fd;
  }
  fstat(fd: number): OpenedFileFacts & FileIdentity {
    const f = must(this.files.get(must(this.fds.get(fd)).path));
    const bytes = Buffer.byteLength(f.content);
    return { isFile: f.isFile ?? true, nlink: f.nlink ?? 1, uid: 1000, mode: f.mode ?? 0o100644, size: f.size ?? bytes, ...(f.identity ?? { dev: 1, ino: 7 }) };
  }
  read(fd: number, buf: Uint8Array, offset: number, length: number): number {
    const h = must(this.fds.get(fd));
    const data = Buffer.from(must(this.files.get(h.path)).content + (this.growth.get(h.path) ?? ""));
    const n = Math.min(length, data.length - h.pos);
    if (n <= 0) return 0;
    data.copy(buf, offset, h.pos, h.pos + n);
    h.pos += n;
    return n;
  }
  close(fd: number): void {
    this.closed.push(fd);
    this.fds.delete(fd);
  }
  pathIdentity(path: string): FileIdentity {
    const f = this.files.get(path);
    if (!f) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    return f.identity ?? { dev: 1, ino: 7 };
  }
}

const SMALL: GuardedFileKind = { label: "culture file", maxBytes: 16, notFoundHint: "NF-HINT", notRegularHint: "NR-HINT", article: "a culture file" };

describe("workspaces-yx6: checkGuardedFileWith, the shared guarded file reader, over its port", () => {
  let r: FakeReader;
  beforeEach(() => { r = new FakeReader(); });

  it("reads a regular single-link file under the cap from one descriptor, then closes it", () => {
    r.files.set("/real/c.md", { content: "hello", mode: 0o100640 });
    r.links.set("/typed/c.md", "/real/c.md");
    const got = checkGuardedFileWith(r, SMALL, "c.md", "/typed/c.md");
    expect(got).toMatchObject({ ok: true, realPath: "/real/c.md", bytes: 5, content: "hello", mode: 0o640 });
    if (got.ok) expect(Buffer.isBuffer(got.raw) && got.raw.equals(Buffer.from("hello"))).toBe(true);
    expect(r.opened).toEqual(["/real/c.md"]);
    expect(r.closed).toHaveLength(1);
  });

  it("not_found when the path does not resolve, and opens nothing", () => {
    const got = checkGuardedFileWith(r, SMALL, "c.md", "/nowhere");
    expect(got).toEqual({ ok: false, reason: "not_found", message: 'culture file "c.md" not found (looked at /nowhere); NF-HINT' });
    expect(r.opened).toEqual([]);
  });

  it("unreadable when the resolved file cannot be opened (a link swapped in at the leaf)", () => {
    r.files.set("/real/c.md", { content: "x" });
    r.unopenable.add("/real/c.md");
    const got = checkGuardedFileWith(r, SMALL, "c.md", "/real/c.md");
    expect(got).toMatchObject({ ok: false, reason: "unreadable" });
    if (!got.ok) expect(got.message).toContain("it could not be opened");
    expect(r.closed).toEqual([]);
  });

  it("not_regular_file for a directory, pipe, device or socket, and still closes the descriptor", () => {
    r.files.set("/real/p", { content: "", isFile: false });
    const got = checkGuardedFileWith(r, SMALL, "p", "/real/p");
    expect(got).toMatchObject({ ok: false, reason: "not_regular_file" });
    if (!got.ok) expect(got.message).toContain("NR-HINT");
    expect(r.closed).toHaveLength(1);
  });

  it("hard_linked for a file with two links, unless the kind allows hard links (the plugin scan)", () => {
    r.files.set("/real/h", { content: "x", nlink: 2 });
    const got = checkGuardedFileWith(r, SMALL, "h", "/real/h");
    expect(got).toMatchObject({ ok: false, reason: "hard_linked" });
    if (!got.ok) expect(got.message).toContain("has 2 hard links");
    expect(checkGuardedFileWith(r, { ...SMALL, allowHardLinks: true }, "h", "/real/h")).toMatchObject({ ok: true, content: "x" });
    expect(PLUGIN_JSON_KIND.allowHardLinks).toBe(true);
    expect(CULTURE_FILE_KIND.allowHardLinks).toBeUndefined();
  });

  it("too_large by the descriptor's size before any read, and too_large when it grows past the cap while read", () => {
    r.files.set("/real/big", { content: "x", size: 17 });
    const big = checkGuardedFileWith(r, SMALL, "big", "/real/big");
    expect(big).toMatchObject({ ok: false, reason: "too_large" });
    if (!big.ok) expect(big.message).toContain("is 17 bytes, over the 16-byte limit for a culture file");
    r.files.set("/real/grows", { content: "abc", size: 3 });
    r.growth.set("/real/grows", "y".repeat(20));
    const grew = checkGuardedFileWith(r, SMALL, "grows", "/real/grows");
    expect(grew).toMatchObject({ ok: false, reason: "too_large" });
    if (!grew.ok) expect(grew.message).toContain("grew past the 16-byte limit while being read");
    expect(r.closed).toHaveLength(2);
  });

  it("a file of exactly the cap is read whole", () => {
    r.files.set("/real/cap", { content: "z".repeat(16) });
    expect(checkGuardedFileWith(r, SMALL, "cap", "/real/cap")).toMatchObject({ ok: true, bytes: 16 });
  });

  it("changed when, after the read, the path resolves elsewhere or names another inode", () => {
    r.files.set("/real/a", { content: "a" });
    r.files.set("/real/b", { content: "b" });
    r.links.set("/typed", "/real/a");
    const moved = checkGuardedFileWith(r, SMALL, "t", "/typed", { afterRead: () => { r.links.set("/typed", "/real/b"); } });
    expect(moved).toMatchObject({ ok: false, reason: "changed" });
    r.links.set("/typed", "/real/a");
    const swapped = checkGuardedFileWith(r, SMALL, "t", "/typed", { afterRead: () => { must(r.files.get("/real/a")).identity = { dev: 1, ino: 99 }; } });
    expect(swapped).toMatchObject({ ok: false, reason: "changed" });
    must(r.files.get("/real/a")).identity = { dev: 1, ino: 7 };
    const otherDevice = checkGuardedFileWith(r, SMALL, "t", "/typed", { afterRead: () => { must(r.files.get("/real/a")).identity = { dev: 2, ino: 7 }; } });
    expect(otherDevice).toMatchObject({ ok: false, reason: "changed" });
  });

  it("the node:fs adapter reads a real file and refuses a real directory, as the guard did before the port", () => {
    const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "yx6-port-"));
    try {
      fs.writeFileSync(nodePath.join(dir, "c.md"), "real");
      expect(checkGuardedFileWith(nodeGuardedReadOps, SMALL, "c.md", nodePath.join(dir, "c.md"))).toMatchObject({ ok: true, content: "real" });
      expect(checkGuardedFileWith(nodeGuardedReadOps, SMALL, "d", dir)).toMatchObject({ ok: false, reason: "not_regular_file" });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("workspaces-yx6: readPersonaFileWith reads agent.yaml through the guarded reader port", () => {
  it("returns the content, and throws PersonaFileRefused with the persona wording on a refusal", () => {
    const r = new FakeReader();
    r.files.set("/p/agent.yaml", { content: "name: x\n" });
    r.files.set("/p/linked.yaml", { content: "name: y\n", nlink: 3 });
    expect(readPersonaFileWith(r, "/p/agent.yaml")).toBe("name: x\n");
    expect(() => readPersonaFileWith(r, "/p/linked.yaml")).toThrow(PersonaFileRefused);
    expect(() => readPersonaFileWith(r, "/p/linked.yaml")).toThrow(/^persona file "\/p\/linked\.yaml" .* has 3 hard links; .* so an agent\.yaml must have exactly one$/);
    expect(() => readPersonaFileWith(r, "/p/missing.yaml")).toThrow(/persona file "\/p\/missing\.yaml" not found .*check the agent_ref/);
  });
});

// ---------------------------------------------------------------------------------------------------------------- vendored tree

/** An in-memory VendoredTreeDeps: `dirs` lists entries, `dirLinks` are links to directories, `files` the bytes check returns. */
function fakeTree(spec: { dirs: Record<string, VendoredDirEntry[]>; dirLinks?: Record<string, string>; files?: Record<string, string> }) {
  const listed: string[] = [];
  const checked: string[] = [];
  const deps: VendoredTreeDeps = {
    readDir: (p) => { listed.push(p); const e = spec.dirs[p]; if (!e) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" }); return [...e]; },
    isDirectory: (p) => p in (spec.dirLinks ?? {}),
    realpath: (p) => spec.dirLinks?.[p] ?? p,
    resolve: (p) => ({ kind: "real", path: spec.dirLinks?.[p] ?? p }),
    check: (requested, resolved) => {
      checked.push(resolved);
      const content = spec.files?.[resolved];
      if (content === undefined) return { ok: false, reason: "not_found", message: `bundled file "${requested}" not found` };
      const raw = Buffer.from(content);
      return { ok: true, realPath: resolved, bytes: raw.length, content, raw, mode: 0o644 };
    },
  };
  return { deps, listed, checked };
}

const treeOpts = (deps: VendoredTreeDeps, extra: Partial<Parameters<typeof collectVendoredTree>[0]> = {}) => ({
  rootReal: "/root", startReal: "/root", label: "project 'demo'", display: (rel: string) => rel,
  budget: new VendoredTreeBudget("project 'demo'"), deps, ...extra,
});

describe("workspaces-yx6: collectVendoredTree walks through its port, not the filesystem", () => {
  it("lists through readDir in name order, reads every file through check, and follows a directory link inside the root", () => {
    const t = fakeTree({
      dirs: { "/root": [{ name: "b.md", kind: "file" }, { name: "a", kind: "directory" }, { name: "lnk", kind: "symlink" }], "/root/a": [{ name: "x.md", kind: "file" }], "/root/real": [{ name: "y.md", kind: "file" }] },
      dirLinks: { "/root/lnk": "/root/real" },
      files: { "/root/b.md": "B", "/root/a/x.md": "X", "/root/real/y.md": "Y" },
    });
    const files = collectVendoredTree(treeOpts(t.deps));
    expect(files.map((f) => [f.relativePath, f.bytes.toString()])).toEqual([["a/x.md", "X"], ["b.md", "B"], ["lnk/y.md", "Y"]]);
    expect(t.listed).toEqual(["/root", "/root/a", "/root/real"]);
    expect(t.checked).toEqual(["/root/a/x.md", "/root/b.md", "/root/real/y.md"]);
  });

  it("refuses a directory link that leaves the root", () => {
    const t = fakeTree({ dirs: { "/root": [{ name: "out", kind: "symlink" }] }, dirLinks: { "/root/out": "/elsewhere" } });
    expect(() => collectVendoredTree(treeOpts(t.deps))).toThrow(VendoredFileRefused);
    expect(() => collectVendoredTree(treeOpts(t.deps))).toThrow(/directory link at 'out' that resolves to \/elsewhere, outside its folder \/root/);
  });

  it("refuses a directory link back to a directory being walked (a cycle)", () => {
    const t = fakeTree({ dirs: { "/root": [{ name: "a", kind: "directory" }], "/root/a": [{ name: "up", kind: "symlink" }] }, dirLinks: { "/root/a/up": "/root" } });
    expect(() => collectVendoredTree(treeOpts(t.deps))).toThrow(/symlink cycle at 'a\/up' \(it points back to \/root\)/);
  });

  it("refuses a pipe, device or socket entry, never skipping it", () => {
    const t = fakeTree({ dirs: { "/root": [{ name: "fifo", kind: "other" }] } });
    expect(() => collectVendoredTree(treeOpts(t.deps))).toThrow(/bundled file "fifo" is not a regular file/);
  });

  it("a symlink to a file is read through check like a file; past the entry cap the walk refuses", () => {
    const t = fakeTree({ dirs: { "/root": [{ name: "f", kind: "symlink" }, { name: "g", kind: "file" }] }, files: { "/root/f": "F", "/root/g": "G" } });
    expect(collectVendoredTree(treeOpts(t.deps)).map((f) => f.relativePath)).toEqual(["f", "g"]);
    expect(() => collectVendoredTree(treeOpts(t.deps, { maxEntries: 1 }))).toThrow(/lists more than 1 entries/);
  });
});

// ---------------------------------------------------------------------------------------------------------------- spec source

describe("workspaces-yx6: RigSpecSourceService reads a spec source through SpecSourceFiles", () => {
  const SPEC = `version: "0.2"\nname: team\npods:\n  - id: dev\n    label: dev\n    members:\n      - id: impl\n        agent_ref: "local:agents/impl"\n        profile: default\n        runtime: claude-code\n        cwd: .\n    edges: []\nedges: []\n`;
  let root: string;
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let rigId: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "yx6-spec-")));
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    rigId = rigRepo.createRig("team").id;
    rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.impl"), { runtime: "claude-code", agentRef: "local:agents/impl", profile: "default" });
  });
  afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  it("set and show locate and read the spec through the port: the port's text is what is validated and recorded", () => {
    // The judge still sees the real file (its own io); the service's load goes through the fake, which serves the same text
    // under a resolved path of its own, so a load that bypassed the port would report the real path instead.
    const file = nodePath.join(root, "rigs", "team", "rig.yaml");
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, SPEC);
    const asked: string[] = [];
    const specFiles: SpecSourceFiles = {
      realpath: (p) => { asked.push(`realpath ${p}`); return `${p}#via-port`; },
      readText: (p) => { asked.push(`readText ${p}`); return SPEC; },
      read: (p) => { asked.push(`read ${p}`); return { kind: "read", resolvedPath: `${p}#via-port`, text: SPEC }; },
    };
    const service = new RigSpecSourceService({ rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), broadcast: broadcastOver(new EventBus(new SqliteRigEventLog(db))), trust: { files: specFiles, roots: () => [root], io: PERMISSIVE_JUDGE_IO } });
    const set = service.set({ rigId: mintRigId(rigId), path: file, operator: "op", operatorIdentity: "claimed:v1", authorizedBy: "trusted_spec_root" });
    expect(set).toMatchObject({ ok: true, to: file, resolvedPath: `${file}#via-port`, changed: true });
    expect(asked).toEqual([`read ${file}`]);
    const shown = service.show(mintRigId(rigId));
    expect(shown).toMatchObject({ ok: true, specSource: file, resolvedPath: `${file}#via-port`, unavailable: null });
  });

  it("a port answer keeps today's messages: absent is 'does not exist', refused names the guard, unreadable names its code", () => {
    const file = nodePath.join(root, "rigs", "team", "rig.yaml");
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, SPEC);
    const failing = (answer: SpecSourceRead): SpecSourceFiles => ({
      realpath: (p) => p,
      readText: () => { throw new Error("readText is not how a spec source is loaded"); },
      read: () => answer,
    });
    const cases: [SpecSourceRead, string][] = [
      [{ kind: "absent" }, `${file} does not exist (or a link on its path leads nowhere).`],
      [{ kind: "refused", message: "more than one hard link" }, `${file} was refused: more than one hard link.`],
      [{ kind: "unreadable", code: "EACCES", message: "denied" }, `${file} could not be read (EACCES).`],
      [{ kind: "unreadable", code: "EWHATEVER", message: "odd" }, `${file} could not be read (EWHATEVER).`],
      [{ kind: "unreadable", message: "no code at all" }, `${file} could not be read (no code at all).`],
    ];
    for (const [answer, expected] of cases) {
      const service = new RigSpecSourceService({ rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), broadcast: broadcastOver(new EventBus(new SqliteRigEventLog(db))), trust: { files: failing(answer), roots: () => [root], io: PERMISSIVE_JUDGE_IO } });
      expect(service.set({ rigId: mintRigId(rigId), path: file, operator: "op", operatorIdentity: "claimed:v1", authorizedBy: "trusted_spec_root" }))
        .toEqual({ ok: false, code: "spec_unreadable", message: expected });
    }
  });
});
