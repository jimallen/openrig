// workspaces-pocg.15: SliceRecord.lastActivityAt (Instant | null) and OpenToolCall.startedAt (Instant).
// Compile-time type pins (no suppression comments) plus runtime boundary & damaged-input invariants.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  openToolCallsIn,
  type OpenToolCall,
} from "../src/domain/agent-activity-store.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { openCallsIn, type SeatTurnEvent } from "../src/domain/codex-open-calls.js";
import { CodexRolloutOpenCalls, codexRolloutEvent } from "../src/adapters/codex-rollout-open-calls.js";
import {
  SliceIndexer,
  type SliceIndexerFiles,
  type SliceIndexerOpts,
  type SliceListEntry,
  type SliceRecord,
} from "../src/domain/slices/slice-indexer.js";
import { activityTimeOf, instantOf, parseInstant, type Instant } from "../src/domain/time-values.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";

// Compile-time type pins: bare `string` must NOT be assignable to any of these fields.
type SliceRecordLastActivityRejectsBareString =
  string extends SliceRecord["lastActivityAt"] ? never : true;
type SliceListEntryLastActivityRejectsBareString =
  string extends SliceListEntry["lastActivityAt"] ? never : true;
type OpenToolCallStartedAtRejectsBareString =
  string extends OpenToolCall["startedAt"] ? never : true;
type SeatTurnEventCallStartedAtRejectsBareString =
  string extends Extract<SeatTurnEvent, { kind: "call_started" }>["at"] ? never : true;

const TYPE_PINS: readonly [
  SliceRecordLastActivityRejectsBareString,
  SliceListEntryLastActivityRejectsBareString,
  OpenToolCallStartedAtRejectsBareString,
  SeatTurnEventCallStartedAtRejectsBareString,
] = [true, true, true, true];

function makeFakeSliceFiles(opts: {
  sliceMtimeMs: number | null;
  proofMtimeMs?: number;
}): SliceIndexerFiles {
  const root = "/fake/workspace/slices";
  const sliceDir = `${root}/alpha`;
  const evidenceRoot = "/fake/workspace/dogfood-evidence";
  const proofDir = `${evidenceRoot}/alpha-proof`;
  const sliceDoc = `---\nstatus: active\nrail_item: PL-001\n---\n# Alpha\n`;

  return {
    exists: (p) => p === root || p === sliceDir || p === `${sliceDir}/README.md`
      || (opts.proofMtimeMs !== undefined && (p === evidenceRoot || p === proofDir || p === `${proofDir}/proof.md`)),
    isDirectory: (p) => p === root || p === sliceDir || (opts.proofMtimeMs !== undefined && (p === evidenceRoot || p === proofDir)),
    listEntries: (p) => {
      if (p === root) return [{ name: "alpha", isDirectory: true, isFile: false }];
      if (p === sliceDir) return [{ name: "README.md", isDirectory: false, isFile: true }];
      if (opts.proofMtimeMs !== undefined && p === evidenceRoot) {
        return [{ name: "alpha-proof", isDirectory: true, isFile: false }];
      }
      if (opts.proofMtimeMs !== undefined && p === proofDir) {
        return [{ name: "proof.md", isDirectory: false, isFile: true }];
      }
      return [];
    },
    listNames: (p) => {
      if (p === root) return ["alpha"];
      if (p === sliceDir) return ["README.md"];
      if (opts.proofMtimeMs !== undefined && p === evidenceRoot) return ["alpha-proof"];
      if (opts.proofMtimeMs !== undefined && p === proofDir) return ["proof.md"];
      return [];
    },
    readText: (p) => (p === `${sliceDir}/README.md` ? sliceDoc : ""),
    statMtimeMs: (p) => {
      if (p === sliceDir) return opts.sliceMtimeMs;
      if (opts.proofMtimeMs !== undefined && (p === proofDir || p === `${proofDir}/proof.md`)) {
        return opts.proofMtimeMs;
      }
      return null;
    },
  };
}

