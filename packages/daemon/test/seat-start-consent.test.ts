// workspaces-pocg.8 F1: the seat-start rules, run with in-memory fakes of their ports: no HTTP, no database, no terminal.
// (The HTTP route that drives them is pinned by startup-route.test.ts and startup-route-decisions.test.ts.)
import { describe, it, expect, vi } from "vitest";
import {
  consentRevision, decideSeatStart, isSeatStartAction, observeSeat, runtimeAvailable, seatSessionName,
  type ConsentState, type KernelSeatLaunch, type ResumePreparation, type SeatObservation, type SeatStartAction, type SeatStartPorts,
  type SeatStartSeat, type StartEffects,
} from "../src/domain/seat-start-consent.js";

const SESSION = "operator-agent@selected";

function terminal(overrides: Partial<SeatObservation> = {}): SeatObservation {
  return {
    probeSession: async () => ({ state: "absent" }),
    solePane: async () => ({ ok: true, pane: "%1" }),
    paneCommand: async () => "bash",
    paneContent: async () => "$ ",
    ...overrides,
  };
}

function fixture(opts: { runtime?: string | null; rigName?: string; history?: number; state?: ConsentState; terminal?: Partial<SeatObservation>;
  auth?: { codex: string; claudeCode: string }; kernel?: KernelSeatLaunch; resume?: ResumePreparation; launchFresh?: { ok: boolean } } = {}) {
  const state = { current: opts.state ?? { node: { id: "n1", model: "m" }, history: [{ id: "s1" }], context: undefined } };
  const effects = {
    continueFresh: vi.fn(async () => ({ ok: true, via: "continue" })),
    launchFresh: vi.fn(async () => ({ ...(opts.launchFresh ?? { ok: true }), via: "fresh" })),
    kernelSeat: vi.fn(async (): Promise<KernelSeatLaunch> => opts.kernel ?? { matches: true, launch: async () => ({ status: "launched" }) }),
    prepareResume: vi.fn(async (): Promise<ResumePreparation> => opts.resume ?? { ok: true, intendedAction: "resume-original", freshRequired: false, reason: null,
      launch: async () => ({ ok: true, launched: [{ status: "resumed" }] }) }),
    refreshNativeMetadata: vi.fn(async () => {}),
    captureRehydrate: vi.fn(() => {}),
  } satisfies StartEffects;
  const names = vi.fn(() => SESSION);
  const seat: SeatStartSeat = { nodeId: "n1", logicalId: "operator.agent", runtime: opts.runtime === undefined ? "codex" : opts.runtime, rigName: opts.rigName ?? "selected", sessionName: () => names() };
  const probe = vi.fn(async () => opts.auth ?? { codex: "ok", claudeCode: "ok" });
  const ports: SeatStartPorts = {
    consent: { read: () => state.current },
    terminal: terminal(opts.terminal),
    prerequisites: { probe },
    history: { count: () => opts.history ?? 1 },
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
    expect(seatSessionName({ boundTmuxSession: "bound@x", podId: "p", logicalId: "operator.agent", rigName: "selected" })).toBe("bound@x");
    expect(seatSessionName({ boundTmuxSession: null, podId: "p", logicalId: "operator.agent", rigName: "selected" })).toBe(SESSION);
    expect(seatSessionName({ boundTmuxSession: undefined, podId: null, logicalId: "operator.agent", rigName: "selected" })).not.toBe(SESSION);
    expect(seatSessionName({ boundTmuxSession: undefined, podId: "p", logicalId: "nodot", rigName: "selected" })).not.toBe(SESSION);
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
});

