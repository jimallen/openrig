import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { FilePathSafetyError, PathSafety } from "../src/domain/files/path-safety.js";
import { instanceCredentialPaths } from "../src/domain/instance-credential-paths.js";

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pwp3-paths-"));
  scratch.push(root);
  mkdirSync(join(root, "actual", "nested"), { recursive: true });
  mkdirSync(join(root, "links"));
  mkdirSync(join(root, "home"));
  symlinkSync(join(root, "actual", "nested"), join(root, "links", "jump"));
  return { root, pathViaLink: `${root}/links/jump/..`, actual: join(root, "actual") };
}

function refusal(fn: () => unknown): string {
  try { fn(); return "allowed"; } catch (error) { return error instanceof FilePathSafetyError ? error.code : `unexpected: ${String(error)}`; }
}

describe("OS path resolution through a symlink and dot-dot", () => {
  it("the node reader resolves link/.. as the OS does, not as lexical path normalization", () => {
    const f = fixture();
    writeFileSync(join(f.actual, "secret"), "physical");
    writeFileSync(join(f.root, "links", "secret"), "lexical decoy");
    const reader = createNodeFileIo().reader;
    expect(reader.realPath(`${f.pathViaLink}/secret`)).toBe(realpathSync.native(join(f.actual, "secret")));
    expect(reader.realPath(`${f.pathViaLink}/absent`)).toBeUndefined();
  });

  it("protects the real configured database and still serves a non-protected file", () => {
    const f = fixture();
    writeFileSync(join(f.actual, "instance.sqlite"), "private-db");
    writeFileSync(join(f.root, "links", "instance.sqlite"), "decoy-db");
    writeFileSync(join(f.root, "plain.md"), "plain");
    const io = createNodeFileIo();
    const safety = PathSafety.fromRaw(`all:${f.root}`, io.reader, instanceCredentialPaths(join(f.root, "home"), { dbPath: `${f.pathViaLink}/instance.sqlite`, transcriptsRoots: [] }));
    expect(refusal(() => safety.resolveFile("all", "actual/instance.sqlite"))).toBe("path_protected");
    expect(safety.resolveFile("all", "plain.md")).toBe(realpathSync(join(f.root, "plain.md")));
  });

  it("protects the real configured pane transcripts folder through link/..", () => {
    const f = fixture();
    mkdirSync(join(f.actual, "panes"));
    mkdirSync(join(f.root, "links", "panes"));
    writeFileSync(join(f.actual, "panes", "seat.log"), "private transcript");
    const io = createNodeFileIo();
    const safety = PathSafety.fromRaw(`all:${f.root}`, io.reader, instanceCredentialPaths(join(f.root, "home"), { dbPath: null, transcriptsRoots: [`${f.pathViaLink}/panes`] }));
    expect(refusal(() => safety.resolveFile("all", "actual/panes/seat.log"))).toBe("path_protected");
  });
});
