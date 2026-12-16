// workspaces-n3a: the fleet-restore view reads each rig's outcome and the fleet verdict in the words its own counts line uses
// ("N restored · N partial · N failed · N not attempted"), never the daemon's fully_restored / none_attempted tokens.
import { describe, expect, it } from "vitest";
import { buildRestoreLifecycleVM, type RestoreFrame } from "../src/crash-cart/restore-lifecycle.js";
import { renderRestoreLifecycleView } from "../src/crash-cart/render-crash-cart.js";

const SNAKE = /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g;

function frame(phase: RestoreFrame["phase"], verdict: string): RestoreFrame {
  return {
    attemptId: "fleet-7",
    phase,
    done: phase === "done",
    cancelled: false,
    verdict,
    rollup: {
      counts: { fully_restored: 1, partially_restored: 1, failed: 1, not_attempted: 1 },
      sequence: [
        { rigId: "kernel", outcome: "fully_restored" },
        { rigId: "alpha", outcome: "partially_restored" },
        { rigId: "beta", outcome: "failed" },
        { rigId: "gamma", outcome: "not_attempted", reason: "no restore-usable snapshot for this rig", remediation: "take a snapshot" },
      ],
      attention_required: [],
    },
  };
}

const screen = (phase: RestoreFrame["phase"], verdict = "mixed") =>
  renderRestoreLifecycleView(buildRestoreLifecycleVM(frame(phase, verdict))).map((line) => line.text);

describe("workspaces-n3a: the restore view prints no daemon snake_case token", () => {
  it.each(["running", "detached"] as const)("the %s view's progress rows read restored / partial / failed / not attempted", (phase) => {
    const lines = screen(phase);
    const rows = ["kernel", "alpha", "beta", "gamma"].map((rig) => lines.find((line) => line.includes(` ${rig}  `))?.trim());
    expect(rows).toEqual(["✓ kernel  restored", "◑ alpha  partial", "✗ beta  failed", "◌ gamma  not attempted"]);
    expect(lines.join("\n").match(SNAKE) ?? []).toEqual([]);
  });

  it.each([
    ["all_fully_restored", "✓ FLEET RESTORE: all restored"],
    ["all_failed", "✗ FLEET RESTORE: all failed"],
    ["none_attempted", "⚠ FLEET RESTORE: none attempted"],
    ["mixed", "⚠ FLEET RESTORE: mixed"],
  ])("the done header reads verdict %s in words", (verdict, header) => {
    const lines = screen("done", verdict);
    expect(lines[0]).toBe(header);
    expect(lines.join("\n").match(SNAKE) ?? []).toEqual([]);
  });

  it("a verdict or outcome the daemon adds later reads with spaces", () => {
    const vm = buildRestoreLifecycleVM({ ...frame("done", "some_new_verdict") });
    expect(renderRestoreLifecycleView(vm)[0]?.text).toBe("⚠ FLEET RESTORE: some new verdict");
    const running = buildRestoreLifecycleVM({ ...frame("running", "mixed"), rollup: { ...frame("running", "mixed").rollup, sequence: [{ rigId: "delta", outcome: "rolled_back" }] } });
    expect(renderRestoreLifecycleView(running).map((line) => line.text)).toContain(" ◌ delta  rolled back");
  });
});
