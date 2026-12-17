// workspaces-egy6.1 S3: the agent-images context's ports (domain/agent-images/agent-image-ports.ts).
// The library service and the evidence guard are driven through an in-memory fake alone; one contract table then runs against the node adapter
// and the fake, so the fake cannot drift from what the adapter promises.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createNodeAgentImageShelf, createNodeSpecLibrarySource } from "../src/adapters/node-agent-image-shelf.js";
import { AgentImageLibraryService } from "../src/domain/agent-images/agent-image-library-service.js";
import type { AgentImageShelf, ImageFileFacts, ImageInstallPlan, ImageInstallResult, SpecLibrarySource } from "../src/domain/agent-images/agent-image-ports.js";
import { evaluateProtection } from "../src/domain/agent-images/evidence-guard.js";
import type { AgentImageManifest } from "../src/domain/agent-images/agent-image-types.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";

/** An in-memory shelf: a map of absolute path -> text, directories implied. `failInstallWith` makes the next install fail after removing its own partial directory. */
class FakeShelf implements AgentImageShelf {
  readonly files: Map<string, string> = new Map();
  readonly dirs: Set<string> = new Set();
  failInstallWith: Error | null = null;
  imageDirectoryNames(rootPath: string): string[] { return [...this.dirs].filter((d) => d.startsWith(`${rootPath}/`) && !d.slice(rootPath.length + 1).includes("/")).map((d) => d.slice(rootPath.length + 1)); }
  hasImageDirectory(imageDir: string): boolean { return this.dirs.has(imageDir); }
  hasManifest(imageDir: string): boolean { return this.files.has(`${imageDir}/manifest.yaml`); }
  readManifestText(imageDir: string): string { const t = this.files.get(`${imageDir}/manifest.yaml`); if (t === undefined) throw new Error("no manifest"); return t; }
  factsOf(path: string): ImageFileFacts | null { const t = this.files.get(path); return t === undefined ? null : { sizeBytes: t.length, modifiedMs: 1000 }; }
  readStatsText(imageDir: string): string | null { return this.files.get(`${imageDir}/stats.json`) ?? null; }
  writeStatsText(imageDir: string, text: string): void { this.files.set(`${imageDir}/stats.json`, text); }
  isPinned(imageDir: string): boolean { return this.files.has(`${imageDir}/.pinned`); }
  pin(imageDir: string, stampText: string): void { this.files.set(`${imageDir}/.pinned`, stampText); }
  unpin(imageDir: string): void { this.files.delete(`${imageDir}/.pinned`); }
  discard(imageDir: string): void {
    this.dirs.delete(imageDir);
    for (const path of [...this.files.keys()]) if (path.startsWith(`${imageDir}/`)) this.files.delete(path);
  }
  install(imageDir: string, plan: ImageInstallPlan): ImageInstallResult {
    if (this.dirs.has(imageDir)) return { kind: "exists" };
    if (this.failInstallWith) { const error = this.failInstallWith; this.failInstallWith = null; return { kind: "failed", error }; }
    this.dirs.add(imageDir);
    this.files.set(`${imageDir}/stats.json`, plan.statsText);
    for (const m of plan.members) this.files.set(`${imageDir}/${m.relativePath}`, m.content);
    this.files.set(`${imageDir}/manifest.yaml`, plan.manifestText);
    return { kind: "installed" };
  }
}

function manifest(name = "snap"): AgentImageManifest {
  return { name, version: "1", runtime: "claude-code", sourceSeat: "dev@fx", sourceSessionId: "s", sourceResumeToken: "s", createdAt: "2026-11-27T00:00:00.000Z", files: [{ path: "n.md", role: "notes" }] };
}

