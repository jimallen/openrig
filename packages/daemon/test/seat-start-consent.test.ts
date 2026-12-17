// workspaces-pocg.8 F1: the seat-start rules, run with in-memory fakes of their ports: no HTTP, no database, no terminal. They answer with a
// typed decision (no status, no body, no wording); the route's words are pinned by startup-route*.test.ts.
// (The HTTP route that drives them is pinned by startup-route.test.ts and startup-route-decisions.test.ts.)
import { describe, it, expect, vi } from "vitest";
import {
  consentRevision, decideSeatStart, freshStartOffered, isSeatStartAction, observeSeat, runtimeAvailable, seatSessionName,
  type ConsentState, type KernelSeatLaunch, type ResumePreparation, type SeatObservation, type SeatStartAction, type SeatStartPorts,
  type SeatStartSeat, type StartEffects,
} from "../src/domain/seat/seat-start-consent.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";

const SESSION = "operator-agent@selected";
/** A value an async port answers with, without an async function that never awaits. */
const later = <T,>(value: T): Promise<T> => Promise.resolve(value);

function terminal(overrides: Partial<SeatObservation> = {}): SeatObservation {
  return {
    probeSession: () => later({ state: "absent" }),
    solePane: () => later({ ok: true, pane: "%1" }),
    paneCommand: () => later("bash"),
    paneContent: () => later("$ "),
    launchOutputObserved: () => true,
    ...overrides,
  };
}

function fixture(opts: { runtime?: string | null; rigName?: string; history?: number; state?: ConsentState; terminal?: Partial<SeatObservation>;
  auth?: { codex: string; claudeCode: string }; kernel?: KernelSeatLaunch; resume?: ResumePreparation; launchFresh?: { ok: boolean } } = {}) {
  const state = { current: opts.state ?? { node: { id: "n1", model: "m" }, history: Array.from({ length: opts.history ?? 1 }, (_, i) => ({ id: `s${String(i + 1)}` })), context: undefined } };
  const effects = {
    continueFresh: vi.fn(() => later({ ok: true, via: "continue" })),
    launchFresh: vi.fn(() => later({ ...(opts.launchFresh ?? { ok: true }), via: "fresh" })),
    kernelSeat: vi.fn((): Promise<KernelSeatLaunch> => later(opts.kernel ?? { matches: true, launch: () => later({ status: "launched" }) })),
    prepareResume: vi.fn((): Promise<ResumePreparation> => later(opts.resume ?? { ok: true, intendedAction: "resume-original", freshRequired: false, reason: null,
      launch: () => later({ ok: true, launched: [{ status: "resumed" }] }) })),
    refreshNativeMetadata: vi.fn(async () => { await Promise.resolve(); }),
    captureRehydrate: vi.fn(() => { return; }),
  } satisfies StartEffects;
  const names = vi.fn(() => SESSION);
  const seat: SeatStartSeat = { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("operator.agent"), runtime: opts.runtime === undefined ? "codex" : opts.runtime, rigName: opts.rigName ?? "selected", sessionName: () => names() };
  const probe = vi.fn(() => later(opts.auth ?? { codex: "ok", claudeCode: "ok" }));
  const ports: SeatStartPorts = {
    consent: { read: () => state.current },
    terminal: terminal(opts.terminal),
    prerequisites: { probe },
    effects,
  };
  const revision = () => consentRevision(state.current);
  const run = (action: SeatStartAction, revisionOverride?: string) => decideSeatStart(seat, { action, revision: revisionOverride ?? revision() }, ports);
  const effectCalls = () => Object.entries(effects).filter(([name, fn]) => name !== "refreshNativeMetadata" && fn.mock.calls.length > 0).map(([name]) => name);
  return { effects, run, revision, state, probe, names, seat, effectCalls };
}

describe("consent revision", () => {
  it("is the sha256 of JSON {node, history, context}, in that order: fixed states give fixed digests (the value the TUI holds)", () => {
    expect(consentRevision({ node: { id: "n" }, history: [], context: undefined })).toBe("7ff97f9b3f374218524c70ee215e0f8ec2b34d66800cf1bd9fbe93a8d0fc5860");
    expect(consentRevision({ node: { id: "n", model: "a" }, history: [{ id: "s1" }], context: { runtime: "codex" } }))
      .toBe("1923c160a0280c960c66c5b34ca2bd972472e2a025afb7435ff6c97ade8bb5f7");
  });
  it("changes with the node, the history and the context, and with nothing else", () => {
    const base: ConsentState = { node: { id: "n", model: "a" }, history: [{ id: "s1" }], context: { runtime: "codex" } };
    const same = consentRevision(base);
    expect(consentRevision({ ...base })).toBe(same);
    expect(consentRevision({ ...base, node: { id: "n", model: "b" } })).not.toBe(same);
    expect(consentRevision({ ...base, history: [{ id: "s1" }, { id: "s2" }] })).not.toBe(same);
    expect(consentRevision({ ...base, context: { runtime: "claude-code" } })).not.toBe(same);
    expect(consentRevision({ ...base, context: undefined })).not.toBe(same);
  });
});