function makeFakeQueueItems(opts: {
  latestUpdate: Instant | null;
  hasQitem?: boolean;
}): SliceIndexerOpts["queueItems"] {
  const taggedRows = opts.hasQitem
    ? [{
        qitemId: mintQitemId("qitem-alpha-1"),
        tags: JSON.stringify(["slice:alpha"]),
        tsCreated: "2030-02-01T00:00:00.000Z",
      }]
    : [];
  return {
    sliceMemberCreatedTimes: () => [],
    sliceMemberLatestUpdate: () => opts.latestUpdate,
    sliceMembershipShape: () => ({ tablePresent: true, tagsPresent: true }),
    sliceTaggedMembership: () => taggedRows,
    sliceFallbackMembership: () => [],
  };
}

describe("workspaces-pocg.15: SliceRecord.lastActivityAt & OpenToolCall.startedAt", () => {
  it("compile-time type pins reject bare string on all four target fields", () => {
    expect(TYPE_PINS).toEqual([true, true, true, true]);
  });

  describe("SliceRecord.lastActivityAt (Instant | null)", () => {
    it("returns canonical Instant for the max of slice mtime, qitem update, and proof packet mtime", () => {
      const sliceMs = Date.parse("2030-02-01T10:00:00.000Z");
      const proofMs = Date.parse("2030-02-02T10:00:00.000Z");
      const latest = parseInstant("2030-02-03T10:00:00.000Z");
      const indexer = new SliceIndexer({
        slicesRoot: "/fake/workspace/slices",
        dogfoodEvidenceRoot: "/fake/workspace/dogfood-evidence",
        queueItems: makeFakeQueueItems({ hasQitem: true, latestUpdate: latest }),
        files: makeFakeSliceFiles({ sliceMtimeMs: sliceMs, proofMtimeMs: proofMs }),
        clock: nodeMonotonicClock,
      });

      const rec = indexer.get("alpha");
      expect(rec).not.toBeNull();
      expect(must(rec).lastActivityAt).toBe("2030-02-03T10:00:00.000Z");
      expect(parseInstant(must(must(rec).lastActivityAt))).toBe("2030-02-03T10:00:00.000Z");

      const list = indexer.list();
      expect(list).toHaveLength(1);
      expect(must(list[0]).lastActivityAt).toBe("2030-02-03T10:00:00.000Z");
    });

    it("returns null when slice mtime is absent and there are no qitems or proof packets", () => {
      const indexer = new SliceIndexer({
        slicesRoot: "/fake/workspace/slices",
        dogfoodEvidenceRoot: null,
        queueItems: makeFakeQueueItems({ hasQitem: false, latestUpdate: null }),
        files: makeFakeSliceFiles({ sliceMtimeMs: null }),
        clock: nodeMonotonicClock,
      });

      const rec = indexer.get("alpha");
      expect(rec).not.toBeNull();
      expect(must(rec).lastActivityAt).toBeNull();
      expect(must(indexer.list()[0]).lastActivityAt).toBeNull();
    });

    it("does not throw or poison valid proof mtime when statMtimeMs returns a non-finite number", () => {
      const proofMs = Date.parse("2030-02-02T10:00:00.000Z");
      const indexer = new SliceIndexer({
        slicesRoot: "/fake/workspace/slices",
        dogfoodEvidenceRoot: "/fake/workspace/dogfood-evidence",
        queueItems: makeFakeQueueItems({ hasQitem: false, latestUpdate: null }),
        files: makeFakeSliceFiles({ sliceMtimeMs: Number.NaN, proofMtimeMs: proofMs }),
        clock: nodeMonotonicClock,
      });

      const rec = indexer.get("alpha");
      expect(rec).not.toBeNull();
      expect(must(rec).lastActivityAt).toBe("2030-02-02T10:00:00.000Z");
      expect(parseInstant(must(must(rec).lastActivityAt))).toBe("2030-02-02T10:00:00.000Z");
    });
  });

  describe("OpenToolCall.startedAt (Instant)", () => {
    it("codexRolloutEvent normalizes valid non-canonical RFC3339 timestamps to canonical Instant and drops invalid ones", () => {
      const noMs = JSON.stringify({
        timestamp: "2031-03-04T16:04:42Z",
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "c-no-ms", name: "exec" },
      });
      const withOffset = JSON.stringify({
        timestamp: "2031-03-04T18:04:41+02:00",
        type: "response_item",
        payload: { type: "function_call", call_id: "c-offset", name: "shell" },
      });
      const bad = JSON.stringify({
        timestamp: "not-a-time",
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "c-bad", name: "exec" },
      });

      const eNoMs = codexRolloutEvent(noMs);
      const eOffset = codexRolloutEvent(withOffset);
      expect(codexRolloutEvent(bad)).toBeNull();

      expect(eNoMs).toEqual({ kind: "call_started", callId: "c-no-ms", tool: "exec", at: "2031-03-04T16:04:42.000Z" });
      expect(eOffset).toEqual({ kind: "call_started", callId: "c-offset", tool: "shell", at: "2031-03-04T16:04:41.000Z" });

      // Both parse strictly as canonical Instant and sort oldest-first.
      const calls = openCallsIn([must(eNoMs), must(eOffset)]);
      expect(calls).toEqual([
        { tool: "shell", callId: "c-offset", startedAt: "2031-03-04T16:04:41.000Z" },
        { tool: "exec", callId: "c-no-ms", startedAt: "2031-03-04T16:04:42.000Z" },
      ]);
      for (const c of calls) expect(parseInstant(c.startedAt)).toBe(c.startedAt);
    });

    it("CodexRolloutOpenCalls.openToolCalls returns canonical Instant values from a rollout file", () => {
      const dir = mkdtempSync(join(tmpdir(), "pocg15-codex-"));
      try {
        const file = join(dir, "rollout.jsonl");
        writeFileSync(file, [
          JSON.stringify({ timestamp: "2031-03-04T16:04:40Z", type: "event_msg", payload: { type: "task_started" } }),
          JSON.stringify({ timestamp: "2031-03-04T16:04:45Z", type: "response_item", payload: { type: "custom_tool_call", call_id: "c2", name: "exec" } }),
          JSON.stringify({ timestamp: "2031-03-04T18:04:43+02:00", type: "response_item", payload: { type: "function_call", call_id: "c1", name: "shell" } }),
        ].join("\n") + "\n");

        const calls = new CodexRolloutOpenCalls(() => file).openToolCalls({ sessionName: mintSessionName("cx@rig") });
        expect(calls).toEqual([
          { tool: "shell", callId: "c1", startedAt: "2031-03-04T16:04:43.000Z" },
          { tool: "exec", callId: "c2", startedAt: "2031-03-04T16:04:45.000Z" },
        ]);
        for (const c of calls) expect(parseInstant(c.startedAt)).toBe(c.startedAt);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("openToolCallsIn normalizes valid eventAt to canonical Instant and skips a damaged eventAt without dropping valid sibling calls", () => {
      const mkPre = (toolCallId: string, tool: string, eventAt: string): { activity: AgentActivity } => ({
        activity: {
          state: "running",
          reason: "pre_tool_use",
          evidenceSource: "runtime_hook",
          sampledAt: instantOf(new Date("2031-03-04T16:05:00.000Z")),
          evidence: tool,
          eventAt: activityTimeOf(eventAt),
          rawEvent: "PreToolUse",
          rawSubtype: tool,
          toolCallId,
        },
      });

      const calls = openToolCallsIn([
        mkPre("c-damaged", "Bash", "not-a-timestamp"),
        mkPre("c-valid", "Read", "2031-03-04T16:04:42Z"),
      ]);
      expect(calls).toEqual([
        { tool: "Read", callId: "c-valid", startedAt: "2031-03-04T16:04:42.000Z" },
      ]);
      expect(parseInstant(must(calls[0]).startedAt)).toBe("2031-03-04T16:04:42.000Z");
    });
  });
});
