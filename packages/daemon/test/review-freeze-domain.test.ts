import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { composeMissionReview, composeSliceReview, type SliceComposeInputs } from "../src/domain/review/compose.js";
import { briefWriteMessage, freezeSlice, type ReviewFileWriter } from "../src/domain/review/freeze.js";
import type { ReviewFiles } from "../src/domain/review/review-files.js";
import type { ComposedMissionReview, ComposedSliceReview } from "../src/domain/review/types.js";
import { FileWriteError, type AllowlistRoot } from "../src/domain/files/ports.js";
import { must } from "./helpers/must.js";

const NOW = "2026-07-04T12:00:00.000Z";
const BRIEF_MTIME = "2026-07-01T08:30:00.000Z";

const WELL_FORMED_BRIEF = `---
id: OPR.M1
---
# m1 — Brief

## What & why

Hand-authored intent prose.

## Building

- stale building line

## Progress

- stale progress line

## Proven

- stale proven line

## Needs you

- stale needs-you line

## Pointers

- hand-authored pointer
`;

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeComposedSlice(overrides: {
  missionId?: string | null;
  stamped?: boolean;
} = {}): ComposedSliceReview {
  const inputs: SliceComposeInputs = {
    slice: {
      name: "01-alpha",
      id: "OPR.M1.01",
      title: "Alpha Slice",
      missionId: overrides.missionId === undefined ? "m1" : overrides.missionId,
    },
    readme: "## Intent\n\nShip alpha.\n",
    prd: "## Mini-requirements\n\n1. Deliver alpha\n",
    proofMd: null,
    artifacts: [],
    lockedArtifacts: [],
    mediaRefs: [],
    proofDirExists: false,
    attention: [],
    agents: [],
    activeQitemPresent: false,
    git: { mainTip: "tip123", mergeSha: "merge123", mergeIsAncestorOfTip: true, candidateBehindTip: 0 },
    approval: {
      spec: null,
      delivery: overrides.stamped === false
        ? null
        : {
            by: "founder@host",
            at: NOW,
            auditRowPresent: true,
          },
    },
    nowIso: NOW,
  };
  return composeSliceReview(inputs);
}

function makeComposedMission(slice: ComposedSliceReview): ComposedMissionReview {
  return composeMissionReview({
    mission: { name: "m1", id: "OPR.M1", title: "Mission One", intent: "Hand-authored intent prose." },
    slices: [{ review: slice, green: true }],
    missionAttention: [],
    agents: [],
    nowIso: NOW,
  });
}

function fakeReviewFiles(overrides: Partial<ReviewFiles> = {}): ReviewFiles {
  return {
    readText: () => "",
    readBytes: () => new Uint8Array(),
    readTextIfPresent: () => null,
    readBytesIfPresent: () => null,
    entries: () => [],
    modifiedAt: () => BRIEF_MTIME,
    exists: () => true,
    realPath: (p) => p,
    ...overrides,
  };
}

type CreateReq = Parameters<ReviewFileWriter["createAtomic"]>[0];
type WriteReq = Parameters<ReviewFileWriter["writeAtomic"]>[0];

function fakeWriter(opts: {
  alreadyFrozen?: boolean;
  createError?: Error;
  writeError?: Error;
} = {}) {
  const created: CreateReq[] = [];
  const written: WriteReq[] = [];
  const existing: Set<string> = new Set();
  const writer: ReviewFileWriter = {
    createAtomic(req) {
      created.push(req);
      if (opts.createError) throw opts.createError;
      const key = `${req.rootName}:${req.path}`;
      if (opts.alreadyFrozen || existing.has(key)) {
        throw new FileWriteError("target_exists", "already exists");
      }
      existing.add(key);
      return {
        absolutePath: `/workspace/${req.path}`,
        newMtime: NOW,
        newContentHash: sha256(req.content),
        byteCountDelta: req.content.length,
      };
    },
    writeAtomic(req) {
      written.push(req);
      if (opts.writeError) throw opts.writeError;
      return {
        absolutePath: `/workspace/${req.path}`,
        newMtime: NOW,
        newContentHash: sha256(req.content),
        byteCountDelta: 0,
      };
    },
  };
  return { writer, created, written };
}

