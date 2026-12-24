import { describe, expect, it, vi } from "vitest";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import type { CodexThreadLook, ContextUsageSources } from "../src/domain/context-usage-sources.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { FakeContextUsageRecords } from "./helpers/fake-context-usage-records.js";
import { codexSeatHomePath } from "../src/domain/provider/ports.js";

const sample = { context_window: { used_percentage: 67, remaining_percentage: 33, context_window_size: 200000 },
  session_id: "session-1", session_name: "owner@rig", sampled_at: timeTextOf("1970-01-02T00:00:00.000Z") };
const sources: ContextUsageSources = {
  getSidecarPath: (session) => `fixture:${session}`,
  readSidecar: () => ({ ok: true, data: sample }),
  invalidateOccupantSidecar: () => { return; },
  readCodexThread: () => ({ rolloutPath: "fixture:transcript" }),
  lookForCodexThread: () => ({ kind: "found", rolloutPath: "fixture:transcript" }),
  readLatestCodexTokenCount: () => ({ timestamp: timeTextOf("1970-01-02T00:00:00.000Z"), payload: { type: "token_count", info: { last_token_usage: { total_tokens: 50 }, model_context_window: 100 } } }),
};
const opts = { host: { homeDir: () => "fixture-home" }, stateDir: "fixture-state", clock: systemClock };

