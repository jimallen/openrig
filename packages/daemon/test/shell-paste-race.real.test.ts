// @gate-subprocess-targets: none
// OF-200: a message pasted into a seat can run in the seat's login shell (finding-shell-paste-race-20261102.md).
//
// The core accepts a send and may HOLD it (0.45 s measured on a seat that has just been active, seconds on one that keeps repainting) before it
// writes, and re-checks only that the terminal is live. If the agent dies inside that hold and a login shell is still above it, the shell reads the
// paste and the Enter and runs the message, with the account's rights and outside the agent's sandbox and approval dialogs. The fix is that nothing
// is left above the agent: the launch REPLACES the login shell (`exec /bin/sh <script>`) or, for a sourced classic Claude, ENDS it (`exit`), so the
// terminal ends with the agent and the core refuses the send as `finished`.
//
// The seat is built as production builds it: HcHost.createSession (a login shell), then the agent is started with HcInput.sendShellCommand and the
// option set each runtime's adapter passes (the census in launch-as-terminal-program-census.test.ts pins those sets to the adapters), and a message
// goes in with HcInput.submitText (the pump's `terminal.send`: the paste and the Enter in one call). The canary is a file the message would create
// if a shell ran it. Everything runs against a private hc core (HC on PATH, else the suite skips) with a stub agent: no real agent, no daemon.
//
// Split across sibling `shell-paste-race*.real.test.ts` files for parallel Vitest worker execution (runner/runnerStaged + recovery here;
// codex/managed in shell-paste-race-shapes.real.test.ts; classic/shells/repaint in shell-paste-race-shells.real.test.ts).
import { beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HcTerminal } from "../src/adapters/hc-client.js";
import { HC } from "./hc-private-core.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { createShellPasteRaceHarness, SHAPES, until, wait } from "./helpers/shell-paste-race-harness.js";

describe.skipIf(!HC)("a message in flight when the agent dies (OF-200), on a private hc core", () => {
  const h = createShellPasteRaceHarness("spr");
  const { seat, hostFor, alive, teardown, readCount, root } = h;
  let client: typeof h.client;
  let input: typeof h.input;
  let stubPath: string;
  beforeAll(() => { client = h.client; input = h.input; stubPath = h.stubPath; });

  h.registerShapeSuite(["runner", "runnerStaged"]);

  // Recovery. An agent that exits now ends the seat's terminal: reconcile, restore and health see a lost seat, where they saw a live login shell.
  // The path back is the one a seat lost any other way takes (a reboot): a fresh terminal under the same name, the launch again, and the messages
  // that were waiting. Nothing is typed meanwhile, and the message arrives once.
  describe("recovery", () => {
    it("an agent that exits on its own ends its terminal: the seat reads absent, its record stays readable, and nothing is left to type into", async () => {
      const t = await seat("runner");
      try {
        process.kill(t.pid, "SIGKILL");
        await wait(1_000);
        const terminal = await client.call<HcTerminal>("terminal.get", { terminal: t.address });
        expect(terminal).toMatchObject({ state: "finished" });
        expect(terminal.foreground ?? null).toBeNull();
        expect(await hostFor(t.shell).probeSession(t.seat)).toEqual({ state: "absent" });
        expect(alive(t.pid)).toBe(false);
      } finally {
        await teardown(t);
      }
    }, 40_000 * MAX_LOAD_SCALE);

    it("the agent dies, a message waits, the seat is made again as a restore makes it, and the message arrives once and runs nowhere else", async () => {
      const first = await seat("runner");
      try {
        process.kill(first.pid, "SIGKILL");
        await wait(1_000);
        // While the seat is lost the message is refused, not held in a shell: this is what the pump pauses on (`seat_stopped`).
        expect(await input.submitText(first.seat, first.body)).toMatchObject({ ok: false, code: "session_not_found" });
        expect(await hostFor(first.shell).probeSession(first.seat)).toEqual({ state: "absent" });
        // The same seat again: a new terminal under the same name (hc keeps the finished one's record), then the launch.
        const ready = join(root, "again.ready");
        expect(await hostFor(first.shell).createSession(first.seat, root)).toMatchObject({ ok: true });
        expect(await input.sendShellCommand(first.seat, `python3 -I ${stubPath} ${ready} ${first.log}`, undefined, SHAPES.runner.options)).toMatchObject({ ok: true });
        await until(() => existsSync(ready), (ok) => ok, "the stub agent again");
        await wait(300);
        expect(await hostFor(first.shell).probeSession(first.seat)).toEqual({ state: "present" });
        expect(await input.submitText(first.seat, first.body)).toMatchObject({ ok: true });
        await until(() => readCount(first), (c) => c === 1, "the agent's read of the waiting message");
        await wait(1_500);
        expect({ reads: readCount(first), canary: existsSync(first.canary) }).toEqual({ reads: 1, canary: false });
        // The record the first terminal left is still there beside the live one (the respawn path prunes older ones; a create does not).
        const records = await client.call<{ terminals: HcTerminal[] }>("terminal.list", { all: true });
        expect(records.terminals.filter((x) => x.name === first.address).map((x) => x.state).sort()).toEqual(["finished", "live"]);
      } finally {
        await teardown(first);
      }
    }, 60_000 * MAX_LOAD_SCALE);
  });
});
