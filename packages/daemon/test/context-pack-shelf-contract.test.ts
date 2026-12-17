// workspaces-egy6.1 S3: the context-packs context's shelf port (domain/context-packs/context-pack-ports.ts).
// The library service is driven through an in-memory shelf alone; the node adapter then keeps the same promises on a real directory.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createNodeContextPackShelf } from "../src/adapters/node-context-pack-shelf.js";
import { assembleBundle } from "../src/domain/context-packs/bundle-assembler.js";
import { ContextPackLibraryService } from "../src/domain/context-packs/context-pack-library-service.js";
import type {
  ContextPackShelf, NamespaceSegment, PackEntry, PackFileFacts, PackPlacement, PackPlacementResult, PackPlan, PackSourceRead, RootPlace,
} from "../src/domain/context-packs/context-pack-ports.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";

/** In-memory shelf: absolute path -> content, directories implied by their files and `dirs`. */
class FakeShelf implements ContextPackShelf {
  readonly files: Map<string, string> = new Map();
  readonly dirs: Set<string> = new Set();
  readonly links: Set<string> = new Set();
  failPlaceWith: Error | null = null;
  removed: string[] = [];
  private isDir(p: string): boolean { return this.dirs.has(p) || [...this.files.keys()].some((f) => f.startsWith(`${p}/`)); }
  rootPlace(): RootPlace { return { kind: "one" }; }
  rootExists(rootPath: string): boolean { return this.isDir(rootPath); }
  subdirectoryNames(dir: string): string[] {
    const names: Set<string> = new Set();
    for (const p of [...this.dirs, ...this.files.keys()]) {
      if (!p.startsWith(`${dir}/`)) continue;
      const rest = p.slice(dir.length + 1);
      const head = must(rest.split("/")[0]);
      if (rest.includes("/") || this.dirs.has(p)) names.add(head);
    }
    return [...names].filter((n) => !this.links.has(`${dir}/${n}`));
  }
  hasManifest(dir: string): boolean { return this.files.has(`${dir}/manifest.yaml`); }
  physicalLocation(path: string): string | null { return this.isDir(path) || this.files.has(path) ? path : null; }
  readManifestText(packDir: string): string { return this.readFileText(`${packDir}/manifest.yaml`); }
  readFileText(path: string): string { const t = this.files.get(path); if (t === undefined) throw new Error(`no such file ${path}`); return t; }
  factsOf(path: string): PackFileFacts | null { const t = this.files.get(path); return t === undefined ? null : { sizeBytes: t.length, modifiedMs: 5000 }; }
  removePack(dir: string): void { this.removed.push(dir); for (const k of [...this.files.keys()]) if (k.startsWith(`${dir}/`)) this.files.delete(k); this.dirs.delete(dir); }
  sourceExists(path: string): boolean { return this.files.has(path); }
  entryAt(path: string): PackEntry { return this.links.has(path) ? (this.files.has(path) ? "present" : "link-to-nothing") : this.files.has(path) ? "present" : this.isDir(path) ? "directory" : "absent"; }
  readSource(path: string): PackSourceRead { const t = this.files.get(path); return t === undefined ? { kind: "failed", message: "source is not a regular file" } : { kind: "read", content: Buffer.from(t) }; }
  placementOf(path: string): PackPlacement { return this.isDir(path) || this.files.has(path) || this.links.has(path) ? "taken" : "free"; }
  namespaceSegment(path: string): NamespaceSegment { return this.links.has(path) || this.files.has(path) ? "link-or-other" : this.isDir(path) ? "directory" : "absent"; }
  placePack(dir: string, plan: PackPlan): PackPlacementResult {
    if (this.isDir(dir)) return { kind: "exists" };
    if (this.failPlaceWith) { const error = this.failPlaceWith; this.failPlaceWith = null; return { kind: "failed", error }; }
    this.dirs.add(dir);
    for (const m of plan.members) this.files.set(`${dir}/${m.relativePath}`, m.content.toString());
    this.files.set(`${dir}/manifest.yaml`, plan.manifestText);
    return { kind: "placed" };
  }
}

const MANIFEST = "name: alpha\nversion: 1\ntaxonomy: mission\nfiles:\n  - path: a.md\n    role: source\n";

