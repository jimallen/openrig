# OpenRig Instance Layout

An OpenRig instance keeps its managed state under one configured
`$OPENRIG_HOME`. `rig daemon start` and direct daemon first start reconcile the
same additive layout before the database is opened or the listener binds.

```text
$OPENRIG_HOME/
  config.json             # typed instance settings; created as an empty object
  state/                  # runtime-owned durable state
  context/                # addressable context library (`context.root`)
    system/
      system-world.yaml   # selected baseline context + skill identities
  skills/                 # managed skill catalog (`skills.root`)
  workspace/              # project work tree (`workspace.root`)
    SPEC.md                # project intent
    project.yaml           # project context and skill selection
    workspace.yaml         # project-location catalog
    .gitignore
    missions/
    exhaust/
  specs/                  # canonical instance spec library
  topology/               # instance, rig, pod, and seat continuity tree
  plugins/                # installed OpenRig plugins
  run/                    # process coordination files
  logs/                   # daemon and operation logs
  transcripts/            # durable per-seat terminal transcripts
  backups/                # operator-created recovery artifacts
  secrets/                # local connector and host secrets
```

## Files that hold or route credentials

`config.json`, `daemon.json`, `hosts.yaml`, `slack-connector.json`, the token files and `secrets/` hold a credential or choose where
one is sent, so OpenRig reads them only as plain files owned by you (workspaces-o9o.151, o9o.160): a secret file must be readable
by nobody else, and a registry such as `config.json` or `hosts.yaml` changeable by nobody else. A refusal names the file and the fix.

Links are treated differently by file, on purpose:

- `config.json` may be a symbolic link (a dotfiles layout): its writer follows the link, and the rule judges, and narrows, the file
  the link points at.
- `daemon.json` and `hosts.yaml` may not: `daemon.json`'s writer replaces the name, and a link there would choose the address the
  CLI dials for this home's daemon. Replace such a link with the file itself.

The initializer creates only missing managed entries. It never overwrites an
existing file, and it checks every managed path before the first write. A path
with the wrong type is reported by its exact location; unrelated user-owned
content is preserved. A second run against an already-converged instance writes
nothing.

The workspace subtree is owned by the [Project Workspace
Contract](project-workspace.md). The instance initializer calls that owner
rather than carrying another copy of its file bytes. `skills/` and `topology/`
are created as empty roots; their respective catalog and topology workflows own
their contents.

## Destroy target safety

Before `rig destroy` stops services or changes files, it checks every planned
target against the filesystem root and the user's home. It resolves both the
lexical path and the path the operating system follows. If they identify
different locations, it refuses and names both; it also checks the target again
immediately before moving or removing it.

The remaining window is a symlink swap after that final check and before the
move or removal. Node does not provide the directory-handle operations needed
to close it here. This requires a concurrent process running as the same user
with access to the path, and is outside the accepted same-user threat model
for o9o.17 (Jim's 2026-11-16 decision, queue record
`qa-f5c084b1679e94516e44aff1e88a8361`).

## A home other than `~/.openrig` needs its own daemon address

The default home, `~/.openrig`, owns the default daemon address,
`127.0.0.1:7433`. Any other `$OPENRIG_HOME` must name its own daemon; it
never falls back to the default address, which on a machine with a running
default instance is that instance's daemon.

A home names its daemon by any of these, checked in this order:

- `OPENRIG_URL` (or `RIGGED_URL`): the daemon to reach.
- its `daemon.json`: the address its own running daemon recorded at start.
- a configured `daemon.port` or `daemon.host`: `OPENRIG_PORT` or
  `OPENRIG_HOST`, or `daemon.port` / `daemon.host` in its `config.json`.

A home that names none of these resolves no daemon. Commands that need one
refuse before sending anything and say why: `rig daemon status` reports it
stopped, `rig daemon stop` has nothing to stop, `rig doctor` fails its port
check, and `rig destroy` probes and signals no listener.

Starting a daemon needs a port of its own. With a custom `$OPENRIG_HOME` and a
fresh `config.json`, `rig daemon start`, `rig start`, `rig up` and every
command that starts the daemon for you refuse before probing or binding
anything, and ask for one:

