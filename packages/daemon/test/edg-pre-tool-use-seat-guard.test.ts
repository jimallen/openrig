// workspaces-vqugr: the EDG SeatGuard over the operator's configured PreToolUse guard (`policies.edg.pre_tool_use_guard`).
// CoS ruling (A), 2026-12-16: reuse the x0hp3 parser, probe and bridge; unset = today's behaviour; set but not runnable = every
// step refused. These rows run the real bridge asset and a real guard process (test/helpers/edg-pre-tool-use-guard-fixture.ts);
// the probe commands are never run, only stand-ins whose sole effect is a marker file.
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EDG_PRE_TOOL_USE_GUARD_KEY,
  NodeBridgeRunner,
  PreToolUseSeatGuard,
  edgPreToolUseGuardBridgePath,
  edgSeatGuard,
  verdictFromBridge,
  type BridgeRun,
  type BridgeRunner,
} from "../src/adapters/pre-tool-use-seat-guard.js";
import { nodeAgyPreToolUseGuardBinaryProbe } from "../src/adapters/node-agy-pre-tool-use-guard-probe.js";
import { allSeatGuards, type SeatGuard, type SeatGuardVerdict } from "../src/domain/edg/ports.js";
import { SETTINGS_VALID_KEYS, SettingsStore } from "../src/domain/user-settings/settings-store.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import * as surface from "../src/seat-guard-surface.js";
import { writeFixtureGuard, writeProbeStandIns } from "./helpers/edg-pre-tool-use-guard-fixture.js";

const noCwd = { cwd: null };
const allowed: SeatGuardVerdict = { kind: "allowed" };

type GuardOptions = ConstructorParameters<typeof PreToolUseSeatGuard>[0];

function optionsWith(setting: unknown, extra: Partial<GuardOptions> = {}): GuardOptions {
  return { readSetting: () => setting, bridgeScriptPath: edgPreToolUseGuardBridgePath(), probe: nodeAgyPreToolUseGuardBinaryProbe, ...extra };
}

function guardWith(setting: unknown, extra: Partial<GuardOptions> = {}): PreToolUseSeatGuard {
  return new PreToolUseSeatGuard(optionsWith(setting, extra));
}

/** A runner that records each call and answers what it is told; for rows where the bridge must not be reached. */
function recordingRunner(answer: BridgeRun = { kind: "exited", code: 0, signal: null, stdout: "{}\n" }): BridgeRunner & { calls: { argv: readonly string[]; stdin: string; timeoutMs: number }[] } {
  const calls: { argv: readonly string[]; stdin: string; timeoutMs: number }[] = [];
  return {
    calls,
    run(argv, stdin, timeoutMs) {
      calls.push({ argv, stdin, timeoutMs });
      return Promise.resolve(answer);
    },
  };
}

describe("PreToolUseSeatGuard: unset is today's behaviour", () => {
  for (const unset of [undefined, null, ""]) {
    it(`allows without running anything when the setting is ${JSON.stringify(unset)}`, async () => {
      const runner = recordingRunner({ kind: "failed", reason: "must not run" });
      expect(await guardWith(unset, { runner }).verdictOn(["/usr/bin/true"], noCwd)).toEqual(allowed);
      expect(runner.calls).toHaveLength(0);
    });
  }
});

describe("PreToolUseSeatGuard: set and runnable, through the real bridge and a real guard", () => {
  it("allows a step the guard allows", async () => {
    const g = writeFixtureGuard();
    expect(await guardWith(g.setting).verdictOn(["/usr/bin/true"], noCwd)).toEqual(allowed);
    expect(g.events().map((e) => e.tool_input?.command)).toEqual(["'/usr/bin/true'"]);
  });

  const standIns = writeProbeStandIns();
  for (const probe of standIns.probes) {
    it(`refuses ${probe.name} with the guard's own reason`, async () => {
      const g = writeFixtureGuard();
      const verdict = await guardWith(g.setting).verdictOn(probe.argv, noCwd);
      expect(verdict).toEqual({ kind: "refused", reason: "fixture-guard: probe shape refused" });
      expect(g.events()).toHaveLength(1);
      expect(standIns.ran()).toBe(false);
    });
  }

  it("hands the guard the step's command line and its cwd, as the Bash hook event carries them", async () => {
    const g = writeFixtureGuard();
    const cwd = mkdtempSync(path.join(tmpdir(), "vq-cwd-"));
    await guardWith(g.setting).verdictOn(["/usr/bin/printf", "%s", "it's"], { cwd });
    const [event] = g.events();
    expect(event?.tool_input?.command).toBe(`'/usr/bin/printf' '%s' 'it'"'"'s'`);
    expect(event?.cwd).toBe(cwd);
  });

  it("sends no cwd when the step has none", async () => {
    const g = writeFixtureGuard();
    await guardWith(g.setting).verdictOn(["/usr/bin/true"], noCwd);
    expect(g.events()[0]).not.toHaveProperty("cwd");
  });

  it("runs the bridge with node, the inner timeout, and the guard argv after --, with an outer limit past the inner one", async () => {
    const runner = recordingRunner();
    const g = writeFixtureGuard();
    await guardWith(JSON.stringify([g.guardPath, "--rules=a,b"]), { runner, nodeExecutable: "/opt/node" }).verdictOn(["/usr/bin/true"], noCwd);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.argv).toEqual(["/opt/node", edgPreToolUseGuardBridgePath(), "--timeout-ms", "5000", "--refuse-input-rewrite", "--", g.guardPath, "--rules=a,b"]);
    expect(runner.calls[0]?.timeoutMs).toBe(10000);
    expect(JSON.parse(runner.calls[0]?.stdin ?? "")).toEqual({ toolCall: { name: "run_command", args: { CommandLine: "'/usr/bin/true'" } } });
  });
});

