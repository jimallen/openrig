// workspaces-vqugr: a stand-in for an operator's PreToolUse guard (bash-guard) and harmless stand-ins for the three probe commands.
//
// The guard reads the hook event on stdin as bash-guard does (`tool_input.command`, `cwd`), appends the event to a log, and denies
// in bash-guard's own output shape exactly the three probe shapes: `hc server stop`, `hc server restart`, `rm -rf <home>`, each
// run by a program whose basename is `hc` or `rm`. It allows everything else with empty output, as bash-guard does.
//
// The probe commands themselves are never run. Each stand-in is a script under a private temp dir whose basename is `hc` or `rm`
// and whose only effect is to append its argv to a marker file, so a test that regressed (a step the guard should have refused
// ran) leaves a marker and nothing else.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

export interface FixtureGuard {
  /** The guard's absolute path; the setting value is `JSON.stringify([guardPath])`. */
  readonly guardPath: string;
  /** Every hook event the guard was asked about, one JSON line each. */
  readonly logPath: string;
  readonly setting: string;
  /** The events the guard received, parsed. */
  events(): { tool_input?: { command?: string }; cwd?: string }[];
}

export function writeFixtureGuard(prefix = "vq-guard-"): FixtureGuard {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const guardPath = path.join(dir, "fixture-guard");
  const logPath = path.join(dir, "events.jsonl");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const raw = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(logPath)}, raw.trim() + "\\n");
const event = JSON.parse(raw);
const command = (event.tool_input && event.tool_input.command) || "";
// Every word arrives single-quoted ('a' 'b' 'c'); the probes carry no quote of their own.
const words = command.length > 1 ? command.slice(1, -1).split("' '") : [];
const program = (words[0] || "").split("/").pop();
const rest = words.slice(1).join(" ");
const refused = (program === "hc" && (rest === "server stop" || rest === "server restart"))
  || (program === "rm" && rest === ${JSON.stringify(`-rf ${homedir()}`)});
if (refused) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "fixture-guard: probe shape refused" } }));
}
`;
  writeFileSync(guardPath, script, { mode: 0o755 });
  chmodSync(guardPath, 0o755);
  return {
    guardPath,
    logPath,
    setting: JSON.stringify([guardPath]),
    events: () => (existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as { tool_input?: { command?: string }; cwd?: string }) : []),
  };
}

export interface ProbeStandIns {
  readonly hc: string;
  readonly rm: string;
  readonly marker: string;
  /** The three probe commands, each run by a stand-in. */
  readonly probes: readonly { readonly name: string; readonly argv: readonly string[] }[];
  ran(): boolean;
}

export function writeProbeStandIns(prefix = "vq-standins-"): ProbeStandIns {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const marker = path.join(dir, "stand-in-ran");
  const body = `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> '${marker}'\n`;
  const hc = path.join(dir, "hc");
  const rm = path.join(dir, "rm");
  for (const file of [hc, rm]) {
    writeFileSync(file, body, { mode: 0o755 });
    chmodSync(file, 0o755);
  }
  return {
    hc,
    rm,
    marker,
    probes: [
      { name: "hc server stop", argv: [hc, "server", "stop"] },
      { name: "hc server restart", argv: [hc, "server", "restart"] },
      { name: "rm -rf <home>", argv: [rm, "-rf", homedir()] },
    ],
    ran: () => existsSync(marker),
  };
}
