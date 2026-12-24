# `rig worktree sweep`

Removes eligible git worktrees that seats leave behind once their work has merged. Git and process probes establish the worktree's state;
the recorded local daemon establishes whether its owner still exists. A tree with no readable, valid owner marker or no readable daemon
inventory is kept. The removal rule is a pure module the CLI imports from the daemon package,
[`domain/worktree/worktree-removal.ts`](../../packages/daemon/src/domain/worktree/worktree-removal.ts). The git and process probes, and the removal itself, are the CLI's:
[`packages/cli/src/worktree-sweep.ts`](../../packages/cli/src/worktree-sweep.ts) and
[`commands/worktree.ts`](../../packages/cli/src/commands/worktree.ts).

```sh
rig worktree sweep                         # dry run in the repo containing the current directory
rig worktree sweep --apply                 # remove what the dry run reported as REMOVE
rig worktree sweep --repo ~/Code/a --repo ~/Code/b
rig worktree sweep --repo ~/Code/eztrack --into master
rig worktree sweep --older-than 7d --json
```

## Options

| Option | Meaning |
|---|---|
| `--repo <path>` | Repository to sweep. Repeatable. Defaults to the repo containing the current directory. Two paths naming one repository are swept once. |
| `--into <ref>` | The ref a worktree's HEAD must be merged into. Default: the remote default branch (`origin/HEAD`). Required when the repo has no `origin/HEAD`. A local branch is never guessed. |
| `--older-than <duration>` | Keep worktrees whose git activity is newer than this (`30m`, `24h`, `7d`; `0s` disables the age guard). Default `24h`. |
| `--apply` | Actually remove the worktrees reported as REMOVE. Without it the command is a dry run and changes nothing. |
| `--json` | Print the full report as JSON. |

`--into` matters for repos that have no `origin/HEAD`. eztrack is one: run
`rig worktree sweep --repo <eztrack path> --into master`. Without it the repo is reported with an error
and nothing in it is touched.

The daemon's worktree notices and seat-removal previews can name a different integration branch for a repository. Set it in that repository's local Git configuration:

```sh
git config --local openrig.integrationBranch release-7
```

The value must name an existing local branch at a commit; an ambiguous short name (for example, a matching tag) is refused. Notices use it both for the safety assessment and the suggested gc dry run. If it is unset, notices use `origin/HEAD`; if it is invalid or unreadable, they name the problem and offer no runnable gc command. This setting does not change the default of a directly invoked `rig worktree sweep` or `rig worktree gc`; pass `--into` explicitly there. Run the suggested dry run and review its result before removal.

To exclude long-lived branches (such as release or integration branches) from the daemon's worktree-sweep notices without silencing them completely, add one or more branch globs to that repository's local Git configuration:

```sh
git config --local --add openrig.sweepExcludeBranch 'release-*'
git config --local --add openrig.sweepExcludeBranch main
```

