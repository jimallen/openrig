// workspaces-pocg.27 Slice 8a: filesystem mtime/modifiedAt port time values (Instant).
// Retires:
//   - domain/files/files-ports.ts#PathFacts.mtime: Instant
//   - domain/files/files-ports.ts#FileSnapshot.mtime: Instant
//   - domain/slices/slice-indexer.ts#SliceProofPacket.mtime: Instant
//   - domain/context-packs/profile-source-ports.ts#ProfileSourceShelf.modifiedAt(): Instant | undefined
// Compile-time type pins (zero suppression comments), AST declaration pins, and runtime/non-finite invariants.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import type { ContextPackShelf } from "../src/domain/context-packs/context-pack-ports.js";
import type { ProfileSourceShelf } from "../src/domain/context-packs/profile-source-ports.js";
import type { FileSnapshot, PathFacts } from "../src/domain/files/files-ports.js";
import {
  SliceIndexer,
  type SliceIndexerFiles,
  type SliceIndexerOpts,
  type SliceProofPacket,
} from "../src/domain/slices/slice-indexer.js";
import { parseInstant, type Instant } from "../src/domain/time-values.js";
import { createLibraryProfileSource } from "../src/adapters/library-profile-source.js";
import { NodeFileReader } from "../src/adapters/node-file-io.js";
import { nodeHealthEvidenceFiles } from "../src/adapters/node-health-files.js";
import { createNodeProfileSourceShelf } from "../src/adapters/node-profile-source-shelf.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

// Compile-time type pins: bare `string` must NOT be assignable to any of these 4 port time surfaces,
// and each must resolve to `Instant` (or `Instant | undefined`).
type ReadablePathFacts = Exclude<PathFacts, { kind: "unreadable" }>;
type PathFactsMtimeRejectsBareString = string extends ReadablePathFacts["mtime"] ? never : true;
type PathFactsMtimeIsInstant = ReadablePathFacts["mtime"] extends Instant ? true : never;
type FileSnapshotMtimeRejectsBareString = string extends FileSnapshot["mtime"] ? never : true;
type FileSnapshotMtimeIsInstant = FileSnapshot["mtime"] extends Instant ? true : never;
type SliceProofPacketMtimeRejectsBareString = string extends SliceProofPacket["mtime"] ? never : true;
type SliceProofPacketMtimeIsInstant = SliceProofPacket["mtime"] extends Instant ? true : never;
type ModifiedAtDefined = Exclude<ReturnType<ProfileSourceShelf["modifiedAt"]>, undefined>;
type ProfileSourceShelfModifiedAtRejectsBareString = string extends ModifiedAtDefined ? never : true;
type ProfileSourceShelfModifiedAtIsInstant = ModifiedAtDefined extends Instant ? true : never;

const TYPE_PINS: readonly [
  PathFactsMtimeRejectsBareString,
  PathFactsMtimeIsInstant,
  FileSnapshotMtimeRejectsBareString,
  FileSnapshotMtimeIsInstant,
  SliceProofPacketMtimeRejectsBareString,
  SliceProofPacketMtimeIsInstant,
  ProfileSourceShelfModifiedAtRejectsBareString,
  ProfileSourceShelfModifiedAtIsInstant,
] = [true, true, true, true, true, true, true, true];

