# `seat-tasks-bd`: the tracker command for `rig seat unrepresented`

`rig seat unrepresented` lists live seats that no open task names. With no tracker configured, OpenRig can read only its own queue
rows, so a seat with none reads **UNKNOWN** ("tracker not configured: queue rows only"), never unrepresented. Set
`seat_tasks.command` to a tracker command and the same seat reads represented or unrepresented from the tracker's answer.
[`seat-tasks-bd`](../../packages/cli/scripts/seat-tasks-bd) is that command for beads (`bd`). It ships in the `@openrig/cli` package, so an installed OpenRig already has it.

## Where it is when installed

The script is `scripts/seat-tasks-bd` inside the installed `@openrig/cli` package, executable and run by `node` through its shebang:

```sh
SEAT_TASKS_BD="$(npm root -g)/@openrig/cli/scripts/seat-tasks-bd"   # the global install the `rig` on PATH came from
test -x "$SEAT_TASKS_BD" && echo "$SEAT_TASKS_BD"
```

If `rig` was installed with a different prefix, the package folder is two levels above the real path of the `rig` entry file: `dirname "$(dirname "$(readlink -f "$(command -v rig)")")"` is the package root, and the script is `scripts/seat-tasks-bd` under it. The path changes when the package is reinstalled elsewhere, so set `seat_tasks.command` again after moving an install. From a source checkout it is `packages/cli/scripts/seat-tasks-bd`.

## What the daemon runs

`seat_tasks.command` is a JSON array of strings whose first element is an absolute path. The daemon runs it with no shell and appends
three arguments: `<session> <rig> <logicalId>` (for example `build-impl@openrig openrig build.impl`). Stdout must be a JSON array of
task ids. A non-zero exit, a timeout, output that is not a JSON array of task ids, or output over the size cap makes the seat UNKNOWN.
An empty array `[]` means the tracker answered and the seat holds no task, so it is the one answer that lets a seat read unrepresented.

```sh
rig config set seat_tasks.command "[\"$SEAT_TASKS_BD\"]"
```

## What `seat-tasks-bd` reports

The open beads whose **assignee** equals the session name (`<pod>-<member>@<rig>`) or its bare `<pod>-<member>`. Open means status
`open`, `in_progress` or `blocked`; closed and deferred beads do not count, and neither do notes or labels. Each row is checked by the
script itself (assignee and status), not taken on the filter's word. It runs only `bd list`, from the rig's beads folder.

It prints `[]` only after `bd` answered cleanly. Any failure exits non-zero with the reason on stderr and nothing on stdout: bad
arguments, a rig missing from the map, an unreadable map, a folder that is missing, has no `.beads`, or is a linked git worktree,
`bd` not found, failing, timing out or answering something that is not a JSON array, or an id that is not a task reference.

## The map file

OpenRig does not know where a rig's beads live, so the operator writes a map from rig name to the folder `bd` runs from:

```json
{ "openrig": "/home/me/Work/openrig/.workspaces", "eztrack": "/home/me/Work/eztrack/.workspaces" }
```

Path: `$OPENRIG_SEAT_TASKS_PROJECTS` if set, otherwise `$OPENRIG_HOME/seat-tasks-projects.json` (`OPENRIG_HOME` defaults to
`~/.openrig`). Each folder is absolute and holds `.beads`; it need not be a git root (openrig's is `<repo>/.workspaces`, since `bd`
refuses the repo root). It is never a linked worktree.

Tests: [`scripts/seat-tasks-bd.test.mjs`](../../scripts/seat-tasks-bd.test.mjs), with a fake `bd` on `PATH`; the packed file list is pinned in [`scripts/check-packing.test.mjs`](../../scripts/check-packing.test.mjs).