describe("observing the seat", () => {
  const seat = { runtime: "codex" };
  it("no live terminal is stopped", async () => {
    expect(await observeSeat(terminal(), seat, SESSION)).toEqual({ state: "stopped", detail: "No live terminal", sessionName: SESSION });
  });
  it("an unavailable terminal server is transport_unavailable, and the detail says creation is atomic", async () => {
    const r = await observeSeat(terminal({ probeSession: async () => ({ state: "transport_unavailable" }) }), seat, SESSION);
    expect(r.state).toBe("transport_unavailable");
    expect(r.detail).toContain("cannot overwrite an existing terminal");
  });
  it("a present session with no sole pane is unverified, carrying the pane's own detail", async () => {
    const r = await observeSeat(terminal({ probeSession: async () => ({ state: "present" }), solePane: async () => ({ ok: false, detail: "two panes" }) }), seat, SESSION);
    expect(r).toEqual({ state: "unverified", detail: "two panes", sessionName: SESSION });
  });
  it("a present terminal-runtime seat is running without any pane reading", async () => {
    const paneCommand = vi.fn(async () => "x");
    const r = await observeSeat(terminal({ probeSession: async () => ({ state: "present" }), paneCommand }), { runtime: "terminal" }, SESSION);
    expect(r).toEqual({ state: "running", detail: "Terminal is available", sessionName: SESSION });
    expect(paneCommand).not.toHaveBeenCalled();
  });
  it("a present native seat whose pane is not its agent is attention_required, with the probe's detail", async () => {
    const r = await observeSeat(terminal({ probeSession: async () => ({ state: "present" }) }), seat, SESSION);
    expect(r.state).toBe("attention_required");
    expect(r.detail.length).toBeGreaterThan(0);
  });
  it("any port that throws makes the seat unverified, with the error's message", async () => {
    for (const broken of [
      terminal({ probeSession: async () => { throw new Error("probe down"); } }),
      terminal({ probeSession: async () => ({ state: "present" }), solePane: async () => { throw new Error("probe down"); } }),
      terminal({ probeSession: async () => ({ state: "present" }), paneCommand: async () => { throw new Error("probe down"); } }),
      terminal({ probeSession: async () => ({ state: "present" }), paneContent: async () => { throw new Error("probe down"); } }),
    ]) expect(await observeSeat(broken, seat, SESSION)).toEqual({ state: "unverified", detail: "probe down", sessionName: SESSION });
  });
});

