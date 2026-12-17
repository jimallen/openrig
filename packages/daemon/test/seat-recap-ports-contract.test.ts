// workspaces-egy6.1 S3b: the seat recap shelf's promises (domain/context-packs/seat-recap-ports.ts).
// One contract table runs against the node adapter and the in-memory fake, so the fake cannot drift from what the adapter promises.
// Then the domain (store functions, rebuild priming chain) is driven through the fakes alone.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createNodeRestorePendingMarkerSource, createNodeSeatRecapShelf } from "../src/adapters/node-seat-recap-shelf.js";
import { buildRebuildPrimingChain } from "../src/domain/rebuild-priming-chain.js";
import type { RecapLayout, SeatRecapShelf } from "../src/domain/context-packs/seat-recap-ports.js";
import { archiveName, listRecapChain, RECAP_FILENAME, resolveAuthoredRecapPointer, writeSeatRecap } from "../src/domain/context-packs/seat-recap-store.js";
import { instantOf } from "../src/domain/time-values.js";
import { FakeRestorePendingMarkers, FakeSeatRecapShelf } from "./helpers/seat-recap-fakes.js";
import { must } from "./helpers/must.js";

const layoutAt = (stamp: string): RecapLayout => ({ currentName: "RECAP.md", chainDirName: "recap-superseded", archiveNameFor: (attempt) => archiveName(stamp, attempt) });

interface Harness {
  shelf: SeatRecapShelf;
  seatDir: string;
  readCurrent(): string;
  readArchive(name: string): string;
  /** Put a file at the archive name a publish would pick first, as another writer would have. */
  plantArchive(name: string, text: string): void;
  /** Every file name left in the seat directory and its chain directory (staging leftovers show here). */
  leftovers(): string[];
  /** Make the next publish fail while it archives. */
  breakArchive(): void;
}

function nodeHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "s3b-recap-contract-"));
  afterAll(() => { try { chmodSync(join(root, "seat", "recap-superseded"), 0o700); } catch { /* absent */ } rmSync(root, { recursive: true, force: true }); });
  const seatDir = join(root, "seat");
  mkdirSync(seatDir, { recursive: true });
  return {
    shelf: createNodeSeatRecapShelf(),
    seatDir,
    readCurrent: () => readFileSync(join(seatDir, "RECAP.md"), "utf8"),
    readArchive: (name) => readFileSync(join(seatDir, "recap-superseded", name), "utf8"),
    plantArchive: (name, text) => { mkdirSync(join(seatDir, "recap-superseded"), { recursive: true }); writeFileSync(join(seatDir, "recap-superseded", name), text); },
    leftovers: () => [...readdirSync(seatDir).filter((n) => n !== "recap-superseded"), ...(readdirSync(seatDir).includes("recap-superseded") ? readdirSync(join(seatDir, "recap-superseded")).map((n) => `recap-superseded/${n}`) : [])].sort(),
    // A chain directory nothing can be created in, as on a read-only disk.
    breakArchive: () => { chmodSync(join(seatDir, "recap-superseded"), 0o500); },
  };
}

function fakeHarness(): Harness {
  const shelf = new FakeSeatRecapShelf();
  const seatDir = "/seat";
  return {
    shelf,
    seatDir,
    readCurrent: () => must(shelf.files.get("/seat/RECAP.md")),
    readArchive: (name) => must(shelf.files.get(`/seat/recap-superseded/${name}`)),
    plantArchive: (name, text) => { shelf.files.set(`/seat/recap-superseded/${name}`, text); },
    leftovers: () => [...shelf.files.keys()].map((k) => k.slice("/seat/".length)).sort(),
    breakArchive: () => { shelf.failArchive = new Error("fixture archive failure"); },
  };
}

describe.each([["node adapter", nodeHarness], ["in-memory fake", fakeHarness]] as const)("SeatRecapShelf contract: %s", (_name, make) => {
  const h = make();

  it("the first publish writes the current recap and archives nothing", () => {
    h.shelf.publishCurrent(h.seatDir, "first", layoutAt("000000000000001"));
    expect(h.shelf.hasCurrent(h.seatDir, "RECAP.md")).toBe(true);
    expect(h.readCurrent()).toBe("first");
    expect(h.shelf.chainFileNames(h.seatDir, "recap-superseded")).toEqual([]);
    expect(h.leftovers()).toEqual(["RECAP.md"]);
  });

  it("a second publish archives the previous recap byte-for-byte under the domain's name, then replaces the current", () => {
    h.shelf.publishCurrent(h.seatDir, "second\nwith a second line", layoutAt("000000000000002"));
    expect(h.readCurrent()).toBe("second\nwith a second line");
    expect(h.readArchive("RECAP-000000000000002.md")).toBe("first");
    expect(h.shelf.chainFileNames(h.seatDir, "recap-superseded")).toEqual(["RECAP-000000000000002.md"]);
    expect(h.leftovers()).toEqual(["RECAP.md", "recap-superseded/RECAP-000000000000002.md"]);
  });

  it("a name collision advances the attempt and never replaces the existing archive", () => {
    h.plantArchive("RECAP-000000000000003.md", "another writer's archive");
    h.shelf.publishCurrent(h.seatDir, "third", layoutAt("000000000000003"));
    expect(h.readArchive("RECAP-000000000000003.md")).toBe("another writer's archive");
    expect(h.readArchive("RECAP-000000000000003-2.md")).toBe("second\nwith a second line");
    expect(h.readCurrent()).toBe("third");
  });

  it("an archive failure leaves the current recap untouched and no superseded file or staging file behind", () => {
    const before = h.leftovers();
    const current = h.readCurrent();
    h.breakArchive();
    expect(() => { h.shelf.publishCurrent(h.seatDir, "never published", layoutAt("000000000000004")); }).toThrow();
    expect(h.readCurrent()).toBe(current);
    expect(h.leftovers().filter((n) => !before.includes(n))).toEqual([]);
  });

  it("the chain lists nothing for a seat that has none", () => {
    expect(h.shelf.chainFileNames(`${h.seatDir}-absent`, "recap-superseded")).toEqual([]);
    expect(h.shelf.hasCurrent(`${h.seatDir}-absent`, "RECAP.md")).toBe(false);
  });
});