Patterns match the checked-out short branch name (without `refs/heads/`): `*` matches within one path segment (never across `/`), `**` matches across `/` (including `a**b`, where git's wildmatch would treat a `**` not bounded by `/` as `*`), `?` matches one non-`/` UTF-16 code unit (a character outside the Basic Multilingual Plane, such as an emoji, is two units, so use `*` for it), and `[...]` matches a character class. Matching worktrees are omitted from the sweep notice's listed rows, and the notice reports how many trees were excluded and by which glob (the first matching glob in config order), so an exclusion is never silent. An exclusion silences the stale-tree notice only: a tree that matches a glob but has a live process inside it is still listed, with its PIDs, exactly as without the exclusion. Detached-HEAD worktrees have no branch and never match. When `openrig.sweepExcludeBranch` is unset, sweep notices are unchanged; when any entry is invalid or the config cannot be read, the sweep fails closed (excludes nothing and reports the config error in the notice's `Errors` section). This setting changes the daemon's sweep notices only — `rig worktree gc` and `rig worktree sweep` decisions and keep reasons are unaffected.

The report includes processes of the current user whose working directories are in linked worktrees, with their PID,
parent PID, start time, working directory and command. Process identities can change: check the listed start time and
parent before using the displayed single-PID `kill` command. The sweep never signals a process itself. A removed seat
also reports processes found in worktrees attributed to it. If a same-user process cannot be inspected, the report says so
and lists the processes that could be read.

Exit status: 0 on a completed sweep; 1 if any repo could not be assessed or a removal was refused by git
(`remove-refused`); 2 for an invalid `--older-than`.

## Safety rules

- The only deletion is `git worktree remove <path>` **without** `--force`. Git refuses dirty and locked
  worktrees by itself, so it is a second guard behind this command's own checks. Nothing is ever recursively
  deleted by the command itself.
- Branches are never deleted. Only the checkout directory goes. Stashes live in the repo and survive.
- The main checkout is never removed. The sweep runs git from the main checkout, so naming a linked worktree
  with `--repo` cannot pull the ground out from under it.
- Every probe that cannot be read yields a KEEP with its reason, never "absent, so proceed".
- Merged means the worktree HEAD is an ancestor of the one named target ref. A squash-merged branch cannot be
  proven merged by git alone, so it is kept (`not-merged`).
- Run it as a dry run first and read the KEEP reasons.

## What gets reported

Each linked worktree is `would-remove` (dry run), `removed` (`--apply`) or `kept`, with every reason that
applies. The summary line counts removable worktrees and a best-effort size; the size never feeds a decision.

## KEEP reasons

| Code | Why the worktree is kept |
|---|---|
| `locked` | `git worktree lock` is set (the lock reason is shown). |
| `prunable-missing` | The directory is gone. Leave it to `git worktree prune`. |
| `in-use` | A running process has its working directory inside the worktree, the caller is standing in it, or it is the main checkout. |
| `in-use-probe-failed` | The process working directories could not be listed (see "In-use probe"). Everything is kept. |
| `contains-another-worktree` | Removing it would take another checkout with it. |
| `status-unreadable` | `git status` failed or printed errors. |
| `uncommitted-changes` | Tracked edits or untracked files exist. |
| `secret-looking-ignored-file` | An ignored file looks like a secret (below). The file is named in the reason. |
| `ignored-files-unreadable` | The ignored files could not be listed or walked (including a very large ignored tree). |
| `nested-repo-in-ignored-path` | An ignored directory contains another git repository whose files git cannot see from here. A pinned Swift dependency does not count, nor does a fully cached mirror of one (below). |
| `hidden-index-flags` | A file is flagged `assume-unchanged` or `skip-worktree`, so edits to it are invisible to `git status` and to `git worktree remove`. |
| `index-flags-unreadable` | `git ls-files -v` failed. |
| `operation-in-progress` | A rebase, merge, cherry-pick, revert, bisect or sequencer operation is under way, or its marker could not be checked. |
| `head-unreadable` | HEAD does not resolve to a commit. |
| `not-merged` | HEAD is not an ancestor of the target ref. |
| `merge-check-failed` | The ancestry check itself failed. |
| `too-recent` | Git activity inside `--older-than`. |
| `age-unreadable` | The git directory timestamps could not be read. |
| `owner-present` | The owner is still known to the local daemon, including in an archived rig. |
| `owner-unreadable` | The owner marker or the local daemon's owner inventory could not establish that the owner is absent. |
| `remove-refused` | `--apply` ran and git refused the removal (for example a submodule). The worktree is left in place and the exit status is 1. |

Sweep and gc both require a valid owner marker and a readable local daemon inventory before a tree can be removed. They keep existing owners,
including those in archived rigs, and recheck owner presence immediately before removal. A missing marker or unavailable inventory keeps the tree.

One rule decides whether an owner still exists, for sweep and gc alike (workspaces-cbpmh). A node id named on the marker counts in any rig,
archived included. A marker with no node id counts its session name across every rig. A marker whose node id no longer exists counts its
session name only from a rig that is not archived: an archived rig of the same name derives the same session name for a different seat, and
would otherwise keep a removed seat's trees forever.

### Secret-looking ignored files

Ignored files are otherwise treated as regenerable and deleted with the worktree, so the sweep keeps any
worktree holding an ignored file matching, case-insensitively on the basename: `.env`, `.env.*` (templates such
as `.env.example` included), `.envrc`, `*.env`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `id_rsa*`,
`id_ed25519*`, `.npmrc`, `.netrc`, `.pgpass`, `credentials*`, `token*`, `secrets`, or anything under a directory named
`secrets`. Only real dependency trees (a `node_modules`
directly inside a directory holding a `package.json`) are skipped.

Such a file does not keep the worktree when it is proved to hold only committed content (workspaces-5k4o4):

- It is a byte copy of a tracked file with the same file name, or of an earlier version that the history of `HEAD` holds under that name.
- It is a compiler's product of a tracked source: its name is that of a `credentials*` or `token*` source (`.swift`, `.c`, `.cc`, `.cpp`, `.cxx`,
  `.m`, `.mm`, `.s`) with a product extension, and its bytes are of that type. The types are `.o` (ELF or Mach-O), `.d` (it lists the source as
  a prerequisite), `.dia`, `.swiftdeps`, `~partial.swiftmodule`, the Swift index files (`.swift-<hash>`, `.o-<hash>`), and `.swiftconstvalues` when it is the empty list.

For a file in a Swift package's `.build` folder, the committed files of that package's pinned dependencies (next section) count as tracked
sources too, so `TokenConsumer.o` from swift-syntax is recognised.

The check of one worktree stops after 1000 such files, 256 MiB read or 20 seconds. The worktree is then kept as
`ignored-files-unreadable`, with the limit it reached.

Everything else still keeps it: a file that cannot be read, a symbolic link, a file over 64 MiB, any other product type (JavaScript
included), and any other name in the list above, such as `.env.local` or a key file, that is not such a copy.

### Swift package dependencies

SwiftPM keeps a clone of every dependency in `<package>/.build/checkouts/<name>` and `<package>/.build/index-build/checkouts/<name>`, and in the
`repositories` folder beside each a bare mirror that the clone borrows its objects from. Neither keeps the worktree when it is proved that
removing it loses nothing (workspaces-z95ks).

The mirror must be fully copied outside the worktree: SwiftPM makes it as a copy of the repository of the same name in the user's shared cache
(`~/Library/Caches/org.swift.swiftpm/repositories` on macOS; `org.swift.swiftpm/repositories` under `$XDG_CACHE_HOME` or `~/.cache` elsewhere), so
every object in it must be in that cache too. With no cache, another cache folder, or a cache that is behind the mirror, the worktree is kept: to
free it, delete its `.build` folder by hand.

The clone must hold only what its package pins:

- Exactly one entry of `<package>/Package.resolved` names the dependency, by address and by identity, and the clone's HEAD is the revision it pins.
  Two entries for one name keep the worktree, even with the same revision.
- Its status is clean, no index entry is flagged `assume-unchanged` or `skip-worktree`, and no ignored file in it looks like a secret.
- It stores no Git object of its own. SwiftPM's clone borrows every object from the mirror beside it, so an own object is work done in the clone: a
  commit on a branch, under a tag, in a stash, or left only in the reflog. A clone made without that sharing is kept too, and so is
  one that borrows from anything but a mirror proved above.

Any other nested repository still keeps the worktree: one at another revision, one that somebody changed, one in any other folder, a submodule of a
dependency, or one that cannot be read. These checks and the one of secret-looking files share one limit per worktree (20 seconds, 256 MiB read); past it
the worktree is kept as `ignored-files-unreadable`.

### In-use probe

On Linux the probe reads `/proc/<pid>/cwd` and counts processes it cannot read (reported as a note). On macOS and
other hosts it runs `lsof -d cwd -Fn`. `lsof` exit status 1 (some processes not inspectable) with the rest printed
is accepted; `lsof` missing, killed, any other exit status, output cut off at the buffer limit, or an empty or
non-`lsof` listing makes the probe fail and every worktree is kept with `in-use-probe-failed`. `lsof` lists only the
processes it is allowed to inspect and gives no per-process signal for the rest: measured on a macOS laptop as a
non-root user, `lsof -d cwd -Fpfn` exited 0 with empty stderr and listed 1049 of the 1443 processes `ps -A` showed, with no
record at all for the other 394. There is nothing to count, so the macOS probe reports 0 unreadable processes and the
sweep prints no "unreadable" note there. A process of another user standing in a worktree is therefore invisible on
macOS (Linux counts and reports such processes).

## `rig worktree gc`

The opt-in removal for seat worktrees (workspaces-hcp4). It applies the same placement rule as the sweep, through the same git and
process probes, and adds gc's own conditions from [`domain/worktree/worktree-gc.ts`](../../packages/daemon/src/domain/worktree/worktree-gc.ts):

```sh
rig worktree gc --merged --older-than 24h --dry-run            # report only
rig worktree gc --merged --older-than 24h                       # remove
rig worktree gc --merged --older-than 24h --into release-7      # merged into a named integration branch
```

- **Opt-in.** `--merged` and `--older-than <duration>` are both required, and the age must be more than 0. Without them it exits 2
  and touches nothing. It removes unless `--dry-run`.
- **Scope.** Only the repo's linked worktrees under `<main checkout>/.rig-worktrees`. A tree registered anywhere else is kept
  (`outside-rig-worktrees`). A tree whose registered path is not its canonical path, or a `.rig-worktrees` that is itself a symlink,
  is kept (`symlinked-path`), so gc never follows a symlink. Another repo's tree inside `.rig-worktrees` is never listed.
- **Merged.** HEAD is an ancestor of the target, or every commit of HEAD is patch-equivalent on it (`git cherry` prints no `+`
  line), so a unit that was rebased or cherry-picked onto the target counts. The target is `origin/HEAD` unless `--into <branch>`
  names one; a local branch is never guessed.
- **Owner-gone mode.** The command printed for a sweep's `SAFE_TO_REMOVE` row uses `--owner-gone`. All gc modes require a valid owner
  absent from every active and archived rig known to the local daemon, and recheck the marker and inventory before removal. A missing or
  malformed marker or unavailable inventory keeps the tree, as does an existing owner. `--owner-gone` also requires HEAD to be an ancestor
  of the target and at least 24 hours of inactivity.
- **Reachable.** Every commit must stay reachable from a ref that survives: the tree's own branch (gc never deletes a branch) or
  another ref. A detached HEAD that no other ref contains is kept (`unreachable-after-removal`).
- **The race.** Each tree judged removable is read and judged again just before the remove. Any reason then keeps it, prefixed
  with `changed-since-check`.
- **The delete.** `git worktree remove <path>` from the main checkout, never `--force`, so git's own refusal of a dirty or locked
  tree stays a second guard. gc never deletes a path itself.
- **Residual.** A process could enter a tree in the moment between the second judgement and the remove. The age floor makes a
  tree in active use unlikely.