describe("ContextPackLibraryService on the in-memory shelf", () => {
  const roots = [{ path: "/lib", sourceType: "user_file" as const }];

  it("scans nested packs as leaves, skips the staging prefix, and reads sizes and mtimes through the shelf", () => {
    const shelf = new FakeShelf();
    shelf.files.set("/lib/packs/alpha/manifest.yaml", MANIFEST);
    shelf.files.set("/lib/packs/alpha/a.md", "12345678");
    shelf.files.set("/lib/packs/alpha/inner/manifest.yaml", MANIFEST);
    shelf.files.set("/lib/.tmp-add-x/manifest.yaml", MANIFEST);
    const lib = new ContextPackLibraryService({ roots, shelf, clock: systemClock });
    expect(lib.scan()).toEqual({ count: 1, errors: [] });
    expect(lib.getByRef("packs/alpha")).toMatchObject({ id: "context-pack:packs/alpha", sourcePath: "/lib/packs/alpha", files: [{ path: "a.md", bytes: 8, absolutePath: "/lib/packs/alpha/a.md" }] });
    expect(lib.getByRef("packs/alpha")?.updatedAt).toBe(new Date(5000).toISOString());
  });

  it("composes through placePack (members, manifest), refuses an existing ref, and reports a failed placement as pack_write_failed", () => {
    const shelf = new FakeShelf();
    shelf.files.set("/src/a.md", "A");
    const lib = new ContextPackLibraryService({ roots, shelf, clock: systemClock });
    const made = lib.composeFromFiles({ outRef: "packs/new", sources: [{ path: "/src/a.md", label: "a.md" }] });
    expect(made.entry.sourcePath).toBe("/lib/packs/new");
    expect(shelf.files.get("/lib/packs/new/source-0001.md")).toBe("A");
    expect(() => lib.composeFromFiles({ outRef: "packs/new", sources: [{ path: "/src/a.md", label: "a.md" }] })).toThrow(expect.objectContaining({ code: "pack_exists" }));
    shelf.failPlaceWith = new Error("fixture disk full");
    let failure: unknown;
    try { lib.composeFromFiles({ outRef: "packs/other", sources: [{ path: "/src/a.md", label: "a.md" }] }); } catch (err) { failure = err; }
    expect(failure).toMatchObject({ code: "pack_write_failed" });
    expect((failure as Error).message).toContain("fixture disk full");
    expect(lib.getByRef("packs/other")).toBeNull();
  });

  it("reports a creation race lost at placement (free when asked, taken when placed) as pack_exists, not a write failure", () => {
    const shelf = new FakeShelf();
    shelf.files.set("/src/a.md", "A");
    shelf.placePack = () => ({ kind: "exists" });
    const lib = new ContextPackLibraryService({ roots, shelf, clock: systemClock });
    let failure: unknown;
    try { lib.composeFromFiles({ outRef: "packs/race", sources: [{ path: "/src/a.md", label: "a.md" }] }); } catch (err) { failure = err; }
    expect(failure).toMatchObject({ code: "pack_exists" });
  });

  it("refuses a missing source, an unreadable source and a link in the namespace before placing anything", () => {
    const shelf = new FakeShelf();
    shelf.links.add("/lib/linked");
    const lib = new ContextPackLibraryService({ roots, shelf, clock: systemClock });
    expect(() => lib.composeFromFiles({ outRef: "packs/x", sources: [{ path: "/src/none.md", label: "n.md" }] })).toThrow(expect.objectContaining({ code: "missing_files" }));
    shelf.files.set("/src/a.md", "A");
    expect(() => lib.composeFromFiles({ outRef: "linked/x", sources: [{ path: "/src/a.md", label: "a.md" }] })).toThrow(expect.objectContaining({ code: "unsafe_ref_namespace" }));
    expect(shelf.dirs.size).toBe(0);
  });

  it("removes a user pack through removePack and refuses a builtin one", () => {
    const shelf = new FakeShelf();
    shelf.files.set("/lib/packs/alpha/manifest.yaml", MANIFEST);
    shelf.files.set("/b/packs/beta/manifest.yaml", MANIFEST);
    const lib = new ContextPackLibraryService({ roots: [{ path: "/b", sourceType: "builtin" }, ...roots], shelf, clock: systemClock });
    lib.scan();
    expect(lib.removeByRef("packs/alpha")).toMatchObject({ removed: true, removedPath: "/lib/packs/alpha" });
    expect(shelf.removed).toEqual(["/lib/packs/alpha"]);
    expect(() => lib.removeByRef("packs/beta")).toThrow(expect.objectContaining({ code: "pack_not_removable" }));
  });

  it("assembleBundle reads only through the reader it is given", () => {
    const shelf = new FakeShelf();
    shelf.files.set("/lib/packs/alpha/manifest.yaml", MANIFEST);
    shelf.files.set("/lib/packs/alpha/a.md", "BODY");
    const lib = new ContextPackLibraryService({ roots, shelf, clock: systemClock });
    lib.scan();
    const bundle = assembleBundle({ packEntry: must(lib.getByRef("packs/alpha")), readFile: (p) => shelf.readFileText(p) });
    expect(bundle.text).toContain("BODY");
  });
});