function readAstMemberType(relPath: string, ownerName: string, memberName: string): string | null {
  const fullPath = join(process.cwd(), "src", relPath);
  const sf = ts.createSourceFile(fullPath, readFileSync(fullPath, "utf8"), ts.ScriptTarget.Latest, true);
  let found: string | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === ownerName) {
      for (const member of node.members) {
        if ((ts.isPropertySignature(member) || ts.isMethodSignature(member)) && ts.isIdentifier(member.name) && member.name.text === memberName) {
          found = member.type ? member.type.getText(sf) : null;
        }
      }
    } else if (ts.isTypeAliasDeclaration(node) && node.name.text === ownerName) {
      const checkTypeNode = (t: ts.TypeNode): void => {
        if (ts.isUnionTypeNode(t)) {
          for (const part of t.types) checkTypeNode(part);
        } else if (ts.isTypeLiteralNode(t)) {
          for (const member of t.members) {
            if (ts.isPropertySignature(member) && ts.isIdentifier(member.name) && member.name.text === memberName) {
              found = member.type ? member.type.getText(sf) : null;
            }
          }
        }
      };
      checkTypeNode(node.type);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function makeFakeSliceFiles(proofEntries: { name: string; mtimeMs: number | null }[]): SliceIndexerFiles {
  const root = "/fake/workspace/slices";
  const sliceDir = `${root}/alpha`;
  const evidenceRoot = "/fake/workspace/dogfood-evidence";
  const proofByPath = new Map(proofEntries.map((e) => [`${evidenceRoot}/${e.name}`, e.mtimeMs]));
  const sliceDoc = `---\nstatus: active\nrail_item: PL-001\n---\n# Alpha\n`;

  return {
    exists: (p) => p === root || p === sliceDir || p === `${sliceDir}/README.md` || p === evidenceRoot || proofByPath.has(p),
    isDirectory: (p) => p === root || p === sliceDir || p === evidenceRoot || proofByPath.has(p),
    listEntries: (p) => {
      if (p === root) return [{ name: "alpha", isDirectory: true, isFile: false }];
      if (p === sliceDir) return [{ name: "README.md", isDirectory: false, isFile: true }];
      if (p === evidenceRoot) return proofEntries.map((e) => ({ name: e.name, isDirectory: true, isFile: false }));
      if (proofByPath.has(p)) return [{ name: "proof.md", isDirectory: false, isFile: true }];
      return [];
    },
    listNames: (p) => {
      if (p === root) return ["alpha"];
      if (p === sliceDir) return ["README.md"];
      if (p === evidenceRoot) return proofEntries.map((e) => e.name);
      if (proofByPath.has(p)) return ["proof.md"];
      return [];
    },
    readText: (p) => (p === `${sliceDir}/README.md` ? sliceDoc : ""),
    statMtimeMs: (p) => {
      if (p === sliceDir) return Date.UTC(2026, 11, 1, 10, 0, 0);
      if (proofByPath.has(p)) return proofByPath.get(p) ?? null;
      return Date.UTC(2026, 11, 1, 10, 0, 0);
    },
  };
}

function makeIndexer(proofEntries: { name: string; mtimeMs: number | null }[]): SliceIndexer {
  const opts: SliceIndexerOpts = {
    slicesRoot: "/fake/workspace/slices",
    dogfoodEvidenceRoot: "/fake/workspace/dogfood-evidence",
    files: makeFakeSliceFiles(proofEntries),
    clock: nodeMonotonicClock,
    queueItems: {
      sliceMemberCreatedTimes: () => [],
      sliceMemberLatestUpdate: () => null,
      sliceMembershipShape: () => ({ tablePresent: true, tagsPresent: true }),
      sliceTaggedMembership: () => [],
      sliceFallbackMembership: () => [],
    },
  };
  return new SliceIndexer(opts);
}

describe("pocg.27 8a: PathFacts.mtime, FileSnapshot.mtime, SliceProofPacket.mtime, and ProfileSourceShelf.modifiedAt carry Instant", () => {
  it("AST type-check pin: all 4 port time signatures declare Instant (not bare string)", () => {
    expect(TYPE_PINS).toEqual([true, true, true, true, true, true, true, true]);
    expect(readAstMemberType("domain/files/files-ports.ts", "PathFacts", "mtime")).toBe("Instant");
    expect(readAstMemberType("domain/files/files-ports.ts", "FileSnapshot", "mtime")).toBe("Instant");
    expect(readAstMemberType("domain/slices/slice-indexer.ts", "SliceProofPacket", "mtime")).toBe("Instant");
    expect(readAstMemberType("domain/context-packs/profile-source-ports.ts", "ProfileSourceShelf", "modifiedAt")).toBe("Instant | undefined");
  });

  it("NodeFileReader.facts, NodeFileReader.snapshot, nodeHealthEvidenceFiles.resolution.facts, and NodeProfileSourceShelf.modifiedAt return canonical Instant values and keep JSON wire shape byte-identical", () => {
    const dir = mkdtempSync(join(tmpdir(), "pocg27-8a-"));
    try {
      const file = join(dir, "sample.md");
      writeFileSync(file, "hello\n", "utf8");

      const reader = new NodeFileReader();
      const facts = reader.facts(file);
      expect(facts.kind).toBe("file");
      if (facts.kind === "unreadable") throw new Error("expected readable facts");
      expect(parseInstant(facts.mtime)).toBe(facts.mtime);
      expect(JSON.parse(JSON.stringify({ mtime: facts.mtime }))).toEqual({ mtime: facts.mtime });

      const snap = reader.snapshot(file);
      expect(snap.kind).toBe("read");
      if (snap.kind !== "read") throw new Error("expected readable snapshot");
      expect(parseInstant(snap.snapshot.mtime)).toBe(snap.snapshot.mtime);

      const healthFiles = nodeHealthEvidenceFiles({ files: [], folders: [] });
      const healthFacts = healthFiles.resolution.facts(file);
      expect(healthFacts.kind).toBe("file");
      if (healthFacts.kind === "unreadable") throw new Error("expected readable health facts");
      expect(parseInstant(healthFacts.mtime)).toBe(healthFacts.mtime);

      const shelf = createNodeProfileSourceShelf();
      const mod = shelf.modifiedAt(file);
      expect(mod).toBeDefined();
      expect(parseInstant(must(mod))).toBe(mod);
      expect(shelf.modifiedAt(join(dir, "missing.md"))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("LibraryProfileSource.modifiedAt mints canonical Instant and returns undefined (never throws) on null, non-finite, or out-of-range modifiedMs", () => {
    const makeShelf = (modifiedMs: number | null): ContextPackShelf => stubOf<ContextPackShelf>({
      entryAt: () => "present",
      readFileText: () => "",
      physicalLocation: (p) => p,
      factsOf: () => (modifiedMs === null ? null : { sizeBytes: 1, modifiedMs }),
    });

    const validMs = Date.UTC(2026, 11, 7, 12, 0, 0, 500);
    const valid = createLibraryProfileSource(makeShelf(validMs)).modifiedAt("/pack/a.md");
    expect(valid).toBe("2026-12-07T12:00:00.500Z");
    expect(parseInstant(must(valid))).toBe(valid);

    for (const bad of [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e20, -1e20]) {
      expect(createLibraryProfileSource(makeShelf(bad)).modifiedAt("/pack/bad.md")).toBeUndefined();
    }
  });

  it("SliceIndexer.findProofPacket mints Instant for finite mtime and safely skips non-finite or out-of-range proof dir mtimes without throwing", () => {
    const validMs = Date.UTC(2026, 11, 5, 15, 30, 0, 250);
    const withMixed = makeIndexer([
      { name: "alpha-bad-nan", mtimeMs: Number.NaN },
      { name: "alpha-bad-inf", mtimeMs: Number.POSITIVE_INFINITY },
      { name: "alpha-bad-range", mtimeMs: 1e20 },
      { name: "alpha-good", mtimeMs: validMs },
    ]);
    const record = withMixed.get("alpha");
    expect(record?.proofPacket?.dirName).toBe("alpha-good");
    expect(record?.proofPacket?.mtime).toBe("2026-12-05T15:30:00.250Z");
    expect(parseInstant(must(must(record).proofPacket).mtime)).toBe(must(must(record).proofPacket).mtime);
    expect(record?.lastActivityAt).toBe("2026-12-05T15:30:00.250Z");

    const onlyBad = makeIndexer([
      { name: "alpha-bad-nan", mtimeMs: Number.NaN },
      { name: "alpha-bad-range", mtimeMs: 1e20 },
    ]);
    expect(onlyBad.get("alpha")?.proofPacket).toBeNull();
  });
});
