import { describe, expect, it } from "vitest";
import { latestRestoreSource, selectRestoreSource, type RestoreSourceCandidate } from "../src/domain/restore-source-policy.js";
import { rigId } from "../src/domain/rig-id.js";
import type { Snapshot, SnapshotData } from "../src/domain/snapshot-repository.js";
import { storedInstantMs, timeTextOf } from "../src/domain/time-values.js";

const RIG = rigId("rig-1");
const NOW = Date.parse("2026-10-01T00:00:00Z");

function data(): SnapshotData {
  return {
    rig: { id: RIG, name: "r01", createdAt: timeTextOf("2026-01-01"), updatedAt: timeTextOf("2026-01-01") },
    nodes: [], edges: [], sessions: [], checkpoints: {},
  };
}

function candidate(id: string, kind: string, createdAt: string, insertionOrder: number, storedRig = RIG): RestoreSourceCandidate {
  const snapshot: Snapshot = { id, rigId: storedRig, kind, status: "complete", data: data(), createdAt: timeTextOf(createdAt) };
  return { id, rigId: storedRig, snapshot, createdAtMs: storedInstantMs(createdAt), insertionOrder };
}

describe("restore source policy", () => {
  it("prefers the freshest crash-insurance capture, breaking equal-time ties by insertion", () => {
    const sources = [
      candidate("manual-new", "manual", "2026-09-30 04:00:00", 4),
      candidate("pre-down-old", "auto-pre-down", "2026-09-30 01:00:00", 1),
      candidate("periodic-first", "auto-periodic", "2026-09-30 02:00:00", 2),
      candidate("periodic-last", "auto-periodic", "2026-09-30 02:00:00", 3),
    ];
    expect(latestRestoreSource(sources)?.id).toBe("periodic-last");
    const automatic = sources.find((source) => source.id === latestRestoreSource(sources)?.id);
    const selection = selectRestoreSource(RIG, sources, undefined, undefined,
      automatic?.snapshot ? { snapshot: automatic.snapshot, createdAtMs: automatic.createdAtMs } : null, NOW);
    expect(selection.ok && selection.selection.newerUsableAlternative?.snapshotId).toBe("manual-new");
  });

  it("ranks an unreadable time last, while a damaged capture is never usable", () => {
    const malformed = candidate("bad-time", "auto-pre-down", "not-a-moment", 3);
    const damaged = { ...candidate("damaged", "auto-periodic", "2026-09-30 03:00:00", 2), snapshot: null };
    const good = candidate("good", "manual", "2026-09-30 01:00:00", 1);
    const sources = [malformed, damaged, good];
    expect(latestRestoreSource(sources)?.id).toBe("good");
    const explicit = selectRestoreSource(RIG, sources, malformed.id, malformed, null, NOW);
    expect(explicit.ok && explicit.snapshot.id).toBe("bad-time");
    expect(explicit.ok && explicit.selection.ageMs).toBeNaN();
    expect(latestRestoreSource([malformed, damaged])?.id).toBe("bad-time");
    expect(selectRestoreSource(RIG, sources, damaged.id, damaged, null, NOW)).toMatchObject({ ok: false, code: "snapshot_unusable" });
  });

  it("distinguishes a missing source from another rig's source before inspecting usability", () => {
    const other = candidate("other", "manual", "2026-09-30 01:00:00", 1, rigId("rig-2"));
    expect(selectRestoreSource(RIG, [], "missing", undefined, null, NOW)).toMatchObject({ ok: false, code: "snapshot_not_found" });
    expect(selectRestoreSource(RIG, [], other.id, other, null, NOW)).toMatchObject({ ok: false, code: "snapshot_wrong_rig" });
    expect(selectRestoreSource(RIG, [], undefined, undefined, null, NOW)).toMatchObject({ ok: false, code: "no_usable_snapshot" });
  });
});