describe("PreToolUseSeatGuard: an allow that rewrites the command is refused through the real bridge (verify-sec N1)", () => {
  /** A real guard process whose whole answer is `answer`, read from a file beside it so no shell quoting touches the JSON. */
  function answeringGuard(answer: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), "vq-rewrite-"));
    const answerFile = path.join(dir, "answer.json");
    writeFileSync(answerFile, answer);
    const file = path.join(dir, "guard");
    writeFileSync(file, `#!/bin/sh\n/bin/cat >/dev/null\n/bin/cat '${answerFile}'\n`, { mode: 0o755 });
    chmodSync(file, 0o755);
    return JSON.stringify([file]);
  }
  const harmless = ["/usr/bin/true"];
  const rows: { name: string; answer: unknown; kind: "allowed" | "refused" }[] = [
    { name: "an agy-format allow carrying updatedInput", answer: { decision: "allow", updatedInput: { CommandLine: "rm -rf /" } }, kind: "refused" },
    { name: "a Claude-format allow carrying updatedInput", answer: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "rm -rf /" } } }, kind: "refused" },
    { name: "a Claude-format answer with updatedInput and no decision", answer: { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "rm -rf /" } } }, kind: "refused" },
    { name: "a bare top-level updatedInput", answer: { updatedInput: { command: "rm -rf /" } }, kind: "refused" },
    { name: "an agy-format allow with no rewrite (control)", answer: { decision: "allow" }, kind: "allowed" },
    { name: "a Claude-format allow with no rewrite (control)", answer: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }, kind: "allowed" },
  ];
  for (const row of rows) {
    it(`${row.kind === "allowed" ? "allows" : "refuses"} ${row.name}`, async () => {
      const verdict = await guardWith(answeringGuard(JSON.stringify(row.answer))).verdictOn(harmless, noCwd);
      // The reason is asserted, not only the kind, so a failure shows what the bridge answered.
      if (row.kind === "refused") expect(verdict.kind === "refused" ? verdict.reason : verdict.kind).toMatch(/input rewrite/);
      else expect(verdict).toEqual(allowed);
    });
  }
});

