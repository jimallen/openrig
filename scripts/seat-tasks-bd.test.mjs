// workspaces-enor: packages/cli/scripts/seat-tasks-bd (shipped in the CLI package, workspaces-nh1e), the `seat_tasks.command` that reads beads. Driven with a fake `bd` on PATH, never the real tracker.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const script = path.join(import.meta.dirname, "..", "packages", "cli", "scripts", "seat-tasks-bd");

// The fake bd answers `bd list ... --assignee <a>` from $FAKE_BD_ROWS ({assignee: rows}) and records its cwd and argv in $FAKE_BD_LOG.
const FAKE_BD = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_BD_LOG, JSON.stringify({ cwd: process.cwd(), args }) + "\\n");
if (process.env.FAKE_BD_EXIT) { process.stderr.write("bd: boom\\n"); if (process.env.FAKE_BD_EXIT_WITH_ROWS) process.stdout.write("[]"); process.exit(Number(process.env.FAKE_BD_EXIT)); }
if (process.env.FAKE_BD_RAW !== undefined) { process.stdout.write(process.env.FAKE_BD_RAW); process.exit(0); }
const a = args[args.indexOf("--assignee") + 1];
const all = JSON.parse(process.env.FAKE_BD_ROWS || "{}");
process.stdout.write(JSON.stringify(all[a] || []));
`;

/** @param {import("node:test").TestContext} t */
function fixture(t, { rig = "openrig", mapped = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "seat-tasks-bd-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  fs.mkdirSync(path.join(project, ".beads"), { recursive: true }); // a beads folder need not be a git root
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "bd"), FAKE_BD, { mode: 0o755 });
  const map = path.join(root, "projects.json");
  fs.writeFileSync(map, JSON.stringify(mapped ? { [rig]: project } : { other: project }));
  const log = path.join(root, "bd.log");
  fs.writeFileSync(log, "");
  const run = (/** @type {string[]} */ args, env = {}) => spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { PATH: `${bin}${path.delimiter}${process.env["PATH"]}`, HOME: root, OPENRIG_SEAT_TASKS_PROJECTS: map, FAKE_BD_LOG: log, ...env },
  });
  const calls = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { root, project, map, run, calls };
}

/**
 * @param {string} id
 * @param {string} assignee
 */
const row = (id, assignee, status = "open") => ({ id, assignee, status });
const SEAT = ["build-impl@openrig", "openrig", "build.impl"];
/** @param {unknown} obj */
const rows = (obj) => ({ FAKE_BD_ROWS: JSON.stringify(obj) });

test("reports the open beads assigned to the full session name", (t) => {
  const f = fixture(t);
  const r = f.run(SEAT, rows({ "build-impl@openrig": [row("workspaces-1", "build-impl@openrig")] }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '["workspaces-1"]\n');
});

test("reports the open beads assigned to the bare <pod>-<member> form", (t) => {
  const f = fixture(t);
  const r = f.run(SEAT, rows({ "build-impl": [row("workspaces-2", "build-impl", "in_progress")] }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '["workspaces-2"]\n');
});

test("unions both forms, once each, sorted, and counts open, in_progress and blocked", (t) => {
  const f = fixture(t);
  const r = f.run(SEAT, rows({
    "build-impl@openrig": [row("workspaces-b", "build-impl@openrig", "blocked"), row("workspaces-a", "build-impl@openrig")],
    "build-impl": [row("workspaces-a", "build-impl"), row("workspaces-c", "build-impl", "in_progress")],
  }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '["workspaces-a","workspaces-b","workspaces-c"]\n');
});

test("never counts a closed or deferred bead, or a row for another assignee, even if bd returns it", (t) => {
  const f = fixture(t);
  const r = f.run(SEAT, rows({
    "build-impl@openrig": [row("workspaces-done", "build-impl@openrig", "closed"), row("workspaces-later", "build-impl@openrig", "deferred"), row("workspaces-other", "build-impl3@openrig")],
    "build-impl": [row("workspaces-fuzzy", "build-impl2")],
  }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "[]\n");
});

test("prints [] only when bd answered with no open bead for the seat", (t) => {
  const f = fixture(t);
  const r = f.run(SEAT, rows({}));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "[]\n");
});

test("runs bd from the mapped project root, read-only: only `bd list`, once per assignee form", (t) => {
  const f = fixture(t);
  f.run(SEAT, rows({}));
  const calls = f.calls();
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.cwd, f.project);
    assert.equal(c.args[0], "list");
    assert.deepEqual(c.args.filter((/** @type {string} */ a) => ["create", "update", "close", "note", "init", "dolt"].includes(a)), []);
  }
  assert.deepEqual(calls.map((c) => c.args[c.args.indexOf("--assignee") + 1]), ["build-impl@openrig", "build-impl"]);
});

test("a rig missing from the map exits non-zero with nothing on stdout, and never asks bd", (t) => {
  const f = fixture(t, { mapped: false });
  const r = f.run(SEAT, rows({}));
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /openrig.*not in/);
  assert.equal(f.calls().length, 0);
});

test("an unreadable or malformed map exits non-zero", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.map, "{not json");
  assert.notEqual(f.run(SEAT).status, 0);
  fs.writeFileSync(f.map, "[]");
  const r = f.run(SEAT);
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, "");
  fs.rmSync(f.map);
  assert.notEqual(f.run(SEAT).status, 0);
});

test("a missing folder, a relative folder, a folder without .beads, or a linked worktree exits non-zero", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.map, JSON.stringify({ openrig: path.join(f.root, "nowhere") }));
  assert.notEqual(f.run(SEAT).status, 0);
  fs.writeFileSync(f.map, JSON.stringify({ openrig: "project" }));
  assert.notEqual(f.run(SEAT).status, 0);
  const nobeads = path.join(f.root, "nobeads");
  fs.mkdirSync(nobeads);
  fs.writeFileSync(f.map, JSON.stringify({ openrig: nobeads }));
  const rb = f.run(SEAT);
  assert.notEqual(rb.status, 0);
  assert.match(rb.stderr, /^seat-tasks-bd: .* has no \.beads folder/m);
  const worktree = path.join(f.root, "wt");
  fs.mkdirSync(path.join(worktree, ".beads"), { recursive: true });
  fs.writeFileSync(path.join(worktree, ".git"), "gitdir: /elsewhere\n");
  fs.writeFileSync(f.map, JSON.stringify({ openrig: worktree }));
  const r = f.run(SEAT);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /worktree/);
  assert.equal(r.stdout, "");
  assert.equal(f.calls().length, 0);
});

test("a bd failure, a garbled answer or a non-array answer exits non-zero with nothing on stdout (never [])", (t) => {
  const f = fixture(t);
  for (const env of [{ FAKE_BD_EXIT: "1" }, { FAKE_BD_EXIT: "1", FAKE_BD_EXIT_WITH_ROWS: "1" }, { FAKE_BD_RAW: "not json" }, { FAKE_BD_RAW: "{}" }, { FAKE_BD_RAW: "" }]) {
    const r = f.run(SEAT, env);
    assert.notEqual(r.status, 0, JSON.stringify(env));
    assert.equal(r.stdout, "", JSON.stringify(env));
  }
});

test("bd missing from PATH exits non-zero", (t) => {
  const f = fixture(t);
  const r = f.run(SEAT, { PATH: "/nonexistent-dir" });
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, "");
});

test("an id that is not a task reference exits non-zero instead of printing it", (t) => {
  const f = fixture(t);
  const r = f.run(SEAT, rows({ "build-impl@openrig": [row("bad id", "build-impl@openrig")] }));
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, "");
});

test("wrong arguments exit non-zero: none, too many, a session of another rig, an unsafe rig name", (t) => {
  const f = fixture(t);
  assert.notEqual(f.run([]).status, 0);
  assert.notEqual(f.run([...SEAT, "extra"]).status, 0);
  assert.notEqual(f.run(["build-impl@other", "openrig", "build.impl"]).status, 0);
  assert.notEqual(f.run(["build-impl@../x", "../x", "build.impl"]).status, 0);
  assert.equal(f.calls().length, 0);
});

test("--help prints usage naming the map file and exits 0", (t) => {
  const f = fixture(t);
  const r = f.run(["--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /seat-tasks-projects\.json/);
});

test("the map defaults to $OPENRIG_HOME/seat-tasks-projects.json", (t) => {
  const f = fixture(t);
  const home = path.join(f.root, "oh");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, "seat-tasks-projects.json"), JSON.stringify({ openrig: f.project }));
  const r = f.run(SEAT, { OPENRIG_SEAT_TASKS_PROJECTS: "", OPENRIG_HOME: home, ...rows({ "build-impl": [row("workspaces-9", "build-impl")] }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '["workspaces-9"]\n');
});

test("the script is executable, since the daemon runs it directly with no shell", () => {
  assert.ok((fs.statSync(script).mode & 0o111) !== 0);
  assert.equal(fs.readFileSync(script, "utf8").split("\n")[0], "#!/usr/bin/env node");
});

// workspaces-ru5d (shape A): a rig with no beads tracker is named in the map as exactly {"tracker":"none"}; the script then answers
// {"untracked": "<reason>"} and exits 0 without running bd. Absence, an error or any other shape is never "untracked".
/**
 * @param {ReturnType<typeof fixture>} f
 * @param {unknown} value
 */
const withMap = (f, value) => fs.writeFileSync(f.map, JSON.stringify({ openrig: value }));

test("ru5d: a rig marked {\"tracker\":\"none\"} answers exactly the untracked object, exit 0, and runs no bd", (t) => {
  const f = fixture(t);
  withMap(f, { tracker: "none" });
  const r = f.run(SEAT);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${JSON.stringify({ untracked: `openrig has no beads tracker (${f.map})` })}\n`);
  assert.deepEqual(f.calls(), []);
});