describe("context usage through in-memory ports", () => {
  it("returns the source's sidecar path for the requested seat", () => {
    const store = new ContextUsageStore(new FakeContextUsageRecords(), opts, sources);
    expect(store.getSidecarPath("owner@rig")).toBe("fixture:owner@rig");
  });
  it("forwards sidecar invalidation for the retiring seat", () => {
    const invalidate = vi.fn(); const store = new ContextUsageStore(new FakeContextUsageRecords(), opts, { ...sources, invalidateOccupantSidecar: invalidate });
    store.invalidateOccupantSidecar(sessionName("owner@rig"));
    expect(invalidate).toHaveBeenCalledExactlyOnceWith("owner@rig");
  });
  it("forwards thread and selected home when resolving a transcript", () => {
    const readThread = vi.fn(() => ({ rolloutPath: "fixture:transcript" }));
    const store = new ContextUsageStore(new FakeContextUsageRecords(), opts, { ...sources, readCodexThread: readThread });
    expect(store.readCodexTranscriptPath("thread-1", "fixture:home")).toBe("fixture:transcript");
    expect(readThread).toHaveBeenCalledExactlyOnceWith("thread-1", "fixture:home");
  });
  // 43k2.59 (verify-qa gate-fix re-review F1, F2): which home a seat's Codex thread is read in. A fake source keyed by home: undefined is the
  // shared home (the daemon's CODEX_HOME, else HOME/.codex); each named home is a seat's own (codexSeatHomePath).
  describe("a seat's Codex thread record: its own home first, then the shared one, and no other seat's", () => {
    const seat = sessionName("cx@r");
    const ownHome = codexSeatHomePath(opts.stateDir, seat);
    const otherHome = codexSeatHomePath(opts.stateDir, "other@r");
    const homes = (records: Map<string | undefined, string>) => {
      const calls: (string | undefined)[] = [];
      const readCodexThread = (threadId: string, codexHome?: string) => {
        calls.push(codexHome);
        const rolloutPath = threadId === "thread-1" ? records.get(codexHome) : undefined;
        return rolloutPath === undefined ? null : { rolloutPath };
      };
      return { store: new ContextUsageStore(new FakeContextUsageRecords(), opts, { ...sources, readCodexThread }), calls };
    };

    it("F1: when both homes hold the thread, the seat's own copy is the answer (the order is the requirement; copies can differ in staleness)", () => {
      const { store } = homes(new Map([[ownHome, "/seat-home/rollout.jsonl"], [undefined, "/shared-home/rollout.jsonl"]]));
      expect(store.readSeatCodexTranscriptPath("thread-1", seat)).toBe("/seat-home/rollout.jsonl");
      expect(store.readCodexAndNormalize({ threadId: "thread-1", sessionName: seat }).transcriptPath).toBe("/seat-home/rollout.jsonl");
    });

    it("a look that acts on absence stops at the seat's own home unless the thread is not there: a copy in the shared home may be older", () => {
      const held: CodexThreadLook = { kind: "held" }, absent: CodexThreadLook = { kind: "absent" };
      const own: CodexThreadLook = { kind: "found", rolloutPath: "/seat-home/rollout.jsonl" }, shared: CodexThreadLook = { kind: "found", rolloutPath: "/shared-home/rollout.jsonl" };
      const lookWith = (inOwn: CodexThreadLook, inShared: CodexThreadLook) => new ContextUsageStore(new FakeContextUsageRecords(), opts, { ...sources,
        lookForCodexThread: (thread, home) => (thread !== "thread-1" ? absent : home === ownHome ? inOwn : home === undefined ? inShared : absent) }).lookForSeatCodexRollout("thread-1", seat);
      expect(lookWith(held, shared)).toEqual(held);
      expect(lookWith(own, held)).toEqual(own);
      expect(lookWith(absent, shared)).toEqual(shared);
      expect(lookWith(absent, held)).toEqual(held);
      expect(lookWith(absent, absent)).toEqual(absent);
    });

    it("control: a thread only in the shared home is found there", () => {
      const { store } = homes(new Map([[undefined, "/shared-home/rollout.jsonl"]]));
      expect(store.readSeatCodexTranscriptPath("thread-1", seat)).toBe("/shared-home/rollout.jsonl");
    });

    it("F2: a thread recorded only in another seat's home is not found, and no home but this seat's own and the shared one is read", () => {
      const { store, calls } = homes(new Map([[otherHome, "/other-seat/rollout.jsonl"]]));
      expect(store.readSeatCodexTranscriptPath("thread-1", seat)).toBeNull();
      expect(store.readCodexAndNormalize({ threadId: "thread-1", sessionName: seat }).transcriptPath).toBeNull();
      expect(calls.length).toBeGreaterThan(0);  // control: the lookup did read
      for (const home of calls) expect([ownHome, undefined], String(home)).toContain(home);
    });
  });

  it("normalizes a seat sidecar supplied by the source port", () => {
    const store = new ContextUsageStore(new FakeContextUsageRecords(), opts, sources);
    expect(store.readAndNormalize("owner@rig")).toMatchObject({ availability: "known", usedPercentage: 67, sessionName: "owner@rig", fresh: false });
  });
  it("normalizes a Codex observation supplied by the source port", () => {
    const store = new ContextUsageStore(new FakeContextUsageRecords(), opts, sources);
    expect(store.readCodexAndNormalize({ threadId: "thread-1", sessionName: sessionName("owner@rig") })).toMatchObject({ availability: "known", usedPercentage: 50, transcriptPath: "fixture:transcript", fresh: false });
  });
  it("retains an unreadable sampled time without treating it as fresh", () => {
    const store = new ContextUsageStore(new FakeContextUsageRecords(), opts, sources);
    const id = nodeId("context-test-node"); store.persist(id, store.normalizeSample({ ...sample, sampled_at: timeTextOf("damaged-time") }));
    expect(store.getForNode(id, "owner@rig")).toMatchObject({ sampledAt: "damaged-time", fresh: false, availability: "known" });
    expect(store.getForNodes([{ nodeId: id, currentSessionName: sessionName("owner@rig") }]).get(id)).toMatchObject({ sampledAt: "damaged-time", fresh: false });
  });
  it("persists and reads a seat sample through the records port", () => {
    const store = new ContextUsageStore(new FakeContextUsageRecords(), opts, sources);
    const id = nodeId("context-test-node"); store.persist(id, store.normalizeSample(sample));
    expect(store.getForNode(id, "owner@rig")).toMatchObject({ availability: "known", usedPercentage: 67, sessionName: "owner@rig" });
    expect(store.getForNodes([{ nodeId: id, currentSessionName: sessionName("owner@rig") }]).get(id)).toMatchObject({ availability: "known", usedPercentage: 67 });
  });
});
