// workspaces-42t: a recursive delete of a computed path deletes only what its caller made. removeOwnedTemp takes only a directory
// makeOwnedTemp made in this process, or a path inside one. Every refusal row deletes nothing real: it runs with a recording remover.
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";

const mine: string[] = [];
const foreign = (): string => { const d = mkdtempSync(join(tmpdir(), "owned-temp-foreign-")); mine.push(d); writeFileSync(join(d, "keep"), "x"); return d; };
const owned: string[] = [];
const own = (): string => { const d = makeOwnedTemp(join(tmpdir(), "owned-temp-")); owned.push(d); return d; };
afterEach(() => {
  for (const d of mine.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const d of owned.splice(0)) if (existsSync(d)) removeOwnedTemp(d);
});

function recorder(): { removed: string[]; remove: (p: string) => void } {
  const removed: string[] = [];
  return { removed, remove: (p) => { removed.push(p); } };
}

describe("removeOwnedTemp deletes only what makeOwnedTemp made (workspaces-42t)", () => {
  it("removes a directory it made, then no longer takes that path", () => {
    const dir = makeOwnedTemp(join(tmpdir(), "owned-temp-"));
    writeFileSync(join(dir, "f"), "x");
    removeOwnedTemp(dir);
    expect(existsSync(dir)).toBe(false);
    const rec = recorder();
    expect(() => { removeOwnedTemp(dir, rec); }).toThrow(/refusing to delete/);
    expect(rec.removed).toEqual([]);
  });

  it("removes a path inside a directory it made, and keeps the directory", () => {
    const dir = makeOwnedTemp(join(tmpdir(), "owned-temp-"));
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    removeOwnedTemp(join(dir, "a"));
    expect(existsSync(join(dir, "a"))).toBe(false);
    expect(existsSync(dir)).toBe(true);
    removeOwnedTemp(dir);
  });

  it("refuses a directory moved away and replaced by another at the same path (verify-sec F3), deleting nothing", () => {
    const d = own();
    writeFileSync(join(d, "mine"), "x");
    const parked = foreign(); // a directory of this test's own, to park the original in
    renameSync(d, join(parked, "moved"));
    mkdirSync(d); // another directory at the recorded path
    const rec = recorder();
    try {
      expect(() => { removeOwnedTemp(d, rec); }).toThrow(/no longer the one makeOwnedTemp made/);
      expect(() => { removeOwnedTemp(join(d, "inside"), rec); }).toThrow(/no longer the one makeOwnedTemp made/);
      expect(rec.removed).toEqual([]);
    } finally {
      rmdirSync(d); // the empty stand-in (non-recursive), then the original back where it was
      renameSync(join(parked, "moved"), d);
    }
    expect(existsSync(join(d, "mine"))).toBe(true);
  });

  it("a directory it made that is already gone: nothing is deleted, and the path is no longer taken", () => {
    const d = own();
    rmdirSync(d);
    const rec = recorder();
    removeOwnedTemp(d, rec);
    expect(rec.removed).toEqual([]);
    expect(() => { removeOwnedTemp(d, rec); }).toThrow(/refusing to delete/);
  });

  it.each([
    ["a directory it did not make", () => foreign()],
    ["the temp root itself", () => tmpdir()],
    ["the parent of a directory it made", () => dirname(own())],
    ["a path that climbs out of one", () => join(own(), "..", "elsewhere")],
    ["a sibling whose name starts with one's", () => `${own()}-sibling`],
    ["the filesystem root", () => "/"],
  ])("refuses %s, deleting nothing", (_name, target) => {
    own(); // the record is never empty here, so a refusal is the check's, not an empty record's
    const rec = recorder();
    expect(() => { removeOwnedTemp(target(), rec); }).toThrow(/refusing to delete/);
    expect(rec.removed).toEqual([]);
  });
});
