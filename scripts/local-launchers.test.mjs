import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const here = process.env["OPENRIG_TEST_RIG_HERE"] ?? resolve("local/bin/rig-here");
const herdr = process.env["OPENRIG_TEST_RIG_HERDR"] ?? resolve("local/bin/rig-herdr");
const python = process.env["OPENRIG_TEST_PYTHON"] ?? spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout?.trim();
assert.ok(python, "python3 must be available to the isolated launcher fixture");
/** @param {import("node:test").TestContext} t */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "openrig-local-launcher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync(python, join(bin, "python3"));
  mkdirSync(join(root, ".config/herdr"), { recursive: true });
  const command = (/** @type {string} */ name, /** @type {string} */ body) => {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  const env = { ...process.env, HOME: root, PWD: root, PATH: `${bin}:/usr/bin:/bin` };
  return { root, command, env };
}

test("rig-here never answers a vanished session's prefix sibling", (t) => {
  const { root, command, env } = fixture(t);
  command("tmux", `case "$1" in
    list-sessions) printf '%s\\n' 'seat@demo' 'seat@demo-extra' ;;
    capture-pane) if [ "$3" = 'seat@demo' ]; then echo 'Trust all and continue'; else exit 1; fi ;;
    send-keys) printf '%s' "$3" > '${root}/wrong-target' ;;
  esac`);
  const source = `import runpy, sys
fn = runpy.run_path(sys.argv[1])["clear_codex_trust_gates"]
print(fn("demo", 0))
`;
  const result = spawnSync("python3", ["-c", source, here], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(root, "wrong-target")), false);
});

test("rig-here sends trust confirmation to the exact session after an exact capture", (t) => {
  const { root, command, env } = fixture(t);
  command("tmux", `case "$1" in
    list-sessions) echo 'seat@demo' ;;
    capture-pane) if [ "$3" = '=seat@demo:' ]; then echo 'Trust all and continue'; else exit 1; fi ;;
    send-keys) printf '%s' "$3" > '${root}/sent-target' ;;
  esac`);
  const source = `import runpy, sys
runpy.run_path(sys.argv[1])["clear_codex_trust_gates"]("demo", 0)
`;
  const result = spawnSync("python3", ["-c", source, here], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(root, "sent-target"), "utf8"), "=seat@demo:");
});

test("rig-here cannot read a vanished session's prefix sibling cwd", (t) => {
  const { root, command, env } = fixture(t);
  command("tmux", `case 'seat@demo-extra' in "$4"*) echo '/sibling/path' ;; *) exit 1 ;; esac`);
  const source = `import runpy, sys
print(runpy.run_path(sys.argv[1])["seat_cwd"]("seat@demo"))
`;
  const result = spawnSync("python3", ["-c", source, here], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "");
});

test("rig-herdr does not report a vanished seat alive because its prefix sibling exists", (t) => {
  const { root, command, env } = fixture(t);
  command("rig", `printf '%s\\n' '[{"canonicalSessionName":"seat@demo"}]'`);
  command("tmux", `if [ "$1" != 'has-session' ]; then exit 1; fi; case 'seat@demo-extra' in "$3"*) exit 0 ;; *) exit 1 ;; esac`);
  const result = spawnSync("python3", [herdr, "demo"], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no live tmux sessions/);
});

test("rig-herdr emits an exact attach target for a seat", (t) => {
  const { root, env } = fixture(t);
  const source = `import json, runpy, sys
print(json.dumps(runpy.run_path(sys.argv[1])["pane"]("label", "seat@demo")["command"]))
`;
  const result = spawnSync("python3", ["-c", source, herdr], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["sh", "-c", "tmux attach -t '=seat@demo'"]);
});

