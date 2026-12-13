import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { codexSocketSeatCommand, codexSocketSupervisorSh } from "../src/adapters/codex-socket-supervisor-sh.js";
import { codexSocketSupervisorPlan } from "../src/domain/provider/codex/codex-seat-socket-launch.js";

interface Baseline {
  name: string;
  entry: string;
  input: { seatHome: string; sock: string; log: string; cwd: string; serverArgs: string; tuiArgs: string; fallbackArgs: string | null };
  script: string;
  command: string;
}

// Captured at f733dc807 before moving the renderer. These rows cover both
// fallback modes and preserve every byte, including quoting and newlines.
const cases = JSON.parse(readFileSync(new URL("./fixtures/codex-socket-supervisor-baseline.json", import.meta.url), "utf8")) as Baseline[];

describe("Codex socket supervisor base bytes", () => {
  it("has both fallback modes and all captured examples", () => {
    expect(cases).toHaveLength(7);
    expect(cases.some((row) => row.input.fallbackArgs === null)).toBe(true);
    expect(cases.some((row) => row.input.fallbackArgs !== null)).toBe(true);
  });
  it.each(cases)("preserves $name wrapper and command byte for byte", ({ entry, input, script, command }) => {
    const plan = codexSocketSupervisorPlan({ seatHome: input.seatHome, socket: input.sock, log: input.log, cwd: input.cwd,
      purpose: input.fallbackArgs === null ? "restart" : "launch" });
    const actual = codexSocketSupervisorSh.render(plan, {
      serverArgs: input.serverArgs, tuiArgs: input.tuiArgs, fallbackArgs: input.fallbackArgs ?? "",
    });
    expect(actual).toBe(script);
    expect(codexSocketSeatCommand(entry, actual)).toBe(command);
  });
  it("keeps the supervision policy and restart failure values in the domain", () => {
    const plan = codexSocketSupervisorPlan({ seatHome: "/seat/", socket: "/s", log: "/l", cwd: "/w", purpose: "restart" });
    expect(plan).toMatchObject({
      startup: { maxChecks: 100, intervalMs: 100 }, failure: "restart",
      restart: { causeFile: "/seat/run/restart-cause", attemptFile: "/seat/run/restart-attempt", cwdFailureStatus: 70, serverFailureStatus: 69 },
      shutdown: { signal: "TERM", graceChecks: 30, intervalMs: 100, finalSignal: "KILL", reap: true },
      serverDeath: "terminate_group", terminalEnd: "stop_server",
    });
    expect(codexSocketSupervisorPlan({ seatHome: "/seat", socket: "/s", log: "/l", cwd: "/w", purpose: "launch" }).failure).toBe("paste");
  });
});
