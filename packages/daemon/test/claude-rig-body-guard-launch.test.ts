// OF-250: the rig-body guard rides in the ONE --settings of every managed Claude launch.
// Measured on Claude Code 2.1.318: two --settings flags do not merge (the last wins, the other is dropped), so the guard is merged INTO the
// launch's own --settings JSON. This file pins: the merge function; the composition order with the native-inbox key; "exactly one --settings
// per command string" across every launch kind and every launch-settings variant, classic and managed, fresh/resume/fork/restore; and the
// refusal when the hook script is missing (nothing is typed into the pane).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { RIG_BODY_GUARD_SUBCOMMANDS, claudeRigBodyGuardGroup, claudeRigBodyGuardRefusal, claudeRigBodyGuardScriptPath, withRigBodyGuard } from "../src/adapters/claude-rig-body-guard.js";
import { operationalLaunchArgs, withNativeInboxSettings } from "../src/adapters/kernel-authority.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { GUARD_GROUP, GUARD_JSON, GUARD_SCRIPT } from "./helpers/claude-guard.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const TEAM = JSON.stringify({ permissions: { allow: ["Bash(rig:*)"], deny: ["Bash(chmod:*)"] }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "team-hook", timeout: 5 }] }] } });
interface SettingsJson { permissions?: unknown; hooks: { PreToolUse: unknown[] }; [key: string]: unknown }
interface HookDecisionJson { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason?: string } }
const parseSettings = (raw: string) => JSON.parse(raw) as SettingsJson;
const parseHookOut = (raw: string) => JSON.parse(raw) as HookDecisionJson;

describe("withRigBodyGuard", () => {
  it("no --settings in: adds one holding only the guard group", () => {
    expect(withRigBodyGuard(["--x"])).toEqual(["--x", "--settings", GUARD_JSON]);
  });
  it("the guard group is a blocking Bash and REPL (Code Mode, o9o.131) PreToolUse hook on the shipped rig-body-guard.cjs", () => {
    expect(GUARD_GROUP.matcher).toBe("Bash|REPL");
    // OF-253: an inline sh wrapper; the interpreter is the daemon's own node by absolute path (OF-250 F-1), never a bare `node`; the watchdog is 3 s, under the 5 s hook timeout.
    expect(must(GUARD_GROUP.hooks[0]).command.startsWith("/bin/sh -c '")).toBe(true);
    expect(must(GUARD_GROUP.hooks[0]).command.endsWith(` sh '${process.execPath}' '${GUARD_SCRIPT}' 3`)).toBe(true);
    expect(must(GUARD_GROUP.hooks[0]).timeout).toBe(5);
    // Jim (OF-251 round 2): onFailure "block" as a second layer, so a wrapper that cannot start refuses the Bash call instead of letting it run (measured on real Claude).
    expect(must(GUARD_GROUP.hooks[0]).onFailure).toBe("block");
    expect(must(claudeRigBodyGuardGroup(GUARD_SCRIPT).hooks[0]).onFailure).toBe("block");
    expect(GUARD_SCRIPT.endsWith("/assets/plugins/openrig-core/hooks/scripts/rig-body-guard.cjs")).toBe(true);
  });
  it("one --settings in: the guard is appended as a SECOND PreToolUse group; permissions and the first hook are untouched", () => {
    const out = withRigBodyGuard(["--settings", TEAM]);
    expect(out.filter((a) => a === "--settings")).toHaveLength(1);
    const merged = parseSettings(must(out[1]));
    expect(merged.permissions).toEqual(parseSettings(TEAM).permissions);
    expect(merged.hooks.PreToolUse).toEqual([parseSettings(TEAM).hooks.PreToolUse[0], GUARD_GROUP]);
  });
  it("a --settings with hooks for another event keeps them and adds PreToolUse", () => {
    const out = withRigBodyGuard(["--settings", JSON.stringify({ hooks: { Stop: [{ hooks: [] }] }, crossSessionInbound: "accept" })]);
    expect(JSON.parse(must(out[1]))).toEqual({ hooks: { Stop: [{ hooks: [] }], PreToolUse: [GUARD_GROUP] }, crossSessionInbound: "accept" });
  });
  it("is idempotent (the guard is not added twice)", () => {
    const once = withRigBodyGuard(["--settings", TEAM]);
    expect(withRigBodyGuard(once)).toEqual(once);
  });
  it("more than one --settings going in is refused (they do not merge: the double-flag case measured on 2.1.318)", () => {
    expect(() => withRigBodyGuard(["--settings", TEAM, "--settings", GUARD_JSON])).toThrow(/more than one --settings/);
  });
  // OF-252: off-shape input fails closed (a thrown Error, so the launch does not happen) instead of being replaced or mis-detected.
  it("a PreToolUse that is not an array is refused, not silently replaced (a caller's hook would be dropped)", () => {
    for (const pre of [{ matcher: "Bash", hooks: [{ type: "command", command: "team-hook" }] }, "team-hook", 5, null]) {
      expect(() => withRigBodyGuard(["--settings", JSON.stringify({ hooks: { PreToolUse: pre } })])).toThrow(/PreToolUse of a Claude launch is not an array/);
    }
  });
  it("a hooks value that is not an object is refused, not silently replaced", () => {
    for (const hooks of [[{ matcher: "Bash" }], "x", 5, null]) {
      expect(() => withRigBodyGuard(["--settings", JSON.stringify({ hooks })])).toThrow(/hooks of a Claude launch is not an object/);
    }
  });
  it("the --settings=<json> form is a settings flag: it is merged in place, in its own form, and stays the only one", () => {
    const out = withRigBodyGuard(["--x", `--settings=${TEAM}`, "--y"]);
    expect(out.slice(0, 1)).toEqual(["--x"]);
    expect(out[2]).toBe("--y");
    expect(out).toHaveLength(3);
    expect(must(out[1]).startsWith("--settings=")).toBe(true);
    expect(parseSettings(must(out[1]).slice("--settings=".length)).hooks.PreToolUse).toEqual([parseSettings(TEAM).hooks.PreToolUse[0], GUARD_GROUP]);
    expect(withRigBodyGuard(out)).toEqual(out);
  });
  it("the equals form counts toward exactly one, in every pairing", () => {
    expect(() => withRigBodyGuard([`--settings=${TEAM}`, "--settings", GUARD_JSON])).toThrow(/more than one --settings/);
    expect(() => withRigBodyGuard(["--settings", TEAM, `--settings=${GUARD_JSON}`])).toThrow(/more than one --settings/);
    expect(() => withRigBodyGuard([`--settings=${TEAM}`, `--settings=${GUARD_JSON}`])).toThrow(/more than one --settings/);
  });
  it("a flag with no value, a value that is not JSON (a file path), or JSON that is not an object fails closed with a clear error", () => {
    expect(() => withRigBodyGuard(["--x", "--settings"])).toThrow(/has no value/);
    expect(() => withRigBodyGuard(["--settings", "/some/file.json"])).toThrow(/not valid JSON.*file path is not supported/);
    expect(() => withRigBodyGuard(["--settings", "{"])).toThrow(/not valid JSON/);
    expect(() => withRigBodyGuard(["--settings=nope"])).toThrow(/not valid JSON/);
    for (const v of ["null", "[]", "5", "\"x\""]) expect(() => withRigBodyGuard(["--settings", v])).toThrow(/not a JSON object/);
  });
  it("malformed group entries are kept, not crashed on or dropped", () => {
    const out = withRigBodyGuard(["--settings", JSON.stringify({ hooks: { PreToolUse: [null, { matcher: "X", hooks: "s" }] } })]);
    expect(parseSettings(must(out[1])).hooks.PreToolUse).toEqual([null, { matcher: "X", hooks: "s" }, GUARD_GROUP]);
  });
  it("a custom script path is used", () => {
    const firstGroup = parseSettings(must(withRigBodyGuard([], "/x/y z.cjs")[1])).hooks.PreToolUse[0] as { hooks: { command: string }[] };
    expect(must(firstGroup.hooks[0]).command.endsWith(` sh '${process.execPath}' '/x/y z.cjs' 3`)).toBe(true);
  });
  it("the refusal names a missing script and is null when it is there", () => {
    expect(claudeRigBodyGuardRefusal(GUARD_SCRIPT)).toBeNull();
    expect(claudeRigBodyGuardRefusal("/nonexistent/rig-body-guard.cjs")).toContain("not launching Claude without it");
    expect(claudeRigBodyGuardRefusal(GUARD_SCRIPT, () => false)).not.toBeNull();
    expect(claudeRigBodyGuardScriptPath("/pkg/dist/adapters")).toBe("/pkg/assets/plugins/openrig-core/hooks/scripts/rig-body-guard.cjs");
  });
});

