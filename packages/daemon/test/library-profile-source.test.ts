// workspaces-egy6.1 S3b (verify-qa N1 and N2, build-arch ruling 2026-11-28): a library atom's bytes, provenance and failure
// classification come from the context-pack shelf that holds the pack, and project, seat and mission atoms never reach that shelf.
// The virtual shelf below answers for paths that do not exist on this host, so any answer that reached the disk instead would differ.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createLibraryProfileSource } from "../src/adapters/library-profile-source.js";
import { createNodeContextPackShelf } from "../src/adapters/node-context-pack-shelf.js";
import { createNodeProfileSourceShelf } from "../src/adapters/node-profile-source-shelf.js";
import type { ContextPackShelf, PackEntry } from "../src/domain/context-packs/context-pack-ports.js";
import type { ProfileSourceShelf } from "../src/domain/context-packs/profile-source-ports.js";
import {
  makeProfileReadFile, SourceAbsentError, SourceResolutionError, type SourceReadRecord,
} from "../src/domain/context-packs/profile-source-resolver.js";

const PACK = "/virtual-s3b/library/alpha";

/** A context-pack shelf that holds only what the test gives it; every method the adapter must not use throws. */
function virtualShelf(opts: {
  files?: Record<string, string>;
  entries?: Record<string, PackEntry>;
  locations?: Record<string, string>;
  /** Modification times by the path the shelf is asked about. */
  modifiedMs?: Record<string, number>;
}): ContextPackShelf {
  const files = opts.files ?? {};
  const unused = (name: string) => () => { throw new Error(`library adapter called ContextPackShelf.${name}`); };
  return {
    rootExists: unused("rootExists"),
    rootPlace: unused("rootPlace"),
    subdirectoryNames: unused("subdirectoryNames"),
    hasManifest: unused("hasManifest"),
    physicalLocation: (path) => {
      if (opts.locations && path in opts.locations) return opts.locations[path] ?? null;
      if (path in files) return path;
      if (Object.keys(files).some((filePath) => filePath.startsWith(`${path}/`))) return path;
      return null;
    },
    readManifestText: unused("readManifestText"),
    readFileText: (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`shelf holds nothing readable at ${path}`);
      return text;
    },
    factsOf: (path) => (opts.modifiedMs?.[path] !== undefined ? { sizeBytes: 1, modifiedMs: opts.modifiedMs[path] } : null),
    removePack: unused("removePack"),
    sourceExists: unused("sourceExists"),
    entryAt: (path) => opts.entries?.[path] ?? "absent",
    readSource: unused("readSource"),
    placementOf: unused("placementOf"),
    namespaceSegment: unused("namespaceSegment"),
    placePack: unused("placePack"),
  };
}

/** A source any call on which is a routing defect. */
function refusing(label: string): ProfileSourceShelf {
  return {
    read: (path) => { throw new Error(`${label} source read for ${path}`); },
    realLocation: (path) => { throw new Error(`${label} source realLocation for ${path}`); },
    modifiedAt: (path) => { throw new Error(`${label} source modifiedAt for ${path}`); },
  };
}

function libraryRead(shelf: ContextPackShelf, onRead?: (record: SourceReadRecord) => void) {
  return makeProfileReadFile({
    sources: { library: createLibraryProfileSource(shelf), tree: refusing("tree") },
    packDir: PACK,
    roots: {},
    ...(onRead ? { onRead } : {}),
  });
}

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("ContextPackShelf.entryAt on the node shelf", () => {
  const root = mkdtempSync(join(tmpdir(), "s3b-entry-at-"));
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });
  const shelf = createNodeContextPackShelf();
  writeFileSync(join(root, "file.md"), "x");
  mkdirSync(join(root, "dir"));
  symlinkSync(join(root, "gone.md"), join(root, "dangling"));
  symlinkSync("loop", join(root, "loop"));
  symlinkSync(join(root, "dir"), join(root, "dir-link"));
  symlinkSync(join(root, "file.md", "below"), join(root, "under-file-link"));

  it.each<[string, PackEntry]>([
    ["file.md", "present"],
    ["dir", "directory"],
    ["dir-link", "directory"],
    ["dangling", "link-to-nothing"],
    ["under-file-link", "link-to-nothing"],
    ["loop", "present"],
    ["nothing-here", "absent"],
    [join("file.md", "below"), "present"],
  ])("%s is %s", (name, expected) => {
    expect(shelf.entryAt(join(root, name))).toBe(expected);
  });
});

