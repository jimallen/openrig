import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
// workspaces-pocg.9 U5: the classification policy (lease manager, attempt ledger, project classifier) driven through in-memory fakes of its ports, with no
// database. The three write paths are DECIDER ports: the store reads the facts, the domain's pure decide chooses, the store applies. The fakes below do exactly that
// over Maps, so every row here would fail at the base, where the same policy opened SQLite itself.
import { describe, it, expect, vi } from "vitest";
import { ClassifierLeaseManager, ClassifierLeaseError, type ClassifierLease } from "../src/domain/classifier-lease-manager.js";
import { ClassificationAttemptLedger, ClassificationAttemptError, type AttemptIdentity, type ClassificationAttempt, type EligiblePage } from "../src/domain/classification-attempts.js";
import { ProjectClassifier, ProjectClassifierError, type ProjectClassification } from "../src/domain/project-classifier.js";
import type {
  BeginDecision, BeginFacts, BeginOutcome, ClassificationAttempts, ClassifierLeases, EligibleQuery, FinishDecision, FinishFacts, FinishOutcome,
  NewClassifierLease, ProjectClassifications, RecordDecision, RecordFacts, RecordOutcome, RecordRequest,
} from "../src/domain/classification-ports.js";
import type { PersistedEvent, RigEvent } from "../src/domain/rig-event-types.js";
import { mintEvidenceEpoch, storedTimeOf, type Instant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const T0 = Date.parse("2026-11-23T10:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function persisted(event: RigEvent, seq: number): PersistedEvent {
  return { ...event, seq, createdAt: iso(T0) };
}

class FakeLeases implements ClassifierLeases {
  readonly rows: Map<string, ClassifierLease> = new Map();
  readonly events: RigEvent[] = [];
  findActive(): ClassifierLease | null { return [...this.rows.values()].find((l) => l.state === "active") ?? null; }
  findById(id: string): ClassifierLease | null { return this.rows.get(id) ?? null; }
  list(opts: { classifierSession?: string; limit: number }): ClassifierLease[] {
    return [...this.rows.values()].filter((l) => !opts.classifierSession || l.classifierSession === opts.classifierSession).reverse().slice(0, opts.limit);
  }
  private put(lease: NewClassifierLease): void {
    this.rows.set(lease.leaseId, { ...lease, acquiredAt: storedTimeOf(lease.acquiredAt), expiresAt: storedTimeOf(lease.expiresAt), lastHeartbeat: storedTimeOf(lease.acquiredAt), state: "active", reclaimedBySession: null, reclaimReason: null });
  }
  private log(event: RigEvent): PersistedEvent { this.events.push(event); return persisted(event, this.events.length); }
  issue(lease: NewClassifierLease, acquired: RigEvent): PersistedEvent { this.put(lease); return this.log(acquired); }
  replaceExpired(expiredId: string, expired: RigEvent, lease: NewClassifierLease, acquired: RigEvent): PersistedEvent[] {
    this.setState(expiredId, "expired");
    const first = this.log(expired);
    this.put(lease);
    return [first, this.log(acquired)];
  }
  expire(id: string, events: RigEvent[]): PersistedEvent[] { this.setState(id, "expired"); return events.map((e) => this.log(e)); }
  reclaim(id: string, by: string, reason: string, event: RigEvent): PersistedEvent {
    const cur = this.rows.get(id);
    if (cur?.state === "active") this.rows.set(id, { ...cur, state: "reclaimed", reclaimedBySession: by, reclaimReason: reason });
    return this.log(event);
  }
  extend(id: string, lastHeartbeat: Instant, expiresAt: Instant): void {
    const cur = this.rows.get(id);
    if (cur) this.rows.set(id, { ...cur, lastHeartbeat: storedTimeOf(lastHeartbeat), expiresAt: storedTimeOf(expiresAt) });
  }
  private setState(id: string, state: ClassifierLease["state"]): void {
    const cur = this.rows.get(id);
    if (cur?.state === "active") this.rows.set(id, { ...cur, state });
  }
}

const key = (i: AttemptIdentity): string => [i.streamItemId, i.classifierVersion, i.taxonomyVersion, i.evidenceEpoch].join("|");

class FakeAttempts implements ClassificationAttempts {
  private readonly leases: FakeLeases;
  readonly rows: Map<string, ClassificationAttempt> = new Map();
  readonly streamItems: Set<string> = new Set(["item-1"]);
  readonly classified: Map<string, string> = new Map();
  writes = 0;
  decides = 0;
  lastQuery: EligibleQuery | null = null;
  constructor(leases: FakeLeases) {
    this.leases = leases;
  }
  private byId(id: string): ClassificationAttempt | null { return [...this.rows.values()].find((a) => a.attemptId === id) ?? null; }
  private store(a: ClassificationAttempt): ClassificationAttempt { this.rows.set(key(a), a); this.writes += 1; return a; }
  begin(identity: AttemptIdentity, decide: (facts: BeginFacts) => BeginDecision): BeginOutcome {
    this.decides += 1;
    const decision = decide({
      activeLease: this.leases.findActive(),
      streamItemExists: this.streamItems.has(identity.streamItemId),
      classifiedProjectId: this.classified.get(identity.streamItemId) ?? null,
      existing: this.rows.get(key(identity)) ?? null,
    });
    if (decision.kind === "refuse") return { kind: "refused", error: decision.error };
    if (decision.kind === "insert") {
      const a = decision.attempt;
      return { kind: "started", attempt: this.store({
        attemptId: a.attemptId, streamItemId: a.streamItemId, classifierVersion: a.classifierVersion, taxonomyVersion: a.taxonomyVersion, evidenceEpoch: a.evidenceEpoch,
        status: "in_flight", attemptCount: 1, executionId: a.executionId, leaseId: a.leaseId, classifierSession: a.classifierSession, retryAfter: null, reason: null,
        createdAt: storedTimeOf(a.at), updatedAt: storedTimeOf(a.at),
      }) };
    }
    const cur = must(this.byId(decision.attemptId));
    if (decision.kind === "exhaust") {
      this.store({ ...cur, status: "exhausted", retryAfter: null, updatedAt: storedTimeOf(decision.at), reason: cur.reason ?? decision.reasonIfNone });
      return { kind: "exhausted", attemptId: decision.attemptId };
    }
    if (typeof cur.attemptCount !== "number") throw new Error("cannot reissue with unavailable attempt count");
    return { kind: "started", attempt: this.store({
      ...cur, status: "in_flight", attemptCount: cur.attemptCount + 1, executionId: decision.executionId, leaseId: decision.leaseId,
      classifierSession: decision.classifierSession, retryAfter: null, updatedAt: storedTimeOf(decision.at),
    }) };
  }
  finish(attemptId: string, decide: (facts: FinishFacts) => FinishDecision): FinishOutcome {
    this.decides += 1;
    const decision = decide({ activeLease: this.leases.findActive(), attempt: this.byId(attemptId) });
    if (decision.kind === "refuse") return { kind: "refused", error: decision.error };
    const cur = must(this.byId(attemptId));
    return { kind: "finished", attempt: this.store({ ...cur, status: decision.status, reason: decision.reason, retryAfter: decision.retryAfter, updatedAt: storedTimeOf(decision.at) }) };
  }
  eligible(query: EligibleQuery): EligiblePage | { kind: "unknown_cursor" } {
    this.lastQuery = query;
    return query.afterSortKey === "bad" ? { kind: "unknown_cursor" } : { items: [], nextAfterSortKey: null };
  }
  getById(attemptId: string): ClassificationAttempt | null { return this.byId(attemptId); }
}

class FakeClassifications implements ProjectClassifications {
  private readonly leases: FakeLeases;
  private readonly attempts: FakeAttempts;
  readonly rows: Map<string, ProjectClassification> = new Map();
  readonly streamItems: Set<string> = new Set(["item-1", "item-2"]);
  settled: { attemptId: string; at: string }[] = [];
  seq = 0;
  constructor(leases: FakeLeases, attempts: FakeAttempts) {
    this.leases = leases;
    this.attempts = attempts;
  }
  record(request: RecordRequest, decide: (facts: RecordFacts) => RecordDecision): RecordOutcome {
    const decision = decide({
      activeLease: this.leases.findActive(),
      streamItemExists: this.streamItems.has(request.streamItemId),
      duplicateOfExists: request.duplicateOfStreamItemId === undefined ? null : this.streamItems.has(request.duplicateOfStreamItemId),
      existing: [...this.rows.values()].find((p) => p.streamItemId === request.streamItemId) ?? null,
      attempt: request.attemptId === undefined ? null : this.attempts.getById(request.attemptId),
    });
    if (decision.kind === "refuse") return { kind: "refused", error: decision.error };
    if (decision.settleAttempt) this.settled.push(decision.settleAttempt);
    this.rows.set(decision.classification.projectId, decision.classification);
    this.seq += 1;
    return { kind: "recorded", classification: decision.classification, event: persisted(decision.event, this.seq) };
  }
  getById(id: string): ProjectClassification | null { return this.rows.get(id) ?? null; }
  getByStreamItemId(id: string): ProjectClassification | null { return [...this.rows.values()].find((p) => p.streamItemId === id) ?? null; }
  list(): ProjectClassification[] { return [...this.rows.values()]; }
}

function world(opts: { ttlMs?: number; retryBudget?: number } = {}) {
  let now = T0;
  const clock = () => new Date(now);
  const tick = (ms: number) => { now += ms; };
  const notified: PersistedEvent[] = [];
  const bus = { notifySubscribers: (e: PersistedEvent) => { notified.push(e); } };
  const leasesStore = new FakeLeases();
  const attemptsStore = new FakeAttempts(leasesStore);
  const classificationsStore = new FakeClassifications(leasesStore, attemptsStore);
  const alive = { value: true };
  const manager = new ClassifierLeaseManager(leasesStore, bus, { ttlMs: opts.ttlMs ?? 60_000, clock: c5ClockFromDate(clock), isAlive: () => alive.value });
  const ledger = new ClassificationAttemptLedger(attemptsStore, manager, {
    clock: c5ClockFromDate(clock), retryBudget: opts.retryBudget ?? 3, baseBackoffMs: 1_000, maxBackoffMs: 3_000, inFlightTimeoutMs: 4_000,
  });
  const classifier = new ProjectClassifier(classificationsStore, bus, manager, { clock: c5ClockFromDate(clock) });
  return { tick, notified, leasesStore, attemptsStore, classificationsStore, manager, ledger, classifier, alive };
}

const ID: AttemptIdentity = { streamItemId: "item-1", classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: mintEvidenceEpoch("0") };
const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return (e as { code?: string }).code ?? `non-coded:${String(e)}`; }
  return "no-throw";
};