```bash
export OPENRIG_HOME=/path/to/another-home
rig config set daemon.port 7444   # or: export OPENRIG_PORT=7444, or rig daemon start --port 7444
rig daemon start
```

To use a daemon that already runs elsewhere instead, set `OPENRIG_URL` to it.

## A home other than `~/.openrig` needs its own seat host

Seats run on an hc core, which the daemon finds from its environment
(`HC_SOCKET`, else `XDG_RUNTIME_DIR`, else `XDG_STATE_HOME` or `HOME`), not
from `$OPENRIG_HOME`. A daemon whose home is not `~/.openrig` but whose core
would be the account's own (its socket in `/run/user/<uid>` or in
`~/.local/state`) refuses to start, before the daemon writes anything, and says why:
its seats would run beside the default instance's, on the same core. Give the
instance its own runtime and state directories:

```bash
export OPENRIG_HOME=/path/to/another-home
export HOME=/path/to/another-user-home XDG_RUNTIME_DIR=/path/to/another-runtime-dir
rig daemon start --port 7444
```

To share the account's core on purpose (for example two preview daemons on
one VM), set `OPENRIG_SHARE_ACCOUNT_CORE=1`; only the value `1` opts in.

## Permissions

An instance is private to the user who runs it. Seat conversations (Pi session
files, Codex rollouts, pane transcripts) hold full tool output, which can include
secrets, so the daemon keeps `$OPENRIG_HOME` at `0700` on every start, whatever
the login umask. On the same pass it removes group and other access from
everything below the home, keeping the owner's bits, so an executable such as
`rig-bin/git` or a `handover/*/release.sh` stays executable by its owner.

The pass never follows a symlink and never walks outside the home: a workspace,
context, skills or topology root configured elsewhere keeps its modes, and so
does the target of a link such as `state/pi/<seat>/agent/auth.json`. A file it
cannot change is named in the daemon log; start goes on.

The daemon will not start on a home that is the user's own home directory or one
above it. It refuses before it writes anything, and it compares real paths as
well as the path given, so a symlinked alias of the home directory or of one of
its ancestors is refused too.

Transcripts can live outside the home (`transcripts.path`). At every start the
daemon gives that root the same pass (folders `0700`, files `0600`, symlinks not
followed), and the transcript writer creates new folders `0700` and new
transcripts `0600`.

The database can live outside the home too (`db.path`). At every start, once the
database is open, the daemon makes it and its SQLite sidecars (`-wal`, `-shm`,
`-journal`) `0600`, without following a symlink. It makes their folder `0700`
only when that folder is OpenRig's own, holding nothing but those files (an
empty folder included). A folder that holds anything else, such as
`~/Documents`, is left as it is, nothing below it is changed, and the daemon log
names what else it holds. A folder that is the user's home or above it is
refused the same way.

One window stays open: a file or folder swapped for a symlink between the check
and the mode change. Closing it needs `openat`-style calls that Node does not
have. It needs a concurrent process running as the same user, which can already
read and change those files.
This residual was accepted on 2026-11-16 under the same-user threat model: first
for o9o.17 by OpenRig's 15-minute auto-answer (queue record
qa-f5c084b1679e94516e44aff1e88a8361, the Recommended option under Jim's rule of
2026-11-08), then confirmed for o9o.36 by Jim's own modal answer at 20:03Z.

## Context library setting

The addressable context library has one typed setting and one environment
override:

| Surface | Value |
| --- | --- |
| Config key | `context.root` |
| Environment | `OPENRIG_CONTEXT_ROOT` |
| Default | `$OPENRIG_HOME/context` |
| Resolved property | `contextRoot` |

The removed `context.packs_root`, `context.packsRoot`, and
`OPENRIG_CONTEXT_PACKS_ROOT` spellings are refused with guidance to use
`context.root`; they are not compatibility aliases. Bundle installation and
`rig context add` both resolve the same configured landing root.

## System World

