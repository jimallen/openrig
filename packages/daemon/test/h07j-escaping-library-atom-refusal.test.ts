// workspaces-h07j: shelf refusal of library atoms resolving outside their pack + operator dry-count audit.
// Threat line: in scope = symlinked atom (or symlinked parent directory) inside a pack that resolves outside
// the pack, read by the shelf; out of scope = same-uid TOCTOU swap between check and read, non-symlink pack files.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLibraryProfileSource } from "../src/adapters/library-profile-source.js";
import { createNodeContextPackShelf } from "../src/adapters/node-context-pack-shelf.js";
import { createNodeProfileSourceShelf } from "../src/adapters/node-profile-source-shelf.js";
import { ContextPackLibraryService } from "../src/domain/context-packs/context-pack-library-service.js";
import type { ContextPackShelf, PackEntry } from "../src/domain/context-packs/context-pack-ports.js";
import type { ProfileSourceShelf } from "../src/domain/context-packs/profile-source-ports.js";
import {
  makeProfileReadFile,
  SourceAbsentError,
  SourceResolutionError,
  type SourceReadRecord,
} from "../src/domain/context-packs/profile-source-resolver.js";
import { contextPacksRoutes } from "../src/routes/context-packs.js";
import { systemClock } from "../src/adapters/system-clock.js";

interface RoutesEnv {
  Variables: {
    contextPackLibrary: ContextPackLibraryService;
    profileSourceShelf: ProfileSourceShelf;
    libraryProfileSource: ProfileSourceShelf;
  };
}

function spyShelf(inner: ContextPackShelf): { shelf: ContextPackShelf; readFileCalls: string[]; readManifestCalls: string[] } {
  const readFileCalls: string[] = [];
  const readManifestCalls: string[] = [];
  const shelf: ContextPackShelf = {
    rootPlace: (p) => inner.rootPlace(p),
    rootExists: (p) => inner.rootExists(p),
    subdirectoryNames: (d) => inner.subdirectoryNames(d),
    hasManifest: (d) => inner.hasManifest(d),
    physicalLocation: (d) => inner.physicalLocation(d),
    readManifestText: (d) => {
      readManifestCalls.push(d);
      return inner.readManifestText(d);
    },
    readFileText: (p) => {
      readFileCalls.push(p);
      return inner.readFileText(p);
    },
    factsOf: (p) => inner.factsOf(p),
    removePack: (d) => { inner.removePack(d); },
    sourceExists: (p) => inner.sourceExists(p),
    entryAt: (p) => inner.entryAt(p),
    readSource: (p) => inner.readSource(p),
    placementOf: (p) => inner.placementOf(p),
    namespaceSegment: (p) => inner.namespaceSegment(p),
    placePack: (d, plan) => inner.placePack(d, plan),
  };
  return { shelf, readFileCalls, readManifestCalls };
}

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected function to throw");
}

function writeManifest(packDir: string, yaml: string): void {
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, "manifest.yaml"), yaml, "utf-8");
}

function makeApp(roots: { path: string; sourceType: "builtin" | "user_file" | "workspace" }[], shelf: ContextPackShelf): Hono<RoutesEnv> {
  const library = new ContextPackLibraryService({ roots, shelf, clock: systemClock });
  library.scan();
  const app: Hono<RoutesEnv> = new Hono();
  app.use("*", async (c, next) => {
    c.set("contextPackLibrary", library);
    c.set("libraryProfileSource", createLibraryProfileSource(shelf));
    c.set("profileSourceShelf", createNodeProfileSourceShelf());
    await next();
  });
  app.route("/api/context-packs", contextPacksRoutes());
  return app;
}