describe("ClassifierLeaseManager over a fake ClassifierLeases", () => {
  it("acquire stores an active lease with its acquired event, notifies after the write, and is idempotent for the holder", () => {
    const w = world();
    const lease = w.manager.acquire("c@rig");
    expect(lease).toMatchObject({ classifierSession: "c@rig", state: "active", acquiredAt: storedTimeOf(iso(T0)), expiresAt: storedTimeOf(iso(T0 + 60_000)), lastHeartbeat: storedTimeOf(iso(T0)) });
    expect(w.leasesStore.events.map((e) => e.type)).toEqual(["classifier.lease_acquired"]);
    expect(w.notified.map((e) => e.type)).toEqual(["classifier.lease_acquired"]);
    expect(w.manager.acquire("c@rig").leaseId).toBe(lease.leaseId);
    expect(w.leasesStore.events).toHaveLength(1);
  });

  it("another session cannot acquire while the lease is held (lease_held, nothing written)", () => {
    const w = world();
    w.manager.acquire("c@rig");
    expect(code(() => w.manager.acquire("other@rig"))).toBe("lease_held");
    expect(w.leasesStore.events).toHaveLength(1);
  });

  it("the holder's own TTL-passed lease is replaced by a NEW lease id, expired + acquired events in one store call", () => {
    const w = world({ ttlMs: 1_000 });
    const first = w.manager.acquire("c@rig");
    w.tick(2_000);
    const second = w.manager.acquire("c@rig");
    expect(second.leaseId).not.toBe(first.leaseId);
    expect(w.leasesStore.findById(first.leaseId)?.state).toBe("expired");
    expect(w.leasesStore.events.map((e) => e.type)).toEqual(["classifier.lease_acquired", "classifier.lease_expired", "classifier.lease_acquired"]);
    expect(w.notified.map((e) => e.type)).toEqual(["classifier.lease_acquired", "classifier.lease_expired", "classifier.lease_acquired"]);
  });

  it("heartbeat slides the expiry, and refuses a wrong session, an inactive lease and a lease past its TTL", () => {
    const w = world({ ttlMs: 1_000 });
    const lease = w.manager.acquire("c@rig");
    w.tick(500);
    expect(w.manager.heartbeat(lease.leaseId, "c@rig")).toMatchObject({ lastHeartbeat: storedTimeOf(iso(T0 + 500)), expiresAt: storedTimeOf(iso(T0 + 1_500)) });
    expect(code(() => w.manager.heartbeat(lease.leaseId, "x@rig"))).toBe("lease_session_mismatch");
    expect(code(() => w.manager.heartbeat("nope", "c@rig"))).toBe("lease_not_found");
    w.tick(2_000);
    expect(code(() => w.manager.heartbeat(lease.leaseId, "c@rig"))).toBe("lease_expired");
  });

  it("evaluateDeadness expires a TTL-passed lease; a dead holder adds classifier.dead; a live fresh one is left alone", () => {
    const w = world({ ttlMs: 1_000 });
    const lease = w.manager.acquire("c@rig");
    expect(w.manager.evaluateDeadness()).toBeNull();
    w.alive.value = false;
    const expired = w.manager.evaluateDeadness();
    expect(expired).toMatchObject({ leaseId: lease.leaseId, state: "expired" });
    expect(w.leasesStore.events.map((e) => e.type)).toEqual(["classifier.lease_acquired", "classifier.lease_expired", "classifier.dead"]);
    expect(w.manager.evaluateDeadness()).toBeNull();
  });

  it("reclaim --if-dead refuses a live holder; an unconditional reclaim marks it reclaimed and records who and why", () => {
    const w = world();
    const lease = w.manager.acquire("c@rig");
    expect(code(() => w.manager.reclaim("op@rig", { ifDead: true }))).toBe("lease_still_active");
    const reclaimed = w.manager.reclaim("op@rig", { reason: "stuck" });
    expect(reclaimed).toMatchObject({ leaseId: lease.leaseId, state: "reclaimed", reclaimedBySession: "op@rig", reclaimReason: "stuck" });
    expect(code(() => w.manager.reclaim("op@rig"))).toBe("no_active_lease");
  });

  it("requireHolder judges a lease the CALLER read: no lease, wrong session, expired, wrong lease id", () => {
    const w = world({ ttlMs: 1_000 });
    const lease = w.manager.acquire("c@rig");
    expect(code(() => w.manager.requireHolder(null, "c@rig"))).toBe("no_active_lease");
    expect(code(() => w.manager.requireHolder(lease, "x@rig"))).toBe("lease_held");
    expect(code(() => w.manager.requireHolder(lease, "c@rig", "other-lease"))).toBe("lease_mismatch");
    expect(w.manager.requireHolder(lease, "c@rig", lease.leaseId)).toBe(lease);
    w.tick(2_000);
    expect(code(() => w.manager.requireHolder(lease, "c@rig"))).toBe("lease_expired");
  });
});