describe("AgentImageLibraryService on the in-memory shelf", () => {
  const roots = [{ path: "/lib", sourceType: "user_file" as const }];

  it("installs, scans, pins and records consumption without touching a disk", () => {
    const shelf = new FakeShelf();
    const lib = new AgentImageLibraryService({ roots, shelf, clock: systemClock });
    const dir = lib.install("/lib", manifest(), new Map([["n.md", "hello"]]));
    expect(dir).toBe("/lib/snap");
    expect(lib.scan()).toEqual({ count: 1, errors: [] });
    const id = must(lib.list()[0]).id;
    expect(lib.get(id)?.files[0]).toMatchObject({ path: "n.md", bytes: 5, absolutePath: "/lib/snap/n.md" });
    lib.pin(id);
    expect(shelf.isPinned("/lib/snap")).toBe(true);
    lib.unpin(id);
    expect(shelf.isPinned("/lib/snap")).toBe(false);
    lib.recordConsumption(id, { clock: { now: () => parseInstant("2026-11-27T01:00:00.000Z") } });
    expect(JSON.parse(must(shelf.files.get("/lib/snap/stats.json")))).toMatchObject({ forkCount: 1, lastUsedAt: "2026-11-27T01:00:00.000Z" });
  });

  it("refuses an existing directory as image_referenced, before and when another creator wins", () => {
    const shelf = new FakeShelf();
    shelf.dirs.add("/lib/snap");
    const lib = new AgentImageLibraryService({ roots, shelf, clock: systemClock });
    expect(() => lib.install("/lib", manifest(), new Map())).toThrow(expect.objectContaining({ code: "image_referenced" }));
  });

  it("rethrows the disk's own error when the shelf reports a failed install, and publishes nothing", () => {
    const shelf = new FakeShelf();
    shelf.failInstallWith = new Error("fixture disk full");
    const lib = new AgentImageLibraryService({ roots, shelf, clock: systemClock });
    expect(() => lib.install("/lib", manifest(), new Map())).toThrow("fixture disk full");
    expect(shelf.dirs.size).toBe(0);
  });

  it("discardPending removes only its owned new image and refuses a forged path", () => {
    const shelf = new FakeShelf();
    const lib = new AgentImageLibraryService({ roots, shelf, clock: systemClock });
    const receipt = lib.installPending("/lib", manifest(), new Map([["n.md", "hello"]]));
    lib.install("/lib", manifest("keep"), new Map());
    lib.scan();
    for (const stray of ["/elsewhere/snap", "/lib", "/lib/snap/n.md", "/lib/..", "/lib/."]) {
      expect(() => { lib.discardPending({ imagePath: stray }); }).toThrow(expect.objectContaining({ code: "image_not_found" }));
    }
    expect(lib.list().map((e) => e.name)).toEqual(["keep", "snap"]);
    lib.discardPending(receipt);
    expect(shelf.dirs.has("/lib/snap")).toBe(false);
    expect([...shelf.files.keys()].some((p) => p.startsWith("/lib/snap/"))).toBe(false);
    expect(lib.list().map((e) => e.name)).toEqual(["keep"]);
    expect(() => { lib.discardPending(receipt); }).toThrow(expect.objectContaining({ code: "image_not_found" }));
  });

  it("pinPending / unpinPending act on that new image alone and refuse a forged receipt", () => {
    const shelf = new FakeShelf();
    const lib = new AgentImageLibraryService({ roots: [{ path: "/lib", sourceType: "user_file" }, { path: "/ws", sourceType: "workspace" }], shelf, clock: systemClock });
    lib.install("/ws", manifest(), new Map());
    const receipt = lib.installPending("/lib", manifest(), new Map());
    lib.scan();
    lib.pinPending(receipt);
    expect(shelf.isPinned("/lib/snap")).toBe(true);
    expect(shelf.isPinned("/ws/snap")).toBe(false);
    lib.unpinPending(receipt);
    expect(shelf.isPinned("/lib/snap")).toBe(false);
    for (const stray of ["/elsewhere/snap", "/lib", "/lib/snap/n.md"]) {
      expect(() => { lib.pinPending({ imagePath: stray }); }).toThrow(expect.objectContaining({ code: "image_not_found" }));
      expect(() => { lib.unpinPending({ imagePath: stray }); }).toThrow(expect.objectContaining({ code: "image_not_found" }));
    }
    expect(() => { lib.pinPending({ imagePath: "/lib/absent" }); }).toThrow(expect.objectContaining({ code: "image_not_found" }));
    expect([...shelf.files.keys()].some((p) => p.endsWith("/.pinned"))).toBe(false);
    lib.commitPending(receipt);
    expect(() => { lib.discardPending(receipt); }).toThrow(expect.objectContaining({ code: "image_not_found" }));
    expect(shelf.dirs.has("/lib/snap")).toBe(true);
  });

  it("rejects a member path that climbs out of the image before asking the shelf", () => {
    const shelf = new FakeShelf();
    const lib = new AgentImageLibraryService({ roots, shelf, clock: systemClock });
    expect(() => lib.install("/lib", manifest(), new Map([["../evil", "x"]]))).toThrow(expect.objectContaining({ code: "manifest_invalid" }));
    expect(shelf.dirs.size).toBe(0);
  });
});

describe("evaluateProtection on an in-memory spec library", () => {
  const specLibrary: SpecLibrarySource = {
    yamlFiles: (root) => root === "/specs"
      ? [
        { path: "/specs/a.yaml", text: "members:\n  - session_source:\n      mode: agent_image\n      ref: { kind: image_name, value: snap }\n" },
        { path: "/specs/unreadable.yaml", text: null },
        { path: "/specs/other.yaml", text: "name: nothing to see" },
      ]
      : [],
  };

  it("protects the image a readable spec names, and skips an unreadable or unrelated file", () => {
    const shelf = new FakeShelf();
    const lib = new AgentImageLibraryService({ roots: [{ path: "/lib", sourceType: "user_file" }], shelf, clock: systemClock });
    lib.install("/lib", manifest("snap"), new Map());
    lib.install("/lib", manifest("free"), new Map());
    lib.scan();
    const result = evaluateProtection({ images: lib.list(), specRoots: ["/specs", "/absent"], specLibrary });
    const byName = Object.fromEntries(result.map((r) => [r.imageName, r]));
    expect(byName["snap"]).toMatchObject({ protected: true, reasons: ["referenced_by_rig_spec"], references: ["/specs/a.yaml"] });
    expect(byName["free"]).toMatchObject({ protected: false });
  });
});