describe("OF-253: the hook command runs the guard through an inline sh wrapper that fails closed where the risk signal exists", () => {
  // Measured on Claude Code 2.1.319: only exit 2 (or a deny decision) blocks; a missing interpreter, a missing script, exit 1, a SIGKILL and a timeout let the command run.
  const BAD = 'rig send s "x `date` y"';
  const BAD_DOLLAR = 'rig send s "x $(date) y"';
  const HEREDOC = "rig send s --file - <<'EOF'\nuse `x` here\nEOF";
  const event = (command: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "of253-"));
    writeFileSync(join(dir, "crash.cjs"), 'throw new Error("guard crashed");\n');
    writeFileSync(join(dir, "exit1.cjs"), "process.exit(1);\n");
    writeFileSync(join(dir, "hang.cjs"), "process.stdin.resume(); setTimeout(() => {}, 30000);\n");
    writeFileSync(join(dir, "garbage.cjs"), 'console.log("not json"); \n');
  });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  const hook = (command: string, options: { script?: string; node?: string; watchdog?: number; raw?: string; env?: Record<string, string>; shell?: string; cwd?: string } = {}) => {
    const g = claudeRigBodyGuardGroup(options.script ?? GUARD_SCRIPT, { ...(options.node ? { nodePath: options.node } : {}), watchdogSeconds: options.watchdog ?? 3 });
    const line = options.shell ? must(g.hooks[0]).command.replace(/^\/bin\/sh /, `${options.shell} `) : must(g.hooks[0]).command;
    const t0 = Date.now();
    const r = spawnSync("/bin/sh", ["-c", line], { input: options.raw ?? event(command), encoding: "utf8", timeout: 60_000, ...(options.env ? { env: options.env } : {}), ...(options.cwd ? { cwd: options.cwd } : {}) });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - t0 };
  };
  const REFUSED = { status: 2 };
  const ALLOWED = { status: 0, stdout: "" };

  it("guard intact: a bad body is denied through the guard's own decision (exit 0 + deny JSON), a safe command and a quoted heredoc pass, and success does not wait for the watchdog", () => {
    const bad = hook(BAD);
    expect(bad.status).toBe(0);
    expect(parseHookOut(bad.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(hook("ls -la")).toMatchObject(ALLOWED);
    const heredoc = hook(HEREDOC, { watchdog: 20 });
    expect(heredoc).toMatchObject(ALLOWED);
    expect(heredoc.ms).toBeLessThan(12_000); // a 20 s watchdog: a clean exit must not sit out its timer
  });

  for (const [label, options] of [
    ["the guard script is gone (a package directory replaced under a running seat)", { script: "/nonexistent/rig-body-guard.cjs" }],
    ["the node path is gone (a node upgrade under a running seat)", { node: "/nonexistent/bin/node" }],
  ] as const) {
    it(`${label}: degraded check refuses rig + backtick or $( and lets the rest run`, () => {
      const bad = hook(BAD, options);
      expect(bad).toMatchObject(REFUSED);
      expect(bad.stderr).toContain("rig-body-guard is unavailable");
      expect(bad.stderr).toContain("(node or the guard script is missing)"); // found by the wrapper's own existence check, not by the guard failing
      expect(bad.stderr).toContain("--file /tmp/msg.md");
      expect(hook(BAD_DOLLAR, options)).toMatchObject(REFUSED);
      expect(hook("echo hi\nrig send s `x`", options)).toMatchObject(REFUSED); // rig right after a newline
      expect(hook("ls -la", options)).toMatchObject(ALLOWED);
      expect(hook("echo `date`", options)).toMatchObject(ALLOWED);           // a backtick with no rig
      expect(hook("rig send s 'plain'", options)).toMatchObject(ALLOWED);    // rig with no backtick or $(
      expect(hook("echo a right $(date) b", options)).toMatchObject(REFUSED);  // coarse on purpose: "rig" inside another word next to a substitution is refused too
      expect(hook("echo a string $(date) b", options)).toMatchObject(ALLOWED); // no r-i-g in a row: allowed
    });
    it(`${label}: a SAFE quoted-heredoc rig send holding backticks is refused too (the documented cost of degraded mode)`, () => {
      expect(hook(HEREDOC, options)).toMatchObject(REFUSED);
    });
  }

  // workspaces-o9o.131 FAIL F2 (verify-sec2): while the guard is down the degraded sh check cannot parse a Code Mode REPL call's
  // JavaScript, so it refuses the REPL call outright (fail closed) — benign-looking code included. The Bash path is unchanged (o9o.173).
  it("guard unavailable, a REPL call: refused outright, whatever the code says (fail closed)", () => {
    const repl = (code: string) => JSON.stringify({ hook_event_name: "PreToolUse", cwd: "/home/u/Work/openrig/.workspaces/build-impl", tool_name: "REPL", tool_input: { code } });
    const gone = { script: "/nonexistent/rig-body-guard.cjs" };
    const r = hook("", { ...gone, raw: repl("const s = `value ${1}`; s") });
    expect(r).toMatchObject(REFUSED);
    expect(r.stderr).toContain("Code Mode REPL call");
    expect(r.stderr).toContain("rig-body-guard is unavailable");
    expect(hook("", { ...gone, raw: repl("const x = 1 + 1; x") })).toMatchObject(REFUSED);            // no risk words at all: still refused
    expect(hook("", { ...gone, raw: repl('await $`rig send x@y "hi $(date)"`') })).toMatchObject(REFUSED);
    expect(hook("", { ...gone, raw: repl("process.binding('x')") })).toMatchObject(REFUSED);
    // workspaces-o9o.131 round 3 (verify-sec): ANY tool_name REPL is refused whatever the JSON whitespace — space before/after the colon,
    // and pretty-printed JSON with newlines and indentation.
    expect(hook("", { ...gone, raw: '{"tool_name": "REPL", "tool_input": {"code": "1 + 1"}}' })).toMatchObject(REFUSED);
    expect(hook("", { ...gone, raw: '{"tool_name" : "REPL","tool_input":{"code":"1+1"}}' })).toMatchObject(REFUSED);     // space before the colon
    expect(hook("", { ...gone, raw: '{\n  "tool_name":\n    "REPL",\n  "tool_input": { "code": "1+1" }\n}' })).toMatchObject(REFUSED);  // pretty-printed, newlines
    expect(hook("", { ...gone, raw: '{"tool_input":{"code":"1+1"},"tool_name":"REPL"}' })).toMatchObject(REFUSED);         // tool_name last
    // workspaces-o9o.131 round 4 (verify-sec FAIL): refuse when ANY tool_name field is REPL, not just the first one met. A nested
    // '"tool_name":"Bash"' inside tool_input, placed BEFORE the top-level "tool_name":"REPL", masked it under round 3 (first match was Bash).
    expect(hook("", { ...gone, raw: '{"tool_input":{"tool_name":"Bash","code":"1+1"},"tool_name":"REPL"}' })).toMatchObject(REFUSED);   // nested Bash masks top REPL
    expect(hook("", { ...gone, raw: '{"tool_input":{"tool_name":"Bash"},"tool_name":"REPL","x":1}' })).toMatchObject(REFUSED);         // nested Bash first, REPL then a trailing field
    expect(hook("", { ...gone, raw: '{\n  "tool_input": { "tool_name": "Bash", "code": "1+1" },\n  "tool_name": "REPL"\n}' })).toMatchObject(REFUSED); // same, pretty-printed
    // Control: a Bash call with the same cwd, a backtick and no rig in its command still runs (the REPL refusal is REPL-only).
    expect(hook("", { ...gone, raw: JSON.stringify({ cwd: "/home/u/Work/openrig", tool_name: "Bash", tool_input: { command: "echo `date`" } }) })).toMatchObject(ALLOWED);
    expect(hook("", { ...gone, raw: '{\n  "tool_name": "Bash",\n  "tool_input": { "command": "ls -la" }\n}' })).toMatchObject(ALLOWED);  // pretty-printed Bash: not refused
    expect(hook("", { ...gone, raw: '{"tool_name":"Bash","tool_input":{"tool_name":"Bash","command":"ls"}}' })).toMatchObject(ALLOWED);  // a nested harmless tool_name, no REPL anywhere: still runs
    expect(hook("ls -la", gone)).toMatchObject(ALLOWED);
  });

  // workspaces-o9o.173 (verify-sec2): the degraded check let every broad kill through. While the guard cannot run, a command
  // with pkill, killall or kill as a whole word is refused (a kill by pid too: the coarse, safe direction), with a message
  // that the guard is down and how to repair it. Other commands still run, so a degraded seat can still work and report.
  const KILLS = [
    "pkill -f vitest", "killall node", "kill -9 -1", "kill $(pgrep -f x)", "pgrep -f x | xargs kill", "kill 12345",
    "p''kill -f vitest", "/usr/bin/pkill -f x", "echo hi; killall x", "sleep 1 && kill %1",
  ];
  const NOT_KILLS = ["ls -la", "tmux kill-session -t x", "npm run kill-port", "echo skilled killer", "git log --grep killed"];
  for (const [label, options] of [
    ["the guard script is gone", { script: "/nonexistent/rig-body-guard.cjs" }],
    ["the node path is gone", { node: "/nonexistent/bin/node" }],
    ["the guard crashes", { script: "CRASH" }],
  ] as const) {
    it(`o9o.173: ${label}: every kill word is refused with the repair, and commands without one still run`, () => {
      const opts = options.script === "CRASH" ? { script: join(dir, "crash.cjs") } : options;
      const refused = KILLS.map((c) => [c, hook(c, opts).status]);
      expect(refused).toEqual(KILLS.map((c) => [c, 2]));
      const msg = hook("pkill -f vitest", opts).stderr;
      expect(msg).toContain("rig-body-guard is unavailable");
      expect(msg).toContain("kill, pkill or killall");
      expect(msg).toMatch(/relaunch or restore this seat/i);
      expect(NOT_KILLS.map((c) => [c, hook(c, opts).status])).toEqual(NOT_KILLS.map((c) => [c, 0]));
    });
  }
  it("o9o.173: a missing node or script is named by its path in the refusal", () => {
    expect(hook("pkill -f x", { node: "/nonexistent/bin/node" }).stderr).toContain("/nonexistent/bin/node");
    expect(hook("pkill -f x", { script: "/nonexistent/rig-body-guard.cjs" }).stderr).toContain("/nonexistent/rig-body-guard.cjs");
  });
  it("o9o.173: a hook text over 16 KB is not decoded: a kill word in it counts as a kill", () => {
    const pad = "x".repeat(17_000);
    expect(hook(`echo ${pad}; pkill -f vitest`, { script: "/nonexistent/rig-body-guard.cjs" })).toMatchObject(REFUSED);
    expect(hook(`echo ${pad}`, { script: "/nonexistent/rig-body-guard.cjs" })).toMatchObject(ALLOWED);
  });
  // o9o.173 (verify-sec review): over 16 KB the check matched the raw substring "kill", so a quoted or backslashed name
  // (k''ill, k\ill) ran and words that only contain it (skill, kill-port) were refused. Long input now gets the same
  // decoded whole-word check, built by field splitting (linear), not the quadratic decode loop.
  const PAD = `echo ${"x".repeat(17_000)}`;
  const DOWN = { script: "/nonexistent/rig-body-guard.cjs" };
  it("o9o.173: over 16 KB, a kill name split by quotes, a backslash or a JSON escape is still a kill", () => {
    const kills = [`${PAD}; k''ill 12345`, `${PAD}; k\\ill 12345`, `${PAD}\nkill 12345`, `${PAD}; p"kill" -f vitest`, `${PAD}\tkillall node`, `${PAD}; kill\n`,
      `${PAD}\nk\\ill 12345`, `${PAD}; echo "\\"kill 12345`];
    expect(kills.map((c) => [c.slice(-24), hook(c, DOWN).status])).toEqual(kills.map((c) => [c.slice(-24), 2]));
  });
  it("o9o.173: over 16 KB, a word that only contains kill, or a kill- name, still runs", () => {
    const fine = [`${PAD}; echo skill`, `${PAD}; npm run kill-port`, `${PAD}; tmux kill-session -t x`, `${PAD}; echo killed`];
    expect(fine.map((c) => [c.slice(-24), hook(c, DOWN).status])).toEqual(fine.map((c) => [c.slice(-24), 0]));
  });
  // Measured on Sparky's dash: 64 KB 74 ms, 256 KB 273 ms, 1 MB 978 ms, 4 MB 3.9 s (the decode loop took 53 s at 1 MB).
  // Past about 5 MB the hook's own 5 s timeout fires and onFailure "block" refuses the call. 256 KB here, so the 2 s bound
  // keeps headroom on a loaded host.
  // o9o.173 (verify-sec review 2): the long path had its own copy of the decoding rules, and it drifted. Over 16 KB a shell line
  // continuation (k\ then a newline then ill, which the shell joins into kill) ran, while the short path refused it. One
  // spelling list now goes through BOTH paths, as the raw hook JSON Claude Code sends, and both must answer alike.
  const SPELLINGS: [string, 0 | 2][] = [
    ["pkill -f vitest", 2],
    ["k''ill 12345", 2],
    ["k\\\\ill 12345", 2],             // JSON k\\ill: the shell's k\ill
    ["k\\\\\\nill 12345", 2],        // JSON k\\\nill: k, a backslash-newline (line continuation), ill
    ["k\\u0069ll 12345", 2],             // JSON k\u0069ll: i as a JSON unicode escape
    ["\\nkill 12345", 2],                // JSON \nkill: a newline, then kill
    ["p\\\"kill\\\" -f x", 2],       // JSON p\"kill\": quoted in the shell
    ["\\tkillall node", 2],              // JSON \tkillall: a tab, then killall
    ["echo skill", 0],
    ["npm run kill-port", 0],
    ["tmux kill-session -t x", 0],
    ["echo killed", 0],
    ["echo k\\nill", 0],                 // JSON k\nill: a newline between k and ill is two words
  ];
  const rawEvent = (commandJson: string) => `{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"${commandJson}"}}`;
  it("o9o.173: one spelling list through both paths, short and over 16 KB: the same answer, the expected one", () => {
    const pad = `echo ${"x".repeat(17_000)}; `;
    const answers = SPELLINGS.map(([json, want]) => [json, want, hook("", { ...DOWN, raw: rawEvent(json) }).status, hook("", { ...DOWN, raw: rawEvent(pad + json) }).status]);
    expect(answers).toEqual(SPELLINGS.map(([json, want]) => [json, want, want, want]));
  });

  it("o9o.173: the long-input check is linear: 256 KB full of escapes is decided well inside the hook's 5 s", () => {
    const heavy = 'echo "a" \\\\b\nline\t'.repeat(12_000);
    const refused = hook(`${heavy}; k''ill 1`, DOWN);
    expect(refused.status).toBe(2);
    expect(refused.ms).toBeLessThan(2_000);
    const allowed = hook(`${heavy}; echo skill`, DOWN);
    expect(allowed.status).toBe(0);
    expect(allowed.ms).toBeLessThan(2_000);
  }, 60_000);

  // workspaces-dee3v: the > 16 KB path gathers decoded fields and runs the per-field kill check once per ~64 characters, and only on
  // characters that hold "kill". Sweep offsets across that 64-character step and the 16-character tail, so split kills are refused and
  // split non-kills run wherever the step falls.
  it("dee3v: chunk-boundary sweep refuses split kills and allows split non-kills wherever the 64-character step falls", () => {
    const basePad = `echo ${"x".repeat(17_000)}\\n`;
    const offsets = [0, 1, 7, 15, 16, 31, 47, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71];
    for (const offset of offsets) {
      const prefix = `${basePad}${"a".repeat(offset)}`;
      expect(hook("", { ...DOWN, raw: rawEvent(`${prefix}; k''ill 1; echo done`) }).status, `kill offset=${String(offset)}`).toBe(2);
      expect(hook("", { ...DOWN, raw: rawEvent(`${prefix}; k\\\\\\nill 1; echo done`) }).status, `cont-kill offset=${String(offset)}`).toBe(2);
      expect(hook("", { ...DOWN, raw: rawEvent(`${prefix}; k\\u0069ll 1; echo done`) }).status, `u0069-kill offset=${String(offset)}`).toBe(2);
      expect(hook("", { ...DOWN, raw: rawEvent(`${prefix}; npm run kill-port; echo done`) }).status, `kill-port offset=${String(offset)}`).toBe(0);
      expect(hook("", { ...DOWN, raw: rawEvent(`${prefix}; echo killed; echo done`) }).status, `killed offset=${String(offset)}`).toBe(0);
    }
    // A kill right at EOF (no trailing delimiter before end of command) and a kill preceded by > 16 quotes must still be caught.
    expect(hook("", { ...DOWN, raw: rawEvent(`${basePad}; kill`) }).status).toBe(2);
    expect(hook("", { ...DOWN, raw: rawEvent(`${basePad}; p${"''".repeat(12)}kill 1`) }).status).toBe(2);
    // `killa\\ll 1` split after `killa` by a 64-character step: the 16-character tail keeps `; killa`, so `ll 1` completes `killall`.
    expect(hook("", { ...DOWN, raw: rawEvent(`${basePad}${"a".repeat(70)}; killa\\\\ll 1; echo done`) }).status).toBe(2);
  }, 60_000);

  // workspaces-dee3v (verify-sec review-269 F1): this unit makes the > 16 KB check faster and must not change one decision. That check
  // reads each decoded field joined to the last 16 decoded characters, so a kill word that ends where a field ends is a kill: JSON
  // kill\\-port (the shell's kill\-port) is refused over 16 KB, while the short path, which reads the whole text, lets it run as
  // kill-port. A seat whose guard is down sending a long command with npm run kill\-port is refused, as it was before this unit; changing
  // that is a guard-policy decision, not this unit's. And a word that starts 16 decoded characters before a field (skill here) is read
  // with a space in front of it, so it is a kill too.
  it("dee3v: over 16 KB the decision is the old per-field one: kill\\-port is refused at every offset, the short path lets it run", () => {
    const pad = `echo ${"x".repeat(17_000)}`;
    for (let offset = 0; offset < 64; offset++) {
      const prefix = `${pad}${"a".repeat(offset)}`;
      expect(hook("", { ...DOWN, raw: rawEvent(`${prefix}; npm run kill\\\\-port; echo done`) }).status, `kill\\-port offset=${String(offset)}`).toBe(2);
      expect(hook("", { ...DOWN, raw: rawEvent(`${prefix}; npm run kill\\\\-port`) }).status, `kill\\-port at the end, offset=${String(offset)}`).toBe(2);
    }
    expect(hook("", { ...DOWN, raw: rawEvent("npm run kill\\\\-port; echo done") }).status).toBe(0);
    // skill with "kill" exactly 16 decoded characters before the next field (the JSON \n): refused; one character either side runs.
    expect(hook("", { ...DOWN, raw: rawEvent(`${pad} aaa skill 12345678901\\nls`) }).status).toBe(2);
    expect(hook("", { ...DOWN, raw: rawEvent(`${pad} aaa skill 1234567890\\nls`) }).status).toBe(0);
    expect(hook("", { ...DOWN, raw: rawEvent(`${pad} aaa skill 123456789012\\nls`) }).status).toBe(0);
  }, 120_000);

  it("o9o.173 control: with the guard running, a kill by pid runs and a broad kill gets the guard's own deny", () => {
    expect(hook("kill 12345")).toMatchObject(ALLOWED);
    const broad = hook("pkill -f vitest");
    expect(broad.status).toBe(0);
    expect(parseHookOut(broad.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  for (const [label, script] of [["crashes", "crash.cjs"], ["exits 1", "exit1.cjs"]] as const) {
    it(`the guard ${label}: the same degraded check, not a blanket refusal and not a blanket allow`, () => {
      const bad = hook(BAD, { script: join(dir, script) });
      expect(bad).toMatchObject(REFUSED);
      expect(bad.stderr).toContain("(the guard failed or timed out, exit ");
      expect(hook("ls -la", { script: join(dir, script) })).toMatchObject(ALLOWED);
    });
  }
  it("the guard prints something but exits 0: that output is passed through untouched", () => {
    const r = hook("ls", { script: join(dir, "garbage.cjs") });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("not json\n");
  });
  it("the hook command names /bin/sh by absolute path, so a PATH without sh cannot skip the wrapper", () => {
    expect(must(claudeRigBodyGuardGroup(GUARD_SCRIPT).hooks[0]).command.startsWith("/bin/sh -c ")).toBe(true);
  });
  it("degraded check reads through quotes and backslashes in the name, and through JSON escapes (OF-251 re-review F-1, F-5)", () => {
    const options = { script: "/nonexistent/rig-body-guard.cjs" };
    for (const c of ['r""ig send s "x `date`"', "r\\ig send s $(date)", "'r'ig send s `date`", '"r"i\'g\' send s $(x)', "rig\tsend `x`"]) expect(hook(c, options), c).toMatchObject(REFUSED);
    // the hook text as JSON with the characters escaped as the JSON grammar allows
    expect(hook("", { ...options, raw: '{"tool_input":{"command":"\\u0072ig send s \\u0060x\\u0060"}}' })).toMatchObject(REFUSED);
    expect(hook("", { ...options, raw: '{"tool_input":{"command":"r\\u0069g send s \\u0024(x)"}}' })).toMatchObject(REFUSED);
    expect(hook("", { ...options, raw: '{"tool_input":{"command":"echo \\u0060date\\u0060"}}' })).toMatchObject(ALLOWED); // decoded backtick, no rig
    expect(hook("rig send s 'plain'", options)).toMatchObject(ALLOWED);
    expect(hook("echo a string $(date) b", options)).toMatchObject(ALLOWED);          // "string" holds r-i-g in order but is not rig
  });
  it("R3-1: the degraded check also counts a guarded rig subcommand word (send, queue, ...), so a name spelled apart is still refused; both spelled apart is the accepted residual", () => {
    const options = { script: "/nonexistent/rig-body-guard.cjs" };
    expect(hook('r$\'\'ig send s "$(touch m10)"', options)).toMatchObject(REFUSED);   // the name has no rig substring, the subcommand is a whole word
    expect(hook('r"$(:)"ig send s "$(touch m10)"', options)).toMatchObject(REFUSED);
    expect(hook("rig s$''end x $(y)", options)).toMatchObject(REFUSED);                 // the name is literal
    expect(hook("echo host $(hostname)", options)).toMatchObject(REFUSED);              // over-refusal accepted: "host" is a guarded subcommand word
    expect(hook("queue create --body $(x)", options)).toMatchObject(REFUSED);           // the subcommand word is the first word of the text
    expect(hook("echo resending $(date)", options)).toMatchObject(ALLOWED);             // a subcommand word inside another word is not a word
    // RECORDED: a deliberately obfuscated name AND subcommand ("s$''end" leaves `s$end` after the quotes go) is allowed: an accident guard, not a sandbox (CHANGELOG, guard header)
    expect(hook("r$''ig s$''end x $(y)", options)).toMatchObject(ALLOWED);
  });
  it("R4-1: a TAB, newline or CR between a spelled-apart name and a plain subcommand is a separator, not nothing (r$''ig<TAB>send is r$''ig send)", () => {
    const options = { script: "/nonexistent/rig-body-guard.cjs" };
    for (const [label, sep] of [["TAB", "\t"], ["newline", "\n"], ["CR", "\r"]] as const) {
      expect(hook(`r$''ig${sep}send s "$(touch m12)"`, options), label).toMatchObject(REFUSED);
      expect(hook(`r"$(:)"ig${sep}queue create $(x)`, options), label).toMatchObject(REFUSED);
    }
    // the separators must not break the joins that were already right
    expect(hook("ri\\\ng send s $(x)", options)).toMatchObject(REFUSED);            // backslash-newline inside the name is removed by the shell: rig
    expect(hook("ri\\\ng s$''end x $(y)", options)).toMatchObject(REFUSED);           // the join is what makes the name rig: with a space instead it would read "ri g"
    expect(hook("r\\\nig s$''end x $(y)", options)).toMatchObject(REFUSED);
    expect(hook("echo resend\tit $(date)", options)).toMatchObject(ALLOWED);          // resend<TAB>it: still no whole word send
  });
  it("R3-1: the subcommand list in the wrapper is the guard's own tables (MESSAGE_COMMANDS and FLAG_COMMANDS)", () => {
    const guard = createRequire(import.meta.url)(GUARD_SCRIPT) as { MESSAGE_COMMANDS: Record<string, unknown>; FLAG_COMMANDS: Record<string, unknown> };
    expect([...RIG_BODY_GUARD_SUBCOMMANDS].sort()).toEqual([...Object.keys(guard.MESSAGE_COMMANDS), ...Object.keys(guard.FLAG_COMMANDS)].sort());
  });
  it("R3-1: the reviewer's exact 107-character shape (nine nested substitutions, then r$''ig) is refused with the real guard falling back, and by the degraded check without it", () => {
    const shape = `echo ${"$(echo ".repeat(9)}x${")".repeat(9)}\nr$''ig send s "$(touch m10)"`;
    expect(shape.length).toBe(107);
    const withGuard = hook(shape);
    expect(withGuard.status).toBe(0);
    expect(parseHookOut(withGuard.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(parseHookOut(withGuard.stdout).hookSpecificOutput.permissionDecisionReason).toContain("could not analyse");
    expect(hook(shape, { script: "/nonexistent/rig-body-guard.cjs" })).toMatchObject(REFUSED);
    // depth overflow with no rig anywhere: the guard's fallback refuses it too
    const noRig = `echo ${"$(echo ".repeat(9)}x${")".repeat(9)}`;
    expect(parseHookOut(hook(noRig).stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });
  it("degraded check: a backslash-newline inside the name, and the reviewer's exact padded shape (OF-251 round 2, R2-1)", () => {
    const options = { script: "/nonexistent/rig-body-guard.cjs" };
    for (const c of ["\\rig send s $(x)", "\\\\rig send s `x`", "ri\\\\\ng send s $(x)", 'ri\\\ng send s "$(touch m8)"', 'r\\\nig send s $(touch m8)', "r\"\"i\\\n'g' send s `x`", 'true' + ' | sh'.repeat(3000) + '\nri\\\ng send s "$(touch m8)"']) {
      expect(hook(c, options), c.slice(0, 40)).toMatchObject(REFUSED);
    }
  });
  it("degraded check: a JSON u00xx escape that decodes to nothing risky is not a refusal, and the split text is never glob-expanded", () => {
    const options = { script: "/nonexistent/rig-body-guard.cjs" };
    expect(hook("", { ...options, raw: '{"tool_input":{"command":"rig send s \\u0041"}}' })).toMatchObject(ALLOWED); // the precheck sees u00, the decoded text has no backtick or $(
    writeFileSync(join(dir, "xrig"), "");                                                                             // a file whose name holds rig in the working directory
    expect(hook("", { ...options, cwd: dir, raw: '{"tool_input":{"command":"\\\\*\\\\ `date`"}}' })).toMatchObject(ALLOWED); // a field that is exactly * (between two backslashes) must not expand into the file name xrig
  });
  it("degraded check reads only the command's value: a cwd or path that holds 'rig' (openrig) does not make an unrelated substitution a refusal", () => {
    const options = { script: "/nonexistent/rig-body-guard.cjs" };
    expect(hook("", { ...options, raw: '{"cwd":"/Users/x/Code/openrig/.worktrees/w","tool_name":"Bash","tool_input":{"command":"ls $(pwd)"}}' })).toMatchObject(ALLOWED);
    expect(hook("", { ...options, raw: '{"cwd":"/Users/x/Code/openrig","tool_input":{"command":"rig send s `x`"}}' })).toMatchObject(REFUSED);
  });
  it("degraded check needs no grep or sed on PATH (shell builtins only), and cat and sleep are found even when PATH is empty", () => {
    const env = { PATH: "/nonexistent" };
    const options = { script: "/nonexistent/rig-body-guard.cjs", env };
    expect(hook(BAD, options)).toMatchObject(REFUSED);
    expect(hook('r""ig send s $(x)', options)).toMatchObject(REFUSED);
    expect(hook("ls -la", options)).toMatchObject(ALLOWED);
    expect(hook(BAD, { env })).toMatchObject({ status: 0 });                          // intact guard still answers with its deny JSON under that PATH
  });
  it("a hook text over 16 KB is not decoded: with a backtick or $( in it, it counts as mentioning rig", () => {
    const options = { script: "/nonexistent/rig-body-guard.cjs" };
    expect(hook(`echo ${"x".repeat(17_000)} $(date)`, options)).toMatchObject(REFUSED);
    expect(hook(`echo ${"x".repeat(17_000)}`, options)).toMatchObject(ALLOWED);
  });
  const hasBash = spawnSync("bash", ["-c", "true"]).status === 0;
  it.skipIf(!hasBash)("an inherited errexit (SHELLOPTS) cannot end the wrapper on the guard's exit code before the degraded check", () => {
    const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", SHELLOPTS: "errexit" };
    expect(hook(BAD, { script: join(dir, "exit1.cjs"), env, shell: "bash" })).toMatchObject(REFUSED);
    expect(hook("ls -la", { script: join(dir, "exit1.cjs"), env, shell: "bash" })).toMatchObject(ALLOWED);
  });
  it("a guard that ignores TERM is KILLed one second after the watchdog's TERM, then the degraded check applies", () => {
    writeFileSync(join(dir, "deaf.cjs"), 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);\n');
    const bad = hook(BAD, { script: join(dir, "deaf.cjs"), watchdog: 1 });
    expect(bad).toMatchObject(REFUSED);
    expect(bad.stderr).toContain("exit 137");
    expect(bad.ms).toBeGreaterThan(1800);
    expect(hook("ls -la", { script: join(dir, "deaf.cjs"), watchdog: 1 })).toMatchObject(ALLOWED);
  });
  it("the guard outruns the watchdog (1 s): stopped, then the degraded check applies; a safe command still runs", () => {
    const bad = hook(BAD, { script: join(dir, "hang.cjs"), watchdog: 1 });
    expect(bad).toMatchObject(REFUSED);
    expect(bad.stderr).toContain("exit 143"); // stopped by the watchdog's TERM
    expect(bad.ms).toBeGreaterThan(900); // the guard (30 s of waiting) was stopped by the watchdog: finishing at all inside the 60 s spawn limit with status 2 proves it
    expect(hook("ls -la", { script: join(dir, "hang.cjs"), watchdog: 1 })).toMatchObject(ALLOWED);
  });
});

describe("composition order with the native-inbox key", () => {
  const team = ["--settings", TEAM];
  it("both orders give ONE --settings with the same content (key order aside)", () => {
    const a = withRigBodyGuard(withNativeInboxSettings(team));
    const b = withNativeInboxSettings(withRigBodyGuard(team));
    expect(a.filter((x) => x === "--settings")).toHaveLength(1);
    expect(b.filter((x) => x === "--settings")).toHaveLength(1);
    expect(JSON.parse(must(a[1]))).toEqual(JSON.parse(must(b[1])));
    expect(parseSettings(must(a[1]))).toMatchObject({ crossSessionInbound: "accept", permissions: expect.any(Object) as unknown });
    expect(parseSettings(must(a[1])).hooks.PreToolUse).toHaveLength(2);
  });
  it("with no other settings, both orders agree too", () => {
    expect(JSON.parse(must(withRigBodyGuard(withNativeInboxSettings([]))[1]))).toEqual(JSON.parse(must(withNativeInboxSettings(withRigBodyGuard([]))[1])));
  });
  it("production order is fixed (native inbox, then the guard), so the bytes are deterministic", () => {
    const args = operationalLaunchArgs("claude-code", { nativeInbox: true });
    expect(args).toEqual(["--settings", JSON.stringify({ crossSessionInbound: "accept", hooks: { PreToolUse: [GUARD_GROUP] } })]);
    expect(operationalLaunchArgs("claude-code", { nativeInbox: true })).toEqual(args);
  });
  it("codex gets no guard", () => {
    expect(JSON.stringify(operationalLaunchArgs("codex", {}))).not.toContain("rig-body-guard");
  });
});

// ---- the launch matrix ------------------------------------------------------------------------------------------------------------------
interface Variant { name: string; binding: Partial<NodeBinding>; nativeInbox: boolean; expectsKey?: string | undefined }
const VARIANTS: Variant[] = [
  { name: "plain", binding: {}, nativeInbox: false },
  { name: "team default", binding: { teamPermissionDefault: true }, nativeInbox: false, expectsKey: "permissions" },
  { name: "kernel authority", binding: { kernelAuthority: true }, nativeInbox: false, expectsKey: "permissions" },
  { name: "non-interruptive bypass", binding: { launchPosture: "full_bypass", nonInterruptive: true }, nativeInbox: false, expectsKey: "skipDangerousModePermissionPrompt" },
  { name: "native inbox", binding: {}, nativeInbox: true, expectsKey: "crossSessionInbound" },
  { name: "team default + native inbox", binding: { teamPermissionDefault: true }, nativeInbox: true, expectsKey: "crossSessionInbound" },
  { name: "remote control", binding: { remoteControl: true }, nativeInbox: false },
];
const KINDS = ["fresh", "resume", "fork"] as const;

function tmuxMock(): TmuxAdapter {
  const partial: Partial<TmuxAdapter> = {
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })), sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)), getPaneCommand: vi.fn(() => Promise.resolve("claude")), capturePaneContent: vi.fn(() => Promise.resolve("")), listPanes: vi.fn(() => Promise.resolve([])),
  };
  return mockShellCommand(partial as TmuxAdapter);
}
const fsOps = { readFile: () => { throw new Error("nf"); }, writeFile: vi.fn(), exists: () => false, mkdirp: vi.fn(), copyFile: vi.fn(), listFiles: () => [] };
const binding = (extra: Partial<NodeBinding>): NodeBinding => ({ id: "b", nodeId: "n", tmuxSession: mintSessionName("dev@test"), tmuxWindow: null, tmuxPane: null, updatedAt: "", cwd: existingRigRoot("of250-work"), ...extra }) as NodeBinding;
const opts = (kind: (typeof KINDS)[number]) => ({ name: mintSessionName("dev@test"), ...(kind === "resume" ? { resumeToken: "old-id" } : {}), ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "old-id" } } : {}) });

