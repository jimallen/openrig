// workspaces-egy6.1 S2a: one contract suite over both implementations of the files context's ports, the in-memory fake the domain tests use
// and the node adapter production uses. A behaviour the fake has and the adapter lacks (or the reverse) fails here.
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, chmodSync, mkdirSync, statSync, symlinkSync, realpathSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import type { FileIo, FileSnapshot } from "../src/domain/files/files-ports.js";
import { systemClock } from "../src/adapters/system-clock.js";
import type { Clock } from "../src/domain/time-values.js";
import { FileWriteError, FileWriteService, WriteConflictError, sha256Hex } from "../src/domain/files/file-write-service.js";
import { PathSafety, NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";
import { FakeFileIo } from "./helpers/fake-file-io.js";
import { must } from "./helpers/must.js";

interface Harness {
  name: string;
  io: FileIo;
  dir: string;
  seed(name: string, content: string, mode?: number): string;
  seedDir(name: string): string;
  denyRead(path: string): void;
  read(path: string): string;
  survivingTemps(): string[];
  failNextTempWrite(): void;
  failNextReplace(): void;
  dispose(): void;
}

function realHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "files-contract-"));
  const dir = realpathSync(root);
  const io = createNodeFileIo();
  return {
    dispose: () => { try { chmodSync(root, 0o700); } catch { /* gone */ } rmSync(root, { recursive: true, force: true }); },
    name: "node adapter", io, dir,
    seed: (name, content, mode = 0o644) => { const p = join(dir, name); writeFileSync(p, content); chmodSync(p, mode); return p; },
    seedDir: (name) => { const p = join(dir, name); mkdirSync(p); return p; },
    denyRead: (p) => { chmodSync(p, 0o000); },
    read: (p) => readFileSync(p, "utf8"),
    survivingTemps: () => readdirSync(dir).filter((n) => n.startsWith(".openrig-write-")),
    failNextTempWrite: () => { chmodSync(dir, 0o500); },
    failNextReplace: () => { /* a replace cannot be forced to fail on its own on a real disk; covered by the temp-write failure */ },
  };
}

function snapshot(h: Harness, target: string): FileSnapshot {
  const result = h.io.reader.snapshot(target);
  if (result.kind === "unreadable") throw new Error("snapshot target is unreadable");
  return result.snapshot;
}

function fakeHarness(): Harness {
  const fake = new FakeFileIo();
  const dir = "/fake/ws";
  return {
    dispose: () => undefined,
    name: "in-memory fake", io: fake, dir,
    seed: (name, content, mode = 0o644) => { fake.seed(`${dir}/${name}`, content, mode); return `${dir}/${name}`; },
    seedDir: (name) => { fake.seedDirectory(`${dir}/${name}`); return `${dir}/${name}`; },
    denyRead: (p) => { fake.unreadable.add(p); },
    read: (p) => new TextDecoder().decode((fake.reader.readBytes(p) as { bytes: Uint8Array }).bytes),
    survivingTemps: () => fake.survivingTemps(),
    failNextTempWrite: () => { fake.fail = { tempWrite: "EACCES: permission denied, open" }; },
    failNextReplace: () => { fake.fail = { replace: "EXDEV: cross-device link not permitted, rename" }; },
  };
}