describe("the node adapters keep the ports' promises", () => {
  const root = mkdtempSync(join(tmpdir(), "s3-agent-image-ports-"));
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });
  const shelf = createNodeAgentImageShelf();

  it("lists only directories, and none for an absent root", () => {
    mkdirSync(join(root, "lib", "one"), { recursive: true });
    writeFileSync(join(root, "lib", "stray.txt"), "x");
    expect(shelf.imageDirectoryNames(join(root, "lib"))).toEqual(["one"]);
    expect(shelf.imageDirectoryNames(join(root, "nope"))).toEqual([]);
  });

  it("installs in order (stats, members, manifest last), then answers exists without touching the other creator's files", () => {
    const dir = join(root, "lib", "img");
    expect(shelf.install(dir, { statsText: "{}\n", members: [{ relativePath: "sub/n.md", content: "N" }], manifestText: "name: img\n" })).toEqual({ kind: "installed" });
    expect(readdirSync(dir).sort()).toEqual(["manifest.yaml", "stats.json", "sub"]);
    expect(shelf.hasManifest(dir)).toBe(true);
    writeFileSync(join(dir, "foreign.txt"), "other creator");
    expect(shelf.install(dir, { statsText: "{}\n", members: [], manifestText: "name: img\n" })).toEqual({ kind: "exists" });
    expect(readFileSync(join(dir, "foreign.txt"), "utf-8")).toBe("other creator");
  });

  it("removes its own partial directory when a member path cannot be written, and reports the disk's error", () => {
    const dir = join(root, "lib", "broken");
    writeFileSync(join(root, "lib", "blocker"), "a file where a directory must go");
    const result = shelf.install(dir, { statsText: "{}\n", members: [{ relativePath: "../blocker/inner.md", content: "x" }], manifestText: "m\n" });
    expect(result.kind).toBe("failed");
    expect(readdirSync(join(root, "lib")).includes("broken")).toBe(false);
  });

  it("pins, unpins (absent is fine), reads stats as text or null, and reports file facts or null", () => {
    const dir = join(root, "lib", "img");
    expect(shelf.isPinned(dir)).toBe(false);
    shelf.pin(dir, "stamp\n");
    expect(shelf.isPinned(dir)).toBe(true);
    shelf.unpin(dir);
    expect(() => { shelf.unpin(dir); }).not.toThrow();
    expect(shelf.readStatsText(dir)).toBe("{}\n");
    expect(shelf.readStatsText(join(root, "lib", "one"))).toBeNull();
    expect(shelf.factsOf(join(dir, "stats.json"))).toMatchObject({ sizeBytes: 3 });
    expect(shelf.factsOf(join(dir, "missing"))).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)("unpin throws what the disk refuses, other than an absent pin, and the pin remains (workspaces-vftk)", () => {
    const dir = join(root, "lib", "locked");
    expect(shelf.install(dir, { statsText: "{}\n", members: [], manifestText: "name: locked\n" })).toEqual({ kind: "installed" });
    shelf.pin(dir, "stamp\n");
    chmodSync(dir, 0o555);
    try {
      expect(() => { shelf.unpin(dir); }).toThrow(expect.objectContaining({ code: "EACCES" }));
      expect(shelf.isPinned(dir)).toBe(true);
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  it("discards an image directory with everything in it, and an absent one is fine (workspaces-0zo6)", () => {
    const dir = join(root, "lib", "gone");
    expect(shelf.install(dir, { statsText: "{}\n", members: [{ relativePath: "sub/n.md", content: "N" }], manifestText: "name: gone\n" })).toEqual({ kind: "installed" });
    shelf.pin(dir, "stamp\n");
    shelf.discard(dir);
    expect(readdirSync(join(root, "lib")).includes("gone")).toBe(false);
    expect(() => { shelf.discard(dir); }).not.toThrow();
  });

  it("the spec library offers .yaml/.yml files only, with text, depth-first, and none for an absent root", () => {
    const specs = join(root, "specs");
    mkdirSync(join(specs, "deep"), { recursive: true });
    writeFileSync(join(specs, "a.yaml"), "a: 1");
    writeFileSync(join(specs, "deep", "b.yml"), "b: 2");
    writeFileSync(join(specs, "c.txt"), "no");
    const source = createNodeSpecLibrarySource();
    expect(source.yamlFiles(specs).map((f) => [f.path.slice(specs.length + 1), f.text]).sort()).toEqual([["a.yaml", "a: 1"], ["deep/b.yml", "b: 2"]]);
    expect(source.yamlFiles(join(root, "absent"))).toEqual([]);
  });
});
