// workspaces-enor (pr1x part 2): the host's tracker command for `seat_tasks.command`, reading beads. The shipped command is
// `seat-tasks-bd` beside this file, which only imports it: a file without an extension is neither type-checked nor linted
// (workspaces-11f4m), so the program is here. Importing this module runs it.
//
// Contract with the daemon (command-seat-tasks.ts): it runs this program with the configured argv, then
//   <session> <rig> <logicalId>
// appended, no shell. Stdout is a JSON array of open task ids for that seat. Anything else (a non-zero exit, a timeout,
// output that is not a JSON array of task ids) reads as UNKNOWN. An empty array `[]` means: the tracker answered and the
// seat holds no task, and a seat may then be reported unrepresented, so this program prints `[]` only after bd answered
// cleanly. Every failure exits non-zero with the reason on stderr, never `[]`.
//
// A bead names its seat in its assignee: the session name (<pod>-<member>@<rig>) or the bare <pod>-<member>. Status
// open, in_progress or blocked counts; closed and deferred do not. Notes and labels do not count.
//
// The rig's beads live in a project folder OpenRig does not know, so the operator owns a map file:
//   $OPENRIG_SEAT_TASKS_PROJECTS, else $OPENRIG_HOME/seat-tasks-projects.json (OPENRIG_HOME defaults to ~/.openrig)
//   {"<rig>": "<absolute path of the project's beads folder>"}
// A rig that has no beads tracker is named in the map as exactly {"<rig>": {"tracker": "none"}} (workspaces-ru5d). For it this program prints
// exactly {"untracked": "<rig> has no beads tracker (<map path>)"} and exits 0, without running bd: the daemon reads "untracked" as no tracker for
// that rig (a seat may be added on the shape of its task alone, and is never reported unrepresented). Only that explicit entry says so: a rig missing
// from the map, an unreadable map, any other object, a missing .beads or a bd failure still exits non-zero (UNKNOWN).
// The folder is the one `bd` runs from: it holds `.beads` (for openrig that is <repo>/.workspaces, since bd refuses the repo root),
// and is never a linked git worktree (its `.git` a file). A rig missing from the map, an unreadable map, a folder without
// `.beads` or a worktree exits non-zero.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const OPEN_STATUSES = ["open", "in_progress", "blocked"];
const TASK_REF = /^[A-Za-z0-9][A-Za-z0-9._:/#-]*$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BD_TIMEOUT_MS = 15000;

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  process.stderr.write(`seat-tasks-bd: ${message}\n`);
  process.exit(1);
}

