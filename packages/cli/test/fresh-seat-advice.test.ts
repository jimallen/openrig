import { describe, expect, it } from "vitest";
import { freshSeatLaunchCommand } from "../src/fresh-seat-advice.js";
import { shellWords } from "./helpers/advised-command.js";
import { launchAcceptedFreshSeats, printFreshSeatNotes } from "../src/fresh-seat-accept.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { must } from "./helpers/must.js";

// The CLI builder is a hand-kept twin of the daemon's `freshSeatLaunchCommand` (domain/active-occupant.ts); these are the
// same expectations as the daemon's builder row, so drift between the two fails here.
describe("cli freshSeatLaunchCommand", () => {
  it("quotes the seat ref and names the per-seat door", () => {
    expect(freshSeatLaunchCommand("operator.human", "kernel")).toBe(`rig seat launch 'operator.human@kernel' --fresh --reason "<why>"`);
  });

  // OF-32 stage 3: the restore's stored escape travels into the advice (the daemon's twin has the same row).
  it("carries --startup-from stored when the restore was asked for it, and nothing for spec or no choice", () => {
    expect(freshSeatLaunchCommand("operator.human", "kernel", "stored")).toBe(`rig seat launch 'operator.human@kernel' --fresh --startup-from stored --reason "<why>"`);
    expect(freshSeatLaunchCommand("operator.human", "kernel", "spec")).toBe(`rig seat launch 'operator.human@kernel' --fresh --reason "<why>"`);
  });

  it("escapes an apostrophe so the printed command still parses back to the exact seat ref", () => {
    const command = freshSeatLaunchCommand("a'b", "r");
    expect(command).toBe(`rig seat launch 'a'"'"'b@r' --fresh --reason "<why>"`);
    expect(shellWords(command)).toEqual(["rig", "seat", "launch", "a'b@r", "--fresh", "--reason", "<why>"]);
  });
});

describe("launchAcceptedFreshSeats", () => {
  it("treats every seat independently, even when the client throws something that is not a daemon error", async () => {
    const calls: string[] = [];
    const client = asDaemonClient({
      post: (path: string) => {
        calls.push(path);
        if (path.includes("b.two")) return Promise.reject(new TypeError("socket hang up"));
        return Promise.resolve({ status: 200, data: { ok: true } });
      },
    });
    const outcomes = await launchAcceptedFreshSeats(client, ["a.one", "b.two", "c.three"], "r", "why", 1000);
    expect(calls).toEqual(["/api/seat/launch/a.one%40r", "/api/seat/launch/b.two%40r", "/api/seat/launch/c.three%40r"]);
    expect(outcomes.map((o) => [o.logicalId, o.ok])).toEqual([["a.one", true], ["b.two", false], ["c.three", true]]);
    expect(must(outcomes[1], "second outcome").message).toBe("socket hang up");
  });

  // OF-32 (N4): the accept path in rig up / rig start shows the daemon's warning and its refusal guidance.
  it("keeps the daemon's warnings and refusal guidance, and prints them", async () => {
    const replay = "This rig records no spec source (...), so this fresh launch replays the startup files saved at the seat's last successful launch.";
    const guidance = "Restore or fix the spec at that path, or run again with --startup-from stored to replay ...";
    const client = asDaemonClient({
      post: (path: string) => Promise.resolve(path.includes("a.one")
        ? { status: 200, data: { ok: true, warnings: [replay] } }
        : { status: 409, data: { ok: false, code: "startup_source_unavailable", message: "gone", guidance } }),
    });
    const outcomes = await launchAcceptedFreshSeats(client, ["a.one", "b.two"], "r", "why", 1000);
    expect(outcomes.map((o) => [o.warnings, o.guidance])).toEqual([[[replay], null], [[], guidance]]);
    const printed: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { printed.push(args.join(" ")); };
    try { for (const o of outcomes) printFreshSeatNotes(o, "  "); } finally { console.error = original; }
    expect(printed).toEqual([`  a.one: warning: ${replay}`, `  b.two: ${guidance}`]);
  });

  it("retains both forms of guidance for a refusal and still attempts the next seat", async () => {
    const client = asDaemonClient({ post: (path: string) => Promise.resolve(path.includes("a.one")
      ? { status: 403, data: { error: "outside_tailnet", guidance: "Legacy guidance.", what_to_do: "Peer trust guidance." } }
      : { status: 200, data: { ok: true } }) });
    const outcomes = await launchAcceptedFreshSeats(client, ["a.one", "b.two"], "r", "why", 1000);
    expect(outcomes.map((o) => o.ok)).toEqual([false, true]);
    expect(outcomes[0]?.guidance).toBe("Legacy guidance.");
    expect(outcomes[0]?.refusalBody).toMatchObject({ what_to_do: "Peer trust guidance." });
    expect(outcomes[1]?.refusalBody).toBeUndefined();
    const printed: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { printed.push(args.join(" ")); };
    try { printFreshSeatNotes(must(outcomes[0], "first outcome"), "  "); } finally { console.error = original; }
    expect(printed.join("\n")).toContain("Legacy guidance.");
    expect(printed.join("\n")).toContain("Peer trust guidance.");
  });

  it("o9o.35: a failed fresh launch's pane tail is kept and printed, as rig up prints it", async () => {
    const tail = "$ claude --settings x | zsh: command not found: claude";
    const client = asDaemonClient({ post: () => Promise.resolve(({ status: 500, data: { ok: false, code: "startup_failed", message: "Fresh startup failed", paneTail: tail } })) });
    const [outcome] = await launchAcceptedFreshSeats(client, ["a.one"], "r", "why", 1000);
    expect(outcome).toMatchObject({ ok: false, paneTail: tail });
    const printed: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { printed.push(args.join(" ")); };
    try { printFreshSeatNotes(must(outcome, "outcome"), "  "); } finally { console.error = original; }
    expect(printed).toEqual([`  a.one pane: ${tail}`]);
  });

  it("R49c: launchAcceptedFreshSeats coerces non-string Error.message to string across all input classes", async () => {
    const cases: { value: unknown; expected: string }[] = [
      { value: 123, expected: "123" },
      { value: true, expected: "true" },
      { value: { x: 1 }, expected: "[object Object]" },
      { value: null, expected: "null" },
      { value: undefined, expected: "undefined" },
      { value: "plain failure", expected: "plain failure" },
    ];
    for (const c of cases) {
      const err = Object.assign(new Error("base"), { message: c.value });
      const client = asDaemonClient({ post: () => Promise.reject(err) });
      const [outcome] = await launchAcceptedFreshSeats(client, ["a.one"], "r", "why", 1000);
      expect(must(outcome).message).toBe(c.expected);
    }
  });
});
