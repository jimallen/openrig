// @gate-subprocess-targets: packages/daemon/src/adapters/pi-runner.ts
// A real Pi runner reports status to a private terminal host, using an offline fake Pi process.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HcTerminal } from "../src/adapters/hc-client.js";
import { PI_RUNNER_READY_MARKER } from "../src/adapters/pi-runner-protocol.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { seedPiFixtureCredential } from "./helpers/pi-fixture-credential.js";
import { waitBound, waitTimedOut, MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const RUNNERS = fileURLToPath(new URL("../src/adapters/", import.meta.url));

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const bound = waitBound(ms);
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (bound.expired()) throw waitTimedOut(`timed out waiting for ${what}`, bound, JSON.stringify(v));
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!findHc())("runner status through a private hc core", () => {
  let scratch: HcScratch;
  let activeScratch: HcScratch | undefined;
  let temp: string;
  const get = (name: string) => scratch.client().call<HcTerminal>("terminal.get", { terminal: name });
  const screen = async (name: string) => (await scratch.client().call<{ text: string }>("terminal.read", { terminal: name, lines: 0 })).text;
  const runnerSummary = (t: HcTerminal) => ({ reported: t.reported, status: t.status?.state ?? null, turn: t.turn });

  beforeAll(() => {
    activeScratch = startHcScratch();
    scratch = activeScratch;
    temp = fs.mkdtempSync(path.join(scratch.root, "w37-"));
  }, 60_000);

  afterAll(() => {
    activeScratch?.cleanup();
  });

  async function runRunner(name: string, argv: string[], env: Record<string, string>): Promise<void> {
    await scratch.client().call("terminal.run", {
      argv: [process.execPath, "--import", "tsx", ...argv], name, cwd: PACKAGE_DIR, env: { ...env, TMPDIR: temp },
      labels: { "openrig.seat": name }, no_parent: true, no_notify: true, outlive_parent: true,
    });
  }

  it("Pi runner: reported:true and idle once ready, and the turn counter advances for each run Pi makes", async () => {
    const bin = path.join(temp, "bin");
    fs.mkdirSync(bin);
    const sessionFile = path.join(temp, "session.jsonl");
    fs.writeFileSync(sessionFile, "fixture\n");
    // A Pi that answers get_state and, for each prompt, runs for 600 ms: agent_start ... agent_end.
    fs.writeFileSync(path.join(bin, "pi"), `#!${process.execPath}
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "get_state") out({ type: "response", id: cmd.id, success: true, data: { sessionFile: ${JSON.stringify(sessionFile)}, sessionId: "offline" } });
  if (cmd.type === "prompt") { out({ type: "agent_start" }); setTimeout(() => out({ type: "agent_end", messages: [], willRetry: false }), 600); }
});\n`, { mode: 0o700 });
    seedPiFixtureCredential(path.join(temp, "state"), "w37pi", "openrouter");
    await runRunner("w37pi", [
      path.join(RUNNERS, "pi-runner.ts"), "--session-name", "w37pi", "--state-root", path.join(temp, "state"), "--cwd", temp,
      "--launch-id", "w37", "--no-approve", "--model", "openrouter/fixture",
    ], { PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}`, OPENRIG_HOME: path.join(temp, "home") });

    await until(() => screen("w37pi"), (t) => t.includes(PI_RUNNER_READY_MARKER), "the Pi runner's READY marker");
    expect(fs.readdirSync(temp).filter((entry) => entry.startsWith("tsx-")), "terminal status runner leaves the shared cache alone").toEqual([]);
    // The symptom: before the fix this stays {reported:false, status:null, turn:0}.
    expect(runnerSummary(await until(() => get("w37pi"), (t) => t.reported === true, "w37pi to report status", 10_000))).toEqual({ reported: true, status: "idle", turn: 0 });

    for (const turn of [1, 2]) {
      const sent = await scratch.client().call<{ started: boolean | null; status: string | null; turn: number }>("terminal.send", { terminal: "w37pi", text: `run ${String(turn)}` }, { timeoutMs: 20_000 });
      expect(sent.started, `send ${String(turn)} saw the seat go working`).toBe(true);
      expect(runnerSummary(await until(() => get("w37pi"), (t) => t.status?.state === "idle" && t.turn === turn, `turn ${String(turn)} to end idle`))).toEqual({ reported: true, status: "idle", turn });
    }
    const screenText = await screen("w37pi");
    expect(screenText.includes("7501") || screenText.includes("\u001b"), "the status record is consumed by the core, never drawn").toBe(false);
  }, 90_000 * MAX_LOAD_SCALE);


});
