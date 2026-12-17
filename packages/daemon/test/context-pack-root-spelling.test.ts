// workspaces-ijg2: a context-pack library root spelled with a symlink followed by `..` names two folders. The OS lists the
// children of the link target's parent while a join reads them under the link's own folder, so `rm` removed a pack outside
// the root's OS location (probe 2026-11-30). A root whose two readings differ is refused at scan, naming both, and nothing
// under it is indexed or removed. The removal here is a fake that records its calls; nothing real is removed.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContextPackLibraryService } from "../src/domain/context-packs/context-pack-library-service.js";
import { NodeContextPackShelf } from "../src/adapters/node-context-pack-shelf.js";
import { must } from "./helpers/must.js";
import { systemClock } from "../src/adapters/system-clock.js";

let scratch: string;
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "context-pack-root-spelling-")); });
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

const MANIFEST = 'name: p\nversion: "1"\ntaxonomy: world\nfiles:\n  - { path: a.md, role: world }\n';

function pack(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.yaml"), MANIFEST);
  writeFileSync(join(dir, "a.md"), "x");
}

/** root/actual/nested and root/links/jump -> root/actual/nested: `links/jump/..` is root/actual to the OS, root/links lexically. */
function splitRoot() {
  const root = realpathSync.native(scratch);
  const actual = join(root, "actual");
  const links = join(root, "links");
  mkdirSync(join(actual, "nested"), { recursive: true });
  mkdirSync(join(actual, "p"));
  pack(join(links, "p"));
  symlinkSync(join(actual, "nested"), join(links, "jump"));
  return { spelled: `${links}/jump/..`, lexical: links, physical: actual };
}

function recordingShelf(): { shelf: NodeContextPackShelf; removed: string[] } {
  const shelf = new NodeContextPackShelf();
  const removed: string[] = [];
  shelf.removePack = (dir: string) => { removed.push(dir); };
  return { shelf, removed };
}

describe("a context-pack root that names two folders is refused, so rm cannot remove outside it (workspaces-ijg2)", () => {
  it("refuses a link/.. root at scan, naming both readings, and indexes nothing under it", () => {
    const { spelled, lexical, physical } = splitRoot();
    const { shelf } = recordingShelf();
    const svc = new ContextPackLibraryService({ roots: [{ path: spelled, sourceType: "user_file" }], shelf, clock: systemClock });
    const scan = svc.scan();
    expect(scan.count).toBe(0);
    expect(scan.errors).toHaveLength(1);
    expect(must(scan.errors[0]).source).toBe(spelled);
    expect(must(scan.errors[0]).error).toContain(lexical);
    expect(must(scan.errors[0]).error).toContain(physical);
    expect(svc.list()).toEqual([]);
  });

  it("rm of a pack seen only through the lexical reading is pack_not_found, and nothing is removed", () => {
    const { spelled } = splitRoot();
    const { shelf, removed } = recordingShelf();
    const svc = new ContextPackLibraryService({ roots: [{ path: spelled, sourceType: "user_file" }], shelf, clock: systemClock });
    svc.scan();
    expect(() => svc.removeByRef("p")).toThrow(/not found/);
    expect(removed).toEqual([]);
  });

  it("refuses a root it cannot resolve as the OS would (a dangling link on the way)", () => {
    const root = realpathSync.native(scratch);
    symlinkSync(join(root, "gone"), join(root, "dangling"));
    const spelled = join(root, "dangling", "packs");
    const { shelf } = recordingShelf();
    const scan = new ContextPackLibraryService({ roots: [{ path: spelled, sourceType: "user_file" }], shelf, clock: systemClock }).scan();
    expect(scan.count).toBe(0);
    expect(scan.errors).toHaveLength(1);
    expect(must(scan.errors[0]).source).toBe(spelled);
    // Said once, with the resolver's reason and the OS error, not the resolver's sentence nested inside the scan's (ijg2 N1).
    expect(must(scan.errors[0]).error.match(/cannot be resolved/g)).toHaveLength(1);
    expect(must(scan.errors[0]).error).toContain("(dangling-symlink: ENOENT");
  });

  it("control: a plain symlinked root still scans and removes the pack it shows", () => {
    const root = realpathSync.native(scratch);
    pack(join(root, "real", "p"));
    symlinkSync(join(root, "real"), join(root, "alias"));
    const { shelf, removed } = recordingShelf();
    const svc = new ContextPackLibraryService({ roots: [{ path: join(root, "alias"), sourceType: "user_file" }], shelf, clock: systemClock });
    expect(svc.scan()).toEqual({ count: 1, errors: [] });
    svc.removeByRef("p");
    expect(removed).toEqual([join(root, "alias", "p")]);
  });

  it("control: a root that does not exist yet is skipped without an error, as before", () => {
    const { shelf } = recordingShelf();
    const scan = new ContextPackLibraryService({ roots: [{ path: join(scratch, "not-yet"), sourceType: "user_file" }], shelf, clock: systemClock }).scan();
    expect(scan).toEqual({ count: 0, errors: [] });
  });
});
