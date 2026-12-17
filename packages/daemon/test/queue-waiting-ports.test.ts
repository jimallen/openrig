import { queueClock } from "./helpers/queue-clock.js";
// workspaces-m0u9: the waiting view is a domain read over the queue's own ports. No database is opened here: every fact the
// view reads comes from an in-memory fake of a port (the queue item, its transition history, its armed wakes, the timer job,
// the recovery owner), so the rules it applies are the domain's, not a query's.
import { describe, expect, it } from "vitest";
import { readWaitingView, type WaitingSources, type WaitTimerJob } from "../src/domain/queue/queue-waiting.js";
import type { WaitingItem } from "../src/domain/queue-items.js";
import { qitemId, type QitemId } from "../src/domain/qitem-id.js";
import { parseInstant, storedTimeOf, type StoredTime } from "../src/domain/time-values.js";
import { DEFAULT_SETTINGS } from "../src/domain/user-settings/settings-store.js";

const ID = qitemId("qitem-20261126-aaaa");
const BLOCKER = qitemId("qitem-20261126-bbbb");

function item(over: Partial<WaitingItem> = {}): WaitingItem {
  return { qitemId: ID, sourceSession: "lead@rig", destinationSession: "impl@rig", state: "pending", blockedOn: null,
    closureRequiredAt: null, tsCreated: { at: parseInstant("2026-11-26T01:00:00.000Z"), text: "2026-11-26T01:00:00.000Z" }, ...over };
}

function job(over: Partial<WaitTimerJob> = {}): WaitTimerJob {
  return { jobId: "wd-1", state: "active", policy: "periodic-reminder", specYaml: "{}", registeredAt: parseInstant("2026-11-26T02:00:00.000Z"),
    intervalSeconds: 600, scanIntervalSeconds: null, lastEvaluationAt: null, lastEvaluationUnreadable: false, ...over };
}

interface Fakes {
  items?: WaitingItem[];
  meaningful?: Record<string, { id: number; at: StoredTime }>;
  returnedToPending?: Record<string, StoredTime>;
  armed?: Record<string, string[]>;
  jobs?: WaitTimerJob[];
  owner?: () => string | null;
}

function sources(f: Fakes): WaitingSources {
  return {
    clock: queueClock(() => new Date()),
    items: { waitingItemOf: (id) => f.items?.find((i) => i.qitemId === id) ?? null },
    transitions: {
      lastMeaningfulOf: (id: QitemId) => f.meaningful?.[id] ?? null,
      lastReturnToPendingOf: (id: QitemId) => f.returnedToPending?.[id] ?? null,
    },
    wakes: { armedWakeRefsOf: (id: QitemId) => f.armed?.[id] ?? [] },
    jobs: { getById: (jobId) => f.jobs?.find((j) => j.jobId === jobId) ?? null },
    recoveryOwner: f.owner ?? (() => null),
  };
}

describe("workspaces-m0u9: readWaitingView reads the queue's ports, not a database", () => {
  it("an item it cannot find has no waiting view", () => {
    expect(readWaitingView(sources({}), ID, undefined, DEFAULT_SETTINGS)).toBeNull();
  });

  it("a pending item is actionable since it last returned to pending, as the store holds that time", () => {
    const view = readWaitingView(sources({ items: [item()], returnedToPending: { [ID]: { at: null, text: "2026-11-26 03:00:00" } } }), ID, undefined, DEFAULT_SETTINGS);
    expect(view?.actionableSince).toBe("2026-11-26 03:00:00");
  });

  it("a pending item that never left pending is actionable since it was created", () => {
    const view = readWaitingView(sources({ items: [item()] }), ID, undefined, DEFAULT_SETTINGS);
    expect(view?.actionableSince).toBe("2026-11-26T01:00:00.000Z");
    expect(view?.nextBackstop.dueAt).toBe("2026-11-26T02:00:00.000Z");
  });

  it("projects the scheduler's retry time for a periodic timer", () => {
    const timer = job({ lastEvaluationAt: parseInstant("2026-11-26T02:00:00.000Z"), lastFireAtText: null,
      deliveryRetryAnchor: null, deliveryRetryCount: 1, deliveryRetryDueAt: parseInstant("2026-11-26T02:01:00.000Z") });
    const view = readWaitingView(sources({ items: [item({ state: "blocked" })], armed: { [ID]: ["wd-1"] }, jobs: [timer] }), ID, undefined, DEFAULT_SETTINGS);
    expect(view?.nextBackstop.dueAt).toBe("2026-11-26T02:01:00.000Z");
  });

  it("a blocked item's last meaningful change is its blocker's, and the blocker's owner and state are shown", () => {
    const view = readWaitingView(sources({
      items: [item({ state: "blocked", blockedOn: BLOCKER }), item({ qitemId: BLOCKER, destinationSession: "qa@rig", state: "in-progress" })],
      meaningful: { [ID]: { id: 1, at: storedTimeOf("2026-11-26T01:00:00.000Z") }, [BLOCKER]: { id: 7, at: storedTimeOf("2026-11-26T04:00:00.000Z") } },
    }), ID, undefined, DEFAULT_SETTINGS);
    expect(view?.lastMeaningfulChange).toEqual({ id: 7, at: "2026-11-26T04:00:00.000Z" });
    expect(view?.blocker).toEqual({ ref: BLOCKER, owner: "qa@rig", state: "in-progress" });
    expect(view?.nextBackstop.mechanism).toBe("blocker-transition / queue-stuck-sweep");
  });

  it("the wait timer is the newest armed wake whose job is active, not the newest armed wake", () => {
    const view = readWaitingView(sources({
      items: [item({ state: "blocked" })],
      armed: { [ID]: ["wd-stopped", "wd-1", "wd-older"] },
      jobs: [job({ jobId: "wd-stopped", state: "stopped" }), job(), job({ jobId: "wd-older" })],
    }), ID, undefined, DEFAULT_SETTINGS);
    expect(view?.nextBackstop.mechanism).toBe("watchdog:wd-1");
    expect(view?.nextBackstop.dueAt).toBe("2026-11-26T02:10:00.000Z");
  });

  it("an armed wake whose job is gone is passed over", () => {
    const view = readWaitingView(sources({ items: [item({ state: "blocked" })], armed: { [ID]: ["wd-gone"] } }), ID, undefined, DEFAULT_SETTINGS);
    expect(view?.nextBackstop.mechanism).toBe("UNVERIFIED: no timed backstop");
  });

  it("the deadline is shown as the store holds it", () => {
    const view = readWaitingView(sources({ items: [item({ state: "done", closureRequiredAt: { at: null, text: "2026-11-27 09:00:00" } })] }), ID, undefined, DEFAULT_SETTINGS);
    expect(view?.deadlineAt).toBe("2026-11-27 09:00:00");
  });

  it("an in-progress item's recovery owner comes from the resolver, and a failing resolver leaves the owner", () => {
    const owned = readWaitingView(sources({ items: [item({ state: "in-progress" })], owner: () => "cos@rig" }), ID, undefined, DEFAULT_SETTINGS);
    expect(owned?.nextBackstop.owner).toBe("cos@rig");
    const failing = readWaitingView(sources({ items: [item({ state: "in-progress" })], owner: () => { throw new Error("no routing evidence"); } }), ID, undefined, DEFAULT_SETTINGS);
    expect(failing?.nextBackstop.owner).toBe("impl@rig");
  });
});