describe("the vocabulary", () => {
  it("knows exactly the four actions", () => {
    for (const action of ["resume", "start", "fresh", "continue"]) expect(isSeatStartAction(action)).toBe(true);
    for (const other of ["Fresh", "", "reboot", null, undefined, 7, {}]) expect(isSeatStartAction(other)).toBe(false);
  });
  it("a seat's terminal session is its recorded binding, else the name its pod and member derive, else the rig's", () => {
    expect(seatSessionName({ boundTmuxSession: "bound@x", podId: "p", logicalId: mintLogicalId("operator.agent"), rigName: "selected" })).toBe("bound@x");
    expect(seatSessionName({ boundTmuxSession: null, podId: "p", logicalId: mintLogicalId("operator.agent"), rigName: "selected" })).toBe(SESSION);
    expect(seatSessionName({ boundTmuxSession: undefined, podId: null, logicalId: mintLogicalId("operator.agent"), rigName: "selected" })).not.toBe(SESSION);
    expect(seatSessionName({ boundTmuxSession: undefined, podId: "p", logicalId: mintLogicalId("nodot"), rigName: "selected" })).not.toBe(SESSION);
  });
  it("only the two native runtimes can be unavailable", () => {
    const down = { codex: "unavailable", claudeCode: "unavailable" };
    expect(runtimeAvailable("codex", down)).toBe(false);
    expect(runtimeAvailable("claude-code", down)).toBe(false);
    expect(runtimeAvailable("terminal", down)).toBe(true);
    expect(runtimeAvailable(null, down)).toBe(true);
    expect(runtimeAvailable("codex", { codex: "ok", claudeCode: "unavailable" })).toBe(true);
    expect(runtimeAvailable("claude-code", { codex: "unavailable", claudeCode: "ok" })).toBe(true);
  });
  it("workspaces-43k2.59 F401: a fresh start is offered only for an available runtime on a stopped pane", () => {
    const up = { codex: "ok", claudeCode: "ok" };
    const down = { codex: "unavailable", claudeCode: "unavailable" };
    expect(freshStartOffered("codex", up, { state: "stopped" })).toBe(true);
    expect(freshStartOffered("terminal", down, { state: "stopped" })).toBe(true);
    expect(freshStartOffered("codex", down, { state: "stopped" })).toBe(false);
    expect(freshStartOffered("claude-code", { codex: "ok", claudeCode: "unavailable" }, { state: "stopped" })).toBe(false);
    for (const state of ["running", "attention_required", "unverified", "transport_unavailable", "ambiguous"]) {
      expect(freshStartOffered("codex", up, { state }), state).toBe(false);
    }
  });
});

