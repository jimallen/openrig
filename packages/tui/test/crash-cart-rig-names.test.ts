// workspaces-vvpq: the crash cart's fleet-restore view reads each rig by its name, not its id (a ULID). The daemon serves rigName
// beside rigId in the status frame; the view shows the name, and the id only when the daemon served none (an older daemon, or an
// empty name). Every rig below has an id that is not its name, so a row built from the id reads wrong.
import { describe, expect, it } from "vitest";
import { buildRestoreLifecycleVM, rigLabel, type RestoreFrame } from "../src/crash-cart/restore-lifecycle.js";
import { renderRestoreLifecycleView } from "../src/crash-cart/render-crash-cart.js";

const KERNEL = "01KRIGULIDKERNEL0000000000";
const ALPHA = "01KRIGULIDALPHA00000000000";
const BETA = "01KRIGULIDBETA000000000000";

function frame(phase: RestoreFrame["phase"], names: { kernel?: string | undefined; alpha?: string | undefined; beta?: string | undefined } = { kernel: "kernel", alpha: "alpha", beta: "beta" }): RestoreFrame {
  const named = (rigId: string, rigName: string | undefined) => (rigName === undefined ? { rigId } : { rigId, rigName });
  return {
    attemptId: "fleet-9",
    phase,
    done: phase === "done",
    cancelled: false,
    verdict: "mixed",
    rollup: {
      counts: { fully_restored: 1, partially_restored: 1, failed: 0, not_attempted: 1 },
      sequence: [
        { ...named(KERNEL, names.kernel), outcome: "fully_restored" },
        { ...named(ALPHA, names.alpha), outcome: "partially_restored" },
        { ...named(BETA, names.beta), outcome: "not_attempted", reason: "no restore-usable snapshot for this rig", remediation: "take a snapshot" },
      ],
      attention_required: [{ ...named(ALPHA, names.alpha), seat: "dev.driver", need: "restore failed: boom" }],
    },
  };
}
const screen = (f: RestoreFrame): string[] => renderRestoreLifecycleView(buildRestoreLifecycleVM(f)).map((line) => line.text);
const rows = (lines: string[], needles: string[]) => needles.map((n) => lines.find((l) => l.includes(n))?.trim());

describe("the fleet-restore view reads rigs by name (workspaces-vvpq)", () => {
  it.each(["running", "detached"] as const)("the %s view's progress rows name each rig, and no id appears on the screen", (phase) => {
    const lines = screen(frame(phase));
    expect(rows(lines, [" kernel  ", " alpha  ", " beta  "])).toEqual(["✓ kernel  restored", "◑ alpha  partial", "◌ beta  not attempted"]);
    expect(lines.join("\n")).not.toContain("01KRIGULID");
  });

  it("the done view's triage rows name the rig: the attention seat as <seat>@<name>, and the not-attempted rig by its name", () => {
    const lines = screen(frame("done"));
    const body = lines.join("\n");
    expect(body).toContain("dev.driver@alpha");
    expect(lines.some((l) => /\bbeta\b/.test(l) && !l.includes('01KRIGULID'))).toBe(true);
    expect(body).not.toContain("01KRIGULID");
  });

  it("with no name served (an older daemon) the id stands in, in the progress rows and the triage rows", () => {
    const lines = screen(frame("done", {}));
    const body = lines.join("\n");
    expect(body).toContain(`dev.driver@${ALPHA}`);
    expect(body).toContain(BETA);
    const running = screen(frame("running", {})).join("\n");
    expect(running).toContain(KERNEL);
    expect(running).toContain(ALPHA);
  });

  it("an empty or blank name reads as no name; one rig's missing name does not change another's", () => {
    expect(rigLabel({ rigId: ALPHA, rigName: "" })).toBe(ALPHA);
    expect(rigLabel({ rigId: ALPHA, rigName: "   " })).toBe(ALPHA);
    expect(rigLabel({ rigId: ALPHA, rigName: null })).toBe(ALPHA);
    expect(rigLabel({ rigId: ALPHA, rigName: " alpha " })).toBe("alpha");
    const lines = screen(frame("running", { kernel: "kernel", alpha: undefined, beta: "beta" }));
    expect(rows(lines, [" kernel  ", ` ${ALPHA}  `, " beta  "])).toEqual(["✓ kernel  restored", `◑ ${ALPHA}  partial`, "◌ beta  not attempted"]);
  });
});