describe("ClassificationAttemptLedger decides over the facts its store reads", () => {
  const begin = (w: ReturnType<typeof world>, leaseId: string, session = "c@rig") => w.ledger.begin({ ...ID, leaseId, classifierSession: session });

  it("a fresh identity starts in flight, count 1, bound to the lease; the decision ran once and wrote once", () => {
    const w = world();
    const lease = w.manager.acquire("c@rig");
    const attempt = begin(w, lease.leaseId);
    expect(attempt).toMatchObject({ ...ID, status: "in_flight", attemptCount: 1, leaseId: lease.leaseId, classifierSession: "c@rig", retryAfter: null, reason: null });
    expect(w.attemptsStore.decides).toBe(1);
    expect(w.attemptsStore.writes).toBe(1);
  });

  it("checks run in order and a refusal writes nothing: lease before stream item before classified", () => {
    const w = world();
    expect(code(() => begin(w, "none"))).toBe("no_active_lease");
    const lease = w.manager.acquire("c@rig");
    w.attemptsStore.streamItems.delete("item-1");
    w.attemptsStore.classified.set("item-1", "proj-9");
    expect(code(() => begin(w, lease.leaseId))).toBe("unknown_stream_item");
    w.attemptsStore.streamItems.add("item-1");
    try { begin(w, lease.leaseId); } catch (e) { expect((e as ClassificationAttemptError).meta).toEqual({ existingProjectId: "proj-9" }); }
    expect(w.attemptsStore.writes).toBe(0);
    expect(code(() => begin(w, "stale-lease-id"))).toBe("lease_mismatch");
  });

  it("an in-flight attempt is refused while fresh, and reissued as a NEW execution once abandoned by timeout or by a replaced lease", () => {
    const w = world();
    const lease = w.manager.acquire("c@rig");
    const first = begin(w, lease.leaseId);
    expect(code(() => begin(w, lease.leaseId))).toBe("attempt_in_flight");
    w.tick(4_000);
    const again = begin(w, lease.leaseId);
    expect(again).toMatchObject({ attemptId: first.attemptId, attemptCount: 2, status: "in_flight" });
    expect(again.executionId).not.toBe(first.executionId);
    // a replaced lease abandons the attempt at once, with no timeout to wait for
    w.manager.reclaim("op@rig");
    const replacement = w.manager.acquire("c@rig");
    const taken = begin(w, replacement.leaseId);
    expect(taken).toMatchObject({ attemptId: first.attemptId, attemptCount: 3, leaseId: replacement.leaseId });
    expect(taken.executionId).not.toBe(again.executionId);
  });

  it("an error attempt is refused until its retry is due; terminal identities are refused", () => {
    const w = world();
    const lease = w.manager.acquire("c@rig");
    const a = begin(w, lease.leaseId);
    w.ledger.fail({ attemptId: a.attemptId, executionId: a.executionId, leaseId: lease.leaseId, classifierSession: "c@rig", reason: "boom" });
    expect(code(() => begin(w, lease.leaseId))).toBe("attempt_not_due");
    w.tick(1_000);
    expect(begin(w, lease.leaseId).attemptCount).toBe(2);
    const b = must(w.attemptsStore.getById(a.attemptId));
    w.ledger.abstain({ attemptId: b.attemptId, executionId: b.executionId, leaseId: lease.leaseId, classifierSession: "c@rig", reason: "below threshold" });
    expect(code(() => begin(w, lease.leaseId))).toBe("attempt_terminal");
  });

  it("the retry budget: the begin that finds it spent COMMITS exhausted (keeping an existing reason) and then throws attempt_exhausted", () => {
    const w = world({ retryBudget: 2 });
    const lease = w.manager.acquire("c@rig");
    let a = begin(w, lease.leaseId);
    w.ledger.fail({ attemptId: a.attemptId, executionId: a.executionId, leaseId: lease.leaseId, classifierSession: "c@rig", reason: "first" });
    w.tick(1_000);
    a = begin(w, lease.leaseId);
    expect(a.attemptCount).toBe(2);
    w.tick(4_000);
    expect(code(() => begin(w, lease.leaseId))).toBe("attempt_exhausted");
    expect(w.attemptsStore.getById(a.attemptId)).toMatchObject({ status: "exhausted", retryAfter: null, reason: "first" });
  });

  it("finish refuses, writing nothing: lost lease, unknown attempt, superseded execution, other lease or status", () => {
    const w = world();
    const lease = w.manager.acquire("c@rig");
    const a = begin(w, lease.leaseId);
    const fin = (over: Partial<{ attemptId: string; executionId: string; leaseId: string }>) =>
      w.ledger.abstain({ attemptId: a.attemptId, executionId: a.executionId, leaseId: lease.leaseId, classifierSession: "c@rig", reason: "r", ...over });
    const before = w.attemptsStore.writes;
    expect(code(() => fin({ attemptId: "missing" }))).toBe("attempt_not_found");
    expect(code(() => fin({ executionId: "old-execution" }))).toBe("attempt_superseded");
    expect(code(() => fin({ leaseId: "other-lease" }))).toBe("lease_mismatch");
    expect(w.attemptsStore.writes).toBe(before);
    fin({});
    expect(code(() => fin({}))).toBe("attempt_mismatch");
  });

  it("fail schedules a doubling backoff capped at the maximum, and exhausts at the budget", () => {
    const w = world({ retryBudget: 4 });
    const lease = w.manager.acquire("c@rig");
    const retries: { status: string; retryAfter: string | null }[] = [];
    let at = T0;
    for (let i = 0; i < 4; i += 1) {
      const a = begin(w, lease.leaseId);
      const done = w.ledger.fail({ attemptId: a.attemptId, executionId: a.executionId, leaseId: lease.leaseId, classifierSession: "c@rig", reason: `r${String(i)}` });
      retries.push({ status: done.status, retryAfter: done.retryAfter });
      w.tick(3_000);
      at += 3_000;
    }
    // base 1s doubling (1s, 2s) then capped at 3s, each from the moment of failure; the 4th failure meets the budget of 4 and ends it
    expect(retries).toEqual([
      { status: "error", retryAfter: iso(T0 + 1_000) },
      { status: "error", retryAfter: iso(T0 + 3_000 + 2_000) },
      { status: "error", retryAfter: iso(T0 + 6_000 + 3_000) },
      { status: "exhausted", retryAfter: null },
    ]);
    expect(at).toBe(T0 + 12_000);
  });

  it("eligible hands the store the moments it computed, clamps the page size, and maps an unknown cursor to unknown_cursor", () => {
    const w = world();
    w.ledger.eligible({ classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: "0", limit: 9_999 });
    expect(w.attemptsStore.lastQuery).toMatchObject({ nowIso: iso(T0), inFlightCutoffIso: iso(T0 - 4_000), limit: 100 });
    expect(code(() => w.ledger.eligible({ classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: "0", afterSortKey: "bad" }))).toBe("unknown_cursor");
    expect(code(() => w.ledger.eligible({ classifierVersion: " ", taxonomyVersion: "t1", evidenceEpoch: "0" }))).toBe("invalid_attempt_identity");
  });

  it("names a missing cursor when a malformed store reports an unknown cursor without one", () => {
    const w = world();
    const query = { classifierVersion: "c1", taxonomyVersion: "t1", evidenceEpoch: "0" };
    expect(() => w.ledger.eligible({ ...query, afterSortKey: "bad" })).toThrow("afterSortKey bad is not a stream sort key");
    vi.spyOn(w.attemptsStore, "eligible").mockReturnValue({ kind: "unknown_cursor" });
    expect(() => w.ledger.eligible(query)).toThrow("afterSortKey (unavailable) is not a stream sort key");
  });
});