describe("observing the seat", () => {
  const seat = { runtime: "codex" };
  it("no live terminal is stopped", async () => {
    expect(await observeSeat(terminal(), seat, SESSION)).toEqual({ state: "stopped", sessionName: SESSION });
  });
  it("an unavailable terminal server is transport_unavailable, with no words of the domain's own", async () => {
    expect(await observeSeat(terminal({ probeSession: () => later({ state: "transport_unavailable" }) }), seat, SESSION)).toEqual({ state: "transport_unavailable", sessionName: SESSION });
  });
  it("a present session with no sole pane is unverified, carrying the pane's own detail", async () => {
    const r = await observeSeat(terminal({ probeSession: () => later({ state: "present" }), solePane: () => later({ ok: false, detail: "two panes" }) }), seat, SESSION);
    expect(r).toEqual({ state: "unverified", detail: "two panes", sessionName: SESSION });
  });
  it("a present terminal-runtime seat is running without any pane reading", async () => {
    const paneCommand = vi.fn(() => later("x"));
    const r = await observeSeat(terminal({ probeSession: () => later({ state: "present" }), paneCommand }), { runtime: "terminal" }, SESSION);
    expect(r).toEqual({ state: "running", sessionName: SESSION });
    expect(paneCommand).not.toHaveBeenCalled();
  });
  it("a present native seat whose pane is not its agent is attention_required, with the probe's detail", async () => {
    const r = await observeSeat(terminal({ probeSession: () => later({ state: "present" }) }), seat, SESSION);
    expect(r.state).toBe("attention_required");
    expect(typeof r.detail).toBe("string");
    expect(r.detail?.length).toBeGreaterThan(0);
  });
  it("does not report a Claude consent-blocked seat running when this launch has no readable output", async () => {
    const unobserved = terminal({
      probeSession: () => later({ state: "present" }),
      paneCommand: () => later("claude"),
      paneContent: () => later(""),
      launchOutputObserved: () => false,
    });
    const observed = await observeSeat(unobserved, { runtime: "claude-code" }, SESSION);
    expect(observed).toMatchObject({ state: "attention_required", sessionName: SESSION });
    expect(observed.detail).toContain("has not produced readable output");
    const f = fixture({ runtime: "claude-code", terminal: unobserved });
    expect(await f.run("fresh")).toMatchObject({ kind: "pane_in_the_way", running: false,
      observed: { state: "attention_required" } });
    expect(f.effectCalls()).toEqual([]);
  });
  it("any port that throws makes the seat unverified, with the error's message", async () => {
    for (const broken of [
      terminal({ probeSession: () => Promise.reject(new Error("probe down")) }),
      terminal({ probeSession: () => later({ state: "present" }), solePane: () => Promise.reject(new Error("probe down")) }),
      terminal({ probeSession: () => later({ state: "present" }), paneCommand: () => Promise.reject(new Error("probe down")) }),
      terminal({ probeSession: () => later({ state: "present" }), paneContent: () => Promise.reject(new Error("probe down")) }),
      terminal({ probeSession: () => later({ state: "present" }), launchOutputObserved: () => { throw new Error("probe down"); } }),
    ]) expect(await observeSeat(broken, seat, SESSION)).toEqual({ state: "unverified", detail: "probe down", sessionName: SESSION });
  });
});