describe("the node shelf keeps the port's promises", () => {
  const root = mkdtempSync(join(tmpdir(), "s3-context-pack-shelf-"));
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });
  const shelf = createNodeContextPackShelf();

  it("lists real directories only (a symlinked one is not), and none for an unlistable path", () => {
    mkdirSync(join(root, "lib", "real"), { recursive: true });
    mkdirSync(join(root, "elsewhere"), { recursive: true });
    symlinkSync(join(root, "elsewhere"), join(root, "lib", "link"));
    writeFileSync(join(root, "lib", "file.txt"), "x");
    expect(shelf.subdirectoryNames(join(root, "lib"))).toEqual(["real"]);
    expect(shelf.subdirectoryNames(join(root, "absent"))).toEqual([]);
    expect(shelf.rootExists(join(root, "lib"))).toBe(true);
    expect(shelf.physicalLocation(join(root, "lib", "link"))).toBe(join(root, "elsewhere"));
    expect(shelf.physicalLocation(join(root, "absent"))).toBeNull();
  });

  it("says whether a root names one folder: two for link/.., unknowable past a dangling link (workspaces-ijg2)", () => {
    mkdirSync(join(root, "place", "actual", "nested"), { recursive: true });
    mkdirSync(join(root, "place", "links"), { recursive: true });
    symlinkSync(join(root, "place", "actual", "nested"), join(root, "place", "links", "jump"));
    symlinkSync(join(root, "place", "gone"), join(root, "place", "dangling"));
    const two = shelf.rootPlace(join(root, "place", "links") + "/jump/..");
    expect(two.kind).toBe("two");
    if (two.kind === "two") {
      expect(two.lexical.endsWith(join("place", "links"))).toBe(true);
      expect(two.osResolved.endsWith(join("place", "actual"))).toBe(true);
    }
    expect(shelf.rootPlace(join(root, "place", "links", "jump")).kind).toBe("one");
    expect(shelf.rootPlace(join(root, "place", "not-yet"))).toEqual({ kind: "one" });
    expect(shelf.rootPlace(join(root, "place", "dangling", "packs")).kind).toBe("unknowable");
  });

  it("places members first and the manifest last, answers exists without touching the other creator, and cleans its own partial directory", () => {
    const dir = join(root, "lib", "packs", "one");
    const plan = { members: [{ relativePath: "s.md", content: Buffer.from("S") }], manifestText: "m\n" };
    expect(shelf.placePack(dir, plan)).toEqual({ kind: "placed" });
    expect(readdirSync(dir).sort()).toEqual(["manifest.yaml", "s.md"]);
    writeFileSync(join(dir, "foreign"), "theirs");
    expect(shelf.placePack(dir, plan)).toEqual({ kind: "exists" });
    expect(readFileSync(join(dir, "foreign"), "utf-8")).toBe("theirs");
    const writes: string[] = [];
    const failing = createNodeContextPackShelf({ writeFile: (path, data) => { writes.push(path); if (writes.length === 2) throw new Error("fixture write failure"); writeFileSync(path, data); } });
    const bad = join(root, "lib", "packs", "two");
    const result = failing.placePack(bad, { members: [{ relativePath: "a", content: Buffer.from("a") }], manifestText: "m" });
    expect(result).toMatchObject({ kind: "failed" });
    expect(readdirSync(join(root, "lib", "packs"))).toEqual(["one"]);
  });

  it("publishes members in order and the manifest strictly last", () => {
    const order: string[] = [];
    const recording = createNodeContextPackShelf({ writeFile: (path, data) => { order.push(path.slice(root.length + 1)); writeFileSync(path, data); } });
    recording.placePack(join(root, "lib", "packs", "ordered"), { members: [{ relativePath: "m1", content: Buffer.from("1") }, { relativePath: "m2", content: Buffer.from("2") }], manifestText: "m" });
    expect(order).toEqual(["lib/packs/ordered/m1", "lib/packs/ordered/m2", "lib/packs/ordered/manifest.yaml"]);
  });

  it("answers placement and namespace facts, links included", () => {
    expect(shelf.placementOf(join(root, "lib", "real"))).toBe("taken");
    expect(shelf.placementOf(join(root, "lib", "link"))).toBe("taken");
    expect(shelf.placementOf(join(root, "lib", "nope"))).toBe("free");
    expect(shelf.placementOf(join(root, "lib", "file.txt", "below"))).toBe("free");
    expect(shelf.namespaceSegment(join(root, "lib", "real"))).toBe("directory");
    expect(shelf.namespaceSegment(join(root, "lib", "link"))).toBe("link-or-other");
    expect(shelf.namespaceSegment(join(root, "lib", "file.txt"))).toBe("link-or-other");
    expect(shelf.namespaceSegment(join(root, "lib", "nope"))).toBe("absent");
  });

  it("reads sources and facts: a regular file reads, a directory fails with the port's wording, a missing path has no facts", () => {
    const f = join(root, "lib", "file.txt");
    expect(shelf.readSource(f)).toEqual({ kind: "read", content: Buffer.from("x") });
    expect(shelf.readSource(join(root, "lib", "real"))).toEqual({ kind: "failed", message: "source is not a regular file" });
    expect(shelf.factsOf(f)).toMatchObject({ sizeBytes: 1 });
    expect(shelf.factsOf(join(root, "none"))).toBeNull();
    expect(shelf.sourceExists(f)).toBe(true);
    expect(shelf.hasManifest(join(root, "lib", "packs", "one"))).toBe(true);
    expect(shelf.readManifestText(join(root, "lib", "packs", "one"))).toBe("m\n");
    expect(() => shelf.readFileText(join(root, "none"))).toThrow();
  });

  it("removePack deletes the directory and tolerates an absent one", () => {
    const dir = join(root, "lib", "packs", "one");
    shelf.removePack(dir);
    shelf.removePack(dir);
    expect(shelf.sourceExists(dir)).toBe(false);
  });
});
