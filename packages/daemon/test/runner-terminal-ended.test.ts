// OF-200: an hc seat's agent is its terminal's own program, so the end of a runner IS the end of its terminal and readiness can no longer see
// "the pane is back at a shell". These rows pin the one answer the three runner adapters (Pi / OMP, stub, PDA) give for that: `runner_exited`, read
// only from an hc host that positively says the terminal is absent, and the old answer everywhere else.
import { systemClock } from "../src/adapters/system-clock.js";
import { describe, expect, it, vi } from "vitest";
import type { SessionProbe } from "../src/adapters/tmux.js";
import { runnerTerminalEnded, type TerminalEndedHost } from "../src/adapters/runner-terminal-ended.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";

const host = (kind: "tmux" | "hc" | undefined, probe: SessionProbe | Error | undefined): TerminalEndedHost => ({
  ...(kind ? { hostKind: kind } : {}),
  ...(probe === undefined ? {} : { probeSession: vi.fn(() => Promise.resolve().then(() => { if (probe instanceof Error) throw probe; return probe; })) }),
});

describe("runnerTerminalEnded", () => {
  it("is true only for an hc host whose probe says absent", async () => {
    expect(await runnerTerminalEnded(host("hc", { state: "absent" }), "s")).toBe(true);
  });
  it.each([
    ["a live terminal", host("hc", { state: "present" })],
    ["a core that cannot be asked (not proof of an end)", host("hc", { state: "transport_unavailable", cause: "down" })],
    ["a probe that throws", host("hc", new Error("boom"))],
    ["a tmux host, whatever its probe says (the shell stays above the runner there)", host("tmux", { state: "absent" })],
    ["a host that declares no kind (a unit test's minimal tmux)", host(undefined, { state: "absent" })],
    ["a host that cannot be asked at all", host("hc", undefined)],
  ])("is false for %s", async (_name, h) => {
    expect(await runnerTerminalEnded(h, "s")).toBe(false);
  });
  // OF-205 (nit): an empty session name hashes to a terminal hc does not have, which probes as absent, so a binding with no session read as "its terminal ended".
  it.each(["", "   "])("is false, and asks nothing, for the session name %j", async (name) => {
    const h = host("hc", { state: "absent" });
    expect(await runnerTerminalEnded(h, name)).toBe(false);
    expect(h.probeSession).not.toHaveBeenCalled();
  });
  it("asks about the session it was given", async () => {
    const h = host("hc", { state: "absent" });
    await runnerTerminalEnded(h, "dev@rig");
    expect(h.probeSession).toHaveBeenCalledWith("dev@rig");
  });
});

/** The tmux a runner adapter reads readiness through: no session (the terminal finished), and what the probe says. */
function endedTmux(kind: "tmux" | "hc", probe: SessionProbe): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    hostKind: kind, hasSession: vi.fn(() => Promise.resolve(false)), probeSession: vi.fn(() => Promise.resolve(probe)),
    getPaneCommand: vi.fn(() => Promise.resolve(null)), capturePaneContent: vi.fn(() => Promise.resolve("")),
  });
}
const noFiles = { readFile: () => { throw new Error("ENOENT"); }, writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, listFiles: () => [] };

describe.each([
  ["Pi", (tmux: TmuxAdapter) => new PiRuntimeAdapter({ clock: systemClock, tmux, fsOps: stubOf<ConstructorParameters<typeof PiRuntimeAdapter>[0]["fsOps"]>(noFiles), stateRoot: "/state", runnerEntryPath: "/r.js", sleep: () => Promise.resolve() }), "pi-runner exited: its terminal has ended"],
  ["stub", (tmux: TmuxAdapter) => new StubRuntimeAdapter({ workspaceRepository: createNodeWorkspaceRepository(), tmux, fsOps: stubOf<NonNullable<ConstructorParameters<typeof StubRuntimeAdapter>[0]["fsOps"]>>({ ...noFiles, exists: () => true, readFile: () => JSON.stringify({ ready: true }) }) }), "stub-runner exited: its terminal has ended"],
] as const)("%s checkReady when the runner's terminal has finished", (_name, make, reason) => {
  const binding = stubOf<NodeBinding>({ tmuxSession: mintSessionName("dev@rig"), cwd: "/work" });

  it("on hc is runner_exited, with the terminal's end as the reason", async () => {
    expect(await make(endedTmux("hc", { state: "absent" })).checkReady(binding)).toEqual({ ready: false, reason, code: "runner_exited" });
  });
  it("on hc with a core that cannot be asked is not runner_exited: the old answer stands", async () => {
    expect(await make(endedTmux("hc", { state: "transport_unavailable", cause: "x" })).checkReady(binding)).toEqual({ ready: false, reason: "tmux session not responsive" });
  });
  it("on tmux is the old answer, whatever a probe says", async () => {
    expect(await make(endedTmux("tmux", { state: "absent" })).checkReady(binding)).toEqual({ ready: false, reason: "tmux session not responsive" });
  });
});