describe("a library atom is read, located and classified by the shelf that holds the pack (N1)", () => {
  it("reads the bytes from the shelf", () => {
    expect(libraryRead(virtualShelf({ files: { [`${PACK}/a.md`]: "SHELF_BYTES" } }))("a.md")).toBe("SHELF_BYTES");
  });

  it("a link the shelf says points at nothing is the DANGLING diagnosis, without reading file bytes", () => {
    const error = caught(() => libraryRead(virtualShelf({ entries: { [`${PACK}/a.md`]: "link-to-nothing" } }))("a.md"));
    expect(error).toBeInstanceOf(SourceResolutionError);
    expect(error).not.toBeInstanceOf(SourceAbsentError);
    expect(String(error)).toContain("is a DANGLING symlink");
  });

  it("nothing at the path under a pack directory the shelf holds is a genuine absence", () => {
    const error = caught(() => libraryRead(virtualShelf({ entries: { [PACK]: "directory" } }))("a.md"));
    expect(error).toBeInstanceOf(SourceAbsentError);
  });

  it("nothing at the path under a pack directory the shelf does not hold is a resolution failure, never an absence", () => {
    const error = caught(() => libraryRead(virtualShelf({}))("a.md"));
    expect(error).toBeInstanceOf(SourceResolutionError);
    expect(error).not.toBeInstanceOf(SourceAbsentError);
    expect(String(error)).toContain("is unreadable");
  });

  it.each<PackEntry>(["directory", "present"])("a %s that does not read is unreadable, not dangling and not absent", (entry) => {
    const error = caught(() => libraryRead(virtualShelf({ entries: { [PACK]: "directory", [`${PACK}/a.md`]: entry } }))("a.md"));
    expect(error).toBeInstanceOf(SourceResolutionError);
    expect(error).not.toBeInstanceOf(SourceAbsentError);
    expect(String(error)).toContain("is unreadable");
    expect(String(error)).not.toContain("DANGLING");
  });

  it("provenance comes from the shelf: its physical location and its modification time", () => {
    const records: SourceReadRecord[] = [];
    const shelf = virtualShelf({
      files: { [`${PACK}/a.md`]: "x" },
      locations: { [PACK]: "/virtual-s3b/store/alpha", [`${PACK}/a.md`]: "/virtual-s3b/store/alpha/a.md" },
      // Asked about the file where the shelf says it really is, as the resolver records it.
      modifiedMs: { "/virtual-s3b/store/alpha/a.md": Date.UTC(2026, 10, 28, 12, 0, 0) },
    });
    libraryRead(shelf, (record) => records.push(record))("a.md");
    expect(records).toEqual([{
      ref: "a.md", kind: "library", base: PACK, nominalPath: `${PACK}/a.md`,
      realPath: "/virtual-s3b/store/alpha/a.md", escapesRoot: false, writtenAt: "2026-11-28T12:00:00.000Z",
    }]);
  });

  it("a file the shelf locates outside the pack's physical location is refused before reading (workspaces-h07j)", () => {
    const records: SourceReadRecord[] = [];
    const readCalls: string[] = [];
    const baseShelf = virtualShelf({
      files: { [`${PACK}/a.md`]: "SECRET_OUTSIDE" },
      locations: { [PACK]: "/virtual-s3b/store/alpha", [`${PACK}/a.md`]: "/virtual-s3b/elsewhere/a.md" },
    });
    const shelf: ContextPackShelf = {
      ...baseShelf,
      readFileText: (path) => { readCalls.push(path); return baseShelf.readFileText(path); },
    };
    const error = caught(() => libraryRead(shelf, (record) => records.push(record))("a.md"));
    expect(error).toBeInstanceOf(SourceResolutionError);
    expect(error).not.toBeInstanceOf(SourceAbsentError);
    expect(String(error)).toContain("a.md");
    expect(String(error)).toContain("/virtual-s3b/elsewhere/a.md");
    expect(String(error)).toContain("/virtual-s3b/store/alpha");
    expect(readCalls).toEqual([]);
    expect(records).toEqual([]);
  });
});

describe("each kind is read only from its own source (N2)", () => {
  const root = mkdtempSync(join(tmpdir(), "s3b-kinds-"));
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });
  const roots = { project: join(root, "project"), seat: join(root, "seat"), mission: join(root, "mission") };
  for (const [kind, dir] of Object.entries(roots)) {
    mkdirSync(dir);
    writeFileSync(join(dir, "NOTES.md"), `${kind} tree text`);
  }

  it.each(["project", "seat", "mission"])("a %s atom is read from its tree and never asks the library shelf", (kind) => {
    const records: SourceReadRecord[] = [];
    const read = makeProfileReadFile({
      sources: { library: refusing("library"), tree: createNodeProfileSourceShelf() },
      packDir: PACK,
      roots,
      onRead: (record) => records.push(record),
    });
    expect(read(`${kind}:NOTES.md`)).toBe(`${kind} tree text`);
    expect(records[0]).toMatchObject({ kind, escapesRoot: false });
  });

  it("a library atom never asks the tree source", () => {
    const records: SourceReadRecord[] = [];
    const shelf = virtualShelf({ files: { [`${PACK}/a.md`]: "LIB" }, locations: { [PACK]: PACK, [`${PACK}/a.md`]: `${PACK}/a.md` } });
    expect(libraryRead(shelf, (record) => records.push(record))("a.md")).toBe("LIB");
    expect(records[0]).toMatchObject({ kind: "library", escapesRoot: false });
  });
});

describe("a tree root that is itself a link (P6)", () => {
  const root = mkdtempSync(join(tmpdir(), "s3b-linked-root-"));
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });
  mkdirSync(join(root, "real-seat"));
  writeFileSync(join(root, "real-seat", "NOTES.md"), "inside");
  symlinkSync(join(root, "real-seat"), join(root, "seat-link"));

  it("a file inside the linked root is not flagged as escaping it", () => {
    const records: SourceReadRecord[] = [];
    const read = makeProfileReadFile({
      sources: { library: refusing("library"), tree: createNodeProfileSourceShelf() },
      packDir: PACK,
      roots: { seat: join(root, "seat-link") },
      onRead: (record) => records.push(record),
    });
    expect(read("seat:NOTES.md")).toBe("inside");
    expect(records[0]).toMatchObject({ realPath: join(realpathSync(root), "real-seat", "NOTES.md"), escapesRoot: false });
  });
});