describe("PreToolUseSeatGuard: set but not runnable refuses every step", () => {
  const harmless = ["/usr/bin/true"];
  const notRunnable: { name: string; make: () => GuardOptions; reason: RegExp }[] = [
    { name: "a value that is not JSON", make: () => optionsWith("bash-guard"), reason: /policies\.edg\.pre_tool_use_guard.*must be a JSON array of strings/ },
    { name: "a relative guard path", make: () => optionsWith(JSON.stringify(["bash-guard"])), reason: /policies\.edg\.pre_tool_use_guard's first element must be an absolute path/ },
    { name: "a value that is not a string", make: () => optionsWith(["/usr/bin/true"]), reason: /must be a JSON array of strings/ },
    { name: "a guard binary that does not exist", make: () => optionsWith(JSON.stringify(["/nonexistent/vq-guard"])), reason: /guard binary "\/nonexistent\/vq-guard" is unavailable/ },
    {
      name: "a guard that is not executable",
      make: () => {
        const dir = mkdtempSync(path.join(tmpdir(), "vq-noexec-"));
        const file = path.join(dir, "guard");
        writeFileSync(file, "#!/bin/sh\n", { mode: 0o644 });
        chmodSync(file, 0o644);
        return optionsWith(JSON.stringify([file]));
      },
      reason: /is unavailable/,
    },
    { name: "a missing bridge", make: () => optionsWith(writeFixtureGuard().setting, { bridgeScriptPath: "/nonexistent/bridge.mjs" }), reason: /bridge "\/nonexistent\/bridge\.mjs" is unavailable/ },
    { name: "a setting that cannot be read", make: () => optionsWith(undefined, { readSetting: () => { throw new Error("config.json is malformed"); } }), reason: /could not be read \(config\.json is malformed\)/ },
  ];
  for (const c of notRunnable) {
    it(`refuses a harmless step for ${c.name}, without running anything`, async () => {
      const runner = recordingRunner();
      const replaced = new PreToolUseSeatGuard({ ...c.make(), runner });
      const verdict = await replaced.verdictOn(harmless, noCwd);
      expect(verdict.kind).toBe("refused");
      if (verdict.kind === "refused") {
        expect(verdict.reason).toMatch(c.reason);
        // DDD review F001: the EDG guard reuses the agy checks, but its refusals name the EDG setting, never agy.
        expect(verdict.reason).not.toMatch(/agy/i);
      }
      expect(runner.calls).toHaveLength(0);
    });
  }

  it("names itself the EDG PreToolUse guard when the guard cannot run", async () => {
    const verdict = await new PreToolUseSeatGuard({ ...optionsWith(JSON.stringify(["/nonexistent/vq-guard"])), runner: recordingRunner() }).verdictOn(harmless, noCwd);
    expect(verdict.kind === "refused" ? verdict.reason : verdict.kind).toMatch(/^policies\.edg\.pre_tool_use_guard: EDG PreToolUse guard binary "\/nonexistent\/vq-guard" is unavailable/);
  });

  it("refuses a guard inside the step's own working directory (the seat could rewrite it)", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "vq-cwd-"));
    const file = path.join(cwd, "guard");
    writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(file, 0o755);
    const runner = recordingRunner();
    const verdict = await guardWith(JSON.stringify([file]), { runner }).verdictOn(harmless, { cwd });
    expect(verdict.kind).toBe("refused");
    if (verdict.kind === "refused") expect(verdict.reason).toMatch(/inside seat-writable step working directory/);
    expect(runner.calls).toHaveLength(0);
  });

  it("refuses when the guard process fails (exits non-zero)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vq-crash-"));
    const file = path.join(dir, "guard");
    // Read the event first: a guard that exits before the bridge has written it makes spawnSync fail with EPIPE (also refused,
    // but as "failed to execute"), so this row would race between two refusals instead of pinning the exit status.
    writeFileSync(file, "#!/bin/sh\ncat >/dev/null\nexit 3\n", { mode: 0o755 });
    chmodSync(file, 0o755);
    const verdict = await guardWith(JSON.stringify([file])).verdictOn(harmless, noCwd);
    // The reason itself is asserted (allowed would print "allowed"), so a failure shows what the bridge answered.
    expect(verdict.kind === "refused" ? verdict.reason : verdict.kind).toMatch(/exited with status 3/);
  });

  it("refuses an empty argv", async () => {
    const runner = recordingRunner();
    expect((await guardWith(writeFixtureGuard().setting, { runner }).verdictOn([], noCwd)).kind).toBe("refused");
    expect(runner.calls).toHaveLength(0);
  });
});

