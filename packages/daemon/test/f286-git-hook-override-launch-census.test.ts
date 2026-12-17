import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-f286 review (verify-sec F1, F2): a seat's git hook override must reach every launch line, the managed Claude launch
// (`/usr/bin/env -i ...`) included, and must append to the git config entries a seat inherits from the daemon, not overwrite them.
// Composed as production composes it: the pane env is what hc-seat.ts seatEnvironment() gives a seat from the daemon's env, and the
// launch environment is built from the daemon's env as startup.ts builds launchSessionEnv. Fake `claude`, throwaway repo with a
// marker post-checkout hook, a fixture HOME; no daemon, tmux, hc or provider.
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { composeClaudeManagedLaunch } from "../src/adapters/sqlite-claude-managed-launch.js";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import { seatEnvironment } from "../src/adapters/hc-seat.js";
import { nodeSeatLaunchEnvironmentFiles } from "../src/adapters/node-seat-launch-environment-files.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { inheritedGitConfig, SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

const GIT = "/usr/bin/git";
/** A daemon whose own env carries one git config entry, as a seat's pane inherits it. */
const daemonGit = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.seat", GIT_CONFIG_VALUE_0: "kept" };

function fixture() {
  const root = realpathSync(mkTemp(path.join(tmpdir(), "f286-launch-")));
  const cwd = path.join(root, "seat"), bin = path.join(root, "bin"), home = path.join(root, "home"), repo = path.join(root, "repo");
  for (const d of [cwd, bin, home]) mkdirSync(d);
  const plain = hermeticGitEnv({ HOME: root, PATH: "/usr/bin:/bin" });
  execFileSync(GIT, ["init", "-q", repo], { env: plain });
  execFileSync(GIT, ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "i"], { env: plain });
  const marker = path.join(root, "hook-ran");
  writeFileSync(path.join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\nprintf x >> ${shellQuote(marker)}\n`, { mode: 0o700 });
  /** What a seat's program does: a git checkout by absolute path, then print the inherited entry and the hook setting. */
  const program = `${GIT} -C ${shellQuote(repo)} checkout -q -b "b-$$"\nprintf 'seat=%s hooks=%s\\n' "$(${GIT} -C ${shellQuote(repo)} config --get user.seat)" "$(${GIT} -C ${shellQuote(repo)} config --get core.hooksPath)"\n`;
  const hookRuns = () => { try { return readFileSync(marker, "utf8").length; } catch { return 0; } };
  return { root, cwd, bin, home, repo, program, hookRuns };
}

describe("workspaces-f286 F1: the managed Claude launch (env -i) carries the git hook override", () => {
  it("a managed Claude seat's program runs no git hook and keeps the git config it inherits", async () => {
    const f = fixture();
    const CHOICES = '  --permission-mode <mode>   Permission mode to use for the session (choices: "acceptEdits", "auto", "default", "plan")';
    writeFileSync(path.join(f.bin, "claude"), `#!/bin/sh\ncase "$*" in *--help*) echo '${CHOICES}'; exit 0;; esac\n${f.program}`);
    chmodSync(path.join(f.bin, "claude"), 0o755);
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE nodes(id TEXT, runtime TEXT, cwd TEXT);
      CREATE TABLE bindings(id TEXT, node_id TEXT, tmux_session TEXT, tmux_pane TEXT);
      CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER);`);
    db.prepare("INSERT INTO nodes VALUES ('node','claude-code',?)").run(f.cwd);
    db.exec("INSERT INTO bindings VALUES ('binding','node','seat','%1'); INSERT INTO occupant_tenures VALUES ('node','generation-1',1)");
    const daemonEnv = { PATH: `${f.bin}:/usr/bin:/bin`, HOME: f.home, ...daemonGit };
    // startup.ts:1043: the managed launch is composed over launchSessionEnv, which carries the daemon's own git config entries.
    const launchSessionEnv = { PATH: daemonEnv.PATH, HOME: f.home, ...inheritedGitConfig(daemonEnv) };
    const managed = composeClaudeManagedLaunch(db, launchSessionEnv, {}, () => [], createNodeCliProbe());
    const prepared = await managed.prepare({ nodeId: mintNodeId("node"), cwd: f.cwd }, "auto");
    const line = prepared.command(["--permission-mode", "auto"]);
    expect(line).toContain("/usr/bin/env -i ");
    // The pane shell that runs the line has the env a seat gets from the daemon (hc-seat.ts).
    const pane = seatEnvironment({}, daemonEnv).env;
    const out = execFileSync("/bin/bash", ["--noprofile", "--norc", "-c", line], { env: pane }).toString().trim();
    expect(out).toBe("seat=kept hooks=/dev/null");
    expect(f.hookRuns()).toBe(0);
    db.close();
  });
});

describe("workspaces-f286 F2: the override appends to the git config a seat inherits from the daemon", () => {
  it.each(["claude-code", "pi"] as const)("%s: the pane's inherited entry is kept, at index 0, and the hooks are off", async runtime => {
    const f = fixture();
    const script = path.join(f.root, "program.sh");
    writeFileSync(script, `#!/bin/sh\nset -e\n${f.program}`, { mode: 0o700 });
    const daemonEnv = { PATH: "/usr/bin:/bin", HOME: f.home, OPENRIG_HOME: path.join(f.root, "instance"), OPENRIG_URL: "http://127.0.0.1:7433", ...daemonGit };
    const launchSessionEnv = { PATH: daemonEnv.PATH, HOME: f.home, OPENRIG_HOME: daemonEnv.OPENRIG_HOME, OPENRIG_URL: daemonEnv.OPENRIG_URL, ...inheritedGitConfig(daemonEnv) };
    const cli = path.join(f.root, "installed-cli"); writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" };
    const tmux = { getSessionEnv: vi.fn((_s: string, key: string) => Promise.resolve(identity[key])), getPaneCommand: vi.fn(() => Promise.resolve("bash")) };
    const launch = new SeatLaunchEnvironment(nodeMonotonicClock, stubOf<TmuxAdapter>(tmux), launchSessionEnv, f.root, nodeSeatLaunchEnvironmentFiles, cli, undefined, { timeoutMs: 300, pollMs: 20 });
    const line = await launch.command("seat@rig", `/bin/sh ${shellQuote(script)}`, { runtime });
    expect(line, "the corrected path").toContain('"$PATH"');
    const pane = seatEnvironment({}, daemonEnv).env;
    const out = execFileSync("/bin/bash", ["--noprofile", "--norc", "-c", line], { env: pane, cwd: f.root }).toString().trim();
    expect(out).toBe("seat=kept hooks=/dev/null");
    expect(f.hookRuns()).toBe(0);
  });

  it("inheritedGitConfig takes the counted entries only, and nothing for an unset, zero or non-numeric count", () => {
    expect(inheritedGitConfig({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "1", GIT_CONFIG_KEY_1: "c.d", GIT_CONFIG_VALUE_1: "2", GIT_CONFIG_KEY_2: "x.y", GIT_CONFIG_VALUE_2: "3" }))
      .toEqual({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "1", GIT_CONFIG_KEY_1: "c.d", GIT_CONFIG_VALUE_1: "2" });
    for (const count of [undefined, "0", "x", "1x"]) expect(inheritedGitConfig({ GIT_CONFIG_COUNT: count, GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "1" }), String(count)).toEqual({});
  });

  it("startup builds launchSessionEnv with the daemon's own git config entries (a TypeScript parse of startup.ts)", () => {
    const file = fileURLToPath(new URL("../src/startup.ts", import.meta.url));
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    let literal: ts.ObjectLiteralExpression | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === "launchSessionEnv" && node.initializer && ts.isObjectLiteralExpression(node.initializer)) literal = node.initializer;
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(literal, "positive control: launchSessionEnv was found").toBeDefined();
    const spreads = must(literal).properties.filter(ts.isSpreadAssignment).map((p) => p.expression.getText(source));
    expect(spreads).toContain("inheritedGitConfig(process.env)");
  });
});