describe("review domain freezeSlice (workspaces-pocg.38 F601)", () => {
  const allowlist: AllowlistRoot[] = [{ name: "ws", canonicalPath: "/workspace" }];

  it("first freeze of a well-formed, allowlisted brief updates the spine with optimistic lock; second freeze leaves it unchanged", () => {
    const composed = makeComposedSlice();
    const mission = makeComposedMission(composed);
    const { writer, created, written } = fakeWriter();
    let currentBrief = WELL_FORMED_BRIEF;
    let composeCalls = 0;
    let targetCalls = 0;
    const missionBrief = {
      composeMission(missionId: string) {
        composeCalls++;
        expect(missionId).toBe("m1");
        return mission;
      },
      missionBriefTarget(missionId: string) {
        targetCalls++;
        expect(missionId).toBe("m1");
        return { briefPath: "/workspace/missions/m1/MISSION_BRIEF.md", content: currentBrief };
      },
    };

    const first = freezeSlice({
      files: fakeReviewFiles(),
      composed,
      sliceDir: "/workspace/missions/m1/slices/01-alpha",
      mediaRefs: [],
      allowlist,
      writeService: writer,
      actor: "approver@host",
      identityProvenance: "seat-credential:v1",
      missionBrief,
    });

    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.alreadyFrozen).toBe(false);
    expect(first.briefWrite).toEqual({ kind: "updated" });
    expect(briefWriteMessage(first.briefWrite)).toBe("spine updated");
    expect(created).toHaveLength(1);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      rootName: "ws",
      path: "missions/m1/MISSION_BRIEF.md",
      expectedMtime: BRIEF_MTIME,
      expectedContentHash: sha256(WELL_FORMED_BRIEF),
      actor: "approver@host",
      identityProvenance: "seat-credential:v1",
    });
    expect(must(written[0]).content).toContain("Hand-authored intent prose.");
    expect(must(written[0]).content).toContain("- hand-authored pointer");
    expect(must(written[0]).content).not.toContain("stale building line");
    expect(must(written[0]).content).toContain("01-alpha");

    // Simulate the updated brief now on disk and run a second freeze (idempotent re-invoke).
    currentBrief = must(written[0]).content;
    const composeBeforeSecond = composeCalls;
    const targetBeforeSecond = targetCalls;

    const second = freezeSlice({
      files: fakeReviewFiles(),
      composed,
      sliceDir: "/workspace/missions/m1/slices/01-alpha",
      mediaRefs: [],
      allowlist,
      writeService: writer,
      actor: "approver@host",
      identityProvenance: "seat-credential:v1",
      missionBrief,
    });

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.alreadyFrozen).toBe(true);
    expect(second.briefWrite).toEqual({ kind: "not_applicable", reason: "already_frozen" });
    expect(briefWriteMessage(second.briefWrite)).toBeNull();
    expect(written).toHaveLength(1);
    expect(composeCalls).toBe(composeBeforeSecond);
    expect(targetCalls).toBe(targetBeforeSecond);
  });

  it("skips brief write when slice has no missionId", () => {
    const composed = makeComposedSlice({ missionId: null });
    const { writer, written } = fakeWriter();
    let queried = false;

    const res = freezeSlice({
      files: fakeReviewFiles(),
      composed,
      sliceDir: "/workspace/slices/01-alpha",
      mediaRefs: [],
      allowlist,
      writeService: writer,
      actor: "approver@host",
      missionBrief: {
        composeMission: () => { queried = true; return null; },
        missionBriefTarget: () => { queried = true; return null; },
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.briefWrite).toEqual({ kind: "not_applicable", reason: "no_mission" });
    expect(briefWriteMessage(res.briefWrite)).toBeNull();
    expect(queried).toBe(false);
    expect(written).toHaveLength(0);
  });

  it("returns brief_absent when composeMission or missionBriefTarget returns null", () => {
    const composed = makeComposedSlice();
    const mission = makeComposedMission(composed);

    for (const [label, source] of [
      ["missing mission", { composeMission: () => null, missionBriefTarget: () => ({ briefPath: "/workspace/missions/m1/MISSION_BRIEF.md", content: WELL_FORMED_BRIEF }) }],
      ["missing brief", { composeMission: () => mission, missionBriefTarget: () => null }],
    ] as const) {
      const { writer, written } = fakeWriter();
      const res = freezeSlice({
        files: fakeReviewFiles(),
        composed,
        sliceDir: "/workspace/missions/m1/slices/01-alpha",
        mediaRefs: [],
        allowlist,
        writeService: writer,
        actor: "approver@host",
        missionBrief: source,
      });
      expect(res.ok, label).toBe(true);
      if (!res.ok) return;
      expect(res.briefWrite, label).toEqual({ kind: "not_applicable", reason: "brief_absent" });
      expect(briefWriteMessage(res.briefWrite), label).toBeNull();
      expect(written, label).toHaveLength(0);
    }
  });

  it("skips a malformed MISSION_BRIEF.md without writing", () => {
    const composed = makeComposedSlice();
    const mission = makeComposedMission(composed);
    const { writer, written } = fakeWriter();

    const res = freezeSlice({
      files: fakeReviewFiles(),
      composed,
      sliceDir: "/workspace/missions/m1/slices/01-alpha",
      mediaRefs: [],
      allowlist,
      writeService: writer,
      actor: "approver@host",
      missionBrief: {
        composeMission: () => mission,
        missionBriefTarget: () => ({ briefPath: "/workspace/missions/m1/MISSION_BRIEF.md", content: "# Malformed\n\n## Random\n\nnope\n" }),
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.briefWrite).toEqual({ kind: "skipped_malformed_schema" });
    expect(briefWriteMessage(res.briefWrite)).toBe(
      "skipped: MISSION_BRIEF.md does not carry the pinned exact-order schema (generation never guess-rewrites a malformed brief)",
    );
    expect(written).toHaveLength(0);
  });

  it("reports unchanged and skips writeAtomic when the brief spine is already current", () => {
    const composed = makeComposedSlice();
    const mission = makeComposedMission(composed);
    const { writer: firstWriter, written: firstWritten } = fakeWriter();
    freezeSlice({
      files: fakeReviewFiles(),
      composed,
      sliceDir: "/workspace/missions/m1/slices/01-alpha",
      mediaRefs: [],
      allowlist,
      writeService: firstWriter,
      actor: "approver@host",
      missionBrief: {
        composeMission: () => mission,
        missionBriefTarget: () => ({ briefPath: "/workspace/missions/m1/MISSION_BRIEF.md", content: WELL_FORMED_BRIEF }),
      },
    });
    const upToDate = must(firstWritten[0]).content;

    const { writer, written } = fakeWriter();
    const res = freezeSlice({
      files: fakeReviewFiles(),
      composed,
      sliceDir: "/workspace/missions/m1/slices/01-alpha",
      mediaRefs: [],
      allowlist,
      writeService: writer,
      actor: "approver@host",
      missionBrief: {
        composeMission: () => mission,
        missionBriefTarget: () => ({ briefPath: "/workspace/missions/m1/MISSION_BRIEF.md", content: upToDate }),
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.briefWrite).toEqual({ kind: "unchanged" });
    expect(briefWriteMessage(res.briefWrite)).toBe("spine unchanged");
    expect(written).toHaveLength(0);
  });

  it("skips without calling modifiedAt or writeAtomic when mission folder is outside OPENRIG_FILES_ALLOWLIST", () => {
    const composed = makeComposedSlice();
    const mission = makeComposedMission(composed);
    const { writer, written } = fakeWriter();
    const sliceOnlyAllowlist: AllowlistRoot[] = [{ name: "slice-only", canonicalPath: "/workspace/missions/m1/slices" }];
    let statCalls = 0;

    const res = freezeSlice({
      files: fakeReviewFiles({
        modifiedAt: () => { statCalls++; return BRIEF_MTIME; },
      }),
      composed,
      sliceDir: "/workspace/missions/m1/slices/01-alpha",
      mediaRefs: [],
      allowlist: sliceOnlyAllowlist,
      writeService: writer,
      actor: "approver@host",
      missionBrief: {
        composeMission: () => mission,
        missionBriefTarget: () => ({ briefPath: "/workspace/missions/m1/MISSION_BRIEF.md", content: WELL_FORMED_BRIEF }),
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.briefWrite).toEqual({ kind: "skipped_outside_allowlist" });
    expect(briefWriteMessage(res.briefWrite)).toBe("skipped: mission folder not under OPENRIG_FILES_ALLOWLIST");
    expect(statCalls).toBe(0);
    expect(written).toHaveLength(0);
  });

  it("keeps the freeze succeeded when the brief write throws (best-effort invariant)", () => {
    const composed = makeComposedSlice();
    const mission = makeComposedMission(composed);
    const { writer } = fakeWriter({ writeError: new Error("conflict on disk") });

    const res = freezeSlice({
      files: fakeReviewFiles(),
      composed,
      sliceDir: "/workspace/missions/m1/slices/01-alpha",
      mediaRefs: [],
      allowlist,
      writeService: writer,
      actor: "approver@host",
      missionBrief: {
        composeMission: () => mission,
        missionBriefTarget: () => ({ briefPath: "/workspace/missions/m1/MISSION_BRIEF.md", content: WELL_FORMED_BRIEF }),
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.alreadyFrozen).toBe(false);
    expect(res.briefWrite).toEqual({ kind: "failed", message: "conflict on disk" });
    expect(briefWriteMessage(res.briefWrite)).toBe("failed (freeze unaffected): conflict on disk");
  });

  it("does not touch the mission brief when the slice export freeze fails", () => {
    const unstamped = makeComposedSlice({ stamped: false });
    const { writer, written } = fakeWriter();
    let queried = false;

    const res = freezeSlice({
      files: fakeReviewFiles(),
      composed: unstamped,
      sliceDir: "/workspace/missions/m1/slices/01-alpha",
      mediaRefs: [],
      allowlist,
      writeService: writer,
      actor: "approver@host",
      missionBrief: {
        composeMission: () => { queried = true; return null; },
        missionBriefTarget: () => { queried = true; return null; },
      },
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe("stamp_missing");
    expect(queried).toBe(false);
    expect(written).toHaveLength(0);
  });
});