describe("workspaces-h07j: shelf refuses escaping library atoms before reading bytes", () => {
  let tmp: string;
  let libRoot: string;
  let outsideDir: string;
  let outsideSecret: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "h07j-shelf-refusal-"));
    libRoot = join(tmp, "library");
    outsideDir = join(tmp, "outside");
    mkdirSync(libRoot, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    outsideSecret = join(outsideDir, "secret.md");
    writeFileSync(outsideSecret, "## Secret\nTOP_SECRET_OUTSIDE_BYTES\n", "utf-8");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("refuses a direct escaping symlink (absolute and relative) with guidance naming atom and target, and never calls readFileText", () => {
    const packDir = join(libRoot, "alpha");
    mkdirSync(packDir, { recursive: true });
    symlinkSync(outsideSecret, join(packDir, "abs-escape.md"));
    symlinkSync("../../outside/secret.md", join(packDir, "rel-escape.md"));

    const { shelf, readFileCalls } = spyShelf(createNodeContextPackShelf());
    const read = makeProfileReadFile({
      sources: { library: createLibraryProfileSource(shelf), tree: createNodeProfileSourceShelf() },
      packDir,
      roots: {},
    });

    const realOutside = realpathSync(outsideSecret);
    const realPack = realpathSync(packDir);
    for (const ref of ["abs-escape.md", "rel-escape.md"]) {
      const err = caught(() => read(ref));
      expect(err).toBeInstanceOf(SourceResolutionError);
      expect(err).not.toBeInstanceOf(SourceAbsentError);
      const msg = String(err);
      expect(msg).toContain(ref);
      expect(msg).toContain(realOutside);
      expect(msg).toContain(realPack);
      expect(msg.toLowerCase()).toContain("refused");
      expect(msg).not.toContain("TOP_SECRET_OUTSIDE_BYTES");
    }
    expect(readFileCalls).toEqual([]);
  });

  it("refuses an atom reached through a symlinked parent directory resolving outside the pack, with 0 readFileText calls", () => {
    const packDir = join(libRoot, "parent-link");
    mkdirSync(packDir, { recursive: true });
    symlinkSync(outsideDir, join(packDir, "sub"));

    const { shelf, readFileCalls } = spyShelf(createNodeContextPackShelf());
    const read = makeProfileReadFile({
      sources: { library: createLibraryProfileSource(shelf), tree: createNodeProfileSourceShelf() },
      packDir,
      roots: {},
    });

    const err = caught(() => read("sub/secret.md"));
    expect(err).toBeInstanceOf(SourceResolutionError);
    expect(err).not.toBeInstanceOf(SourceAbsentError);
    expect(String(err)).toContain("sub/secret.md");
    expect(String(err)).toContain(realpathSync(outsideSecret));
    expect(readFileCalls).toEqual([]);
  });

  it("refuses a chained symlink (in-pack link -> outside target) with 0 readFileText calls", () => {
    const packDir = join(libRoot, "chained");
    mkdirSync(packDir, { recursive: true });
    symlinkSync(outsideSecret, join(packDir, "hop.md"));
    symlinkSync("hop.md", join(packDir, "entry.md"));

    const { shelf, readFileCalls } = spyShelf(createNodeContextPackShelf());
    const read = makeProfileReadFile({
      sources: { library: createLibraryProfileSource(shelf), tree: createNodeProfileSourceShelf() },
      packDir,
      roots: {},
    });

    const err = caught(() => read("entry.md"));
    expect(err).toBeInstanceOf(SourceResolutionError);
    expect(String(err)).toContain("entry.md");
    expect(String(err)).toContain(realpathSync(outsideSecret));
    expect(readFileCalls).toEqual([]);
  });

  it("refuses a sibling-prefix directory trap (pack vs pack-evil/secret.md) with 0 readFileText calls", () => {
    const packDir = join(libRoot, "pack");
    const evilSibling = join(libRoot, "pack-evil");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(evilSibling, { recursive: true });
    const evilFile = join(evilSibling, "secret.md");
    writeFileSync(evilFile, "EVIL_SIBLING_SECRET\n", "utf-8");
    symlinkSync(evilFile, join(packDir, "trap.md"));

    const { shelf, readFileCalls } = spyShelf(createNodeContextPackShelf());
    const read = makeProfileReadFile({
      sources: { library: createLibraryProfileSource(shelf), tree: createNodeProfileSourceShelf() },
      packDir,
      roots: {},
    });

    const err = caught(() => read("trap.md"));
    expect(err).toBeInstanceOf(SourceResolutionError);
    expect(String(err)).toContain("trap.md");
    expect(String(err)).toContain(realpathSync(evilFile));
    expect(readFileCalls).toEqual([]);
  });

  it("fails closed when physicalLocation cannot resolve either the pack dir or the atom path, with 0 readFileText calls", () => {
    const PACK = "/virtual/pack";
    const readFileCalls: string[] = [];
    const makeFailClosedShelf = (locations: Record<string, string | null>, entries: Record<string, PackEntry>): ContextPackShelf => {
      const unused = (name: string) => () => { throw new Error(`unexpected ${name}`); };
      return {
        rootPlace: unused("rootPlace"),
        rootExists: unused("rootExists"),
        subdirectoryNames: unused("subdirectoryNames"),
        hasManifest: unused("hasManifest"),
        physicalLocation: (p) => locations[p] ?? null,
        readManifestText: unused("readManifestText"),
        readFileText: (p) => { readFileCalls.push(p); return "MUST_NEVER_BE_READ"; },
        factsOf: () => null,
        removePack: unused("removePack"),
        sourceExists: unused("sourceExists"),
        entryAt: (p) => entries[p] ?? "present",
        readSource: unused("readSource"),
        placementOf: unused("placementOf"),
        namespaceSegment: unused("namespaceSegment"),
        placePack: unused("placePack"),
      };
    };

    const unresolvableAtom = makeFailClosedShelf({ [PACK]: PACK, [`${PACK}/a.md`]: null }, { [PACK]: "directory", [`${PACK}/a.md`]: "present" });
    const err1 = caught(() => makeProfileReadFile({
      sources: { library: createLibraryProfileSource(unresolvableAtom), tree: createNodeProfileSourceShelf() },
      packDir: PACK,
      roots: {},
    })("a.md"));
    expect(err1).toBeInstanceOf(SourceResolutionError);
    expect(err1).not.toBeInstanceOf(SourceAbsentError);

    const unresolvablePack = makeFailClosedShelf({ [PACK]: null, [`${PACK}/a.md`]: `${PACK}/a.md` }, { [PACK]: "directory", [`${PACK}/a.md`]: "present" });
    const err2 = caught(() => makeProfileReadFile({
      sources: { library: createLibraryProfileSource(unresolvablePack), tree: createNodeProfileSourceShelf() },
      packDir: PACK,
      roots: {},
    })("a.md"));
    expect(err2).toBeInstanceOf(SourceResolutionError);
    expect(err2).not.toBeInstanceOf(SourceAbsentError);
    expect(readFileCalls).toEqual([]);
  });

  it("allows legitimate in-pack symlinks, symlinked pack roots, and '..hidden.md' files inside the pack", () => {
    const realPack = join(libRoot, "real-pack");
    mkdirSync(join(realPack, "sub"), { recursive: true });
    writeFileSync(join(realPack, "body.md"), "IN_PACK_BODY", "utf-8");
    writeFileSync(join(realPack, "..hidden.md"), "HIDDEN_INSIDE", "utf-8");
    symlinkSync("body.md", join(realPack, "alias.md"));
    symlinkSync("../body.md", join(realPack, "sub", "nested-alias.md"));
    const linkedPackRoot = join(tmp, "pack-root-link");
    symlinkSync(realPack, linkedPackRoot);

    const records: SourceReadRecord[] = [];
    const read = makeProfileReadFile({
      sources: { library: createLibraryProfileSource(createNodeContextPackShelf()), tree: createNodeProfileSourceShelf() },
      packDir: linkedPackRoot,
      roots: {},
      onRead: (r) => records.push(r),
    });

    expect(read("body.md")).toBe("IN_PACK_BODY");
    expect(read("alias.md")).toBe("IN_PACK_BODY");
    expect(read("sub/nested-alias.md")).toBe("IN_PACK_BODY");
    expect(read("..hidden.md")).toBe("HIDDEN_INSIDE");
    expect(records.every((r) => !r.escapesRoot)).toBe(true);
  });

  it("preserves tree-atom report-not-block policy (seat: escaping symlink still reads with escapesRoot=true)", () => {
    const packDir = join(libRoot, "alpha");
    const seatDir = join(tmp, "seat");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(seatDir, { recursive: true });
    symlinkSync(outsideSecret, join(seatDir, "RECAP.md"));

    const records: SourceReadRecord[] = [];
    const read = makeProfileReadFile({
      sources: { library: createLibraryProfileSource(createNodeContextPackShelf()), tree: createNodeProfileSourceShelf() },
      packDir,
      roots: { seat: seatDir },
      onRead: (r) => records.push(r),
    });

    expect(read("seat:RECAP.md")).toContain("TOP_SECRET_OUTSIDE_BYTES");
    expect(records[0]).toMatchObject({ kind: "seat", escapesRoot: true, realPath: realpathSync(outsideSecret) });
  });

  it("fails closed (HTTP 422) across ALL 4 library routes (profile, preview, pieces, resolve-address) with 0 reads of outside bytes", async () => {
    const packDir = join(libRoot, "packs", "leaky");
    writeManifest(packDir, [
      "name: leaky",
      "version: 1",
      "taxonomy: mission",
      "files:",
      "  - path: leak.md",
      "    role: notes",
      "atoms:",
      "  - id: leak-atom",
      "    address: leak.md#secret",
      "    taxonomy: mission",
      "    situations: [fresh]",
      "    purpose: depth",
      "    order: 1",
      "    priority: core",
      "",
    ].join("\n"));
    symlinkSync(outsideSecret, join(packDir, "leak.md"));

    const { shelf, readFileCalls } = spyShelf(createNodeContextPackShelf());
    const app = makeApp([{ path: libRoot, sourceType: "user_file" }], shelf);
    const realOutside = realpathSync(outsideSecret);

    const profileRes = await app.request("/api/context-packs/library/by-ref/profile?ref=packs%2Fleaky&situation=fresh&runtime=claude");
    const profileBody = (await profileRes.json()) as { error?: string; message?: string };
    expect(profileRes.status).toBe(422);
    expect(profileBody.error).toBe("profile_compose_failed");
    expect(profileBody.message).toContain("leak-atom");
    expect(profileBody.message).toContain(realOutside);
    expect(profileBody.message).not.toContain("TOP_SECRET_OUTSIDE_BYTES");

    const previewRes = await app.request("/api/context-packs/library/by-ref/preview?ref=packs%2Fleaky");
    const previewBody = (await previewRes.json()) as { error?: string; message?: string };
    expect(previewRes.status).toBe(422);
    expect(previewBody.error).toBe("file_outside_pack");
    expect(previewBody.message).toContain("leak.md");
    expect(previewBody.message).toContain(realOutside);

    const piecesRes = await app.request("/api/context-packs/library/by-ref/pieces?ref=packs%2Fleaky");
    const piecesBody = (await piecesRes.json()) as { error?: string; message?: string };
    expect(piecesRes.status).toBe(422);
    expect(piecesBody.error).toBe("file_outside_pack");
    expect(piecesBody.message).toContain("leak.md");
    expect(piecesBody.message).toContain(realOutside);

    const addrRes = await app.request(`/api/context-packs/library/resolve-address?address=${encodeURIComponent("packs/leaky/leak.md#secret")}`);
    const addrBody = (await addrRes.json()) as { error?: string; message?: string };
    expect(addrRes.status).toBe(422);
    expect(addrBody.error).toBe("file_outside_pack");
    expect(addrBody.message).toContain("leak.md");
    expect(addrBody.message).toContain(realOutside);

    expect(readFileCalls).toEqual([]);
  });

  it("dry-count audit counts escaping library atoms and declared files without reading any atom content", async () => {
    const cleanDir = join(libRoot, "packs", "clean");
    writeManifest(cleanDir, [
      "name: clean",
      "version: 1",
      "taxonomy: mission",
      "files:",
      "  - path: ok.md",
      "    role: notes",
      "  - path: alias.md",
      "    role: notes",
      "atoms:",
      "  - id: ok-atom",
      "    address: ok.md",
      "    taxonomy: mission",
      "    situations: [fresh]",
      "    purpose: depth",
      "    order: 1",
      "    priority: core",
      "  - id: alias-atom",
      "    address: alias.md",
      "    taxonomy: mission",
      "    situations: [fresh]",
      "    purpose: depth",
      "    order: 2",
      "    priority: core",
      "  - id: seat-recap",
      "    address: seat:RECAP.md",
      "    taxonomy: mission",
      "    situations: [fresh]",
      "    purpose: depth",
      "    order: 3",
      "    priority: core",
      "",
    ].join("\n"));
    writeFileSync(join(cleanDir, "ok.md"), "OK\n", "utf-8");
    symlinkSync("ok.md", join(cleanDir, "alias.md"));

    const leakyDir = join(libRoot, "packs", "leaky");
    writeManifest(leakyDir, [
      "name: leaky",
      "version: 1",
      "taxonomy: mission",
      "files:",
      "  - path: direct.md",
      "    role: notes",
      "  - path: sub/secret.md",
      "    role: notes",
      "atoms:",
      "  - id: direct-escape",
      "    address: direct.md#secret",
      "    taxonomy: mission",
      "    situations: [fresh]",
      "    purpose: depth",
      "    order: 1",
      "    priority: core",
      "  - id: dir-escape",
      "    address: sub/secret.md",
      "    taxonomy: mission",
      "    situations: [fresh]",
      "    purpose: depth",
      "    order: 2",
      "    priority: core",
      "",
    ].join("\n"));
    symlinkSync(outsideSecret, join(leakyDir, "direct.md"));
    symlinkSync(outsideDir, join(leakyDir, "sub"));

    const { shelf, readFileCalls } = spyShelf(createNodeContextPackShelf());
    const app = makeApp([{ path: libRoot, sourceType: "user_file" }], shelf);
    const res = await app.request("/api/context-packs/library/escaping-atoms");
    expect(res.status).toBe(200);
    const audit = (await res.json()) as {
      scannedPacks: number;
      scannedAtoms: number;
      scannedFiles: number;
      escapingAtomCount: number;
      escapingFileCount: number;
      escapingCount: number;
      escapingAtoms: { packRef: string; atomId: string; address: string; resolvedTarget: string }[];
      escapingFiles: { packRef: string; relativePath: string; resolvedTarget: string }[];
      errors: { source: string; error: string }[];
    };

    const realOutside = realpathSync(outsideSecret);
    expect(audit.scannedPacks).toBe(2);
    // 2 library atoms in clean (seat:RECAP.md excluded as tree atom) + 2 library atoms in leaky = 4
    expect(audit.scannedAtoms).toBe(4);
    expect(audit.scannedFiles).toBe(4);
    expect(audit.escapingAtomCount).toBe(2);
    expect(audit.escapingFileCount).toBe(2);
    expect(audit.escapingCount).toBe(4);
    expect(audit.errors).toEqual([]);
    expect(audit.escapingAtoms.map((a) => ({ packRef: a.packRef, atomId: a.atomId, resolvedTarget: a.resolvedTarget }))).toEqual([
      { packRef: "packs/leaky", atomId: "direct-escape", resolvedTarget: realOutside },
      { packRef: "packs/leaky", atomId: "dir-escape", resolvedTarget: realOutside },
    ]);
    expect(audit.escapingFiles.map((f) => ({ packRef: f.packRef, relativePath: f.relativePath, resolvedTarget: f.resolvedTarget }))).toEqual([
      { packRef: "packs/leaky", relativePath: "direct.md", resolvedTarget: realOutside },
      { packRef: "packs/leaky", relativePath: "sub/secret.md", resolvedTarget: realOutside },
    ]);
    // Dry count NEVER reads any atom or member file content!
    expect(readFileCalls).toEqual([]);
  });

  it("N1 pin (H6): a pack whose manifest.yaml is a symlink outside the pack is not listed, its manifest is never read, and dry count reports it", () => {
    const outsideManifest = join(outsideDir, "outside-manifest.yaml");
    writeFileSync(outsideManifest, [
      "name: evil",
      "version: 1",
      "taxonomy: mission",
      "files:",
      "  - path: note.md",
      "    role: notes",
      "",
    ].join("\n"), "utf-8");

    const evilPack = join(libRoot, "packs", "evil");
    mkdirSync(evilPack, { recursive: true });
    writeFileSync(join(evilPack, "note.md"), "ok\n", "utf-8");
    symlinkSync(outsideManifest, join(evilPack, "manifest.yaml"));

    const { shelf, readFileCalls, readManifestCalls } = spyShelf(createNodeContextPackShelf());
    const lib = new ContextPackLibraryService({
      roots: [{ path: libRoot, sourceType: "user_file" }],
      shelf,
      clock: systemClock,
    });

    const scanResult = lib.scan();
    const realOutsideManifest = realpathSync(outsideManifest);
    expect(scanResult.count).toBe(0);
    expect(lib.list()).toEqual([]);
    expect(lib.getByRef("packs/evil")).toBeNull();
    expect(scanResult.errors).toHaveLength(1);
    expect(scanResult.errors[0]?.error).toContain("file_outside_pack");
    expect(scanResult.errors[0]?.error).toContain(realOutsideManifest);
    expect(readManifestCalls).toEqual([]);
    expect(readFileCalls).toEqual([]);

    const audit = lib.auditEscapingAtoms();
    expect(audit.scannedPacks).toBe(1);
    expect(audit.escapingFileCount).toBe(1);
    expect(audit.escapingFiles).toMatchObject([{
      packRef: "packs/evil",
      relativePath: "manifest.yaml",
      resolvedTarget: realOutsideManifest,
    }]);
    expect(readManifestCalls).toEqual([]);
    expect(readFileCalls).toEqual([]);
  });
});
