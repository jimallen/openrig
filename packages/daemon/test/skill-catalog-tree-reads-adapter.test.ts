// workspaces-je62: the node adapter of the catalog's CatalogTreeReads port, and the projection's file port over the real disk, answer as
// node:fs does: over real temporary folders. The domain's tests of what the answers mean run on an in-memory tree (skill-catalog-tree-reads).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "openrig-je62-")));
  roots.push(root);
  return root;
}

describe("the tree reads answer as node:fs does (workspaces-je62)", () => {
  const tree = NODE_CATALOG_TREE_READS;

  it("realpath resolves a link to the folder it names; a missing path throws", () => {
    const root = scratch();
    mkdirSync(join(root, "d"));
    symlinkSync(join(root, "d"), join(root, "l"));
    expect(tree.realpath(join(root, "l"))).toBe(join(root, "d"));
    expect(() => tree.realpath(join(root, "absent"))).toThrow();
  });

  it("hasEntry sees an entry of any kind, a dangling link included, and is false for a missing name", () => {
    const root = scratch();
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "d", "f"), "text\n");
    symlinkSync(join(root, "nowhere"), join(root, "dangling"));
    expect([tree.hasEntry(join(root, "dangling")), tree.hasEntry(join(root, "d", "f")), tree.hasEntry(join(root, "absent"))]).toEqual([true, true, false]);
  });

  it("pathExists follows a link: a dangling link and a missing name are false, a link to a folder is true", () => {
    const root = scratch();
    mkdirSync(join(root, "d"));
    symlinkSync(join(root, "d"), join(root, "good"));
    symlinkSync(join(root, "nowhere"), join(root, "dangling"));
    expect([tree.pathExists(join(root, "d")), tree.pathExists(join(root, "good")), tree.pathExists(join(root, "dangling")), tree.pathExists(join(root, "absent"))])
      .toEqual([true, true, false, false]);
  });

  it("lstat never follows a link: a link is a link, a folder a folder, a file a file with its mode; a missing name throws ENOENT", () => {
    const root = scratch();
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "f"), "x", { mode: 0o600 });
    symlinkSync(join(root, "d"), join(root, "l"));
    const kinds = (name: string) => { const s = tree.lstat(join(root, name)); return [s.isSymbolicLink(), s.isDirectory(), s.isFile()]; };
    expect([kinds("l"), kinds("d"), kinds("f")]).toEqual([[true, false, false], [false, true, false], [false, false, true]]);
    expect(tree.lstat(join(root, "f")).mode & 0o777).toBe(statSync(join(root, "f")).mode & 0o777);
    let code: unknown;
    try { tree.lstat(join(root, "absent")); } catch (err) { code = (err as NodeJS.ErrnoException).code; }
    expect(code).toBe("ENOENT");
  });

  it("readEntries lists names with their types (a link is not a folder); a file or a missing path throws", () => {
    const root = scratch();
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "f"), "x");
    symlinkSync(join(root, "d"), join(root, "l"));
    const listed = tree.readEntries(root).map((e) => [e.name, e.isDirectory()]).sort(([a], [b]) => String(a).localeCompare(String(b)));
    expect(listed).toEqual([["d", true], ["f", false], ["l", false]]);
    expect(() => tree.readEntries(join(root, "f"))).toThrow();
    expect(() => tree.readEntries(join(root, "absent"))).toThrow();
  });

  it("readText decodes UTF-8 and readBytes returns the bytes; a folder or a missing file throws", () => {
    const root = scratch();
    writeFileSync(join(root, "f"), "héllo\n");
    expect(tree.readText(join(root, "f"))).toBe("héllo\n");
    expect(Array.from(tree.readBytes(join(root, "f")))).toEqual(Array.from(Buffer.from("héllo\n")));
    expect(() => tree.readText(root)).toThrow();
    expect(() => tree.readBytes(join(root, "absent"))).toThrow();
  });
});

describe("the projection's file port: the folder operations the reconcile used to do itself (workspaces-je62)", () => {
  const ops = NODE_PROJECTION_FILE_OPS;

  it("makeDirectories makes the folder and its missing parents, and is not an error when it is there", () => {
    const root = scratch();
    ops.makeDirectories(join(root, "a", "b", "c"));
    ops.makeDirectories(join(root, "a", "b", "c"));
    expect(statSync(join(root, "a", "b", "c")).isDirectory()).toBe(true);
  });

  it("makeTemporaryDirectory makes a new private folder named by its prefix, a different one each time", () => {
    const root = scratch();
    const first = ops.makeTemporaryDirectory(join(root, ".stage-"));
    const second = ops.makeTemporaryDirectory(join(root, ".stage-"));
    expect([first.startsWith(join(root, ".stage-")), first !== second, statSync(first).isDirectory(), statSync(first).mode & 0o077]).toEqual([true, true, true, 0]);
  });

  it("removeTree removes a folder with everything in it and a plain file, and a missing name is not an error; a link is removed, not followed", () => {
    const root = scratch();
    mkdirSync(join(root, "gone", "inner"), { recursive: true });
    writeFileSync(join(root, "gone", "inner", "f"), "x");
    writeFileSync(join(root, "file"), "x");
    mkdirSync(join(root, "keep"));
    writeFileSync(join(root, "keep", "precious"), "x");
    symlinkSync(join(root, "keep"), join(root, "link"));
    for (const name of ["gone", "file", "link", "absent"]) ops.removeTree(join(root, name));
    expect(readdirSync(root).sort()).toEqual(["keep"]);
    expect(existsSync(join(root, "keep", "precious"))).toBe(true);
  });
});
