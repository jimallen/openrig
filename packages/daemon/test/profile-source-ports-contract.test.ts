// workspaces-egy6.1 S3b: the profile source shelf's promises (domain/context-packs/profile-source-ports.ts).
// One contract table runs against the node adapter and the in-memory fake; the resolver's policy is then driven through the fake alone.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createNodeProfileSourceShelf } from "../src/adapters/node-profile-source-shelf.js";
import type { ProfileSourceShelf } from "../src/domain/context-packs/profile-source-ports.js";
import { makeProfileReadFile, SourceAbsentError, SourceResolutionError, type SourceReadRecord } from "../src/domain/context-packs/profile-source-resolver.js";
import { parseInstant } from "../src/domain/time-values.js";
import { FakeProfileSourceShelf } from "./helpers/seat-recap-fakes.js";
import { must } from "./helpers/must.js";

interface Harness {
  shelf: ProfileSourceShelf;
  root: string;
  missingRoot: string;
  file(rel: string, text: string): string;
  link(rel: string, target: string): string;
}

function nodeHarness(): Harness {
  const base = mkdtempSync(join(tmpdir(), "s3b-profile-contract-"));
  afterAll(() => { rmSync(base, { recursive: true, force: true }); });
  const root = join(base, "root");
  mkdirSync(root, { recursive: true });
  return {
    shelf: createNodeProfileSourceShelf(),
    root,
    missingRoot: join(base, "no-such-root"),
    file: (rel, text) => { const p = join(root, rel); mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, text); return p; },
    link: (rel, target) => { const p = join(root, rel); symlinkSync(target, p); return p; },
  };
}

function fakeHarness(): Harness {
  const shelf = new FakeProfileSourceShelf();
  shelf.roots.add("/root");
  return {
    shelf,
    root: "/root",
    missingRoot: "/no-such-root",
    file: (rel, text) => { shelf.files.set(`/root/${rel}`, text); return `/root/${rel}`; },
    link: (rel, target) => { shelf.links.set(`/root/${rel}`, target); return `/root/${rel}`; },
  };
}

describe.each([["node adapter", nodeHarness], ["in-memory fake", fakeHarness]] as const)("ProfileSourceShelf contract: %s", (_name, make) => {
  const h = make();

  it("reads a file's text", () => {
    expect(h.shelf.read(h.file("a.md", "hello"), h.root)).toEqual({ kind: "text", text: "hello" });
  });

  it("a file absent under an existing root is missing, and the root is a directory", () => {
    expect(h.shelf.read(join(h.root, "gone.md"), h.root)).toMatchObject({ kind: "failed", entry: "missing", rootIsDirectory: true });
  });

  it("a file absent under a missing root is missing, and the root is not a directory", () => {
    expect(h.shelf.read(join(h.missingRoot, "x.md"), h.missingRoot)).toMatchObject({ kind: "failed", entry: "missing", rootIsDirectory: false });
  });

  it("a link whose target is gone is a dangling link", () => {
    const link = h.link("dangling.md", `${h.root}/nowhere.md`);
    expect(h.shelf.read(link, h.root)).toMatchObject({ kind: "failed", entry: "dangling-link" });
  });

  it("a link to a file reads through, and its real location is the target", () => {
    const target = h.file("real.md", "linked");
    const link = h.link("alias.md", target);
    expect(h.shelf.read(link, h.root)).toEqual({ kind: "text", text: "linked" });
    expect(h.shelf.realLocation(link)).toBe(h.shelf.realLocation(target));
  });

  it("the real location of a path that cannot be resolved is null", () => {
    expect(h.shelf.realLocation(join(h.root, "never.md"))).toBeNull();
  });

  it("the modification time is ISO text for a file and undefined for an absent path", () => {
    const p = h.file("m.md", "t");
    if (h.shelf instanceof FakeProfileSourceShelf) h.shelf.modified.set(p, parseInstant("2026-11-27T00:00:00.000Z"));
    expect(h.shelf.modifiedAt(p)).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    expect(h.shelf.modifiedAt(join(h.root, "none.md"))).toBeUndefined();
  });
});

/** These rows compose seat atoms only; any call on the library source would be a routing defect. */
const noLibrary: ProfileSourceShelf = {
  read: (path) => { throw new Error(`library source read for ${path}`); },
  realLocation: (path) => { throw new Error(`library source realLocation for ${path}`); },
  modifiedAt: (path) => { throw new Error(`library source modifiedAt for ${path}`); },
};

describe("the resolver's policy driven through the in-memory shelf alone", () => {
  function setup() {
    const shelf = new FakeProfileSourceShelf();
    shelf.roots.add("/pack");
    shelf.roots.add("/seat");
    return shelf;
  }

  it("a file absent under an existing root is SourceAbsentError", () => {
    const read = makeProfileReadFile({ sources: { library: noLibrary, tree: setup() }, packDir: "/pack", roots: { seat: "/seat" } });
    expect(() => read("seat:RECAP.md")).toThrow(SourceAbsentError);
  });

  it("a file absent under a MISSING root is a plain resolution failure, never absent", () => {
    const read = makeProfileReadFile({ sources: { library: noLibrary, tree: setup() }, packDir: "/pack", roots: { seat: "/unprovisioned" } });
    let caught: unknown;
    try { read("seat:RECAP.md"); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(SourceResolutionError);
    expect(caught).not.toBeInstanceOf(SourceAbsentError);
  });

  it("a dangling link is named as such, with the disk's own wording after it", () => {
    const shelf = setup();
    shelf.links.set("/seat/LEARNED.md", "/seat/gone.md");
    const read = makeProfileReadFile({ sources: { library: noLibrary, tree: shelf }, packDir: "/pack", roots: { seat: "/seat" } });
    expect(() => read("seat:LEARNED.md")).toThrow(/DANGLING symlink: \/seat\/LEARNED\.md exists but its target does not — ENOENT/);
  });

  it("reports provenance: a link out of the root escapes it, a file named '..hidden' inside does not, a missing real location keeps the nominal path", () => {
    const shelf = setup();
    shelf.roots.add("/elsewhere");
    shelf.files.set("/elsewhere/secret.md", "s");
    shelf.links.set("/seat/out.md", "/elsewhere/secret.md");
    shelf.files.set("/seat/..hidden-notes.md", "h");
    shelf.modified.set("/elsewhere/secret.md", parseInstant("2026-11-27T00:00:00.000Z"));
    const records: SourceReadRecord[] = [];
    const read = makeProfileReadFile({ sources: { library: noLibrary, tree: shelf }, packDir: "/pack", roots: { seat: "/seat" }, onRead: (r) => records.push(r) });
    read("seat:out.md");
    read("seat:..hidden-notes.md");
    expect(records[0]).toMatchObject({ realPath: "/elsewhere/secret.md", escapesRoot: true, writtenAt: "2026-11-27T00:00:00.000Z" });
    expect(records[1]).toMatchObject({ realPath: "/seat/..hidden-notes.md", escapesRoot: false });
    expect("writtenAt" in must(records[1])).toBe(false);
  });
});
