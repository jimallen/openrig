import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { FileIo } from "../src/domain/files/files-ports.js";
import { createNodeFileIo, NodeFileWriter } from "../src/adapters/node-file-io.js";
import { FileWriteService, WriteConflictError, sha256Hex } from "../src/domain/files/file-write-service.js";
import { PathSafety, NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";
import { systemClock } from "../src/adapters/system-clock.js";

describe("file writes do not act on state that changed after path validation", () => {
  let tempRoot: string | undefined;
  afterEach(() => {
    if (tempRoot !== undefined) rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  });

  it("refuses to replace a file changed after conflict detection", () => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "file-write-conflict-race-")));
    const target = join(tempRoot, "target.md");
    writeFileSync(target, "original");
    const realIo = createNodeFileIo();
    const baseline = realIo.reader.snapshot(target);
    if (baseline.kind === "unreadable") throw new Error("test target is unreadable");
    let raced = false;
    const io: FileIo = {
      reader: realIo.reader,
      writer: {
        replaceAtomically(path, content, options) {
          if (!raced) {
            raced = true;
            writeFileSync(target, "concurrent writer");
            const unchangedTime = new Date(baseline.snapshot.mtime);
            utimesSync(target, unchangedTime, unchangedTime);
          }
          return realIo.writer.replaceAtomically(path, content, options);
        },
        createExclusively: (path, content, options) => realIo.writer.createExclusively(path, content, options),
        overwriteInPlace: (path, content) => realIo.writer.overwriteInPlace(path, content),
        makeDirectory: (path) => realIo.writer.makeDirectory(path),
        copyTree: (source, target) => realIo.writer.copyTree(source, target),
        appendLine: (path, line) => realIo.writer.appendLine(path, line),
      },
    };
    const service = new FileWriteService({
      pathSafety: new PathSafety([{ name: "workspace", canonicalPath: tempRoot }], io.reader, NO_PROTECTED_PATHS),
      io,
      auditFilePath: join(tempRoot, "audit.jsonl"),
      clock: systemClock,
    });
    const facts = baseline.snapshot;

    expect(() => service.writeAtomic({
      rootName: "workspace",
      path: "target.md",
      content: "requested write",
      expectedMtime: facts.mtime,
      expectedContentHash: sha256Hex("original"),
      actor: "test",
    })).toThrow(WriteConflictError);
    expect(readFileSync(target, "utf8")).toBe("concurrent writer");
    expect(existsSync(join(tempRoot, "audit.jsonl"))).toBe(false);
  });

  it("refuses a replacement inode even when the checked bytes and mtime are unchanged", () => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "file-write-identity-race-")));
    const target = join(tempRoot, "target.md");
    const replacement = join(tempRoot, "replacement.md");
    const io = createNodeFileIo();
    writeFileSync(target, "same bytes");
    const expected = io.reader.snapshot(target);
    if (expected.kind === "unreadable") throw new Error("test target is unreadable");
    writeFileSync(replacement, "same bytes");
    const originalTime = new Date(expected.snapshot.mtime);
    utimesSync(replacement, originalTime, originalTime);
    renameSync(replacement, target);
    const current = io.reader.snapshot(target);
    if (current.kind === "unreadable") throw new Error("replacement target is unreadable");

    expect(current.snapshot.mtime).toBe(expected.snapshot.mtime);
    expect(Buffer.from(current.snapshot.content)).toEqual(Buffer.from(expected.snapshot.content));
    expect(current.snapshot.identity).not.toEqual(expected.snapshot.identity);
    expect(io.writer.replaceAtomically(target, "requested write", { mode: 0o644, expected: expected.snapshot })).toMatchObject({ kind: "changed" });
    expect(readFileSync(target, "utf8")).toBe("same bytes");
  });

  it("rejects a snapshot from another device even when its inode and bytes match", () => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "file-write-device-identity-")));
    const target = join(tempRoot, "target.md");
    const io = createNodeFileIo();
    writeFileSync(target, "same bytes");
    const actual = io.reader.snapshot(target);
    if (actual.kind === "unreadable") throw new Error("test target is unreadable");
    const expected = {
      ...actual.snapshot,
      identity: { ...actual.snapshot.identity, device: `${actual.snapshot.identity.device}:different` },
    };

    expect(io.writer.replaceAtomically(target, "requested write", { mode: 0o644, expected })).toMatchObject({ kind: "changed" });
    expect(readFileSync(target, "utf8")).toBe("same bytes");
  });

  it("rejects a content change even when target identity and mtime are unchanged", () => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "file-write-content-race-")));
    const target = join(tempRoot, "target.md");
    const io = createNodeFileIo();
    writeFileSync(target, "original bytes");
    const expected = io.reader.snapshot(target);
    if (expected.kind === "unreadable") throw new Error("test target is unreadable");
    writeFileSync(target, "concurrent bytes");
    const unchangedTime = new Date(expected.snapshot.mtime);
    utimesSync(target, unchangedTime, unchangedTime);
    const current = io.reader.snapshot(target);
    if (current.kind === "unreadable") throw new Error("concurrent target is unreadable");

    expect(current.snapshot.identity).toEqual(expected.snapshot.identity);
    expect(current.snapshot.mtime).toBe(expected.snapshot.mtime);
    expect(Buffer.from(current.snapshot.content)).not.toEqual(Buffer.from(expected.snapshot.content));
    expect(io.writer.replaceAtomically(target, "requested write", { mode: 0o644, expected: expected.snapshot })).toMatchObject({ kind: "changed" });
    expect(readFileSync(target, "utf8")).toBe("concurrent bytes");
  });

  it("rejects an mtime-only change to the same file", () => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "file-write-mtime-race-")));
    const target = join(tempRoot, "target.md");
    const io = createNodeFileIo();
    writeFileSync(target, "same bytes");
    const expected = io.reader.snapshot(target);
    if (expected.kind === "unreadable") throw new Error("test target is unreadable");
    const changedTime = new Date(new Date(expected.snapshot.mtime).getTime() + 2_000);
    utimesSync(target, changedTime, changedTime);
    const current = io.reader.snapshot(target);
    if (current.kind === "unreadable") throw new Error("retimed target is unreadable");

    expect(current.snapshot.identity).toEqual(expected.snapshot.identity);
    expect(current.snapshot.content).toEqual(expected.snapshot.content);
    expect(current.snapshot.mtime).not.toBe(expected.snapshot.mtime);
    expect(io.writer.replaceAtomically(target, "requested write", { mode: 0o644, expected: expected.snapshot })).toMatchObject({ kind: "changed" });
    expect(readFileSync(target, "utf8")).toBe("same bytes");
  });

  it("rejects a mode-only change to the same file", () => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "file-write-mode-race-")));
    const target = join(tempRoot, "target.md");
    const io = createNodeFileIo();
    writeFileSync(target, "same bytes");
    chmodSync(target, 0o644);
    const expected = io.reader.snapshot(target);
    if (expected.kind === "unreadable") throw new Error("test target is unreadable");
    chmodSync(target, 0o600);
    const current = io.reader.snapshot(target);
    if (current.kind === "unreadable") throw new Error("mode-changed target is unreadable");

    expect(current.snapshot.identity).toEqual(expected.snapshot.identity);
    expect(current.snapshot.mtime).toBe(expected.snapshot.mtime);
    expect(current.snapshot.content).toEqual(expected.snapshot.content);
    expect(current.snapshot.mode & 0o777).not.toBe(expected.snapshot.mode & 0o777);
    expect(io.writer.replaceAtomically(target, "requested write", { mode: 0o644, expected: expected.snapshot })).toMatchObject({ kind: "changed" });
    expect(readFileSync(target, "utf8")).toBe("same bytes");
  });

  it("does not overwrite an unrelated file planted at the temporary-file name", () => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "file-write-temp-collision-")));
    const target = join(tempRoot, "target.md");
    const planted = join(tempRoot, ".openrig-write-test-target.md");
    const io = createNodeFileIo();
    writeFileSync(target, "original target");
    const expected = io.reader.snapshot(target);
    if (expected.kind === "unreadable") throw new Error("test target is unreadable");
    writeFileSync(planted, "unrelated bytes");

    const writer = new NodeFileWriter(() => planted);
    expect(writer.replaceAtomically(target, "must not overwrite the temp name", { mode: 0o600, expected: expected.snapshot }).kind).toBe("failed");
    expect(readFileSync(planted, "utf8")).toBe("unrelated bytes");
    expect(readFileSync(target, "utf8")).toBe("original target");
  });

  it("exclusive create does not overwrite an unrelated file at its temporary-file name", () => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "file-create-temp-collision-")));
    const target = join(tempRoot, "created.md");
    const planted = join(tempRoot, ".openrig-write-test-created.md");
    writeFileSync(planted, "unrelated bytes");

    const writer = new NodeFileWriter(() => planted);
    expect(writer.createExclusively(target, "requested content").kind).toBe("failed");
    expect(readFileSync(planted, "utf8")).toBe("unrelated bytes");
    expect(existsSync(target)).toBe(false);
  });

  it("does not follow a link planted at the temporary-file name", () => {
    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "file-write-temp-link-")));
    const target = join(tempRoot, "target.md");
    const victim = join(tempRoot, "outside-sentinel.md");
    const realIo = createNodeFileIo();
    writeFileSync(target, "original target");
    const expected = realIo.reader.snapshot(target);
    if (expected.kind === "unreadable") throw new Error("test target is unreadable");
    const tempPath = join(tempRoot, `.openrig-write-test-${basename(target)}`);
    writeFileSync(victim, "keep outside bytes");
    symlinkSync(victim, tempPath);

    const writer = new NodeFileWriter(() => tempPath);
    const result = writer.replaceAtomically(target, "must not reach the link", { mode: 0o600, expected: expected.snapshot });
    expect(result.kind).toBe("failed");
    expect(readFileSync(victim, "utf8")).toBe("keep outside bytes");
    expect(readFileSync(target, "utf8")).toBe("original target");
    expect(readFileSync(tempPath, "utf8")).toBe("keep outside bytes");
  });
});