describe("ProjectClassifier decides over the facts its store reads", () => {
  const classify = (w: ReturnType<typeof world>, over: Record<string, unknown> = {}) =>
    w.classifier.classify({ streamItemId: "item-1", classifierSession: "c@rig", leaseId: w.leasesStore.findActive()?.leaseId ?? "none", classificationType: "idea", ...over });

  it("stores the row, notifies subscribers AFTER the store call, and a refusal notifies nobody", () => {
    const w = world();
    expect(code(() => classify(w))).toBe("no_active_lease");
    expect(w.notified).toEqual([]);
    w.manager.acquire("c@rig");
    const before = w.notified.length;
    const proj = classify(w);
    expect(proj).toMatchObject({ streamItemId: "item-1", classificationType: "idea", classifierSession: "c@rig", needsHuman: null, tsProjected: iso(T0) });
    expect(w.notified.slice(before).map((e) => e.type)).toEqual(["project.classified"]);
    expect(w.classificationsStore.settled).toEqual([]);
  });

  it("refuses an unknown stream item, an unknown duplicate-of, and a second classification (first write wins), in that order", () => {
    const w = world();
    w.manager.acquire("c@rig");
    expect(code(() => classify(w, { streamItemId: "ghost" }))).toBe("unknown_stream_item");
    expect(code(() => classify(w, { duplicateOfStreamItemId: "ghost" }))).toBe("invalid_duplicate_of");
    classify(w, { duplicateOfStreamItemId: "item-2" });
    expect(code(() => classify(w))).toBe("idempotency_violation");
    expect(w.classificationsStore.rows.size).toBe(1);
  });

  it("a ledger-bound result settles its attempt in the same decision; a superseded execution or another lease or versions refuse and settle nothing", () => {
    const w = world();
    const lease = w.manager.acquire("c@rig");
    const a = w.ledger.begin({ ...ID, leaseId: lease.leaseId, classifierSession: "c@rig" });
    const bound = { attemptId: a.attemptId, executionId: a.executionId, classifierVersion: "c1", taxonomyVersion: "t1" };
    expect(code(() => classify(w, { ...bound, executionId: "old" }))).toBe("attempt_superseded");
    expect(code(() => classify(w, { ...bound, taxonomyVersion: "t2" }))).toBe("attempt_mismatch");
    expect(code(() => classify(w, { ...bound, attemptId: "missing" }))).toBe("attempt_mismatch");
    expect(w.classificationsStore.settled).toEqual([]);
    classify(w, bound);
    expect(w.classificationsStore.settled).toEqual([{ attemptId: a.attemptId, at: iso(T0) }]);
  });

  it("validates the input before any store call (no decision runs for a malformed request)", () => {
    const w = world();
    w.manager.acquire("c@rig");
    expect(code(() => classify(w, { classifierSession: " " }))).toBe("invalid_field");
    expect(code(() => classify(w, { leaseId: "" }))).toBe("lease_id_required");
    expect(w.classificationsStore.rows.size).toBe(0);
    expect(new ProjectClassifierError("x", "y").code).toBe("x");
    expect(new ClassifierLeaseError("x", "y").code).toBe("x");
  });
});