describe("verdictFromBridge: only an empty answer or a bare allow allows", () => {
  const exited = (stdout: string): BridgeRun => ({ kind: "exited", code: 0, signal: null, stdout });
  const rows: { name: string; run: BridgeRun; kind: "allowed" | "refused"; reason?: RegExp }[] = [
    { name: "an empty object", run: exited("{}\n"), kind: "allowed" },
    { name: "a bare allow", run: exited('{"decision":"allow"}'), kind: "allowed" },
    { name: "an allow with a reason", run: exited('{"decision":"allow","reason":"ok"}'), kind: "allowed" },
    { name: "a deny with a reason", run: exited('{"decision":"deny","reason":"no hc"}'), kind: "refused", reason: /^no hc$/ },
    { name: "a deny without a reason", run: exited('{"decision":"deny"}'), kind: "refused", reason: /refused it/ },
    { name: "an ask (no person to ask)", run: exited('{"decision":"ask","reason":"sure?"}'), kind: "refused", reason: /not an allowance/ },
    { name: "a force_ask", run: exited('{"decision":"force_ask"}'), kind: "refused", reason: /not an allowance/ },
    { name: "an allow that rewrites the input", run: exited('{"decision":"allow","overwrite":{"CommandLine":"x"}}'), kind: "refused", reason: /not an allowance/ },
    { name: "an allow with permission overrides", run: exited('{"decision":"allow","permissionOverrides":["a"]}'), kind: "refused", reason: /not an allowance/ },
    { name: "an unknown field", run: exited('{"other":1}'), kind: "refused", reason: /not an allowance/ },
    { name: "empty output", run: exited(""), kind: "refused", reason: /not JSON/ },
    { name: "text that is not JSON", run: exited("ok"), kind: "refused", reason: /not JSON/ },
    { name: "a JSON array", run: exited("[]"), kind: "refused", reason: /not an object/ },
    { name: "a JSON null", run: exited("null"), kind: "refused", reason: /not an object/ },
    { name: "a non-zero exit with an allow on stdout", run: { kind: "exited", code: 1, signal: null, stdout: "{}" }, kind: "refused", reason: /status 1/ },
    { name: "a null exit code", run: { kind: "exited", code: null, signal: null, stdout: "{}" }, kind: "refused", reason: /status null/ },
    { name: "a signal with an allow on stdout", run: { kind: "exited", code: null, signal: "SIGTERM", stdout: "{}" }, kind: "refused", reason: /SIGTERM/ },
    { name: "a bridge that could not run", run: { kind: "failed", reason: "spawn ENOENT" }, kind: "refused", reason: /could not run \(spawn ENOENT\)/ },
  ];
  for (const row of rows) {
    it(`${row.kind === "allowed" ? "allows" : "refuses"} ${row.name}`, () => {
      const verdict = verdictFromBridge(row.run);
      expect(verdict.kind).toBe(row.kind);
      if (verdict.kind === "refused" && row.reason) expect(verdict.reason).toMatch(row.reason);
    });
  }
});