test("rig-here selects a live rig and preserves fallback for an unmatched hint", (t) => {
  const { root, command, env } = fixture(t);
  command("tmux", `case "$1" in list-sessions) echo 'build-impl@demo' ;; display-message) printf '%s\\n' '${root}' ;; esac`);
  command("rig-herdr", 'printf "opened:%s\\n" "$1"');
  const run = spawnSync("python3", [here], { cwd: root, env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /opened:demo/);
  const bad = spawnSync("python3", [here, "--rig", "demo;bad"], { cwd: root, env, encoding: "utf8" });
  assert.equal(bad.status, 0, bad.stderr);
  assert.match(bad.stdout, /opened:demo/);
});

test("rig-here ignores unrelated invalid tmux sessions", (t) => {
  const { root, command, env } = fixture(t);
  command("tmux", `case "$1" in list-sessions) printf '%s\\n' 'me@my laptop' 'build-impl@demo' ;; display-message) if [ "$4" = '=build-impl@demo:' ]; then printf '%s\\n' '${root}'; else printf '%s\\n' '/unrelated'; fi ;; esac`);
  command("rig-herdr", 'printf "opened:%s\\n" "$1"');
  const result = spawnSync("python3", [here], { cwd: root, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /opened:demo/);
});

test("rig-here preserves the executable names of PATH symlinks", (t) => {
  const { root, env } = fixture(t);
  const dispatcher = join(root, "bin", "dispatcher");
  writeFileSync(dispatcher, `#!/bin/sh
case "$0" in
  */tmux) case "$1" in list-sessions) echo 'build-impl@demo' ;; display-message) printf '%s\\n' '${root}' ;; esac ;;
  */rig-herdr) printf 'opened:%s\\n' "$1" ;;
  *) exit 91 ;;
esac
`, { mode: 0o755 });
  symlinkSync(dispatcher, join(root, "bin", "tmux"));
  symlinkSync(dispatcher, join(root, "bin", "rig-herdr"));
  const run = spawnSync("python3", [here], { cwd: root, env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /opened:demo/);
});

test("rig-here fails promptly when readiness records are malformed", (t) => {
  const { root, command, env } = fixture(t);
  mkdirSync(join(root, ".openrig/specs/jims-team"), { recursive: true });
  writeFileSync(join(root, ".openrig/specs/jims-team/rig.yaml"), "name: fixture\n");
  command("tmux", "exit 0");
  command("rig", `case "$1" in ps) printf '%s\\n' '[null]' ;; esac`);
  const result = spawnSync("python3", [here], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.notEqual(result.status, null, "malformed readiness must not enter the polling loop");
  assert.notEqual(result.status, 0);
});

test("readiness polling retains the base result and exception for decoded JSON shapes", (t) => {
  const { root, env } = fixture(t);
  const source = `import json, runpy, sys
fn = runpy.run_path(sys.argv[1])["has_ready_seat"]
cases = [None, False, True, 0, 1, "", "x", [], [None], [3], [{}], [{"startupStatus":"ready"}], {}, {"a":1}]
def result(action):
    try:
        return ("value", bool(action()))
    except Exception as error:
        return (type(error).__name__, str(error))
for value in cases:
    old = result(lambda: value and any(n.get("startupStatus") == "ready" for n in value))
    new = result(lambda: fn(value))
    if old != new:
        print(json.dumps(value), old, new)
        sys.exit(1)
`;
  const run = spawnSync("python3", ["-c", source, here], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

for (const symlinks of [false, true]) test(`rig-herdr layout with symlink commands: ${symlinks}`, async (t) => {
  const { root, command, env } = fixture(t);
  command("rig", `case "$0" in */rig) ;; *) exit 91;; esac; printf '%s\\n' '[{"canonicalSessionName":"exec-cos@demo"},{"canonicalSessionName":"build-impl@demo"}]'`);
  command("tmux", `case "$0" in */tmux) ;; *) exit 91;; esac; case "$1" in has-session) case "$3" in =*) exit 0 ;; *) exit 91 ;; esac ;; display-message) [ "$4" = '=exec-cos@demo:' ] || exit 91; printf '%s\\n' '${root}' ;; esac`);
  if (symlinks) for (const name of ["rig", "tmux"]) {
    const path = join(root, "bin", name);
    renameSync(path, `${path}-target`);
    symlinkSync(`${path}-target`, path);
  }
  if (symlinks) symlinkSync("/bin/sh", join(root, "bin", "sh"));
  /** @type {Array<{ method: string, params: { tab_label: string, root: { ratio: number, first: { command: string[] } } } }>} */
  const seen = [];
  const server = createServer((connection) => {
    let buffer = "";
    connection.setEncoding("utf8");
    connection.on("data", (part) => {
      buffer += part;
      if (!buffer.includes("\n")) return;
      const message = JSON.parse(buffer.split("\n")[0] ?? "");
      seen.push(message);
      const result = message.method === "workspace.create" ? { workspace_id: "private-ws" } : {};
      connection.end(`${JSON.stringify({ id: message.id, result })}\n`);
    });
  });
  t.after(() => server.close());
  await new Promise((ok, fail) => server.once("error", fail).listen(join(root, ".config/herdr/herdr.sock"), () => { ok(undefined); }));
  const child = spawn("python3", [herdr, "demo"], { cwd: root, env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (part) => { stdout += part; });
  child.stderr.on("data", (part) => { stderr += part; });
  const status = await new Promise((ok, fail) => { child.once("error", fail); child.once("close", ok); });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Opened 2 tile/);
  assert.deepEqual(seen.map((m) => m.method), ["workspace.create", "layout.apply"]);
  assert.equal(seen[1]?.params.tab_label, `demo · ${root.split("/").at(-1)}`);
  assert.equal(seen[1]?.params.root.ratio, 0.5);
  assert.deepEqual(seen[1]?.params.root.first.command, ["sh", "-c", "tmux attach -t '=exec-cos@demo'"]);

});

test("rig-herdr rejects an unsafe canonical session name", (t) => {
  const { root, command, env } = fixture(t);
  command("rig", `printf '%s\\n' '[{"canonicalSessionName":"seat;bad@demo"}]'`);
  const bad = spawnSync("python3", [herdr, "demo"], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /invalid canonical session name/);
});

test("launchers handle a removed working directory", (t) => {
  const { root, command, env } = fixture(t);
  command("tmux", `case "$1" in list-sessions) echo 'build-impl@demo' ;; display-message) printf '%s\\n' '${root}' ;; esac`);
  command("rig-herdr", 'printf "opened:%s\\n" "$1"');
  command("rig", "printf '[]\\n'");
  const invoke = (/** @type {string} */ script, /** @type {string[]} */ ...args) => {
    const removed = mkdtempSync(join(root, "removed-"));
    return spawnSync("/bin/sh", ["-c", 'cd "$1" && rmdir "$1" && exec "$2" "$3" "$4"', "fixture", removed, python, script, ...args], { env, encoding: "utf8", timeout: 5000 });
  };
  const hereResult = invoke(here, "herdr");
  assert.equal(hereResult.status, 0, hereResult.stderr);
  assert.match(hereResult.stdout, /opened:demo/);
  const herdrResult = invoke(herdr, "demo");
  assert.equal(herdrResult.status, 1, herdrResult.stderr);
  assert.match(herdrResult.stderr, /rig 'demo' has no seats/);
  assert.doesNotMatch(herdrResult.stderr, /Traceback/);
});

test("rig-herdr preserves the no-seats message for an invalid rig name", (t) => {
  const { root, command, env } = fixture(t);
  command("rig", "printf '[]\\n'");
  const result = spawnSync("python3", [herdr, "my rig"], { cwd: root, env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /rig 'my rig' has no seats/);
});
