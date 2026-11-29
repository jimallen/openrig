import { RSI_EVENT_POLICIES, type EventPredicate, type RsiEventPolicy } from "../src/domain/rsi/event-policy.js";
import { afterEach, expect, it } from "vitest";
import { cleanupFixtures, fixture, stamp } from "./rsi-a2b-fixture.js";

afterEach(cleanupFixtures);

it("lets the domain change the event hit and class without changing the facts adapter", () => {
  const f = fixture();
  f.event("watchdog.evaluation_fired", { jobId: "job-a", deliveryStatus: "ok" }, stamp(1));
  const { connection, eventFacts } = f.deps();
  try {
    const policy = {
      eventType: "watchdog.evaluation_fired",
      subject: "jobId",
      universe: { kind: "always" },
      hit: { kind: "equal", field: "deliveryStatus", value: "ok" },
      classes: [{ when: { kind: "equal", field: "deliveryStatus", value: "ok" }, label: "healthy" }],
      otherwise: "other",
    } as const;
    const rows = eventFacts.groups(policy, stamp(24));
    expect(rows).toMatchObject([{ k: "job-a", cls: "healthy", hit: 1, n: 1 }]);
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
    expect(read({ ...base, universe: { kind: "always" } }).some((r) => r.k === "chief@rig")).toBe(true);
    expect(read(base)).toContainEqual(expect.objectContaining({ k: "worker@rig", cls: "needs_input", hit: 0 }));
    expect(read({ ...base, hit: changeWindow(base.hit, 10) })).toContainEqual(expect.objectContaining({ k: "worker@rig", cls: "needs_input", hit: 1 }));
    const watchdog = RSI_EVENT_POLICIES["watchdog-failures"];
    expect(read(watchdog)).toContainEqual(expect.objectContaining({ k: "job-a", cls: "failed", hit: 1 }));
    expect(read({ ...watchdog, classes: [{ when: { kind: "always" }, label: "changed-class" }] })).toContainEqual(expect.objectContaining({ k: "job-a", cls: "changed-class", hit: 1 }));
  } finally { connection.get().close(); }
});

function changeWindow(predicate: EventPredicate, hours: number): EventPredicate {
  switch (predicate.kind) {
    case "nextActivity": return { ...predicate, withinHours: hours };
    case "and": case "or": return { ...predicate, terms: predicate.terms.map((term) => changeWindow(term, hours)) };
    case "not": return { ...predicate, term: changeWindow(predicate.term, hours) };
    default: return predicate;
  }
}