/** The settings JSON values of every `--settings` token in a classic command string. */
function classicSettings(cmd: string): string[] {
  return [...cmd.matchAll(/(?:^| )'--settings' '((?:[^']|'"'"')*)'/g)].map((m) => must(m[1]).replace(/'"'"'/g, "'"));
}
function expectGuardMerged(settingsJsons: string[], variant?: Variant) {
  expect(settingsJsons, "exactly one --settings per command string").toHaveLength(1);
  const s = parseSettings(must(settingsJsons[0]));
  const groups = s.hooks.PreToolUse as { hooks: { command: string }[] }[];
  expect(groups.filter((g) => g.hooks.some((h) => h.command.includes("rig-body-guard.cjs"))), "the guard group is present once").toHaveLength(1);
  expect(groups[groups.length - 1]).toEqual(GUARD_GROUP);
  if (variant?.expectsKey) expect(s[variant.expectsKey], `${variant.name}: the launch's own setting survives`).toBeDefined();
  if (variant?.name === "team default" || variant?.name === "kernel authority") {
    expect(groups, "the team/kernel permission hook is still first").toHaveLength(2);
    expect(must(must(groups[0]).hooks[0]).command).toContain("claude-team-permissions.cjs");
  }
}

describe("every managed Claude launch carries the guard in exactly one --settings", () => {
  for (const v of VARIANTS) for (const kind of KINDS) {
    it(`classic ${kind} / ${v.name}`, async () => {
      const tmux = tmuxMock();
      const sendShellSpy = vi.spyOn(tmux, "sendShellCommand");
      const sendTextSpy = vi.spyOn(tmux, "sendText");
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps, sleep: async () => { await Promise.resolve(); }, sessionIdFactory: () => "sid", nativeInboxEnabled: () => v.nativeInbox, listProcesses: () => Promise.resolve([]) });
      await adapter.launchHarness(binding(v.binding), opts(kind));
      const sent = sendShellSpy.mock.calls[0]?.[1] ?? must(sendTextSpy.mock.calls[0])[1];
      expectGuardMerged(classicSettings(sent), v);
    });
    it(`managed ${kind} / ${v.name}`, async () => {
      const tmux = tmuxMock();
      const command = vi.fn((args: readonly string[]) => JSON.stringify(args));
      const managed = stubOf<ClaudeManagedLaunch>({ prepare: () => Promise.resolve().then(() => stubOf<Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>>>({ configDir: "/inert", assertCurrent: () => { return; }, command })) });
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps, sleep: async () => { await Promise.resolve(); }, sessionIdFactory: () => "sid", nativeInboxEnabled: () => v.nativeInbox, listProcesses: () => Promise.resolve([]),
        claudeManagedLaunch: managed });
      await adapter.launchHarness(binding({ ...v.binding, permissionMode: "auto" }), opts(kind));
      const args = must(command.mock.calls[0])[0] as string[];
      expectGuardMerged(args.flatMap((a, i) => (a === "--settings" ? [must(args[i + 1])] : [])), { ...v, ...(v.binding.teamPermissionDefault || v.binding.nonInterruptive ? { name: "managed explicit native mode", expectsKey: v.nativeInbox ? "crossSessionInbound" : undefined } : {}) }); // an explicit native permission mode replaces the team default and the non-interruptive setting: the guard still rides alone
    });
  }
  for (const v of VARIANTS.filter((x) => !x.binding.launchPosture)) {
    it(`restore (classic) / ${v.name}`, async () => {
      const tmux = tmuxMock();
      const sendShellSpy = vi.spyOn(tmux, "sendShellCommand");
      const sendTextSpy = vi.spyOn(tmux, "sendText");
      await new ClaudeResumeAdapter(tmux, { nativeInboxEnabled: () => v.nativeInbox, sleep: async () => { await Promise.resolve(); }, maxWaitMs: 1, listProcesses: () => Promise.resolve([]) })
        .resume(mintSessionName("dev@test"), "claude_id", "tok", existingRigRoot("of250-work"), undefined, null, undefined, undefined, undefined, undefined,
          v.binding.kernelAuthority, v.binding.teamPermissionDefault, v.binding.remoteControl);
      const sent = sendShellSpy.mock.calls[0]?.[1] ?? must(sendTextSpy.mock.calls[0])[1];
      expectGuardMerged(classicSettings(sent), v);
    });
    it(`restore (managed) / ${v.name}`, async () => {
      const tmux = tmuxMock();
      const command = vi.fn((args: readonly string[]) => JSON.stringify(args));
      const managed = stubOf<ClaudeManagedLaunch>({ prepare: () => Promise.resolve().then(() => stubOf<Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>>>({ configDir: "/inert", assertCurrent: () => { return; }, command })) });
      await new ClaudeResumeAdapter(tmux, { nativeInboxEnabled: () => v.nativeInbox, sleep: async () => { await Promise.resolve(); }, maxWaitMs: 1, listProcesses: () => Promise.resolve([]), claudeManagedLaunch: managed })
        .resume(mintSessionName("dev@test"), "claude_id", "tok", existingRigRoot("of250-work"), undefined, null, "auto", mintNodeId("n"), undefined, undefined,
          v.binding.kernelAuthority, v.binding.teamPermissionDefault, v.binding.remoteControl);
      const args = must(command.mock.calls[0])[0] as string[];
      expectGuardMerged(args.flatMap((a, i) => (a === "--settings" ? [must(args[i + 1])] : [])), { ...v, ...(v.binding.teamPermissionDefault ? { name: "managed explicit native mode" } : {}), expectsKey: v.nativeInbox ? "crossSessionInbound" : undefined });
    });
  }
});

