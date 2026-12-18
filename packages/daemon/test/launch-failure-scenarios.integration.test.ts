// @gate-subprocess-targets: packages/cli/src/index.ts, packages/daemon/src/index.ts, packages/tui/src/main.ts
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { processTable } from "./helpers/process-table.js";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { fileURLToPath } from "node:url";
import { defaultHostDaemon, runScenarioFile } from "./helpers/scenario-pipeline.js";
import { findHc } from "./helpers/hc-scratch.js";
import { must } from "./helpers/must.js";

// workspaces-o9o.29: the two launch-failure library scenarios, run in host mode on the scenario's own private hc core.
// After the scenario's last step (its `down`) and BEFORE the pipeline tears the scaffold down, this checks what the
// scenario grammar cannot say: no stub runner of this scenario is still running, and the scenario's private core has no
// live terminal. Checked at teardown time so the answer is down's, not teardown's.

const here = dirname(fileURLToPath(import.meta.url));
const rigBin = resolve(here, "../../cli/dist/bin-wrapper.js");
const library = resolve(here, "../../test-system/scenarios");
const hc = findHc();

/** What is left of a scenario: its stub runners (by the scaffold path in their arguments) and its core's live terminals. */
function leftovers(scaffoldRoot: string, env: Record<string, string | undefined>): { runners: string[]; terminals: unknown[] } {
  const processes = processTable(["-eo", "args="]).split("\n");
  // Positive control: the table holds this test's own process, so an empty match is an absence, not a failed read.
  if (!processes.some((line) => line.includes(String(process.pid)) || line.includes("vitest") || line.includes("node"))) {
    throw new Error("the process table read found no node process at all");
  }
  const runners = processes.filter((line) => line.includes("stub-runner") && line.includes(scaffoldRoot));
  const ls = spawnSync(must(hc), ["ls", "--json"], { encoding: "utf8", env: { ...env } });
  if (ls.status !== 0) throw new Error(`hc ls failed on the scenario's core: ${ls.stderr}`);
  // `hc ls --json` answers { terminals: [...live], hidden_finished: <count> } (measured); only live terminals count.
  const answer = JSON.parse(ls.stdout) as { terminals?: unknown };
  if (!Array.isArray(answer.terminals)) throw new Error(`hc ls --json carried no terminals list: ${ls.stdout}`);
  return { runners, terminals: answer.terminals };
}

async function runWithLeftoverCheck(file: string) {
  let seen: { runners: string[]; terminals: unknown[] } | undefined;
  let failureEvents: string[] | undefined;
  const result = await runScenarioFile(resolve(library, file), {
    rigBin,
    daemon: async (scaffold, opts) => {
      const daemon = await defaultHostDaemon(scaffold, opts);
      return {
        ...daemon,
        stop: async () => {
          // The daemon is stopped whatever the check finds or throws: a check must never leave a scenario running.
          try {
            seen = leftovers(scaffold.root, daemon.readEnv);
            if (file === "launch-runner-exits-before-ready.yaml") {
              const db = new Database(join(scaffold.stateDir, "scenario.db"), { readonly: true, fileMustExist: true });
              try { failureEvents = (db.prepare("SELECT payload FROM events WHERE type = 'node.startup_failed'").all() as { payload: string }[]).map((row) => row.payload); }
              finally { db.close(); }
            }
          } finally {
            await daemon.stop();
          }
        },
      };
    },
  });
  return { result, seen, failureEvents };
}

describe.runIf(hc !== null)("o9o.29 launch-failure scenarios (host mode, private hc core)", () => {
  it("a seat held short of ready: up fails with the timeout, the pane shows the held line, and down leaves nothing running", async () => {
    const { result, seen } = await runWithLeftoverCheck("launch-held-short-of-ready.yaml");
    expect(result).toEqual({ scenario: "launch-held-short-of-ready", verdict: "PASS" });
    expect(seen).toEqual({ runners: [], terminals: [] });
  }, 180_000);

  it("a runner that exits before ready: up reports a bounded failure without persisting the ERROR line", async () => {
    const { result, seen, failureEvents } = await runWithLeftoverCheck("launch-runner-exits-before-ready.yaml");
    expect(result).toEqual({ scenario: "launch-runner-exits-before-ready", verdict: "PASS" });
    expect(seen).toEqual({ runners: [], terminals: [] });
    expect(failureEvents?.some((payload) => payload.includes("check=runner_exited"))).toBe(true);
    expect(failureEvents?.join("\n")).not.toContain("o9o29-refused-3b8d");
  }, 180_000);
});