describe("deciding a start", () => {
  const present = { probeSession: async () => ({ state: "present" as const }) };

  it("a stale revision is selection_changed before the terminal is even looked at, and nothing is launched", async () => {
    const f = fixture();
    const probeSession = vi.fn(async () => ({ state: "absent" as const }));
    const r = await fixtureWith(f, { probeSession }).run("fresh", "stale");
    expect(r).toEqual({ ok: false, body: { ok: false, code: "selection_changed", message: "The seat changed since this choice was displayed. Refresh and make a new decision." } });
    expect(probeSession).not.toHaveBeenCalled();
    expect(f.effectCalls()).toEqual([]);
  });

  it("a seat that changes while the prerequisites are probed is selection_changed again, with its own message", async () => {
    const f = fixture();
    f.probe.mockImplementation(async () => { f.state.current = { ...f.state.current, node: { id: "n1", model: "other" } }; return { codex: "ok", claudeCode: "ok" }; });
    const r = await f.run("fresh");
    expect(r).toEqual({ ok: false, body: { ok: false, code: "selection_changed", message: "The seat changed while prerequisites were checked. Refresh before making a new decision." } });
    expect(f.effectCalls()).toEqual([]);
  });

  it("continue is the lifecycle's continueFresh on the observed session, whatever the terminal says, and refreshes metadata", async () => {
    const f = fixture({ terminal: present });
    const r = await f.run("continue");
    expect(f.effects.continueFresh).toHaveBeenCalledWith(SESSION);
    expect(f.effects.refreshNativeMetadata).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ ok: true, body: { ok: true, via: "continue" } });
    f.effects.continueFresh.mockResolvedValueOnce({ ok: false, via: "continue" });
    expect((await f.run("continue")).ok).toBe(false);
  });

  it.each(["fresh", "start", "resume"] as const)("%s never replaces a present pane: a running seat is ok, an attention_required one is not, and nothing is launched", async (action) => {
    const running = fixture({ runtime: "terminal", terminal: present });
    expect(await running.run(action)).toEqual({ ok: true, body: { ok: true, code: "running", message: "Terminal is available", sessionName: SESSION } });
    const attention = fixture({ terminal: present });
    const r = await attention.run(action);
    expect(r.ok).toBe(false);
    expect(r.body).toMatchObject({ ok: false, code: "attention_required", sessionName: SESSION });
    const ambiguous = fixture({ terminal: { ...present, solePane: async () => ({ ok: false, detail: "ambiguous" }) } });
    expect((await ambiguous.run(action)).body).toMatchObject({ ok: false, code: "unverified", message: "ambiguous" });
    for (const f of [running, attention, ambiguous]) expect(f.effectCalls()).toEqual([]);
  });

  it("an unavailable terminal server stops fresh but not start or resume", async () => {
    const down = { probeSession: async () => ({ state: "transport_unavailable" as const }) };
    const fresh = fixture({ terminal: down });
    expect((await fresh.run("fresh")).body).toMatchObject({ ok: false, code: "transport_unavailable" });
    expect(fresh.effectCalls()).toEqual([]);
    const start = fixture({ terminal: down, history: 0, runtime: "terminal" });
    expect((await start.run("start")).body).not.toMatchObject({ code: "transport_unavailable" });
    expect(start.effects.prepareResume).toHaveBeenCalledTimes(1);
  });

  it("an unauthenticated native runtime refuses every launching action, naming the runtime, and says fresh cannot repair it", async () => {
    for (const [runtime, auth] of [["codex", { codex: "unavailable", claudeCode: "ok" }], ["claude-code", { codex: "ok", claudeCode: "unavailable" }]] as const) {
      for (const action of ["fresh", "start", "resume"] as const) {
        const f = fixture({ runtime, auth });
        expect(await f.run(action), `${runtime} ${action}`).toEqual({ ok: false, body: { ok: false, code: "provider_prerequisite", freshAllowed: false,
          message: `${runtime} is unavailable or unauthenticated. Repair it and retry. Starting a fresh conversation cannot repair authentication.` } });
        expect(f.effectCalls()).toEqual([]);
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
    expect(await f.run("start")).toEqual({ ok: false, body: { ok: false, code: "history_present",
      message: "This seat has prior history. Choose resume, or explicitly confirm a fresh conversation." } });
    expect(f.effectCalls()).toEqual([]);
    expect((await f.run("fresh")).ok).toBe(true);
    expect((await f.run("resume")).ok).toBe(true);
    expect((await f.run("continue")).ok).toBe(true);
  });

  it("fresh asks the lifecycle for exactly one fresh launch, with the consent in its reason, and rehydrates only when it worked", async () => {
    const f = fixture();
    const revision = f.revision();
    const r = await f.run("fresh");
    expect(f.effects.launchFresh).toHaveBeenCalledWith({ seatRef: SESSION, fresh: true, stop: false, storedEscape: "command",
      reason: `TUI explicit fresh consent for operator.agent, observed revision ${revision}` });
    expect(r).toEqual({ ok: true, body: { ok: true, via: "fresh" } });
    expect(f.effects.refreshNativeMetadata).toHaveBeenCalledTimes(1);
    expect(f.effects.captureRehydrate).toHaveBeenCalledTimes(1);
    const bad = fixture({ launchFresh: { ok: false } });
    expect((await bad.run("fresh")).ok).toBe(false);
    expect(bad.effects.refreshNativeMetadata).toHaveBeenCalledTimes(1);
    expect(bad.effects.captureRehydrate).not.toHaveBeenCalled();
  });

  describe("a never-occupied kernel seat", () => {
    it("whose definition differs from the installed one is refused and never launched", async () => {
      const f = fixture({ rigName: "kernel", history: 0, kernel: { matches: false } });
      expect(await f.run("start")).toEqual({ ok: false, body: { ok: false, message: "This kernel seat differs from the installed definition; its owner must repair the startup source." } });
      expect(f.effects.refreshNativeMetadata).not.toHaveBeenCalled();
      expect(f.effects.prepareResume).not.toHaveBeenCalled();
    });
    it("is ok only if the launch says launched AND the terminal then shows it running; the session name is read again after the launch", async () => {
      const bound = ["absent", "present"];
      let looks = 0;
      const f = fixture({ rigName: "kernel", history: 0, runtime: "terminal", terminal: { probeSession: async () => ({ state: bound[Math.min(looks++, 1)] as "absent" | "present" }) } });
      const r = await f.run("start");
      expect(r.ok).toBe(true);
      expect(r.body).toMatchObject({ status: "launched", ok: true, observed: { state: "running" } });
      expect(f.names).toHaveBeenCalledTimes(2);
      expect(f.effects.captureRehydrate).toHaveBeenCalledTimes(1);
      const stays = fixture({ rigName: "kernel", history: 0, runtime: "terminal" });
      const no = await stays.run("start");
      expect(no.ok).toBe(false);
      expect(no.body).toMatchObject({ status: "launched", ok: false, observed: { state: "stopped" }, message: "No live terminal", freshAllowed: false });
      const notLaunched = fixture({ rigName: "kernel", history: 0, runtime: "terminal", kernel: { matches: true, launch: async () => ({ status: "failed" }) } });
      expect((await notLaunched.run("start")).ok).toBe(false);
    });
    it("is only a kernel seat when it has no history: with history it goes the resume way", async () => {
      const f = fixture({ rigName: "kernel", history: 1 });
      await f.run("resume");
      expect(f.effects.kernelSeat).not.toHaveBeenCalled();
      expect(f.effects.prepareResume).toHaveBeenCalledTimes(1);
    });
  });

  describe("resume", () => {
    it("a refused preparation (nothing capturable) is reported with its code and message, and nothing is launched", async () => {
      const f = fixture({ resume: { ok: false, code: "startup_source_unavailable", message: "no sessions" } });
      expect(await f.run("resume")).toEqual({ ok: false, body: { ok: false, code: "startup_source_unavailable", message: "no sessions" } });
      expect(f.effects.launchFresh).not.toHaveBeenCalled();
      expect(f.effects.kernelSeat).not.toHaveBeenCalled();
    });
    it("a seat with history is resumed only when the plan says resume-original; otherwise resume_unavailable, with the plan's reason or the default", async () => {
      const launch = vi.fn(async () => ({ ok: true, launched: [{ status: "resumed" }] }));
      const refused = fixture({ history: 1, resume: { ok: true, intendedAction: "fresh-primed", freshRequired: true, reason: "policy says fresh", launch } });
      expect(await refused.run("resume")).toEqual({ ok: false, body: { ok: false, code: "resume_unavailable", freshAllowed: true, message: "policy says fresh" } });
      const dflt = fixture({ history: 1, resume: { ok: true, intendedAction: "fresh-primed", freshRequired: false, reason: null, launch } });
      expect((await dflt.run("resume")).body).toMatchObject({ code: "resume_unavailable", freshAllowed: false,
        message: "The prior conversation cannot be resumed under this seat's configured policy. A fresh conversation needs a separate decision." });
      expect(launch).not.toHaveBeenCalled();
    });
    it("a never-occupied seat is launched whatever the plan intends", async () => {
      const launch = vi.fn(async () => ({ ok: true, launched: [{ status: "fresh-primed" }] }));
      const f = fixture({ history: 0, resume: { ok: true, intendedAction: "fresh-primed", freshRequired: true, reason: null, launch } });
      const r = await f.run("start");
      expect(launch).toHaveBeenCalledTimes(1);
      expect(r).toEqual({ ok: true, body: { ok: true, launched: [{ status: "fresh-primed" }], code: "fresh-primed", message: "Seat launch reconciled." } });
    });
    it("maps the launch outcome: resumed and fresh-primed are ok, anything else is not, with the outcome's own error as the message", async () => {
      const outcome = async (launched: Array<{ status: string; error?: string }> | undefined, ok = true, extra: Record<string, unknown> = {}) => {
        const f = fixture({ history: 1, resume: { ok: true, intendedAction: "resume-original", freshRequired: false, reason: null, launch: async () => ({ ok, ...(launched ? { launched } : {}), ...extra }) } });
        return { r: await f.run("resume"), f };
      };
      const resumed = await outcome([{ status: "resumed" }]);
      expect(resumed.r).toEqual({ ok: true, body: { ok: true, launched: [{ status: "resumed" }], code: "resumed", message: "Previous conversation resumed." } });
      expect(resumed.f.effects.refreshNativeMetadata).toHaveBeenCalledTimes(1);
      expect((await outcome([{ status: "fresh-primed" }])).r.ok).toBe(true);
      const failed = await outcome([{ status: "failed", error: "boom" }], false);
      expect(failed.r).toEqual({ ok: false, body: { ok: false, launched: [{ status: "failed", error: "boom" }], code: "failed", message: "boom" } });
      expect((await outcome([{ status: "awaiting-decision" }])).r.ok).toBe(false);
      const none = await outcome(undefined, true, { code: "rig_not_stopped", message: "stop first" });
      expect(none.r).toEqual({ ok: true, body: { ok: true, code: "rig_not_stopped", message: "stop first" } });
    });
  });
});

// one fixture, a different terminal: the ports are plain objects, so a row can swap one without rebuilding the rest
function fixtureWith(f: ReturnType<typeof fixture>, over: Partial<SeatObservation>) {
  return { ...f, run: (action: SeatStartAction, revision?: string) => decideSeatStart(f.seat, { action, revision: revision ?? f.revision() }, {
    consent: { read: () => f.state.current }, terminal: terminal(over), prerequisites: { probe: f.probe }, history: { count: () => 1 }, effects: f.effects,
  }) };
}
