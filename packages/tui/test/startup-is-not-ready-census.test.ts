// workspaces-3xap: a real-TUI row waited for "cmd ▸" and then typed `projects` + Enter. The Startup screen (shown until the first read of the daemon's
// rig list returns) draws the same command line, so on a loaded host the wait was satisfied by Startup; the keys went to Startup, and Startup then
// stayed open for good (a key taken during the read turns its automatic entry off), so the project list never came: "0 change(s)" on a screen whose
// footer read "? Help · w Skip · L Local" (b106 gate, mission-unread-sources-real.test.ts, 2 of 3 runs at load 8 to 22). A row that types waits for
// PAST_STARTUP, the ordinary views' command line.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { demoSnapshot } from "../src/demo-data.js";
import { renderScreen } from "../src/render.js";
import { createViewState } from "../src/state.js";
import { StartupController } from "../src/startup.js";
import { PAST_STARTUP } from "./helpers/tui-harness.js";

/** A controller whose first read of the rig list answers when `answer` is called: the moment a loaded host leaves Startup open. */
function probing(): { startup: StartupController; answer: () => Promise<void> } {
  let release: (response: Response) => void = () => undefined;
  const reading: Promise<Response> = new Promise((resolve) => { release = resolve; });
  const client = new DaemonClient({ fetchImpl: () => reading });
  const startup = new StartupController({
    client, home: "/fixture", probe: () => Promise.resolve('{"state":"up"}'), startDaemon: () => Promise.resolve(), onChange: () => undefined, onWork: () => undefined,
  });
  const refreshed = startup.refresh();
  return { startup, answer: async () => { release(new Response("[]", { status: 200, headers: { "content-type": "application/json" } })); await refreshed; } };
}

const snap = demoSnapshot();
const screenOf = (startup: StartupController | null): string =>
  renderScreen(createViewState({ instanceId: "t", getSnapshot: () => snap }).get(), snap, { cols: 160, rows: 60, ...(startup ? { startup: startup.state } : {}) }).lines.join("\n");

interface RealTuiRowFile {
  readonly name: string;
  readonly text: string;
}

function auditRealTuiStartupWaits(files: readonly RealTuiRowFile[]): {
  readonly realTuiRows: readonly string[];
  readonly bareCommandWaits: readonly string[];
  readonly importingPastStartup: readonly string[];
  readonly waitingOnPastStartup: readonly string[];
} {
  const rows = files.filter(({ text }) => /\bstartTuiHarness\(/.test(text));
  const realTuiRows = rows.map(({ name }) => name).sort();
  const bareCommandWaits = rows.filter(({ text }) => /waitForScreen\(\s*\/cmd ▸\//.test(text)).map(({ name }) => name).sort();
  const importingPastStartup = rows.filter(({ text }) => /\bimport\b[^;]*\bPAST_STARTUP\b/.test(text)).map(({ name }) => name).sort();
  const waitingOnPastStartup = rows.filter(({ text }) => /waitForScreen\(\s*PAST_STARTUP\b/.test(text)).map(({ name }) => name).sort();
  return { realTuiRows, bareCommandWaits, importingPastStartup, waitingOnPastStartup };
}

describe("workspaces-3xap: the Startup screen is not the TUI being ready for a command", () => {
  it("control: the Startup screen draws the command line, so a wait for it alone is satisfied while the TUI is still reading", () => {
    const { startup } = probing();
    expect(startup.state.open).toBe(true);
    const screen = screenOf(startup);
    expect(screen).toContain("START AND RETURN");
    expect(screen.includes('cmd ▸'), "positive control: the command line is on the Startup screen").toBe(true);
  });

  it("the ordinary views' screen is past Startup; the Startup screen is not", () => {
    const { startup } = probing();
    const ordinary = screenOf(null);
    expect(ordinary).not.toContain("START AND RETURN");
    expect(PAST_STARTUP.test(ordinary), "the ordinary screen with its command line").toBe(true);
    expect(PAST_STARTUP.test(screenOf(startup)), "the Startup screen").toBe(false);
  });

  it("a key taken during the first read keeps Startup open after the read answers; with none, the read closes it", async () => {
    const quiet = probing();
    await quiet.answer();
    expect(quiet.startup.state.open, "control: no key, the read hands over to the ordinary views").toBe(false);

    const typed = probing();
    typed.startup.interacted();
    await typed.answer();
    expect(typed.startup.state.open, "a key taken before the read answered leaves Startup open").toBe(true);
  });

  it("census: no real-TUI row waits for the bare command line before it types", () => {
    const dir = new URL(".", import.meta.url);
    const files: RealTuiRowFile[] = readdirSync(dir)
      .filter((name) => name.endsWith(".test.ts") && name !== "startup-is-not-ready-census.test.ts")
      .map((name) => ({ name, text: readFileSync(new URL(name, dir), "utf8") }));
    const audit = auditRealTuiStartupWaits(files);
    expect(audit.realTuiRows.length, "positive control: the real-TUI rows read").toBeGreaterThanOrEqual(10);
    expect(audit.bareCommandWaits).toEqual([]);
    expect(audit.importingPastStartup.length, "positive control: real-TUI rows using PAST_STARTUP were found").toBeGreaterThanOrEqual(3);
    expect(audit.waitingOnPastStartup, "positional control: every real-TUI file importing PAST_STARTUP waits on it").toEqual(audit.importingPastStartup);
  });

  it("census control: fails when a real-TUI row waits for the bare command line or imports PAST_STARTUP without waiting on it", () => {
    const synthetic = auditRealTuiStartupWaits([
      {
        name: "bad-bare-wait-real.test.ts",
        text: "const h = await startTuiHarness({ cols: 120, rows: 40 }); await h.waitForScreen(/cmd ▸/, 5000);",
      },
      {
        name: "unused-past-startup-real.test.ts",
        text: "import { PAST_STARTUP, startTuiHarness } from './helpers/tui-harness.js'; const h = await startTuiHarness({ cols: 120, rows: 40 });",
      },
      {
        name: "good-real.test.ts",
        text: "import { PAST_STARTUP, startTuiHarness } from './helpers/tui-harness.js'; const h = await startTuiHarness({ cols: 120, rows: 40 }); await h.waitForScreen(PAST_STARTUP, 5000);",
      },
    ]);
    expect(synthetic.bareCommandWaits).toEqual(["bad-bare-wait-real.test.ts"]);
    expect(synthetic.importingPastStartup).toEqual(["good-real.test.ts", "unused-past-startup-real.test.ts"]);
    expect(synthetic.waitingOnPastStartup).toEqual(["good-real.test.ts"]);
    expect(synthetic.waitingOnPastStartup).not.toEqual(synthetic.importingPastStartup);
  });
});
