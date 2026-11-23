// workspaces-pocg.11 (build-arch D2): StartupStatus is the value object that owns the legal moves of a session row's startup_status.
// The table was MEASURED, not assumed (5073 changes across the whole daemon suite, each with its caller): see the header of
// src/domain/startup-status.ts. These rows pin it cell by cell over the four words.
import { describe, expect, it } from "vitest";
import { canTransitionStartup, isStartupStatus, STARTUP_STATUSES, type StartupStatus } from "../src/domain/startup-status.js";

const LEGAL: ReadonlyArray<[StartupStatus, StartupStatus]> = [
  ["pending", "ready"], ["pending", "attention_required"], ["pending", "failed"],
  ["ready", "attention_required"], ["ready", "pending"],
  ["attention_required", "ready"], ["attention_required", "pending"],
  ["failed", "ready"], ["failed", "attention_required"], ["failed", "pending"],
];
const REFUSED: ReadonlyArray<[StartupStatus, StartupStatus]> = [["ready", "failed"], ["attention_required", "failed"]];

describe("StartupStatus vocabulary", () => {
  it("is the four words a row can hold", () => {
    expect([...STARTUP_STATUSES]).toEqual(["pending", "ready", "attention_required", "failed"]);
  });
  it.each(["pending", "ready", "attention_required", "failed"])("accepts %s", (w) => { expect(isStartupStatus(w)).toBe(true); });
  it.each(["", "READY", "done", "unknown", "running"])("rejects %j", (w) => { expect(isStartupStatus(w)).toBe(false); });
});

describe("canTransitionStartup", () => {
  it.each(LEGAL)("a measured edge is allowed: %s -> %s", (from, to) => {
    expect(canTransitionStartup(from, to)).toEqual({ kind: "allowed" });
  });
  it.each(REFUSED)("an edge no writer produces is refused: %s -> %s", (from, to) => {
    const verdict = canTransitionStartup(from, to);
    expect(verdict.kind).toBe("refused");
    expect(verdict.kind === "refused" && verdict.reason).toContain(`${from} -> ${to}`);
  });
  it.each(STARTUP_STATUSES.map((w): [StartupStatus, StartupStatus] => [w, w]))("a write onto the same status is a no-op: %s -> %s", (w) => {
    expect(canTransitionStartup(w, w)).toEqual({ kind: "noop" });
  });
  it("covers the whole 4x4 grid: 10 allowed, 2 refused, 4 no-ops", () => {
    const tally = { allowed: 0, refused: 0, noop: 0 };
    for (const from of STARTUP_STATUSES) for (const to of STARTUP_STATUSES) tally[canTransitionStartup(from, to).kind] += 1;
    expect(tally).toEqual({ allowed: 10, refused: 2, noop: 4 });
  });
  it("refuses a stored word outside the vocabulary, naming it", () => {
    const verdict = canTransitionStartup("started", "ready");
    expect(verdict.kind).toBe("refused");
    expect(verdict.kind === "refused" && verdict.reason).toContain("started");
  });
});