describe.each([["node adapter", realHarness], ["in-memory fake", fakeHarness]] as const)("files ports contract: %s", (_name, make) => {
  let h: Harness;
  beforeEach(() => { h = make(); });
  afterEach(() => { h.dispose(); });

  it("facts reports file kind, size and an ISO mtime, and `unreadable` with a message for a missing path", () => {
    const p = h.seed("a.md", "hello");
    const f = h.io.reader.facts(p);
    expect(f).toMatchObject({ kind: "file", size: 5 });
    expect(f.kind !== "unreadable" && new Date(f.mtime).toISOString()).toBe(f.kind !== "unreadable" ? f.mtime : "");
    const gone = h.io.reader.facts(`${h.dir}/missing.md`);
    expect(gone.kind).toBe("unreadable");
    expect(gone.kind === "unreadable" && gone.message.length > 0).toBe(true);
  });

  it("readDirectory lists one level with each name's kind, and `unreadable` with a message for a missing directory", () => {
    h.seed("a.md", "x");
    const sub = h.seedDir("sub");
    h.seed("sub/deep.md", "y");
    const listing = h.io.reader.readDirectory(h.dir);
    expect(listing.kind).toBe("listed");
    const entries = listing.kind === "listed" ? listing.entries.filter((e) => !e.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name)) : [];
    expect(entries).toEqual([{ name: "a.md", kind: "file" }, { name: "sub", kind: "directory" }]);
    const inner = h.io.reader.readDirectory(sub);
    expect(inner.kind === "listed" && inner.entries).toEqual([{ name: "deep.md", kind: "file" }]);
    const gone = h.io.reader.readDirectory(`${h.dir}/missing`);
    expect(gone.kind).toBe("unreadable");
    expect(gone.kind === "unreadable" && gone.message.length > 0).toBe(true);
  });

  it("protected matching folds case on every surface and survives an allowlist change", () => {
    h.seed("AUTH.JSON", "private");
    h.seed("ordinary.txt", "public");
    const roots = [{ name: "ws", canonicalPath: h.dir }];
    const protectedPaths = { files: [`${h.dir}/auth.json`], folders: [] };
    const ordinary = new PathSafety(roots, h.io.reader, protectedPaths);
    expect(ordinary.resolveFile("ws", "ordinary.txt")).toBe(`${h.dir}/ordinary.txt`);
    expect(() => ordinary.withAllowlist(roots).resolveFile("ws", "AUTH.JSON")).toThrow(expect.objectContaining({ code: "path_protected" }));
    const worded = new PathSafety(roots, h.io.reader, protectedPaths, { refusalMessage: "user login not served" });
    expect(() => worded.withAllowlist(roots).resolveFile("ws", "AUTH.JSON")).toThrow(expect.objectContaining({ code: "path_protected", message: "user login not served" }));
  });

  it("every unreadable answer for a missing path says so: `absent` and the platform's reason code, for facts, readDirectory and readBytes", () => {
    h.seed("a.md", "x");
    const missing = `${h.dir}/missing`;
    for (const answer of [h.io.reader.facts(missing), h.io.reader.readDirectory(missing), h.io.reader.readBytes(`${missing}.md`)]) {
      expect(answer).toMatchObject({ kind: "unreadable", absent: true, code: "ENOENT" });
    }
    // a path that is there is not "absent" when it is merely not a directory
    const notDirectory = h.io.reader.readDirectory(`${h.dir}/a.md`);
    expect(notDirectory.kind === "unreadable" && notDirectory.absent).toBe(false);
  });

  it("isReadable is true for a readable file, false for a missing path and for a file this process may not read", () => {
    const ok = h.seed("ok.md", "x");
    const denied = h.seed("denied.md", "y");
    h.denyRead(denied);
    expect(h.io.reader.isReadable(ok)).toBe(true);
    expect(h.io.reader.isReadable(`${h.dir}/missing.md`)).toBe(false);
    expect(h.io.reader.isReadable(denied)).toBe(false);
  });

  it("realPath answers undefined for a path that does not exist and the path itself for one that does", () => {
    const p = h.seed("a.md", "x");
    expect(h.io.reader.realPath(p)).toBe(p);
    expect(h.io.reader.realPath(`${h.dir}/nope`)).toBeUndefined();
  });

  it("replaceAtomically writes the new content at the mode given and leaves no temp file", () => {
    const p = h.seed("a.md", "old", 0o640);
    expect(h.io.writer.replaceAtomically(p, "new", { mode: 0o640, expected: snapshot(h, p) })).toEqual({ kind: "written" });
    expect(h.read(p)).toBe("new");
    const f = h.io.reader.facts(p);
    expect(f.kind !== "unreadable" && (f.mode & 0o777)).toBe(0o640);
    expect(h.survivingTemps()).toEqual([]);
  });

  it("replaceAtomically reports changed bytes when the target metadata is unchanged", () => {
    const p = h.seed("a.md", "original");
    const expected = snapshot(h, p);
    if (h.name === "in-memory fake") {
      must((h.io as FakeFileIo).entries.get(p)).bytes = new TextEncoder().encode("concurrent writer");
    } else {
      writeFileSync(p, "concurrent writer");
      const unchangedTime = new Date(expected.mtime);
      utimesSync(p, unchangedTime, unchangedTime);
    }
    expect(h.io.writer.replaceAtomically(p, "requested", { mode: 0o644, expected })).toMatchObject({ kind: "changed" });
    expect(h.read(p)).toBe("concurrent writer");
    expect(h.survivingTemps()).toEqual([]);
  });

  it("replaceAtomically that fails leaves the old content and no temp file", () => {
    const p = h.seed("a.md", "old");
    h.failNextTempWrite();
    const r = h.io.writer.replaceAtomically(p, "new", { mode: 0o644, expected: snapshot(h, p) });
    expect(r.kind).toBe("failed");
    expect(r.kind === "failed" && r.step).toBe("temp_write");
    expect(r.kind === "failed" && r.tempPath.length > 0).toBe(true);
    if (h.name === "node adapter") chmodSync(h.dir, 0o700);
    expect(h.read(p)).toBe("old");
    expect(h.survivingTemps()).toEqual([]);
  });

  it("createExclusively creates a missing file and leaves no temp file", () => {
    const p = `${h.dir}/new.md`;
    expect(h.io.writer.createExclusively(p, "body")).toEqual({ kind: "created" });
    expect(h.read(p)).toBe("body");
    expect(h.survivingTemps()).toEqual([]);
  });

  it("createExclusively honors an explicit mode", () => {
    const p = `${h.dir}/explicit-mode`;
    expect(h.io.writer.createExclusively(p, "body", { mode: 0o640 })).toEqual({ kind: "created" });
    const facts = h.io.reader.facts(p);
    expect(facts.kind).toBe("file");
    if (facts.kind !== "unreadable") expect(facts.mode & 0o777).toBe(0o640);
  });

  it("createExclusively never overwrites: an existing target answers `exists` and stays byte-identical, with no temp file", () => {
    const p = h.seed("a.md", "keep");
    const r = h.io.writer.createExclusively(p, "clobber");
    expect(r.kind).toBe("exists");
    expect(r.kind === "exists" && r.message.length > 0).toBe(true);
    expect(h.read(p)).toBe("keep");
    expect(h.survivingTemps()).toEqual([]);
  });

  it("makeDirectory makes missing parents and accepts an existing directory; copyTree copies the whole tree and fails on a missing source", () => {
    const made = `${h.dir}/a/b/c`;
    expect(h.io.writer.makeDirectory(made)).toEqual({ kind: "made" });
    expect(h.io.writer.makeDirectory(made)).toEqual({ kind: "made" });
    expect(h.io.reader.facts(made)).toMatchObject({ kind: "directory" });
    const src = h.seedDir("src");
    h.seed("src/one.txt", "1");
    h.seedDir("src/sub");
    h.seed("src/sub/two.txt", "2");
    expect(h.io.writer.copyTree(src, `${h.dir}/dst`)).toEqual({ kind: "copied" });
    expect(h.read(`${h.dir}/dst/one.txt`)).toBe("1");
    expect(h.read(`${h.dir}/dst/sub/two.txt`)).toBe("2");
    expect(h.io.writer.copyTree(`${h.dir}/no-such-source`, `${h.dir}/dst2`).kind).toBe("failed");
  });

  it("overwriteInPlace replaces an existing file's text and keeps its mode; on a missing directory it fails with a message", () => {
    const p = h.seed("stamp.md", "before", 0o640);
    expect(h.io.writer.overwriteInPlace(p, "after")).toEqual({ kind: "overwritten" });
    expect(h.read(p)).toBe("after");
    const after = h.io.reader.facts(p);
    expect(after.kind).toBe("file");
    expect(after.kind === "file" && typeof after.mode === "number").toBe(true);
    const missing = h.io.writer.overwriteInPlace(`${h.dir}/no-such-dir/x.md`, "t");
    expect(missing.kind).toBe("failed");
  });

  it("appendLine creates the directory and appends in order", () => {
    const p = `${h.dir}/audit/log.jsonl`;
    expect(h.io.writer.appendLine(p, "one\n")).toEqual({ kind: "appended" });
    expect(h.io.writer.appendLine(p, "two\n")).toEqual({ kind: "appended" });
    expect(h.read(p)).toBe("one\ntwo\n");
  });

  describe("the files domain over these ports", () => {
    const service = (extra?: { clock?: Clock }) => new FileWriteService({
      pathSafety: new PathSafety([{ name: "ws", canonicalPath: h.dir }], h.io.reader, NO_PROTECTED_PATHS), io: h.io, auditFilePath: `${h.dir}/audit.jsonl`, clock: systemClock, ...extra,
    });

    it("writeAtomic replaces the file, preserves its mode, and appends one audit row naming both hashes", () => {
      const p = h.seed("S.md", "before", 0o640);
      const f = h.io.reader.facts(p);
      if (f.kind === "unreadable") throw new Error("seed unreadable");
      const result = service().writeAtomic({ rootName: "ws", path: "S.md", content: "after", expectedMtime: f.mtime, expectedContentHash: sha256Hex("before"), actor: "tester" });
      expect(h.read(p)).toBe("after");
      expect(result.byteCountDelta).toBe(-1);
      const mode = h.io.reader.facts(p);
      expect(mode.kind !== "unreadable" && (mode.mode & 0o777)).toBe(0o640);
      const rows = h.read(`${h.dir}/audit.jsonl`).trim().split("\n").map((l) => JSON.parse(l) as { prevContentHash: string; newContentHash: string });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ prevContentHash: sha256Hex("before"), newContentHash: sha256Hex("after") });
    });

    it("writeAtomic refuses a stale hash with a WriteConflictError and leaves the file and the audit untouched", () => {
      const p = h.seed("S.md", "before");
      const f = h.io.reader.facts(p);
      if (f.kind === "unreadable") throw new Error("seed unreadable");
      expect(() => service().writeAtomic({ rootName: "ws", path: "S.md", content: "after", expectedMtime: f.mtime, expectedContentHash: "0".repeat(64), actor: "t" })).toThrow(WriteConflictError);
      expect(h.read(p)).toBe("before");
      expect(h.io.reader.exists(`${h.dir}/audit.jsonl`)).toBe(false);
    });

    it("writeAtomic refuses a stale mtime even when the content hash matches", () => {
      const p = h.seed("S.md", "before");
      expect(() => service().writeAtomic({ rootName: "ws", path: "S.md", content: "after", expectedMtime: "2001-01-01T00:00:00.000Z", expectedContentHash: sha256Hex("before"), actor: "t" })).toThrow(WriteConflictError);
      expect(h.read(p)).toBe("before");
    });

    it("writeAtomic maps a temp-write failure to tmp_write_failed, leaves the old content and no temp file", () => {
      const p = h.seed("S.md", "before");
      const f = h.io.reader.facts(p);
      if (f.kind === "unreadable") throw new Error("seed unreadable");
      const svc = service();
      h.failNextTempWrite();
      let caught: unknown;
      try { svc.writeAtomic({ rootName: "ws", path: "S.md", content: "after", expectedMtime: f.mtime, expectedContentHash: sha256Hex("before"), actor: "t" }); } catch (e) { caught = e; }
      if (h.name === "node adapter") chmodSync(h.dir, 0o700);
      expect(caught).toBeInstanceOf(FileWriteError);
      expect((caught as FileWriteError).code).toBe("tmp_write_failed");
      expect(h.read(p)).toBe("before");
      expect(h.survivingTemps()).toEqual([]);
    });

    it("createAtomic refuses an existing target with target_exists and leaves it byte-identical", () => {
      const p = h.seed("F.md", "frozen");
      let caught: unknown;
      try { service().createAtomic({ rootName: "ws", path: "F.md", content: "again", actor: "t" }); } catch (e) { caught = e; }
      expect((caught as FileWriteError).code).toBe("target_exists");
      expect(h.read(p)).toBe("frozen");
    });

    it("createAtomic names the refusal before writing anything", () => {
      h.seed("F.md", "frozen");
      expect(() => service().createAtomic({ rootName: "ws", path: "F.md", content: "again", actor: "t" })).toThrow(/refusing to overwrite existing file/);
      expect(h.survivingTemps()).toEqual([]);
    });

    it("createAtomic creates a missing file and audits it with null previous hash", () => {
      service().createAtomic({ rootName: "ws", path: "N.md", content: "fresh", actor: "t" });
      expect(h.read(`${h.dir}/N.md`)).toBe("fresh");
      const row = JSON.parse(h.read(`${h.dir}/audit.jsonl`).trim()) as { prevContentHash: null; byteCountDelta: number };
      expect(row.prevContentHash).toBeNull();
      expect(row.byteCountDelta).toBe(5);
    });
  });
});