describe("the store's functions driven through the in-memory shelf alone", () => {
  const GOOD = "## Recent Decisions\nwe chose X";

  it("supersedes a recap into the chain with the injected clock's stamp, read once", () => {
    const shelf = new FakeSeatRecapShelf();
    let reads = 0;
    const clock = { now: () => { reads++; return instantOf(new Date(42)); } };
    writeSeatRecap(shelf, { seatDir: "/s", content: GOOD, clock });
    expect(reads).toBe(0);
    writeSeatRecap(shelf, { seatDir: "/s", content: `${GOOD}\nmore`, clock });
    expect(reads).toBe(1);
    expect(listRecapChain(shelf, "/s")).toEqual([{ path: "/s/recap-superseded/RECAP-000000000000042.md", supersededAtMs: 42, sequence: 1 }]);
    expect(shelf.files.get("/s/recap-superseded/RECAP-000000000000042.md")).toBe(GOOD);
  });

  it("refuses an unaddressable recap before the shelf is asked, leaving the seat untouched", () => {
    const shelf = new FakeSeatRecapShelf();
    expect(() => { writeSeatRecap(shelf, { seatDir: "/s", content: "## Same\na\n## Same\nb", clock: { now: () => instantOf(new Date(0)) } }); }).toThrow(/not addressable/);
    expect(shelf.files.size).toBe(0);
  });

  it("resolves the authored recap pointer from the shelf: present with chain depth, or a named absence", () => {
    const shelf = new FakeSeatRecapShelf();
    const absent = resolveAuthoredRecapPointer(shelf, "dev@rig", "/top");
    expect("absentReason" in absent && absent.absentReason).toContain("/top/rigs/rig/seats/dev");
    shelf.files.set(`/top/rigs/rig/seats/dev/${RECAP_FILENAME}`, GOOD);
    shelf.files.set("/top/rigs/rig/seats/dev/recap-superseded/RECAP-000000000000001.md", "old");
    expect(resolveAuthoredRecapPointer(shelf, "dev@rig", "/top")).toEqual({ address: "seat:RECAP.md", chainLength: 1 });
  });

  it("an archive name round-trips through the chain parser (one definition feeds both)", () => {
    const shelf = new FakeSeatRecapShelf();
    shelf.files.set(`/s/recap-superseded/${archiveName("000000000000007", 3)}`, "x");
    expect(listRecapChain(shelf, "/s")).toEqual([{ path: "/s/recap-superseded/RECAP-000000000000007-3.md", supersededAtMs: 7, sequence: 3 }]);
  });
});

describe("the rebuild priming chain driven through the in-memory ports alone", () => {
  const opts = { topologyRoot: "/top", openrigHome: "/home" };
  const seatDir = "/top/rigs/r/seats/dev";

  it("declares recap, lessons, then superseded recaps newest first, with no marker leg when there is none", () => {
    const shelf = new FakeSeatRecapShelf();
    shelf.files.set(`${seatDir}/recap-superseded/RECAP-000000000000001.md`, "a");
    shelf.files.set(`${seatDir}/recap-superseded/RECAP-000000000000002.md`, "b");
    const result = buildRebuildPrimingChain({ shelf, markers: new FakeRestorePendingMarkers() }, "dev@r", opts);
    expect("artifacts" in result && result.artifacts.map((a) => a.address)).toEqual([
      `${seatDir}/RECAP.md`,
      `${seatDir}/LEARNED.md`,
      `${seatDir}/recap-superseded/RECAP-000000000000002.md`,
      `${seatDir}/recap-superseded/RECAP-000000000000001.md`,
    ]);
  });

  it("names a valid marker's packet, and names an invalid marker as invalid rather than guessing", () => {
    const markers = new FakeRestorePendingMarkers();
    const shelf = new FakeSeatRecapShelf();
    const markerPath = "/home/compaction/restore-pending/dev@r.json";
    markers.texts.set(markerPath, JSON.stringify({ outputDir: "/packets/p1", createdAt: "t" }));
    const ok = buildRebuildPrimingChain({ shelf, markers }, "dev@r", opts);
    expect("artifacts" in ok && ok.artifacts.map((a) => a.address)).toContain("/packets/p1");
    markers.texts.set(markerPath, "");
    const empty = buildRebuildPrimingChain({ shelf, markers }, "dev@r", opts);
    expect("artifacts" in empty && empty.artifacts.find((a) => a.address === markerPath)?.label, "an empty marker is named invalid").toContain("INVALID (unparseable)");
    markers.texts.set(markerPath, "{not json");
    const bad = buildRebuildPrimingChain({ shelf, markers }, "dev@r", opts);
    expect("artifacts" in bad && bad.artifacts.find((a) => a.address === markerPath)?.label).toContain("INVALID (unparseable)");
  });

  it("the node marker source returns the text or null", () => {
    const root = mkdtempSync(join(tmpdir(), "s3b-marker-"));
    try {
      const source = createNodeRestorePendingMarkerSource();
      expect(source.read(join(root, "none.json"))).toBeNull();
      writeFileSync(join(root, "m.json"), "{}");
      expect(source.read(join(root, "m.json"))).toBe("{}");
      writeFileSync(join(root, "empty.json"), "");
      expect(source.read(join(root, "empty.json")), "an empty marker is text, not absence").toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