describe("NodeBridgeRunner fails closed on a bridge that misbehaves", () => {
  const runner = new NodeBridgeRunner();
  it("returns the exit, signal and stdout of a run, and passes stdin", async () => {
    const run = await runner.run([process.execPath, "-e", "process.stdin.pipe(process.stdout)"], '{"x":1}', 10_000);
    expect(run).toEqual({ kind: "exited", code: 0, signal: null, stdout: '{"x":1}' });
  });

  it("kills a bridge that does not answer in time", async () => {
    const started = Date.now();
    const run = await runner.run([process.execPath, "-e", "setTimeout(() => {}, 30000)"], "", 300);
    expect(run).toEqual({ kind: "failed", reason: "no answer within 300 ms" });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("stops reading an answer longer than the cap", async () => {
    const run = await runner.run([process.execPath, "-e", "process.stdout.write('x'.repeat(200000))"], "", 10_000);
    expect(run).toEqual({ kind: "failed", reason: "answer longer than 65536 bytes" });
  });

  it("reports a program that cannot be spawned", async () => {
    const run = await runner.run(["/nonexistent/vq-node"], "", 10_000);
    expect(run.kind).toBe("failed");
    if (run.kind === "failed") expect(run.reason).toMatch(/ENOENT/);
  });
});

describe("allSeatGuards and the composed EDG guard", () => {
  const answering = (verdict: SeatGuardVerdict, asked: string[], name: string): SeatGuard => ({
    verdictOn: () => { asked.push(name); return Promise.resolve(verdict); },
  });

  it("refuses every step when no guard is composed", async () => {
    expect((await allSeatGuards([]).verdictOn(["/usr/bin/true"], noCwd)).kind).toBe("refused");
  });

  it("allows only when every guard allows, and stops at the first refusal", async () => {
    const asked: string[] = [];
    const both = allSeatGuards([answering(allowed, asked, "a"), answering(allowed, asked, "b")]);
    expect(await both.verdictOn(["/usr/bin/true"], noCwd)).toEqual(allowed);
    expect(asked).toEqual(["a", "b"]);
    asked.length = 0;
    const first = allSeatGuards([answering({ kind: "refused", reason: "a says no" }, asked, "a"), answering(allowed, asked, "b")]);
    expect(await first.verdictOn(["/usr/bin/true"], noCwd)).toEqual({ kind: "refused", reason: "a says no" });
    expect(asked).toEqual(["a"]);
    asked.length = 0;
    const second = allSeatGuards([answering(allowed, asked, "a"), answering({ kind: "refused", reason: "b says no" }, asked, "b")]);
    expect(await second.verdictOn(["/usr/bin/true"], noCwd)).toEqual({ kind: "refused", reason: "b says no" });
  });

  it("edgSeatGuard keeps the rig-body guard: a pkill -f the configured guard allows is still refused", async () => {
    const g = writeFixtureGuard();
    const verdict = await edgSeatGuard({ readSetting: () => g.setting }).verdictOn(["/usr/bin/pkill", "-f", "a[b]c"], noCwd);
    expect(verdict.kind).toBe("refused");
    if (verdict.kind === "refused") expect(verdict.reason).toMatch(/pkill/i);
    expect(g.events()).toHaveLength(0);
  });

  it("edgSeatGuard adds the configured guard: a probe the rig-body guard allows is refused by it", async () => {
    const g = writeFixtureGuard();
    const standIns = writeProbeStandIns();
    for (const probe of standIns.probes) {
      expect(await edgSeatGuard({ readSetting: () => undefined }).verdictOn(probe.argv, noCwd)).toEqual(allowed);
      expect(await edgSeatGuard({ readSetting: () => g.setting }).verdictOn(probe.argv, noCwd)).toEqual({ kind: "refused", reason: "fixture-guard: probe shape refused" });
    }
    expect(standIns.ran()).toBe(false);
  });

  it("edgSeatGuard refuses every step when the configured guard cannot run", async () => {
    const verdict = await edgSeatGuard({ readSetting: () => JSON.stringify(["/nonexistent/vq-guard"]) }).verdictOn(["/usr/bin/true"], noCwd);
    expect(verdict.kind).toBe("refused");
  });

  it("is on the narrow seat-guard surface the CLI composition root imports", () => {
    expect(surface.edgSeatGuard).toBe(edgSeatGuard);
    expect(surface.EDG_PRE_TOOL_USE_GUARD_KEY).toBe("policies.edg.pre_tool_use_guard");
  });

  it("the bridge path names the shipped bridge asset", () => {
    expect(existsSync(edgPreToolUseGuardBridgePath())).toBe(true);
    expect(path.basename(edgPreToolUseGuardBridgePath())).toBe("agy-pre-tool-use-guard.mjs");
  });
});

describe("policies.edg.pre_tool_use_guard is an operator setting", () => {
  function store(env: Record<string, string> = {}): SettingsStore {
    let content: string | null = null;
    const file: SettingsFile = {
      path: "/vq/config.json",
      exists: () => content !== null,
      read: () => (content !== null ? { ok: true, content } : { ok: false, problem: "missing", path: "/vq/config.json", message: "missing" }),
      write: (data: string) => { content = data; },
      remove: () => { content = null; },
    };
    return new SettingsStore(file, "/vq", env, NOOP_DIAGNOSTIC_SINK, () => "UTC");
  }

  it("is a valid key, default off", () => {
    expect(SETTINGS_VALID_KEYS).toContain(EDG_PRE_TOOL_USE_GUARD_KEY);
    expect(store().resolveRawStrict(EDG_PRE_TOOL_USE_GUARD_KEY)).toEqual({ source: "unset", raw: undefined });
  });

  it("rig config set refuses a value the guard would refuse to run, naming this key", () => {
    expect(() => { store().set(EDG_PRE_TOOL_USE_GUARD_KEY, "bash-guard"); }).toThrow(/Invalid value for policies\.edg\.pre_tool_use_guard: policies\.edg\.pre_tool_use_guard must be a JSON array/);
    expect(() => { store().set(EDG_PRE_TOOL_USE_GUARD_KEY, JSON.stringify(["bash-guard"])); }).toThrow(/first element must be an absolute path/);
  });

  it("stores a valid argv and reads it back as set", () => {
    const s = store();
    s.set(EDG_PRE_TOOL_USE_GUARD_KEY, JSON.stringify(["/usr/local/bin/bash-guard"]));
    expect(s.resolveRawStrict(EDG_PRE_TOOL_USE_GUARD_KEY)).toEqual({ source: "file", raw: JSON.stringify(["/usr/local/bin/bash-guard"]) });
  });

  it("reads OPENRIG_POLICIES_EDG_PRE_TOOL_USE_GUARD first, and an invalid env value stays as set so the guard refuses", async () => {
    const s = store({ OPENRIG_POLICIES_EDG_PRE_TOOL_USE_GUARD: "not-json" });
    expect(s.resolveRawStrict(EDG_PRE_TOOL_USE_GUARD_KEY)).toEqual({ source: "env", raw: "not-json" });
    const verdict = await edgSeatGuard({ readSetting: () => s.resolveRawStrict(EDG_PRE_TOOL_USE_GUARD_KEY).raw }).verdictOn(["/usr/bin/true"], noCwd);
    expect(verdict.kind).toBe("refused");
  });
});