describe("deciding a start", () => {
  const present = { probeSession: () => later({ state: "present" as const }) };
  const none = (f: { effectCalls(): string[] }) => { expect(f.effectCalls()).toEqual([]); };

  it("a stale revision is selection_changed (displayed) before the terminal is even looked at, and nothing is launched", async () => {
    const f = fixture();
    const probeSession = vi.fn(() => later({ state: "absent" as const }));
    expect(await fixtureWith(f, { probeSession }).run("fresh", "stale")).toEqual({ kind: "selection_changed", when: "displayed" });
    expect(probeSession).not.toHaveBeenCalled();
    none(f);
  });

  it("a seat that changes while the prerequisites are probed is selection_changed (prerequisites)", async () => {
    const f = fixture();
    f.probe.mockImplementation(() => { f.state.current = { ...f.state.current, node: { id: "n1", model: "other" } }; return later({ codex: "ok", claudeCode: "ok" }); });
    expect(await f.run("fresh")).toEqual({ kind: "selection_changed", when: "prerequisites" });
    none(f);
  });

  it("continue is the lifecycle's continueFresh on the observed session, whatever the terminal says, and refreshes metadata", async () => {
    const f = fixture({ terminal: present });
    expect(await f.run("continue")).toEqual({ kind: "continued", result: { ok: true, via: "continue" } });
    expect(f.effects.continueFresh).toHaveBeenCalledWith(SESSION);
    expect(f.effects.refreshNativeMetadata).toHaveBeenCalledTimes(1);
    f.effects.continueFresh.mockResolvedValueOnce({ ok: false, via: "continue" });
    expect(await f.run("continue")).toEqual({ kind: "continued", result: { ok: false, via: "continue" } });
  });

  it.each(["fresh", "start", "resume"] as const)("%s never replaces a present pane: a running seat is already up, an attention_required or unverified one is in the way, and nothing is launched", async (action) => {
    const running = fixture({ runtime: "terminal", terminal: present });
    expect(await running.run(action)).toEqual({ kind: "pane_in_the_way", running: true, observed: { state: "running", sessionName: SESSION } });
    const attention = fixture({ terminal: present });
    const a = await attention.run(action);
    expect(a).toMatchObject({ kind: "pane_in_the_way", running: false, observed: { state: "attention_required", sessionName: SESSION } });
    const ambiguous = fixture({ terminal: { ...present, solePane: () => later({ ok: false, detail: "ambiguous" }) } });
    expect(await ambiguous.run(action)).toEqual({ kind: "pane_in_the_way", running: false, observed: { state: "unverified", detail: "ambiguous", sessionName: SESSION } });
    for (const f of [running, attention, ambiguous]) none(f);
  });

  it("an unavailable terminal server stops fresh but not start or resume", async () => {
    const down = { probeSession: () => later({ state: "transport_unavailable" as const }) };
    const fresh = fixture({ terminal: down });
    expect(await fresh.run("fresh")).toEqual({ kind: "pane_in_the_way", running: false, observed: { state: "transport_unavailable", sessionName: SESSION } });
    none(fresh);
    const start = fixture({ terminal: down, history: 0, runtime: "terminal" });
    expect((await start.run("start")).kind).not.toBe("pane_in_the_way");
    expect(start.effects.prepareResume).toHaveBeenCalledTimes(1);
  });

  it("an unauthenticated native runtime refuses every launching action, naming the runtime", async () => {
    for (const [runtime, auth] of [["codex", { codex: "unavailable", claudeCode: "ok" }], ["claude-code", { codex: "ok", claudeCode: "unavailable" }]] as const) {
      for (const action of ["fresh", "start", "resume"] as const) {
        const f = fixture({ runtime, auth });
        expect(await f.run(action), `${runtime} ${action}`).toEqual({ kind: "provider_prerequisite", runtime });
        none(f);
      }
    }
  });

  it("a terminal-runtime seat never probes the prerequisites", async () => {
    const f = fixture({ runtime: "terminal" });
    await f.run("fresh");
    expect(f.probe).not.toHaveBeenCalled();
    expect(f.effects.launchFresh).toHaveBeenCalledTimes(1);
  });

  it("start on a seat with history is refused; fresh, resume and continue are not refused by that rule", async () => {
    const f = fixture({ history: 1 });
    expect(await f.run("start")).toEqual({ kind: "history_present" });
    none(f);
    expect((await f.run("fresh")).kind).toBe("fresh_launched");
    expect((await f.run("resume")).kind).toBe("launch_reconciled");
    expect((await f.run("continue")).kind).toBe("continued");
  });

  it("fresh asks the lifecycle for exactly one fresh launch, with the consent in its reason, and rehydrates only when it worked", async () => {
    const f = fixture();
    const revision = f.revision();
    expect(await f.run("fresh")).toEqual({ kind: "fresh_launched", result: { ok: true, via: "fresh" } });
    expect(f.effects.launchFresh).toHaveBeenCalledWith({ seatRef: SESSION, fresh: true, stop: false, storedEscape: "command",
      reason: `TUI explicit fresh consent for operator.agent, observed revision ${revision}` });
    expect(f.effects.refreshNativeMetadata).toHaveBeenCalledTimes(1);
    expect(f.effects.captureRehydrate).toHaveBeenCalledTimes(1);
    const bad = fixture({ launchFresh: { ok: false } });
    expect(await bad.run("fresh")).toEqual({ kind: "fresh_launched", result: { ok: false, via: "fresh" } });
    expect(bad.effects.refreshNativeMetadata).toHaveBeenCalledTimes(1);
    expect(bad.effects.captureRehydrate).not.toHaveBeenCalled();
  });

  describe("a never-occupied kernel seat", () => {
    it("whose definition differs from the installed one is refused and never launched", async () => {
      const f = fixture({ rigName: "kernel", history: 0, kernel: { matches: false } });
      expect(await f.run("start")).toEqual({ kind: "kernel_definition_differs" });
      expect(f.effects.refreshNativeMetadata).not.toHaveBeenCalled();
      expect(f.effects.prepareResume).not.toHaveBeenCalled();
    });
    it("is ok only if the launch says launched AND the terminal then shows it running; the session name is read again after the launch", async () => {
      const bound = ["absent", "present"];
      let looks = 0;
      const f = fixture({ rigName: "kernel", history: 0, runtime: "terminal", terminal: { probeSession: () => later({ state: bound[Math.min(looks++, 1)] as "absent" | "present" }) } });
      expect(await f.run("start")).toEqual({ kind: "kernel_launched", ok: true, result: { status: "launched" }, observed: { state: "running", sessionName: SESSION } });
      expect(f.names).toHaveBeenCalledTimes(2);
      expect(f.effects.captureRehydrate).toHaveBeenCalledTimes(1);
      const stays = fixture({ rigName: "kernel", history: 0, runtime: "terminal" });
      expect(await stays.run("start")).toEqual({ kind: "kernel_launched", ok: false, result: { status: "launched" }, observed: { state: "stopped", sessionName: SESSION } });
      const notLaunched = fixture({ rigName: "kernel", history: 0, runtime: "terminal", kernel: { matches: true, launch: () => later({ status: "failed" }) } });
      expect(await notLaunched.run("start")).toMatchObject({ kind: "kernel_launched", ok: false });
    });
    it("is only a kernel seat when it has no history: with history it goes the resume way", async () => {
      const f = fixture({ rigName: "kernel", history: 1 });
      await f.run("resume");
      expect(f.effects.kernelSeat).not.toHaveBeenCalled();
      expect(f.effects.prepareResume).toHaveBeenCalledTimes(1);
    });
  });

  describe("resume", () => {
    it("a refused preparation (nothing capturable) is passed on with its code and message, and nothing is launched", async () => {
      const f = fixture({ resume: { ok: false, code: "startup_source_unavailable", message: "no sessions" } });
      expect(await f.run("resume")).toEqual({ kind: "resume_not_prepared", code: "startup_source_unavailable", message: "no sessions" });
      expect(f.effects.launchFresh).not.toHaveBeenCalled();
      expect(f.effects.kernelSeat).not.toHaveBeenCalled();
    });
    it("a seat with history is resumed only when the plan says resume-original; otherwise resume_unavailable, with the plan's reason and whether fresh is required", async () => {
      const launch = vi.fn(() => later({ ok: true, launched: [{ status: "resumed" }] }));
      const refused = fixture({ history: 1, resume: { ok: true, intendedAction: "fresh-primed", freshRequired: true, reason: "policy says fresh", launch } });
      expect(await refused.run("resume")).toEqual({ kind: "resume_unavailable", freshRequired: true, reason: "policy says fresh" });
      const dflt = fixture({ history: 1, resume: { ok: true, intendedAction: "fresh-primed", freshRequired: false, reason: null, launch } });
      expect(await dflt.run("resume")).toEqual({ kind: "resume_unavailable", freshRequired: false, reason: null });
      expect(launch).not.toHaveBeenCalled();
    });
    it("a never-occupied seat is launched whatever the plan intends", async () => {
      const launch = vi.fn(() => later({ ok: true, launched: [{ status: "fresh-primed" }] }));
      const f = fixture({ history: 0, resume: { ok: true, intendedAction: "fresh-primed", freshRequired: true, reason: null, launch } });
      expect(await f.run("start")).toEqual({ kind: "launch_reconciled", ok: true, result: { ok: true, launched: [{ status: "fresh-primed" }] } });
      expect(launch).toHaveBeenCalledTimes(1);
    });
    it("decides the launch outcome: resumed and fresh-primed are ok, anything else is not, and the refresh always follows the launch", async () => {
      const outcome = async (launched: { status: string; error?: string }[] | undefined, ok = true) => {
        const f = fixture({ history: 1, resume: { ok: true, intendedAction: "resume-original", freshRequired: false, reason: null, launch: () => later({ ok, ...(launched ? { launched } : {}) }) } });
        return { r: await f.run("resume"), f };
      };
      const resumed = await outcome([{ status: "resumed" }]);
      expect(resumed.r).toEqual({ kind: "launch_reconciled", ok: true, result: { ok: true, launched: [{ status: "resumed" }] } });
      expect(resumed.f.effects.refreshNativeMetadata).toHaveBeenCalledTimes(1);
      expect((await outcome([{ status: "fresh-primed" }])).r).toMatchObject({ ok: true });
      expect((await outcome([{ status: "failed", error: "boom" }], false)).r).toMatchObject({ ok: false });
      expect((await outcome([{ status: "awaiting-decision" }])).r).toMatchObject({ ok: false });
      expect((await outcome([{ status: "failed" }], true)).r).toMatchObject({ ok: false });
      expect((await outcome(undefined, true)).r).toMatchObject({ ok: true });
      expect((await outcome(undefined, false)).r).toMatchObject({ ok: false });
    });
  });
});

// one fixture, a different terminal: the ports are plain objects, so a row can swap one without rebuilding the rest
function fixtureWith(f: ReturnType<typeof fixture>, over: Partial<SeatObservation>) {
  return { ...f, run: (action: SeatStartAction, revision?: string) => decideSeatStart(f.seat, { action, revision: revision ?? f.revision() }, {
    consent: { read: () => f.state.current }, terminal: terminal(over), prerequisites: { probe: f.probe }, effects: f.effects,
  }) };
}
