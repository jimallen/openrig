import { RSI_EVENT_POLICIES, RsiUnknownEventPolicyError, type RsiEventPolicy } from "../src/domain/rsi/event-policy.js";
import { afterEach, expect, it } from "vitest";
import { cleanupFixtures, fixture, stamp } from "./rsi-a2b-fixture.js";

afterEach(cleanupFixtures);

it("lets the domain change a watchdog hit and class without changing the adapter", () => {
  const f = fixture();
  f.event("watchdog.evaluation_fired", { jobId: "job-a", deliveryStatus: "ok" }, stamp(1));
  const { connection, eventFacts } = f.deps();
  try {
    const base = RSI_EVENT_POLICIES["watchdog-failures"];
    expect(eventFacts.groups(base, stamp(24))).toMatchObject([{ k: "job-a", cls: "ok", hit: 0, n: 1 }]);
    expect(eventFacts.groups({ ...base, failureStatus: "ok", knownStatuses: [] }, stamp(24)))
      .toMatchObject([{ k: "job-a", cls: "other", hit: 1, n: 1 }]);
  } finally { connection.get().close(); }
});

it("applies domain-selected exemptions, answer window and classes through the same adapter", () => {
  const f = fixture();
  f.seatNode({ seat: "chief@rig", agentRef: "team/chief-of-staff" });
  f.activity({ seat: "chief@rig", rawEvent: "PermissionRequest", state: "needs_input", hoursAgo: 2 });
  f.activity({ seat: "worker@rig", rawEvent: "Notification", rawSubtype: "permission_prompt", state: "needs_input", hoursAgo: 13, generation: "gen" });
  f.activity({ seat: "worker@rig", rawEvent: "PostToolUse", rawSubtype: "AskUserQuestion", state: "running", hoursAgo: 2, generation: "gen" });
  f.fired({ jobId: "job-a", deliveryStatus: "failed", hoursAgo: 1 });
  const { connection, eventFacts } = f.deps();
  try {
    const base = RSI_EVENT_POLICIES["permission-stalls"];
    const read = (policy: RsiEventPolicy) => eventFacts.groups(policy, stamp(24));
    expect(read(base).some((r) => r.k === "chief@rig")).toBe(false);
    expect(read({ ...base, excludedCoordinatorSuffixes: [] }).some((r) => r.k === "chief@rig")).toBe(true);
    expect(read(base)).toContainEqual(expect.objectContaining({ k: "worker@rig", cls: "needs_input", hit: 0 }));
    expect(read({ ...base, answerWindowSeconds: 10 * 60 * 60 })).toContainEqual(expect.objectContaining({ k: "worker@rig", cls: "needs_input", hit: 1 }));
    const watchdog = RSI_EVENT_POLICIES["watchdog-failures"];
    expect(read(watchdog)).toContainEqual(expect.objectContaining({ k: "job-a", cls: "failed", hit: 1 }));
    expect(read({ ...watchdog, knownStatuses: ["ok", "retained"] })).toContainEqual(expect.objectContaining({ k: "job-a", cls: "other", hit: 1 }));
  } finally { connection.get().close(); }
});

it("uses the compaction policy's identity event and provenance for the cross-check facts", () => {
  const f = fixture();
  f.event("alternate.identity", { provenance: "alternate" }, stamp(1));
  f.event("alternate.identity", { provenance: "hook" }, stamp(1));
  f.event("alternate.identity", "{broken", stamp(1));
  const { connection, eventFacts } = f.deps();
  try {
    const policy = { ...RSI_EVENT_POLICIES.compactions, identityEventType: "alternate.identity", identityProvenance: "alternate" };
    expect(eventFacts.hookIdentities(stamp(24), policy)).toBe(1);
    expect(eventFacts.hookIdentities(stamp(24), { ...policy, identityProvenance: "missing" })).toBe(0);
    expect(eventFacts.unreadableIdentities(stamp(24), policy)).toBe(1);
    expect(eventFacts.unreadableIdentities(stamp(24), RSI_EVENT_POLICIES.compactions)).toBe(0);
  } finally { connection.get().close(); }
});

it.each([false, true])("refuses unknown policy fields and kinds before reading rows (populated=%s)", (populated) => {
  const f = fixture();
  if (populated) f.fired({ jobId: "known", deliveryStatus: "failed", hoursAgo: 1 });
  const { connection, eventFacts } = f.deps();
  try {
    const base = RSI_EVENT_POLICIES["watchdog-failures"];
    expect(eventFacts.groups(base, stamp(24))).toHaveLength(populated ? 1 : 0);
    const badField = { ...base }; Reflect.set(badField, "subject", "not-a-field");
    const badKind = { ...base }; Reflect.set(badKind, "kind", "not-a-detector");
    const holder = { policy: base };
    for (const bad of [null, "not-a-policy", badField, badKind]) {
      Reflect.set(holder, "policy", bad);
      expect(() => eventFacts.groups(holder.policy, stamp(24))).toThrow(RsiUnknownEventPolicyError);
    }
    const wrongCompaction = { ...RSI_EVENT_POLICIES.compactions }; Reflect.set(wrongCompaction, "kind", "watchdog-failures");
    const wrongPermission = { ...RSI_EVENT_POLICIES["permission-stalls"] }; Reflect.set(wrongPermission, "kind", "compactions");
    expect(() => eventFacts.hookIdentities(stamp(24), wrongCompaction)).toThrow(RsiUnknownEventPolicyError);
    expect(() => eventFacts.blindSeats(wrongPermission)).toThrow(RsiUnknownEventPolicyError);
  } finally { connection.get().close(); }
});