/**
 * A parsed JSON value that holds properties, arrays included.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return value !== null && typeof value === "object";
}

function usage() {
  process.stderr.write(`usage: seat-tasks-bd <session> <rig> <logicalId>

Prints a JSON array of the open bead ids whose assignee is <session> (<pod>-<member>@<rig>) or its bare <pod>-<member>.
Set it as seat_tasks.command: ["/absolute/path/to/seat-tasks-bd"].
Needs a map from rig to beads project folder (the folder bd runs from): $OPENRIG_SEAT_TASKS_PROJECTS, else $OPENRIG_HOME/seat-tasks-projects.json
(OPENRIG_HOME defaults to ~/.openrig), as {"<rig>": "/absolute/project/dir"}; a rig without beads is {"<rig>": {"tracker": "none"}}.
Exit 0 only after bd answered cleanly; any failure exits non-zero (the daemon reads that as UNKNOWN).
`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) { usage(); process.exit(0); }
  const [session, rig, logicalId] = args;
  if (args.length !== 3 || session === undefined || rig === undefined || logicalId === undefined) { usage(); fail("expected exactly <session> <rig> <logicalId>"); }
  if (!NAME.test(rig)) fail(`rig name is not a plain name: ${JSON.stringify(rig)}`);
  const at = session.lastIndexOf("@");
  const bare = at > 0 ? session.slice(0, at) : "";
  if (at <= 0 || !NAME.test(bare) || session.slice(at + 1) !== rig) fail(`session ${JSON.stringify(session)} is not <pod>-<member>@${rig}`);
  if (logicalId.length === 0) fail("logicalId is empty");

  const mapPath = process.env["OPENRIG_SEAT_TASKS_PROJECTS"]
    || path.join(process.env["OPENRIG_HOME"] || path.join(os.homedir(), ".openrig"), "seat-tasks-projects.json");
  /** @type {unknown} */
  let map;
  try { map = JSON.parse(fs.readFileSync(mapPath, "utf8")); } catch (err) { fail(`cannot read the rig-to-project map ${mapPath}: ${err instanceof Error ? err.message : String(err)}`); }
  if (!isObject(map) || Array.isArray(map)) fail(`${mapPath} must be a JSON object of rig -> project dir`);
  if (!Object.prototype.hasOwnProperty.call(map, rig)) fail(`rig ${JSON.stringify(rig)} is not in ${mapPath}`);
  const dir = map[rig];
  if (isObject(dir) && !Array.isArray(dir)) {
    const keys = Object.keys(dir);
    if (keys.length === 1 && keys[0] === "tracker" && dir["tracker"] === "none") {
      process.stdout.write(`${JSON.stringify({ untracked: `${rig} has no beads tracker (${mapPath})` })}\n`);
      return;
    }
    fail(`${mapPath}: the entry for ${JSON.stringify(rig)} must be an absolute folder or exactly {"tracker":"none"}`);
  }
  if (typeof dir !== "string" || !path.isAbsolute(dir)) fail(`${mapPath}: the folder for ${JSON.stringify(rig)} must be an absolute path`);
  let beadsStat;
  try { beadsStat = fs.statSync(path.join(dir, ".beads")); } catch { fail(`${dir} has no .beads folder: it is not a beads project folder`); }
  if (!beadsStat.isDirectory()) fail(`${dir}/.beads is not a folder`);
  let gitStat = null;
  try { gitStat = fs.statSync(path.join(dir, ".git")); } catch { /* a beads folder need not be a git root (openrig's is <repo>/.workspaces) */ }
  if (gitStat !== null && !gitStat.isDirectory()) fail(`${dir} is a linked git worktree, not the project's own beads folder`);

  /** @type {Set<string>} */
  const ids = new Set();
  for (const assignee of [session, bare]) {
    const run = spawnSync("bd", ["list", "--status", OPEN_STATUSES.join(","), "--assignee", assignee, "--json", "--limit", "0"],
      { cwd: dir, encoding: "utf8", timeout: BD_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    if (run.error) fail(`bd did not run: ${run.error.message}`);
    if (run.status !== 0) fail(`bd exited ${run.status} for assignee ${assignee}: ${(run.stderr || "").trim().slice(0, 300)}`);
    /** @type {unknown} */
    let rows;
    try { rows = JSON.parse(run.stdout); } catch { fail(`bd's answer for assignee ${assignee} is not JSON`); }
    if (!Array.isArray(rows)) fail(`bd's answer for assignee ${assignee} is not a JSON array`);
    /** @type {unknown[]} */
    const answered = rows;
    for (const row of answered) {
      if (!isObject(row)) fail("bd's answer holds a row that is not an object");
      // Trust the row, not the filter: a fuzzy assignee match or a status outside the open set must not represent a seat.
      const { id, assignee: owner, status } = row;
      if (owner !== assignee || typeof status !== "string" || !OPEN_STATUSES.includes(status)) continue;
      if (typeof id !== "string" || id.length > 200 || !TASK_REF.test(id)) fail(`bd returned an id that is not a task reference: ${JSON.stringify(id)}`);
      ids.add(id);
    }
  }
  process.stdout.write(`${JSON.stringify([...ids].sort())}\n`);
}

main();
