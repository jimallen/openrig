// @gate-subprocess-targets: none
// workspaces-oqvx: the Codex self-report reader against a REAL herdr-core and a REAL HcCoreWatch (private core: own HOME,
// HC_SESSION and XDG paths via helpers/hc-scratch.ts; the host's core and the app are never contacted). The unit rows build the
// watch's view by hand; these prove the reader finds a seat's terminal in the view the watch actually reduces from the core's
// stream (keyed by address, the seat's terminal NAMED hcTerminalName(seat)), and that the view follows the program's own OSC 7501
// status and its exit without any RPC from the reader.
//
// The program is a stand-in that writes OSC 7501 the way Codex does (Codex itself was measured on 2026-11-21, bead
// workspaces-oqvx; a real Codex needs a login and is not run in the suite).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { HC_HEARTBEAT_TIMEOUT_MS, HcCoreWatch } from "../src/adapters/hc-core-watch.js";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { createCodexHcSelfReportReader } from "../src/adapters/codex-hc-self-report.js";
import type { ActivityEvidence } from "../src/domain/activity-taxonomy.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { nodeId as mintNodeId, type NodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

const SEAT = "dev-codex@oqvx";

async function until<T>(read: () => T, ok: (v: T) => boolean, what: string, ms = 20_000): Promise<T> {
  const bound = waitBound(ms);
  for (;;) {
    const v = read();
    if (ok(v)) return v;
    if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound, JSON.stringify(v));
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!findHc())("a Codex seat's self-report read from a real HcCoreWatch view (private core)", () => {
  let scratch: HcScratch | undefined;
  let watch: HcCoreWatch | undefined;
  let read: (sessionName: string, seatNodeId: NodeId, nowMs: number) => ActivityEvidence | null;
  let boundAddress: string | null = null; // the seat's binding names the terminal hc made for it

  beforeAll(async () => {
    const s = startHcScratch();
    scratch = s;
    const w = new HcCoreWatch({ socketPath: s.socketPath, clock: systemClock });
    watch = w;
    await w.start();
    read = createCodexHcSelfReportReader(() => w.view(), () => ({ attachmentType: "hc", terminalAddress: boundAddress }), () => w.heardAt());
  }, 60_000);
  afterAll(() => { watch?.stop(); scratch?.cleanup(); });

  // workspaces-ljrm: the clock that bounds every answer is the watch's own: when it last heard the core on this connection.
  it("the watch's heard clock: set while it streams from the core, recent, and never ahead of now", () => {
    const heard = must(watch).heardAt();
    if (heard === null) throw new Error("a streaming watch has heard the core: heardAt() is null");
    expect(Date.now() - heard).toBeGreaterThanOrEqual(0);
    expect(Date.now() - heard, "heard within the heartbeat timeout").toBeLessThan(HC_HEARTBEAT_TIMEOUT_MS);
  });

  it("follows the program's own status through the watch: working, blocked (needs input), done, then finished on exit", async () => {
    const activeScratch = must(scratch);
    const dir = fs.mkdtempSync(path.join(activeScratch.root, "oqvx-"));
    const control = path.join(dir, "control");
    // Writes the OSC 7501 state named in `control` in the runner's wire format (runner-hc-status.ts hcStatusRecord: state and app,
    // one word per line, the last one wins); exits on "exit".
    fs.writeFileSync(path.join(dir, "fake-codex.cjs"), `
const fs = require("node:fs");
let last = "";
setInterval(() => {
  let want = "";
  try { want = fs.readFileSync(${JSON.stringify(control)}, "utf8").trim().split("\\n").pop() || ""; } catch {}
  if (want === last) return;
  last = want;
  if (want === "exit") process.exit(0);
  process.stdout.write("\\u001b]7501;state=" + want + ":app=codex\\u001b\\\\");
}, 50);\n`);
    const setState = (s: string) => { fs.appendFileSync(control, `${s}\n`); };
    setState("idle");
    const started = await activeScratch.client().call<{ address: string }>("terminal.run", {
      argv: [process.execPath, path.join(dir, "fake-codex.cjs")], name: hcTerminalName(SEAT), cwd: dir,
      env: { PATH: path.dirname(process.execPath) }, labels: { "openrig.seat": SEAT }, no_parent: true, no_notify: true, outlive_parent: true,
    });
    boundAddress = started.address;

    const now = () => Date.now();
    const idle = await until(() => read(SEAT, mintNodeId("node-1"), now()), (e) => e?.activity === "idle-at-prompt", "idle from the view");
    expect(must(idle).sourceId).toBe("codex:hc-status");

    setState("working");
    const working = await until(() => read(SEAT, mintNodeId("node-1"), now()), (e) => e?.activity === "working" && e.needsInput?.count === 0, "working");
    expect(Date.parse(must(working).observedAt)).toBeGreaterThan(Date.parse(must(idle).observedAt));

    setState("blocked");
    const blocked = await until(() => read(SEAT, mintNodeId("node-1"), now()), (e) => e?.needsInput?.count === 1, "blocked as needing input");
    expect(must(must(blocked).needsInput).reason).toMatch(/dialog owns input$/); // the record above names no kind

    setState("done");
    await until(() => read(SEAT, mintNodeId("node-1"), now()), (e) => e?.activity === "idle-at-prompt" && e.needsInput?.count === 0, "done as idle");

    setState("exit");
    const gone = await until(() => read(SEAT, mintNodeId("node-1"), now()), (e) => e?.activity === "unknown", "the finished terminal as unknown");
    expect(must(gone).needsInput).toEqual({ count: 0, reason: null });

    // Another seat bound to this same terminal is not answered by it: the terminal's label names SEAT.
    expect(read("someone-else@oqvx", mintNodeId("node-2"), now())).toBeNull();
  }, 90_000);
});