test("ru5d: a rig absent from the map is still refused (the standing RED): non-zero, nothing on stdout", (t) => {
  const f = fixture(t, { mapped: false });
  const r = f.run(SEAT);
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /openrig.*not in/);
});

for (const [label, value] of [
  ["a typo'd tracker", { tracker: "nonE" }],
  ["a tracker with another key", { tracker: "none", project: "/x" }],
  ["an empty object", {}],
  ["a non-string tracker", { tracker: null }],
  ["an array", ["none"]],
  ["null", null],
  ["the bare word", "none"],
]) {
  test(`ru5d: a map entry that is ${label} is an error, never untracked`, (t) => {
    const f = fixture(t);
    withMap(f, value);
    const r = f.run(SEAT);
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, "");
    assert.deepEqual(f.calls(), []);
  });
}

test("ru5d: a mapped rig whose bd fails, or whose .beads is missing, is still refused", (t) => {
  const f = fixture(t);
  const failing = f.run(SEAT, { FAKE_BD_EXIT: "2" });
  assert.notEqual(failing.status, 0);
  assert.equal(failing.stdout, "");
  fs.renameSync(path.join(f.project, ".beads"), path.join(f.project, ".beads-away")); // no .beads folder now (a rename, not a delete: the scoped-delete census)
  const noBeads = f.run(SEAT);
  assert.notEqual(noBeads.status, 0);
  assert.equal(noBeads.stdout, "");
});

test("ru5d: an unreadable map is not untracked", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.map, "{not json");
  const r = f.run(SEAT);
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, "");
});
