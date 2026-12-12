// workspaces-ca02.3: the node edge maps the platform's error codes into the domain's words, so the domain never compares one.
// Only a node error whose code is listed as absent is absent; every other code, an unknown one, none at all, or a thrown
// non-Error is a refusal (the domain then refuses, as it always did for those).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { presentOrNull, readResultOf, unreadable } from "../src/adapters/node-file-io.js";
import { nodeBootstrapSpecFile } from "../src/adapters/node-bootstrap-spec-file.js";
import { nodeConnectionAuditLog } from "../src/adapters/node-connection-audit-log.js";
import { nodeCurrentWorkFiles } from "../src/adapters/node-current-work-files.js";
import { nodeHealthEvidenceFiles } from "../src/adapters/node-health-files.js";
import { createNodePermissionDriftFs } from "../src/adapters/node-permission-drift-fs.js";
import { nodeClaudeUsageFiles, nodeCodexAuthFiles } from "../src/adapters/node-provider-files.js";
import { nodePathJudgeIo } from "../src/adapters/node-path-judge-io.js";
import { nodeStateFs } from "../src/adapters/node-slack-state-files.js";
import { nodeSimulatorClaimFiles } from "../src/adapters/sqlite-simulator-lifecycle-composition.js";
import { NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";

const coded = (code: string): Error => Object.assign(new Error(`failed ${code}`), { code });
const throws = (thrown: unknown) => (): never => { throw thrown; };

describe("the node edge answers a read in the domain's words", () => {
  it.each([
    ["ENOENT", coded("ENOENT"), ["ENOENT"], { absent: true, code: "ENOENT" }],
    ["ENOTDIR, not listed", coded("ENOTDIR"), ["ENOENT"], { absent: false, code: "ENOTDIR" }],
    ["ENOTDIR, listed", coded("ENOTDIR"), ["ENOENT", "ENOTDIR"], { absent: true, code: "ENOTDIR" }],
    ["EACCES", coded("EACCES"), ["ENOENT"], { absent: false, code: "EACCES" }],
    ["an unknown code", coded("EWHATEVER"), ["ENOENT"], { absent: false, code: "EWHATEVER" }],
  ] as const)("%s", (_name, err, absentCodes, expected) => {
    expect(unreadable(err, absentCodes)).toEqual({ kind: "unreadable", message: err.message, ...expected });
    expect(readResultOf(throws(err), absentCodes)).toEqual({ kind: "unreadable", message: err.message, ...expected });
    if (expected.absent) expect(presentOrNull(throws(err), absentCodes)).toBeNull();
    else expect(() => presentOrNull(throws(err), absentCodes)).toThrow(err);
  });
  it("an error with no code is a refusal with no code", () => {
    const err = new Error("no code");
    expect(readResultOf(throws(err))).toEqual({ kind: "unreadable", message: "no code", absent: false });
    expect(() => presentOrNull(throws(err))).toThrow(err);
  });
  it("a thrown non-Error is a refusal, even one carrying an absent code", () => {
    const thrown = { code: "ENOENT" };
    expect(readResultOf(throws(thrown))).toMatchObject({ kind: "unreadable", absent: false });
    expect(readResultOf(throws(thrown))).not.toHaveProperty("code");
    expect(() => presentOrNull(throws(thrown))).toThrow();
  });
  it("a read that succeeds is answered as read", () => {
    expect(readResultOf(() => 7)).toEqual({ kind: "read", value: 7 });
    expect(presentOrNull(() => 7)).toBe(7);
  });
});

describe("each node adapter maps a real present file, an absent path and another failure", () => {
  let root = "";
  let file = "";
  let dir = "";
  let missing = "";
  let underFile = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ca023-"));
    file = join(root, "present.txt");
    writeFileSync(file, "hello\n");
    dir = join(root, "folder");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.txt"), "a");
    missing = join(root, "missing");
    underFile = join(file, "child");
  });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  it("permission drift settings, claude usage, codex registry and bootstrap spec read a file", () => {
    const drift = createNodePermissionDriftFs({ env: {} });
    const reads = [
      (p: string) => drift.readFile(p),
      (p: string) => nodeClaudeUsageFiles.readResult(p),
      (p: string) => nodeCodexAuthFiles.readSeatRegistry(p),
      (p: string) => nodeBootstrapSpecFile.read(p),
    ];
    for (const read of reads) {
      expect(read(file)).toEqual({ kind: "read", value: "hello\n" });
      expect(read(missing)).toMatchObject({ kind: "unreadable", absent: true, code: "ENOENT" });
      expect(read(dir)).toMatchObject({ kind: "unreadable", absent: false, code: "EISDIR" });
      expect(read(underFile)).toMatchObject({ kind: "unreadable", absent: false, code: "ENOTDIR" });
    }
  });
  it("codex profiles and simulator claims list a folder; simulator stats and reads a file", () => {
    for (const list of [(p: string) => nodeCodexAuthFiles.listProfileNames(p), (p: string) => nodeSimulatorClaimFiles.readdir(p)]) {
      expect(list(dir)).toEqual({ kind: "read", value: ["a.txt"] });
      expect(list(missing)).toMatchObject({ kind: "unreadable", absent: true });
      expect(list(file)).toMatchObject({ kind: "unreadable", absent: false, code: "ENOTDIR" });
    }
    expect(nodeSimulatorClaimFiles.statFile(file)).toEqual({ kind: "read", value: { isFile: true, size: 6 } });
    expect(nodeSimulatorClaimFiles.statFile(missing)).toMatchObject({ kind: "unreadable", absent: true });
    expect(nodeSimulatorClaimFiles.statFile(underFile)).toMatchObject({ kind: "unreadable", absent: false, code: "ENOTDIR" });
    expect(nodeSimulatorClaimFiles.readText(file)).toEqual({ kind: "read", value: "hello\n" });
    expect(nodeSimulatorClaimFiles.readText(dir)).toMatchObject({ kind: "unreadable", absent: false, code: "EISDIR" });
  });
  it("the path judge resolves a real path, an absent one, and one under a file", () => {
    const io = nodePathJudgeIo(null);
    expect(io.resolve(dir)).toMatchObject({ kind: "read" });
    expect(io.resolve(missing)).toMatchObject({ kind: "unreadable", absent: true, code: "ENOENT" });
    expect(io.resolve(underFile)).toMatchObject({ kind: "unreadable", absent: false, code: "ENOTDIR" });
  });
  it("the slack store, audit log and health proof folder answer null only when nothing is there", () => {
    expect(nodeStateFs.readFileIfPresent(file)).toBe("hello\n");
    expect(nodeStateFs.readFileIfPresent(missing)).toBeNull();
    expect(() => nodeStateFs.readFileIfPresent(dir)).toThrow(/EISDIR/);
    expect(nodeConnectionAuditLog.open(missing)).toBeNull();
    expect(() => nodeConnectionAuditLog.open(underFile)).toThrow(/ENOTDIR/);
    const reader = nodeConnectionAuditLog.open(file);
    expect(reader?.tail(1024)).toEqual({ text: "hello\n", truncated: false });
    reader?.close();
    const health = nodeHealthEvidenceFiles(NO_PROTECTED_PATHS);
    expect(health.proofEntries(dir)).toEqual([{ name: "a.txt", isFile: true }]);
    expect(health.proofEntries(missing)).toBeNull();
    expect(() => health.proofEntries(file)).toThrow(/ENOTDIR/);
  });
  it("a role file is a file, something else, or absent — and a path under a file is absent", () => {
    expect(nodeCurrentWorkFiles.fileAt(file)).toBe("file");
    expect(nodeCurrentWorkFiles.fileAt(dir)).toBe("not_file");
    expect(nodeCurrentWorkFiles.fileAt(missing)).toBe("absent");
    expect(nodeCurrentWorkFiles.fileAt(underFile)).toBe("absent");
  });
});