describe("workspaces-f286: a runner launch refused as too long keeps the override when its line fits", () => {
  const cli = path.join(tmpdir(), "f286-no-cli");
  const launch = new SeatLaunchEnvironment(nodeMonotonicClock, stubOf<TmuxAdapter>({}), { PATH: "/usr/bin:/bin", ...daemonGit }, tmpdir(), nodeSeatLaunchEnvironmentFiles, cli);
  const override = `/usr/bin/env ${shellQuote("GIT_CONFIG_COUNT=2")} ${shellQuote("GIT_CONFIG_KEY_1=core.hooksPath")} ${shellQuote("GIT_CONFIG_VALUE_1=/dev/null")} node runner.js`;

  it("the override line goes first; if it fits, the bare command is never sent", async () => {
    const sent: string[] = [];
    const result = await launch.retryTooLongLaunch("seat@rig", "node runner.js", (line) => { sent.push(line); return Promise.resolve({ ok: true }); });
    expect(result).toEqual({ ok: true });
    expect(sent).toEqual([override]);
  });

  it("only a second launch_path_too_long sends the bare command, and the warning says the hooks stay on", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
    const sent: string[] = [];
    const result = await launch.retryTooLongLaunch("seat@rig", "node runner.js", (line) => {
      sent.push(line);
      return Promise.resolve(sent.length === 1 ? { ok: false, code: "launch_path_too_long" } : { ok: true });
    });
    expect(result).toEqual({ ok: true });
    expect(sent).toEqual([override, "node runner.js"]);
    expect(String(must(warn.mock.calls[0])[0])).toBe("[seat launch] The launch line for seat@rig is too long to carry the git hook override; git hooks are not switched off for this launch.");
    warn.mockRestore();
  });

  it("any other refusal is returned as it is, without a bare retry", async () => {
    const sent: string[] = [];
    const result = await launch.retryTooLongLaunch("seat@rig", "node runner.js", (line) => { sent.push(line); return Promise.resolve({ ok: false, code: "send_failed" }); });
    expect(result).toEqual({ ok: false, code: "send_failed" });
    expect(sent).toHaveLength(1);
  });

  it("census: every launch_path_too_long retry in a runtime adapter goes through retryTooLongLaunch", () => {
    const dir = fileURLToPath(new URL("../src/adapters/", import.meta.url));
    const all = readdirSync(dir).filter((name) => name.endsWith(".ts"));
    expect(all.length, "positive control: the adapters were listed").toBeGreaterThan(100);
    const files = all.filter((name) => readFileSync(path.join(dir, name), "utf8").includes('code === "launch_path_too_long"'));
    expect(files.sort(), "the runner launches that retry a too-long line").toEqual(["agy-resume.ts", "agy-runtime-adapter.ts", "pi-resume.ts", "pi-runtime-adapter.ts"]);
    for (const name of files) {
      const text = readFileSync(path.join(dir, name), "utf8");
      expect(text.match(/code === "launch_path_too_long"/g)?.length, name).toBe(1);
      expect(text, name).toContain(".retryTooLongLaunch(");
    }
  });
});