describe("a missing hook script refuses the launch before anything is typed", () => {
  const MISSING = "/nonexistent/rig-body-guard.cjs";
  for (const kind of KINDS) {
    it(`launchHarness ${kind}`, async () => {
      const tmux = tmuxMock();
      const sendTextSpy = vi.spyOn(tmux, "sendText");
      const sendShellSpy = vi.spyOn(tmux, "sendShellCommand");
      const adapter = new ClaudeCodeAdapter({ tmux, fsOps, sleep: async () => { await Promise.resolve(); }, rigBodyGuardScript: MISSING });
      const r = await adapter.launchHarness(binding({}), opts(kind));
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining("not launching Claude without it") as unknown });
      expect(sendTextSpy).not.toHaveBeenCalled();
      expect(sendShellSpy).not.toHaveBeenCalled();
    });
  }
  it("restore", async () => {
    const tmux = tmuxMock();
    const sendTextSpy = vi.spyOn(tmux, "sendText");
    const sendShellSpy = vi.spyOn(tmux, "sendShellCommand");
    const r = await new ClaudeResumeAdapter(tmux, { rigBodyGuardScript: MISSING }).resume(mintSessionName("dev@test"), "claude_id", "tok", "/repo");
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining("not launching Claude without it") as unknown });
    expect(sendTextSpy).not.toHaveBeenCalled();
    expect(sendShellSpy).not.toHaveBeenCalled();
  });
});