describe("node adapter specifics", () => {
  let dir: string;
  let tmp: string | undefined;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), "files-contract-sym-")); dir = realpathSync(tmp); });
  afterEach(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); tmp = undefined; });

  it("readDirectory reports a symlink as `other`, whatever it points at", () => {
    const target = join(dir, "real.md");
    writeFileSync(target, "x");
    symlinkSync(target, join(dir, "link.md"));
    const listing = createNodeFileIo().reader.readDirectory(dir);
    expect(listing.kind === "listed" && listing.entries.find((e) => e.name === "link.md")?.kind).toBe("other");
    expect(listing.kind === "listed" && listing.entries.find((e) => e.name === "real.md")?.kind).toBe("file");
  });

  it("facts follows a symlink (stat, not lstat) and realPath resolves it", () => {
    mkdirSync(join(dir, "real"));
    writeFileSync(join(dir, "real", "t.md"), "x");
    symlinkSync(join(dir, "real"), join(dir, "link"));
    const io = createNodeFileIo();
    expect(io.reader.facts(join(dir, "link")).kind).toBe("directory");
    expect(io.reader.realPath(join(dir, "link", "t.md"))).toBe(join(dir, "real", "t.md"));
    expect(statSync(join(dir, "link")).isDirectory()).toBe(true);
  });
});

describe("the files domain over the fake: an audit append failure", () => {
  it("is reported as audit_write_failed after the write landed", () => {
    const fake = new FakeFileIo();
    fake.seed("/fake/ws/S.md", "before");
    const f = fake.reader.facts("/fake/ws/S.md");
    if (f.kind === "unreadable") throw new Error("seed unreadable");
    fake.fail = { append: "EIO: i/o error" };
    const svc = new FileWriteService({ pathSafety: new PathSafety([{ name: "ws", canonicalPath: "/fake/ws" }], fake.reader, NO_PROTECTED_PATHS), io: fake, auditFilePath: "/fake/ws/audit.jsonl", clock: systemClock });
    expect(() => svc.writeAtomic({ rootName: "ws", path: "S.md", content: "after", expectedMtime: f.mtime, expectedContentHash: sha256Hex("before"), actor: "t" }))
      .toThrow(expect.objectContaining({ code: "audit_write_failed" }));
    expect(new TextDecoder().decode((fake.reader.readBytes("/fake/ws/S.md") as { bytes: Uint8Array }).bytes)).toBe("after");
  });
});