The System World is the instance-wide baseline selected before topology/role
and Project World material. Its versioned manifest contains ordered context-pack
references plus managed skill identities; it never contains authoritative skill
bytes. The default manifest is installed additively at
`$OPENRIG_HOME/context/system/system-world.yaml`.

| Surface | Value |
| --- | --- |
| Config key | `context.system_world` |
| Environment | `OPENRIG_CONTEXT_SYSTEM_WORLD` |
| Default | `default` |
| Resolved property | `systemWorld` |

`default` selects the installed manifest, a safe relative or absolute path
selects an explicit replacement, and `disabled` is an explicit off state.
Missing or malformed selections fail; absence is never inferred as disablement.
`rig context work-install --json` reports the effective state, source, manifest,
context selectors, and skills. With `--runtime`, its managed skill loadout then
combines System World, topology, and Project World selectors with provenance.
The catalog is a Git checkout. A skill folder with uncommitted or untracked content is
skipped by itself and named. With `--runtime`, work-install reports selected skips with
exit 1. It inspects by default; `--apply-skills` projects the remaining clean skills while
keeping any previously projected copy of the skipped skill. An uncommitted change directly
in the catalog root, such as `catalog.yaml`, still makes the whole catalog unavailable.
The catalog root is protected the way spec folders are: every folder of its path, up to `/`, is yours or root's and
none is writable by group or others. Otherwise no skill loadout reads from it (`catalog_root_unprotected`), and
`rig doctor` reports it in its `skill_catalog_root` row. The default under the OpenRig home is always protected; a
`skills.root` (or `OPENRIG_SKILLS_ROOT`) set elsewhere must be.
The catalog's Git repository is protected the same way, because a skill loadout runs Git in it: the Git directory,
its common directory (a linked worktree keeps its objects and refs there), every object store it borrows through
`objects/info/alternates`, and the folders above each are yours or root's, nothing in them is writable by group or
others, and nothing in them is a link. Otherwise no skill loadout reads from the catalog (`catalog_git_unprotected`),
and `rig doctor` reports it in its `skill_catalog_git` row. A folder inside the OpenRig home is not judged, as for the root.

For a pre-0.5.9 home, use the `openrig-upgrade` skill's
`migrate-telemetry-state-0.5.9.mjs` helper as an Agent-Operated Migration. Its
order is plan → `--apply-state` → separately activate the target runtime →
paired new-root samples newer than any bounded legacy tail → `--verify` → the
non-destructive finalizer `--apply-library`. During activation, runtime readers
are canonical-first with legacy-fallback and a custom context-library root
remains stable. Verification binds exact accepted tail bytes; finalization
revalidates them, copies without overwrite, and switches config last. It never
removes the legacy telemetry or library. `--rollback` reverses only helper-owned
config, System World, empty-directory, and copied-library effects. The helper
must stop rather than claim success if writer/reader convergence, resumed legacy
writes, byte drift, collision, or any migration-owned path cannot be proved.
`--help` prints the phase grammar without inventorying; no phase flag is the
intentional read-only plan, and unknown options fail nonzero before plan or
mutation.

## Existing spec libraries

Creating `$OPENRIG_HOME/specs` does not migrate existing launch-era specs.
Upgraded installations may still have a separate legacy specs library that the
runtime reads for compatibility. Treat the two-home state as an explicit
limitation: use the live spec-library commands to determine where a spec is
served from, and do not infer convergence merely because the canonical
directory exists.

Config updates publish a complete replacement file atomically where directory
permissions and the filesystem allow it. On POSIX systems, replacement preserves
the existing owner, group, and read/write/execute permission bits. If creating or
preparing the replacement, or renaming it, fails with `EACCES`, `EPERM`, or `EBUSY`,
the stores write the writable target in place, preserving compatibility with
unwritable directories and single-file bind mounts. This fallback is not atomic
and retains the previous partial-write risk. Read-only config files are refused.
Other errors, including `ENOSPC`, leave the original file intact on the atomic
path. Atomic replacement does not carry extended ACLs or other inode metadata;
a hard-linked second name continues to refer to the previous file.
